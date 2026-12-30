"""临时库、模拟短信网关和环回响应。不得请求真实服务。"""
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from flask import Flask
import server  # 固定版本模块的路径初始化
from core.config import APP_HOST
from core.errors import GatewayError, StorageError
from core.har_importer import ParsedHarAccount
from core.models import AppProfile
from core.storage import WorkspaceStorage
from web.routes.accounts import create_accounts_blueprint
from har_sync import register_capture_sync
from login_state import SharedAccountPool, LoginCredentialCache, login_source, timestamp
from keepalive_backoff import WorkspaceKeepalive
from shared_welfare_auth import bind_shared_authorization, WelfareError


PHONE = '19900000000'
FIRST = '2025-01-01T00:00:01Z'
SECOND = '2025-01-01T00:00:02Z'
THIRD = '2025-01-01T00:00:03Z'
SMS = '/internal/accounts/import-session'
HAR = '/internal/accounts/import-har'
REJECT = '/internal/accounts/reject-session'


def session(when=FIRST, fingerprint='a' * 64, kind='sms', cookie='JSESSIONID=sms-fixture'):
    context = dict(xk='fixture-xk', validityTerm='75')
    if kind == 'sms':
        context.update(device_id='sms-device', refreshToken='fixture-refresh')
    return dict(kind=kind, workspaceOwner='owner', expectedPhone=PHONE, fingerprint=fingerprint,
                sourceUpdatedAt=when, appVerifiedAt=when,
                session=dict(phone=PHONE, cookie=cookie, app_context=context, profile={}))


def capture():
    return {'log': {'entries': [
        {'request': {'url': APP_HOST + '/biz-orange/DN/init/startInit'}},
        {'request': {'url': APP_HOST + '/biz-orange/LN/uamonekeylogin/autoLogin'}}]}}


def fake_client():
    return SimpleNamespace(headers={}, cookies=SimpleNamespace(jar=[]))


class LoginStateTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.storage = WorkspaceStorage(Path(temp.name) / 'accounts.sqlite')
        self.pool = SharedAccountPool(self.storage)
        self.flow = Mock(cookie='JSESSIONID=direct-login', xk='fixture-xk', device_id='direct-sms',
                         refresh_token='', validity_term='', user_info={})
        self.flow.send_sms.return_value = {'ok': True}
        self.flow.with_updated_profile.return_value = AppProfile.default_android()
        self.keepalive = Mock()
        app = Flask(__name__)
        app.extensions.update(account_pool=self.pool, keepalive=self.keepalive)
        app.register_blueprint(create_accounts_blueprint(self.pool, self.keepalive,
                                                         sms_gateway_factory=lambda: self.flow))
        register_capture_sync(app)
        self.client = app.test_client()
        self.publish = self.enterContext(patch('har_sync._sync_workspace', return_value=None))
        parsed = ParsedHarAccount(PHONE, 'JSESSIONID=har-fixture', 'har-xk', 'har-device', 'secret',
                                  '123', {}, AppProfile.default_android(), [])
        for module in ('core.pool', 'har_sync'):
            self.enterContext(patch(module + '.parse_har_captures', return_value=parsed))

    def post(self, path, body):
        return self.client.post(path, json=body, headers={'X-Module-Owner': 'owner'})

    def har(self):
        return self.post(HAR, dict(expectedPhone=PHONE, workspaceOwner='owner', fingerprint='b' * 64,
                                   sourceUpdatedAt=FIRST, capture=capture()))

    def reject(self, **overrides):
        body = dict(expectedPhone=PHONE, workspaceOwner='owner', fingerprint='a' * 64, rejectedAt=SECOND)
        return self.post(REJECT, {**body, **overrides})

    def test_rejection_preserves_history_isolates_activity_cache_and_allows_reverification(self):
        self.post(SMS, session())
        old = self.pool.snapshot_by_phone(PHONE)
        cache = LoginCredentialCache(self.storage)
        cache.pool = self.pool
        for scope in ('activity', 'wechat-checkin:official'):
            cache.install(scope, old, fake_client(), 'original')
        result = self.reject()
        self.assertEqual(result.json, dict(ok=True, phoneMasked='199****0000', applied=True))
        account = SharedAccountPool(self.storage).get_by_id(old.id)
        self.assertFalse(account.public_dict()['logged_in'])
        self.assertEqual(account.status, 'login_required')
        self.assertEqual(account.cookie, old.cookie)
        self.assertEqual(account.keepalive.last_ok_at, timestamp(FIRST))
        self.assertEqual(self.storage.list_events(old.id)[0]['code'], 'APP_LOGIN_REJECTED')
        self.assertFalse(self.reject().json['applied'])
        self.assertIsNone(self.pool.rotate_credentials(PHONE, expected_revision=old.credential_revision,
                                                       cookie='JSESSIONID=late'))
        self.assertIsNone(cache.load('activity', old))
        self.assertIsNotNone(cache.load('wechat-checkin:official', old))
        with self.assertRaises(GatewayError):
            cache.install('activity', self.pool.snapshot(old.id), fake_client(), 'rejected')
        current = self.pool.snapshot(old.id).to_legacy_dict()
        bind_shared_authorization(None, self.pool, old.id, current)
        with patch('shared_welfare_auth.shared_authorization') as authorize, self.assertRaises(WelfareError):
            current['_shared_lingxi_auth']()
        authorize.assert_not_called()
        # 旧成功回执不能覆盖拒绝，真正更新后则可再次换票。
        self.assertTrue(self.post(SMS, dict(session(), appVerifiedAt=SECOND)).json['reused'])
        self.assertEqual(self.pool.snapshot(old.id).status, 'login_required')
        self.assertFalse(self.post(SMS, dict(session(), appVerifiedAt=THIRD)).json['reused'])
        new = self.pool.snapshot(old.id)
        self.assertEqual(new.status, 'active')
        self.assertIsNone(cache.load('activity', new))
        self.assertEqual(cache.connect('activity', new, fake_client(), lambda: 'fresh'), 'fresh')
        self.assertFalse(self.reject().json['applied'])

    def test_wrong_source_newer_login_or_keepalive_ignores_rejection(self):
        self.har()
        account = self.pool.get_by_phone(PHONE)
        before = account.to_secret_dict()
        with patch.object(self.storage, 'save_account') as save:
            for fields in ({'workspaceOwner': 'other'}, {'expectedPhone': '18800000000'},
                           {'fingerprint': 'c' * 64}, {'rejectedAt': FIRST}):
                with self.subTest(fields=fields):
                    self.assertFalse(self.reject(**{'fingerprint': 'b' * 64, **fields}).json['applied'])
            save.assert_not_called()
        self.assertEqual(account.to_secret_dict(), before)
        self.assertTrue(self.reject(fingerprint='b' * 64).json['applied'])
        self.assertEqual(self.post(SMS, session(THIRD)).status_code, 200)
        self.assertNotIn('shared_rejected_at', account.meta)
        self.assertFalse(self.reject(fingerprint='b' * 64).json['applied'])
        self.assertFalse(self.reject().json['applied'])
        self.assertEqual(account.status, 'active')
        self.pool.rotate_credentials(PHONE, expected_revision=account.credential_revision, cookie='JSESSIONID=newer')
        self.assertFalse(self.reject(rejectedAt='2025-01-01T00:00:04Z').json['applied'])
        self.assertEqual(account.status, 'active')

    def test_rejection_requires_local_gateway_and_valid_input_and_durable_write(self):
        from werkzeug.test import Client
        self.post(SMS, session())
        account = self.pool.get_by_phone(PHONE)
        client = Client(server.gateway(self.client.application, 'fixture-key'))
        headers = {'X-Module-Key': 'fixture-key'}
        for remote, auth in [('127.0.0.1', {}), ('192.0.2.1', headers),
                             ('127.0.0.1', {**headers, 'Origin': 'https://untrusted.invalid'})]:
            response = client.post(REJECT, headers=auth, json={}, environ_overrides={'REMOTE_ADDR': remote})
            self.assertEqual(response.status_code, 403)
        for values, status in [({'workspaceOwner': None}, 400), ({'expectedPhone': '199****0000'}, 400),
                               ({'fingerprint': ''}, 422), ({'rejectedAt': None}, 422),
                               ({'rejectedAt': '2025-01-01T00:00:02'}, 422), ({'rejectedAt': '2099-01-01T00:00:02Z'}, 422)]:
            self.assertEqual(self.reject(**values).status_code, status)
        with patch.object(self.storage, 'save_account', side_effect=StorageError('fixture')):
            self.assertEqual(self.reject().status_code, 503)
        self.assertEqual(account.status, 'active')
        self.assertTrue(self.reject().json['applied'])

    def test_queued_rejection_rechecks_keepalive_after_waiting_for_phone_lock(self):
        self.post(SMS, session())
        waiting = Event()
        lock = self.pool.phone_lock(PHONE)

        def observed_lock(phone):
            self.assertEqual(phone, PHONE)
            waiting.set()
            return lock

        with ThreadPoolExecutor(1) as worker, patch.object(self.pool, 'phone_lock', observed_lock):
            with lock:
                future = worker.submit(self.pool.reject_shared_login, PHONE, 'owner', 'a' * 64, timestamp(SECOND))
                self.assertTrue(waiting.wait(1))
                self.assertTrue(self.pool.lock.acquire(timeout=1), '等待单号锁时不应占有全局锁')
                self.pool.lock.release()
                self.pool.rotate_credentials(PHONE, expected_revision=1, cookie='JSESSIONID=maintained')
            self.assertFalse(future.result(timeout=1))
        self.assertEqual(self.pool.snapshot_by_phone(PHONE).status, 'active')

    def test_unversioned_legacy_login_can_fill_gap_but_not_overwrite_current(self):
        old = dict(session(), legacySession=True)
        self.assertEqual(self.post(SMS, old).status_code, 200)
        self.assertTrue(self.post(SMS, old).json["reused"])
        newer = session(SECOND, fingerprint="c" * 64, cookie="JSESSIONID=newer")
        self.assertEqual(self.post(SMS, newer).status_code, 200)
        self.assertEqual(self.post(SMS, dict(old, sourceUpdatedAt=THIRD)).status_code, 409)
        stale_har = dict(expectedPhone=PHONE, workspaceOwner="owner", fingerprint="b" * 64,
                         sourceUpdatedAt=THIRD, legacySession=True, capture=capture())
        self.assertEqual(self.post(HAR, stale_har).status_code, 409)
        self.assertEqual(self.pool.get_by_phone(PHONE).cookie, "JSESSIONID=newer")

    def test_sms_replaces_har_identity_and_clears_old_expiry(self):
        self.assertEqual(self.har().status_code, 200)
        account = self.pool.get_by_phone(PHONE)
        account.meta['lingxi_ready'] = True
        body = session(SECOND)
        body['session']['app_context'].pop('refreshToken')
        body['session']['app_context'].pop('validityTerm')
        result = self.post(SMS, body)
        self.assertEqual(result.status_code, 200)
        self.assertNotIn(PHONE, result.text)
        self.assertNotIn('JSESSIONID', result.text)
        self.assertTrue(self.post(SMS, body).json['reused'])
        self.assertEqual(self.keepalive.poke.call_count, 2)
        self.assertEqual(self.har().status_code, 409)
        fresh = SharedAccountPool(self.storage).get_by_id(account.id)
        self.assertEqual((fresh.cookie, fresh.device_id), ('JSESSIONID=sms-fixture', 'sms-device'))
        self.assertEqual((fresh.validity_term, fresh.refresh_token), ('', ''))
        self.assertEqual(fresh.keepalive.last_ok_at, timestamp(SECOND))
        self.assertFalse(fresh.meta['lingxi_ready'])
        self.assertEqual(fresh.meta['shared_capture_sha256'], 'a' * 64)
        self.publish.assert_not_called()

    def test_version_owner_phone_and_kind_validation(self):
        self.assertEqual(self.post(SMS, session()).status_code, 200)
        for values, error in [
            ({'workspaceOwner': 'other'}, 409), ({'workspaceOwner': None}, 400),
            ({'expectedPhone': '19900000001'}, 422), ({'kind': 'mobile_cache'}, 409),
            ({'sourceUpdatedAt': FIRST, 'fingerprint': 'b' * 64}, 409),
            ({'sourceUpdatedAt': '2099-01-01T00:00:00Z'}, 422),
            ({'appVerifiedAt': '2099-01-01T00:00:00Z'}, 422),
            ({'sourceUpdatedAt': 'yesterday'}, 422)]:
            with self.subTest(error=error):
                self.assertEqual(self.post(SMS, {**session(SECOND), **values}).status_code, error)
        self.assertEqual(self.pool.get_by_phone(PHONE).credential_revision, 1)

    def test_verified_rotation_preserves_har_device_and_newer_keepalive(self):
        body = session(FIRST, 'b' * 64, 'mobile_cache', 'JSESSIONID=verified')
        body['appVerifiedAt'] = SECOND
        self.assertEqual(self.post(SMS, body).status_code, 409)
        self.assertEqual(self.har().status_code, 200)
        self.assertFalse(self.post(SMS, body).json['reused'])
        account = self.pool.get_by_phone(PHONE)
        self.assertEqual((account.device_id, account.cookie), ('har-device', 'JSESSIONID=verified'))
        self.assertEqual((account.validity_term, account.refresh_token), ('75', 'secret'))
        self.pool.rotate_credentials(PHONE, expected_revision=account.credential_revision, cookie='JSESSIONID=newer')
        self.assertTrue(self.post(SMS, body).json['reused'])
        self.assertEqual(account.cookie, 'JSESSIONID=newer')

    def test_cache_isolation_across_login_and_restart_except_independent_channels(self):
        self.har()
        old = self.pool.snapshot_by_phone(PHONE)
        cache = LoginCredentialCache(self.storage)
        cache.pool = self.pool
        for scope in ('activity', 'wechat-checkin:official'):
            cache.install(scope, old, fake_client(), 'original')
        self.pool.rotate_credentials(PHONE, expected_revision=old.credential_revision, cookie='JSESSIONID=keepalive')
        self.assertIsNotNone(cache.load('activity', self.pool.snapshot(old.id)))
        self.post(SMS, session(SECOND))
        cache = LoginCredentialCache(self.storage)
        cache.pool = SharedAccountPool(self.storage)
        new = cache.pool.snapshot(old.id)
        self.assertIsNone(cache.load('activity', new))
        self.assertIsNotNone(cache.load('wechat-checkin:official', new))
        with self.assertRaises(GatewayError):
            cache.install('activity', old.to_legacy_dict(), fake_client(), 'late')
        self.assertEqual(cache.connect('activity', new, fake_client(), lambda: 'fresh'), 'fresh')

    def test_late_activity_exchange_cannot_poison_new_login(self):
        self.har()
        old = self.pool.snapshot_by_phone(PHONE)
        cache = LoginCredentialCache(self.storage)
        cache.pool = self.pool

        def rotate():
            self.post(SMS, session(SECOND))
            return 'stale'

        with self.assertRaises(GatewayError):
            cache.connect('activity', old, fake_client(), rotate)
        self.assertIsNone(cache.peek('activity', self.pool.snapshot(old.id)))
        current = self.pool.snapshot(old.id).to_legacy_dict()
        bind_shared_authorization(None, self.pool, old.id, current)
        with patch('shared_welfare_auth.shared_authorization', side_effect=lambda *_: self.post(SMS, session(THIRD, 'c' * 64))):
            with self.assertRaises(WelfareError):
                current['_shared_lingxi_auth']()

    def login(self):
        self.assertEqual(self.post('/api/accounts/sms/send', {'phone': PHONE}).status_code, 200)
        return self.post('/api/accounts/sms/login', {'phone': PHONE, 'code': 'fixture'})

    def test_direct_sms_partial_success_not_replayed(self):
        self.publish.side_effect = TimeoutError()
        result = self.login()
        self.assertEqual(result.status_code, 201)
        self.assertEqual(result.json['workspaceSync'], {'ok': False, 'verified': False})
        self.assertIn('同步尚未确认', result.json['message'])
        self.flow.login_with_sms.assert_called_once()
        self.publish.assert_called_once()
        self.assertIsNone(self.pool.get_by_phone(PHONE).meta['shared_capture_sha256'])

    def test_direct_sms_receipt_and_late_acknowledgement(self):
        self.publish.return_value = {'verification': {'ok': True}, 'activitySync': {'ok': False}}
        result = self.login()
        self.assertTrue(result.json['workspaceSync']['verified'])
        self.assertIn('活动账号映射更新尚未确认', result.json['message'])
        body = self.publish.call_args.args[0]
        account = self.pool.get_by_phone(PHONE)
        self.assertEqual(account.meta['shared_capture_sha256'], body['fingerprint'])
        self.assertNotIn(body['fingerprint'], result.text)

        def replace(_):
            with login_source('owner', 'b' * 64, self.pool.now() + 1, 'sms'):
                self.pool.upsert_account(phone=PHONE, cookie='JSESSIONID=next')
            return {'verification': {'ok': True}}

        self.publish.side_effect = replace
        self.assertFalse(self.login().json['workspaceSync']['ok'])
        self.assertEqual(account.meta['shared_capture_sha256'], 'b' * 64)

    def test_direct_har_minimal_pair_and_verified_cookie(self):
        def verify(body):
            self.assertEqual(body['capture']['log']['entries'], capture()['log']['entries'])
            verified = session(body['sourceUpdatedAt'], 'e' * 64, 'mobile_cache', 'JSESSIONID=verified')
            return dict(fingerprint='e' * 64, verification={'ok': False}, verifiedSession=verified)

        self.publish.side_effect = verify
        raw = capture()
        raw['log']['entries'].append({'request': {'url': 'https://irrelevant.invalid/'}})
        response = self.post('/api/accounts/import-har', {'captures': [json.dumps(raw)]})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json['workspaceSync'], {'ok': True, 'verified': False})
        self.assertIn('灵犀授权尚未确认', response.json['message'])
        self.assertNotIn('verifiedSession', response.text)
        self.assertNotIn('JSESSIONID', response.text)
        self.assertEqual(self.pool.get_by_phone(PHONE).cookie, 'JSESSIONID=verified')

    def test_storage_write_racing_login_cannot_revive_old_session(self):
        self.har()
        old = self.pool.snapshot_by_phone(PHONE)
        # 取未来时间模拟初始化完成后、写库前跨过另一次登录的时间，不能只用 created_at 判断。
        cache = LoginCredentialCache(self.storage, now=lambda: self.pool.now() + 10)
        cache.pool = self.pool
        save = self.storage.save_credentials

        def replace_login(*args):
            self.post(SMS, session(SECOND))
            save(*args)

        with patch.object(self.storage, 'save_credentials', side_effect=replace_login):
            with self.assertRaises(GatewayError):
                cache.connect('activity', old, fake_client(), lambda: 'obsolete')
        fresh = self.pool.snapshot(old.id)
        self.assertIsNone(cache.load('activity', fresh))
        resumed = LoginCredentialCache(self.storage)
        resumed.pool = SharedAccountPool(self.storage)
        self.assertIsNone(resumed.load('activity', fresh))
        self.assertEqual(resumed.connect('activity', fresh, fake_client(), lambda: 'new'), 'new')

    def test_har_keepalive_waits_for_workspace_then_resumes(self):
        clock = [timestamp(FIRST)]
        self.pool.now = lambda: clock[0]
        self.pool.gateway_factory = Mock(side_effect=GatewayError('fixture'))
        loop = WorkspaceKeepalive(self.pool, now=self.pool.now)
        self.har()
        account = self.pool.get_by_phone(PHONE)
        loop.poke(account.id)
        self.assertEqual(loop.tick(), {account.id: 'deferred_busy'})
        for delta in (30, 60, 89):
            clock[0] = timestamp(FIRST) + delta
            loop.tick()
        self.pool.gateway_factory.assert_not_called()
        clock[0] = timestamp(FIRST) + 91
        loop.tick()
        self.pool.gateway_factory.assert_called_once()
        self.assertFalse(self.post(SMS, {**session(FIRST, 'b' * 64, 'mobile_cache'),
                                         'appVerifiedAt': SECOND}).json['reused'])
        self.pool.gateway_factory.reset_mock()
        loop.poke(account.id)
        loop.tick()
        self.pool.gateway_factory.assert_not_called()

    def test_same_har_later_import_rejects_older_sms(self):
        self.har()
        receipt = self.post(HAR, dict(expectedPhone=PHONE, workspaceOwner='owner', fingerprint='b' * 64,
                                      sourceUpdatedAt=THIRD, capture=capture()))
        self.assertTrue(receipt.json['reused'])
        self.assertEqual(self.post(SMS, session(SECOND)).status_code, 409)

    def test_embedded_activity_caches_keep_device_binding_but_replace_app_identity(self):
        with TemporaryDirectory() as tmp:
            app = server.create_app(data_dir=tmp, recharge_data_dir=tmp + '/recharge')
            pool = app.extensions['account_pool']
            host = app.extensions['plugin_host']
            native = host.platforms['native-group']['controller']
            seven_day = host.platforms['seven-day']['controller']
            caches = [app.extensions['credential_cache'], native.cache, seven_day.cache]
            self.assertIs(native.cache, native.devices.cache)
            with patch.object(pool, '_on_credential_rotated', []):
                account = pool.upsert_account(phone=PHONE, cookie='JSESSIONID=fixture-only')
                first = pool.snapshot(account.id).to_legacy_dict()
                for cache in caches:
                    self.assertIs(cache.pool, pool)
                    self.assertEqual(cache.account(first), account.id)
                    cache.install('test-session', first, fake_client(), 'old')
                native.devices.cache.install('native-group-device:fixture', first, fake_client(), 'device')
                pool.upsert_account(phone=PHONE, cookie='JSESSIONID=next')
                current = pool.snapshot(account.id)
                for cache in caches:
                    self.assertIsNone(cache.load('test-session', current))
                self.assertEqual(native.cache.load('native-group-device:fixture', current)['data'], 'device')

    def test_duplicate_direct_har_keeps_rotated_cookie_and_cannot_replace_sms(self):
        body = {'captures': [json.dumps(capture())]}
        self.har()
        account = self.pool.get_by_phone(PHONE)
        self.pool.rotate_credentials(PHONE, expected_revision=account.credential_revision, cookie='JSESSIONID=newer')
        old_revision = account.credential_revision
        verified = session(FIRST, 'b' * 64, 'mobile_cache', 'JSESSIONID=prior')
        self.publish.return_value = dict(fingerprint='b' * 64, verification={'ok': True}, verifiedSession=verified)
        result = self.post('/api/accounts/import-har', body)
        self.assertTrue(result.json['workspaceSync']['verified'])
        self.assertEqual(account.credential_revision, old_revision)
        self.assertEqual(account.cookie, 'JSESSIONID=newer')
        self.assertEqual(self.post(SMS, session(SECOND)).status_code, 200)
        self.assertEqual(self.post('/api/logins/import-ios', body).status_code, 409)
        self.assertEqual(account.cookie, 'JSESSIONID=sms-fixture')
        self.publish.assert_called_once()
