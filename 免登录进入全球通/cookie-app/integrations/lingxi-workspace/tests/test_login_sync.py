"""仅使用内存账号、模拟网关及测试 HAR。"""
from datetime import datetime, timezone, timedelta
import json
import unittest
from unittest.mock import Mock, patch

import test_mobile_capture as fixtures
from test_mobile_capture import PHONE, COOKIE
from test_workspace import MemoryStore
from capture_sync import sync_activities, sync_verified
from engine import Engine
from http_transport import RequestException
from main import create_app
from store import now_iso


class LoginSyncTests(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.engine = Engine(self.store, 'synthetic')
        self.client = create_app({'serviceKey': 'synthetic'}, self.store, self.engine).test_client()
        self.headers = {'X-Workspace-Owner': 'owner', 'X-Workspace-Service': 'synthetic'}
        self.context = dict(device_id='fixture-device', xk='fixture-xk', validityTerm='fixture-expiry',
                            refreshToken='private-refresh', refreshed_at=0)
        self.exchange = self.enterContext(patch('engine.exchange_cookie', return_value='private-ticket'))
        self.enterContext(patch('engine.verify_token'))
        self.sync = self.enterContext(patch('capture_sync._post', return_value={'ok': True}))
        self.renew = self.enterContext(patch('engine.restore_mobile_session',
            side_effect=lambda ctx, phone: dict(cookie='JSESSIONID=rotated', mobile_context=ctx, profile={'validityTerm':'new'})))

    def post(self, path, body, status=200, headers=None):
        response = self.client.post(path, json=body, headers=self.headers if headers is None else headers)
        self.assertEqual(response.status_code, status, response.status_code)
        if not path.startswith('/internal/') or status != 200:
            for name in (PHONE, 'JSESSIONID=', 'private-refresh', 'private-ticket', 'fixture-xk', 'fixture-device', 'sessionFingerprint'):
                self.assertNotIn(name, response.get_data(as_text=True))
        return response.json.get('data')

    def sms(self):
        session = Mock(user_info={})
        session.login.return_value = COOKIE
        session.export_context.return_value = self.context
        key = self.engine.account_id('owner', PHONE)
        self.engine.pending[key] = {'attemptId': 'mock', 'session': session}
        result = self.post('/v1/auth/login', dict(phone=PHONE, code='123456', attemptId='mock', syncModules=True))
        session.login.assert_called_once()
        return result

    def har(self):
        raw = json.loads(fixtures.MobileCaptureTests.capture(self).read_text())
        return dict(capture=raw, selectionId=self.engine.account_id('owner', PHONE + ':mobile-capture'),
                    syncModules=True, verifyMobileSession=True)

    def test_sms_uses_one_login_and_current_generation_for_welfare(self):
        result = self.sms()
        self.assertTrue(result['moduleSync']['ok'] and result['verification']['ok'])
        _, route, payload = self.sync.call_args.args
        self.assertEqual(route, 'import-session')
        self.assertEqual(payload['session']['app_context'], self.context)
        self.assertNotIn('private-ticket', json.dumps(payload))
        self.assertEqual(payload['appVerifiedAt'], result['account']['appVerifiedAt'])
        source = self.client.get('/v1/lingxi/campaign/accounts', headers=self.headers).json['data']['numbers'][0]['sources'][0]
        self.assertTrue(source['eligible'] and source['appCheckUntil'] and source['lingxiCheckUntil'])
        proof = dict(phone=PHONE, fingerprint=payload['fingerprint'])
        self.assertEqual(self.post('/internal/welfare-authorization', proof)['authCode'], 'private-ticket')
        self.sms()
        self.post('/internal/welfare-authorization', proof, 409)
        self.sync.reset_mock()
        self.assertFalse(sync_verified(None, self.engine, 'owner', result)['ok'])
        self.sync.assert_not_called()

    def test_explicit_legacy_sms_check_uses_stable_identity_without_new_login(self):
        result = self.sms()
        aid = result['account']['id']
        old = self.store.rows['account', aid, 'owner']
        for name in ('sourceUpdatedAt', 'sessionFingerprint', 'createdAt'):
            old.pop(name, None)
        self.sync.reset_mock()
        revision = old['revision']
        for _ in range(2):
            updated = self.post('/v1/accounts/' + aid + '/refresh',
                                dict(syncModules=True, verifyMobileSession=True, revision=revision))
            self.assertTrue(updated['moduleSync']['ok'])
            revision = updated['account']['revision']
        first, second = (call.args[2] for call in self.sync.call_args_list)
        self.assertTrue(first['legacySession'])
        self.assertEqual(first['sourceUpdatedAt'], old['appVerifiedAt'])
        self.assertEqual(first['fingerprint'], second['fingerprint'])
        self.assertEqual(self.post('/internal/welfare-authorization',
                                   dict(phone=PHONE, fingerprint=first['fingerprint']))['authCode'], 'private-ticket')

    def test_failed_ticket_and_sync_do_not_turn_into_login_failures(self):
        self.exchange.side_effect = RequestException('sensitive')
        result = self.sms()
        self.assertTrue(result['moduleSync']['ok'])
        self.assertFalse(result['verification']['ok'])
        self.assertEqual(result['account']['state'], 'app_ready')
        source = self.client.get('/v1/lingxi/campaign/accounts', headers=self.headers).json['data']['numbers'][0]['sources'][0]
        self.assertTrue(source['canVerify'] and source['appCheckUntil'])
        self.assertFalse(source['eligible'] or source['lingxiCheckUntil'])
        self.exchange.side_effect = None
        self.sync.return_value = {'ok': False}
        refreshed = self.post('/v1/accounts/' + source['id'] + '/refresh',
                              dict(syncModules=True, verifyMobileSession=True, revision=source['revision']))
        self.assertTrue(refreshed['verification']['ok'])
        self.assertFalse(refreshed['moduleSync']['ok'])
        self.assertEqual(self.exchange.call_count, 2)

    def test_har_only_forwards_matched_pair_then_verified_rotation(self):
        result = self.post('/v1/accounts/import-har', self.har())
        self.assertTrue(result['moduleSync']['ok'] and result['verification']['ok'])
        self.assertEqual([c.args[1] for c in self.sync.call_args_list], ['import-har', 'import-session'])
        initial, verified = [c.args[2] for c in self.sync.call_args_list]
        self.assertEqual(len(initial['capture']['log']['entries']), 2)
        for field in ['workspaceOwner', 'expectedPhone', 'sourceUpdatedAt', 'fingerprint']:
            self.assertEqual(initial[field], verified[field])
        self.assertEqual(verified['session']['cookie'], 'JSESSIONID=rotated')
        self.assertEqual(verified['session']['app_context']['validityTerm'], 'new')
        self.assertNotIn('private-ticket', json.dumps(verified))

    def test_old_har_after_sms_cannot_publish_or_exchange_old_session(self):
        body = self.har()
        self.post('/v1/accounts/import-har', body)
        old = self.sync.call_args.args[2]['fingerprint']
        self.sms()
        self.exchange.reset_mock()
        self.sync.reset_mock()
        self.post('/v1/accounts/import-har', body, 409)
        self.post('/internal/welfare-authorization', dict(phone=PHONE, fingerprint=old), 409)
        self.exchange.assert_not_called()
        self.sync.assert_not_called()

    def test_internal_login_cannot_replay_sms_or_cross_accounts(self):
        route = '/internal/accounts/module-login'
        data = dict(expectedPhone=PHONE, workspaceOwner='owner', sourceUpdatedAt=now_iso(), fingerprint='a' * 64,
                    session=dict(phone=PHONE, cookie=COOKIE, app_context=self.context, profile={}))
        self.post(route, data, 401, {})
        self.post(route, data, 403, {**self.headers, 'Origin': 'https://example.org'})
        self.post(route, dict(data, workspaceOwner='other'), 400)
        self.post(route, dict(data, expectedPhone='19900000001'), 422)
        future = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
        self.post(route, dict(data, sourceUpdatedAt=future), 400)
        for _ in range(2):
            response = self.post(route, data)
            self.assertTrue(response['verification']['ok'])
            self.assertNotIn('verifiedSession', response)
        self.post(route, dict(data, fingerprint='b' * 64), 409)
        self.exchange.assert_called_once()
        self.sync.assert_not_called()

    def test_module_har_returns_same_source_only_without_calling_back(self):
        value = dict(expectedPhone=PHONE, workspaceOwner='owner', sourceUpdatedAt=now_iso(), capture=self.har()['capture'])
        result = self.post('/internal/accounts/module-login', value)
        self.assertEqual(result['fingerprint'], result['verifiedSession']['fingerprint'])
        self.assertEqual(result['verifiedSession']['session']['cookie'], 'JSESSIONID=rotated')
        self.sync.assert_not_called()
        self.assertNotIn('private-ticket', json.dumps(result))

    def test_activity_notification_is_loopback_scoped_and_contains_no_credentials(self):
        config = {'port': 9000, 'serviceKey': 'synthetic'}
        with patch('capture_sync.HTTPConnection') as http:
            connection = http.return_value
            response = connection.getresponse.return_value
            response.status, response.read.return_value = 200, b'{"synced":2}'
            self.assertTrue(sync_activities(config, 'owner')['ok'])
            http.assert_called_once_with('127.0.0.1', 9001, timeout=2)
            self.assertEqual(connection.request.call_args.args[:3], ('POST', '/integration/sync', b'{}'))
            self.assertEqual(connection.request.call_args.args[3]['X-Workspace-Owner'], 'owner')
            response.status = 503
            with self.assertLogs(level='WARNING'):
                self.assertFalse(sync_activities(config, 'owner')['ok'])
