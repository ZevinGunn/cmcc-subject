from unittest import TestCase
from unittest.mock import patch

from engine import Engine
from main import create_app
from test_workspace import MemoryStore
from test_mobile_capture import fixture, PHONE, COOKIE
from http_transport import RequestException


class SharedWelfareAuthTests(TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.engine = Engine(self.store, 'fixture-key')
        context = fixture()
        context['captureSha256'] = 'a' * 64
        self.account = self.engine.import_mobile_capture('owner', {
            'phone': PHONE, 'cookie': COOKIE, 'profile': {}, 'mobile_context': context,
        })
        self.client = create_app({'serviceKey': 'fixture-key'}, self.store, self.engine).test_client()
        self.headers = {'X-Workspace-Service': 'fixture-key', 'X-Workspace-Owner': 'owner'}
        self.body = {'phone': PHONE, 'fingerprint': 'a' * 64}

    def call(self, **kwargs):
        return self.client.post('/internal/welfare-authorization',
            json=kwargs.pop('body', self.body), headers=kwargs.pop('headers', self.headers), **kwargs)

    def test_only_matching_source_and_owner_can_obtain_verified_authorization(self):
        with patch.object(self.engine, 'ensure_token', return_value={'authCode': 'fixture-auth'}) as verify:
            response = self.call()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json['data'], {'authCode': 'fixture-auth'})
        self.assertEqual(response.headers['Cache-Control'], 'no-store')
        verify.assert_called_once_with('owner', self.account['id'])
        self.assertNotIn(COOKIE, response.text)

    def test_missing_key_wrong_owner_remote_origin_and_fingerprint_never_exchange(self):
        with patch.object(self.engine, 'ensure_token') as verify:
            self.assertEqual(self.call(headers={}).status_code, 401)
            self.assertEqual(self.call(headers={**self.headers, 'Origin': 'https://other.invalid'}).status_code, 403)
            self.assertEqual(self.call(environ_overrides={'REMOTE_ADDR': '192.0.2.1'}).status_code, 403)
            self.assertEqual(self.call(headers={**self.headers, 'X-Workspace-Owner': ''}).status_code, 401)
            self.assertEqual(self.call(headers={**self.headers, 'X-Workspace-Owner': 'other'}).status_code, 409)
            self.assertEqual(self.call(body={**self.body, 'fingerprint': 'b' * 64}).status_code, 409)
            verify.assert_not_called()

    def test_source_changed_while_waiting_for_lock_is_rechecked(self):
        account = self.engine.account('owner', self.account['id'])
        account['mobile_context']['captureSha256'] = 'b' * 64
        with patch.object(self.engine, 'account', return_value=account), patch.object(self.engine, 'ensure_token') as verify:
            self.assertEqual(self.call().status_code, 409)
            verify.assert_not_called()

    def test_network_error_does_not_replay_or_return_secrets(self):
        with patch.object(self.engine, 'ensure_token', side_effect=RequestException('private-secret', code=28)) as verify:
            response = self.call()
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json['errorCode'], 'UPSTREAM_NETWORK')
        self.assertNotIn('private-secret', response.text)
        verify.assert_called_once()
