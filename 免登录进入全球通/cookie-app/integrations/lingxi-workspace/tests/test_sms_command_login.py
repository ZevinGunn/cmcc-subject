"""SMS login and command eligibility must agree without sending a command."""
import unittest
from datetime import datetime, timedelta
from store import WorkspaceError, now_iso
from unittest.mock import Mock, patch

from test_workspace import MemoryStore
from campaign import Campaigns
from credential_health import CredentialHealth
from engine import Engine
from http_transport import RequestException
from lingxi_client import LingxiError
from main import create_app


class SmsCommandLoginTests(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.engine = Engine(self.store, 'fixture')
        self.owner = 'test-owner'
        self.phone = '19900000101'
        self.aid = self.engine.account_id(self.owner, self.phone)
        self.headers = {'X-Workspace-Service': 'fixture', 'X-Workspace-Owner': self.owner}
        self.client = create_app({'serviceKey': 'fixture'}, self.store, self.engine).test_client()
        self.session = Mock(user_info={})
        self.session.export_context.return_value = {}
        self.session.login.return_value = 'private-cookie'
        self.engine.pending[self.aid] = {'session': self.session, 'attemptId': 'attempt'}
        self.body = {'phone': self.phone, 'attemptId': 'attempt', 'code': '123456'}

    def login(self):
        response = self.client.post('/v1/auth/login', headers=self.headers, json=self.body)
        self.assertEqual(response.status_code, 200)
        for private in ('private-cookie', 'private-token', 'private-error', self.phone):
            self.assertNotIn(private, response.text)
        self.assertNotIn(self.aid, self.engine.pending)
        return response.json['data']

    def eligible(self):
        return Campaigns(self.engine).valid_accounts(self.owner, [self.aid])

    def test_can_select_for_command_right_after_login(self):
        with patch('engine.exchange_cookie', return_value='private-token') as exchange, \
                patch('engine.verify_token') as verify:
            data = self.login()
        exchange.assert_called_once_with('private-cookie')
        verify.assert_called_once_with('private-token')
        self.assertTrue(data['verification']['ok'])
        self.assertEqual(data['account']['state'], 'ready')
        self.assertTrue(data['account']['verifiedAt'])
        self.assertEqual(self.eligible(), [self.aid])
        self.assertEqual(self.store.list('task', self.owner), [])
        self.assertEqual(self.store.list('account', 'other-owner'), [])

    def test_internal_sms_replay_older_events_and_deadlines(self):
        event = now_iso()
        session = {'phone': self.phone, 'cookie': 'session', 'app_context': {}, 'profile': {}}
        with patch('engine.exchange_cookie', return_value='private-token') as exchange, patch('engine.verify_token'):
            first = self.engine.save_sms_session(self.owner, session, 'a' * 64, event)
            replay = self.engine.save_sms_session(self.owner, session, 'a' * 64, event)
            self.assertEqual(first, replay)
            self.assertNotIn('sessionFingerprint', first['account'])
            self.assertNotIn('sourceUpdatedAt', first['account'])
            for timestamp in ('2025-01-01T00:00:00+00:00', event, '2025-01-01T00:00:00', 'invalid'):
                with self.assertRaises(WorkspaceError):
                    self.engine.save_sms_session(self.owner, dict(session, cookie='delayed'), 'b' * 64, timestamp)
            exchange.assert_called_once_with('session')
        self.assertEqual(self.engine.account(self.owner, self.aid)['cookie'], 'session')
        self.store.put('credential_health', 'old', self.owner, {'results': [{
            'accountId': self.aid, 'startedAt': '2020-01-01T00:00:00Z', 'finishedAt': now_iso(),
            'state': 'login_required'}]})
        directory = CredentialHealth(self.engine, Campaigns(self.engine)).directory(self.owner)
        source, = directory['numbers'][0]['sources']
        self.assertEqual((source['health'], source['lingxi']), ('valid', 'valid'))
        self.assertNotIn('sourceUpdatedAt', source)
        for until, proof in (('appCheckUntil', 'appVerifiedAt'), ('lingxiCheckUntil', 'verifiedAt')):
            self.assertEqual(datetime.fromisoformat(source[until]) - datetime.fromisoformat(source[proof]),
                             timedelta(hours=26))

    def test_sms_reverify_uses_saved_session_and_rejects_old_revision(self):
        with patch('engine.exchange_cookie', side_effect=RequestException('offline')):
            account = self.login()['account']
        with patch('engine.AppLoginSession.from_credentials') as resume, \
                patch('engine.exchange_cookie', return_value='verified') as exchange, patch('engine.verify_token'):
            fresh = self.engine.verify_capture(self.owner, self.aid, account['revision'], app_current=True)
            resume.assert_not_called()
            exchange.assert_called_once_with('private-cookie')
            with self.assertRaises(WorkspaceError):
                self.engine.verify_capture(self.owner, self.aid, account['revision'], app_current=False)
            resume.assert_not_called()
            resume.return_value = Mock(cookie='rotated', user_info={})
            resume.return_value.export_context.return_value = {}
            self.engine.verify_capture(self.owner, self.aid, fresh['revision'], app_current=False)
            resume.return_value.refresh.assert_called_once_with()
            resume.return_value.login.assert_not_called()
            exchange.assert_called_with('rotated')
        self.session.login.assert_called_once()
        self.assertEqual(self.eligible(), [self.aid])

    def test_failed_verification_replaces_old_session_and_can_retry_without_sms(self):
        self.store.put('account', self.aid, self.owner, {'phone': self.phone, 'source': 'sms',
            'authCode': 'obsolete', 'cookie': 'old', 'verifiedAt': '2026-12-24T00:00:00Z'}, state='ready')
        with patch('engine.exchange_cookie', return_value='private-token'), \
                patch('engine.verify_token', side_effect=LingxiError('private-error', authentication=True)):
            data = self.login()
        self.assertFalse(data['verification']['ok'])
        self.assertEqual(data['account']['state'], 'app_ready')
        saved = self.engine.account(self.owner, self.aid)
        self.assertEqual(saved['cookie'], 'private-cookie')
        self.assertFalse(saved['authCode'])
        self.assertFalse(saved['verifiedAt'])
        self.assertEqual(self.eligible(), [])
        with patch('engine.exchange_cookie', return_value='new'), patch('engine.verify_token'):
            self.engine.refresh(self.owner, self.aid)
        self.assertEqual(self.eligible(), [self.aid])
        self.session.login.assert_called_once()
        self.session.refresh.assert_not_called()

    def test_previous_auth_failure_does_not_mark_new_sms_session_expired(self):
        self.store.put('task', 'old', self.owner, {
            'accountId': self.aid, 'kind': 'burst',
            'preparationFailure': {'code': 'LINGXI_AUTH', 'at': '2020-01-01T00:00:00Z'},
        }, state='failed')
        with patch('engine.exchange_cookie', side_effect=RequestException('private-error')):
            self.login()
        pool = CredentialHealth(self.engine, Campaigns(self.engine)).directory(self.owner)
        self.assertEqual(pool['numbers'][0]['lingxi'], 'unconfirmed')
        self.assertEqual(self.eligible(), [])

    def test_network_failure_keeps_app_session_and_consumes_code(self):
        with patch('engine.exchange_cookie', side_effect=RequestException('private-error')):
            data = self.login()
        self.assertFalse(data['verification']['ok'])
        self.assertTrue(data['account']['appVerifiedAt'])
        self.assertEqual(self.eligible(), [])
        again = self.client.post('/v1/auth/login', headers=self.headers, json=self.body)
        self.assertEqual(again.json['errorCode'], 'SMS_REQUIRED')
        self.session.login.assert_called_once()
