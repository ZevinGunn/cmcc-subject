from threading import RLock, Event, Thread, current_thread
from unittest import TestCase
from unittest.mock import Mock, patch
from types import SimpleNamespace
from flask import Flask
from server import gateway
from har_sync import register_capture_sync


class CaptureSyncTests(TestCase):
    def test_identity_idempotency_and_local_gateway(self):
        app = Flask(__name__)
        account = SimpleNamespace(phone='19900000000', phone_masked='199****0000',
                                  id='fixture', meta={}, cookie='JSESSIONID=original-fixture')
        pool = SimpleNamespace(lock=RLock(), load_error=False,
                               phone_lock=lambda phone: RLock(),
                               get_by_phone=Mock(return_value=account),
                               import_har=Mock(return_value=(account, None)),
                               update_meta=lambda identity, fields: account.meta.update(fields))
        keepalive = Mock()
        app.extensions.update(account_pool=pool, keepalive=keepalive)
        register_capture_sync(app)
        from werkzeug.test import Client
        client = Client(gateway(app, 'fixture-key'))
        body = {'expectedPhone': account.phone, 'fingerprint': 'a' * 64, 'capture': {'log': {'entries': [{'request': {}}, {'request': {}}]}}}
        path = '/internal/accounts/import-har'
        headers = {'X-Module-Key': 'fixture-key'}
        with patch('har_sync.parse_har_captures', return_value=SimpleNamespace(phone=account.phone)):
            self.assertEqual(client.post(path, json=body).status_code, 403)
            self.assertEqual(client.post(path, json=body, headers={**headers, 'Origin': 'https://untrusted.invalid'}).status_code, 403)
            response = client.post(path, json=body, headers=headers, environ_overrides={'REMOTE_ADDR': '127.0.0.1'})
            self.assertEqual(response.status_code, 200)
            self.assertFalse(response.json['reused'])
            self.assertNotIn(account.phone, response.text)
            account.cookie = 'JSESSIONID=rotated-fixture'
            self.assertTrue(client.post(path, json=body, headers=headers, environ_overrides={'REMOTE_ADDR': '127.0.0.1'}).json['reused'])
            self.assertEqual(account.cookie, 'JSESSIONID=rotated-fixture')
            self.assertEqual(pool.import_har.call_count, 1)
            self.assertEqual(keepalive.poke.call_count, 1)
            self.assertEqual(client.post(path, json={**body, 'expectedPhone': '18800000000'}, headers=headers, environ_overrides={'REMOTE_ADDR': '127.0.0.1'}).status_code, 422)
            self.assertEqual(pool.import_har.call_count, 1)
            result = client.post(path, json={**body, 'workspaceOwner': 'owner'},
                headers=headers, environ_overrides={'REMOTE_ADDR': '127.0.0.1'})
            self.assertTrue(result.json['reused'])
            self.assertEqual(account.meta['shared_workspace_owner'], 'owner')
            self.assertEqual(account.cookie, 'JSESSIONID=rotated-fixture')
            self.assertEqual(pool.import_har.call_count, 1)

    def test_import_does_not_hold_pool_lock_while_waiting_for_keepalive_phone_lock(self):
        app = Flask(__name__)
        account = SimpleNamespace(phone='19900000000', phone_masked='199****0000', id='fixture', meta={})
        global_lock, number_lock = RLock(), RLock()
        held, attempted = Event(), Event()
        results = []

        class ObservedPhoneLock:
            def __enter__(self):
                if current_thread().name == 'capture-import':
                    attempted.set()
                number_lock.acquire()
                return self

            def __exit__(self, *_):
                number_lock.release()

        observed = ObservedPhoneLock()

        def import_har(_texts):
            with observed, global_lock:
                return account, None

        pool = SimpleNamespace(lock=global_lock, phone_lock=lambda phone: observed, load_error=False,
                               get_by_phone=lambda phone: account, import_har=import_har,
                               update_meta=lambda identity, values: account.meta.update(values))
        app.extensions.update(account_pool=pool, keepalive=Mock())
        register_capture_sync(app)

        def maintenance():
            with number_lock:
                held.set()
                if not attempted.wait(2):
                    return
                with global_lock:
                    results.append('maintenance-complete')

        def importing():
            with app.test_client() as client, patch('har_sync.parse_har_captures', return_value=SimpleNamespace(phone=account.phone)):
                response = client.post('/internal/accounts/import-har', json={
                    'expectedPhone': account.phone, 'fingerprint': 'b'*64,
                    'capture': {'log': {'entries': [{}, {}]}}}, environ_overrides={'REMOTE_ADDR': '127.0.0.1'})
                results.append(response.status_code)

        keeper = Thread(target=maintenance, daemon=True, name='keepalive-fixture')
        writer = Thread(target=importing, daemon=True, name='capture-import')
        keeper.start()
        self.assertTrue(held.wait(1))
        writer.start()
        writer.join(2)
        self.assertFalse(writer.is_alive(), '缓存同步与保活形成账号池锁/号码锁互相等待')
        keeper.join(1)
        self.assertIn('maintenance-complete', results)
        self.assertIn(200, results)
