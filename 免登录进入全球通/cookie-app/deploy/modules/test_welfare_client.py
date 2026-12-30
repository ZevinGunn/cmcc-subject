from threading import Event
from unittest import TestCase, main
from unittest.mock import Mock, patch

from curl_cffi import CurlInfo

from server import WorkspaceScheduler
from core.transport import FeatureSession, feature_scope
from welfare_client import WorkspaceWelfareClient, LingxiWelfareClient, WelfareError, CocError, RequestException


class WelfareClientTests(TestCase):
    def setUp(self):
        self.session = Mock()
        self.session.__enter__ = Mock(return_value=self.session)
        self.session.__exit__ = Mock(return_value=False)
        self.client = WorkspaceWelfareClient({}, session_factory=lambda: self.session)
        self.client._exchange_coc_phone_token = Mock(return_value='fixture-phone-token')
        self.client._sleep = Mock()
        self.coc = Mock(client=self.session)
        factory = patch('welfare_client.CocClient', return_value=self.coc)
        factory.start()
        self.addCleanup(factory.stop)
        self.url = 'https://dev.coc.10086.cn/coc/web6/ageFeedbackV2/?lingxi_sign_token=fixture'
        self.session.post.return_value.status_code = 200
        self.session.post.return_value.json.return_value = {'code': 0, 'data': {'status': True}}

    def run_legacy(self, **kwargs):
        return self.client._run_coc_checkin(self.url, 'fixture', '网龄成长计划', 'channel', 5, emit=Mock(), **kwargs)

    def test_legacy_contract_and_confirmed_response(self):
        result = self.run_legacy()
        call = self.session.post.call_args
        self.assertEqual(call.args[0], 'https://dev.coc.10086.cn/coc/activities/linxi/finishClockIn')
        self.assertEqual(call.kwargs['json'], {'linxiToken': 'fixture'})
        self.assertFalse(call.kwargs['allow_redirects'])
        self.assertEqual(result[:2], ('网龄成长计划', False))
        self.client._sleep.assert_called_once_with(5.0, None)
        self.session.post.assert_called_once()
        self.coc.connect.assert_called_once()
        self.coc.close.assert_called_once()
        self.assertNotIn('phone', call.kwargs['headers'])

    def test_already_done_is_not_new_participation(self):
        self.session.post.return_value.json.return_value = {'code': '0', 'data': {'status': False, 'rtnMsg': '今日已打卡'}}
        self.assertTrue(self.run_legacy()[1])

    def test_failures_and_unconfirmed_results_are_not_retried_or_reported_success(self):
        for result in [{'code': -102}, {'code': 0, 'data': {'status': False}}, [], {}]:
            self.session.post.reset_mock()
            self.session.post.return_value.json.return_value = result
            with self.assertRaises(WelfareError):
                self.run_legacy()
            self.session.post.assert_called_once()
        self.session.post.reset_mock()
        stop = Event(); stop.set()
        with self.assertRaises(WelfareError):
            self.run_legacy(stop_event=stop)
        self.session.post.assert_not_called()

    def test_ticket_network_error_is_not_an_account_failure_and_does_not_retry(self):
        for code, label in [(6, '域名解析'), (7, '连接失败'), (28, '超时'), (45, '网卡'), (60, '证书')]:
            with self.subTest(code=code), patch('activities.lingxi_welfare.api.cookie_parameters', return_value={}):
                self.session.post.reset_mock()
                self.session.post.side_effect = RequestException('private-url', code=code)
                with self.assertRaises(WelfareError) as result:
                    self.client.run_checkin()
                self.assertEqual((result.exception.code, result.exception.status), ('UPSTREAM_NETWORK', 502))
                self.assertIn(label, str(result.exception))
                self.assertIn('本次未提交打卡', str(result.exception))
                self.assertNotIn('private-url', str(result.exception))
                self.session.post.assert_called_once()

    def test_default_welfare_client_uses_verified_tls_and_honors_stop(self):
        storage = Mock()
        storage.load_activity_data.return_value = None
        scheduler = WorkspaceScheduler(storage, accounts=lambda: [], credentials=lambda _: {})
        client = scheduler.client_factory({})
        lease = Mock()
        lease.allowed.return_value = False
        with feature_scope(lease), client.session_factory() as session:
            self.assertIsInstance(session, FeatureSession)
            self.assertIsNone(session.impersonate)
            self.assertTrue(session.verify)
            self.assertIn(CurlInfo.APPCONNECT_TIME, session.curl_infos)
            self.assertIn(CurlInfo.REQUEST_SIZE, session.curl_infos)
            with patch.object(session.curl, 'perform') as perform:
                with self.assertRaisesRegex(RequestException, '功能已关闭'):
                    session.get('https://example.invalid/')
                perform.assert_not_called()

    def test_exchange_keeps_session_validation_and_timeout_limits(self):
        self.session.post.return_value.json.return_value = {'rtnCode': '0', 'bean': {'authCode': 'first'}}
        self.session.get.return_value.status_code = 200
        self.session.get.return_value.json.return_value = {
            'rtnCode': '0', 'bean': {'sessionId': 'session', 'authCode': 'active'},
        }
        with patch('activities.lingxi_welfare.api.cookie_parameters', return_value={}):
            result = self.client._exchange_lingxi_session(self.session)
        self.assertEqual(result, ('active', 'session'))
        self.session.post.assert_called_once()
        self.session.get.assert_called_once()
        self.assertEqual(self.session.post.call_args.kwargs['timeout'], (10, 25))
        self.assertFalse(self.session.post.call_args.kwargs['allow_redirects'])
        self.assertEqual(self.session.get.call_args.kwargs['params']['authCode'], 'first')

    def test_timeout_stage_is_sanitized_and_does_not_replay(self):
        cases = [
            (0, 0, 0, 'TCP 连接超时'),
            (0.022, 0, 0, 'TLS 握手超时'),
            (0.022, 0.08, 200, '等待响应超时'),
        ]
        for tcp, tls, sent, label in cases:
            with self.subTest(label=label), patch('activities.lingxi_welfare.api.cookie_parameters', return_value={}):
                self.session.post.reset_mock()
                response = Mock(infos={
                    CurlInfo.NAMELOOKUP_TIME: 0.003, CurlInfo.CONNECT_TIME: tcp,
                    CurlInfo.APPCONNECT_TIME: tls, CurlInfo.REQUEST_SIZE: sent,
                    CurlInfo.STARTTRANSFER_TIME: 10.001, CurlInfo.TOTAL_TIME: 10.001,
                })
                self.session.post.side_effect = RequestException('private-url', code=28, response=response)
                with self.assertRaises(WelfareError) as raised:
                    self.client.run_checkin()
                message = str(raised.exception)
                self.assertEqual(raised.exception.code, 'UPSTREAM_NETWORK')
                self.assertIn(label, message)
                self.assertEqual('请求未发出' in message, sent == 0)
                self.assertIn('10.0 秒', message)
                self.assertIn('未提交打卡', message)
                self.assertNotIn('private-url', message)
                self.session.post.assert_called_once()
                self.session.get.assert_not_called()

    def test_shared_ticket_uses_current_source_and_does_not_refresh_module_cookie(self):
        auth = Mock(return_value='current-shared-ticket')
        self.client.snapshot['cookie'] = 'native-activity-cookie'
        self.client.snapshot['_shared_lingxi_auth'] = auth
        self.session.get.return_value.status_code = 200
        self.session.get.return_value.json.return_value = {'rtnCode': '0', 'bean': {'authCode': 'active', 'sessionId': 'sid'}}
        with patch.object(self.client, '_recover_snapshot') as recover:
            self.assertEqual(self.client._exchange_lingxi_session(self.session), ('active', 'sid'))
        auth.assert_called_once()
        self.session.post.assert_not_called()
        recover.assert_not_called()
        self.assertEqual(self.client.snapshot['cookie'], 'native-activity-cookie')
        self.assertEqual(self.session.get.call_args.kwargs['params']['authCode'], 'current-shared-ticket')
        self.assertFalse(self.session.get.call_args.kwargs['allow_redirects'])
        self.session.get.return_value.json.return_value = {'returnCode': 'path-missing'}
        self.assertEqual(self.client._exchange_lingxi_session(self.session), ('current-shared-ticket', ''))
        self.session.get.return_value.status_code = 403
        with self.assertRaises(WelfareError):
            self.client._exchange_lingxi_session(self.session)

    def test_shared_ticket_does_not_replace_activity_cookie_during_recovery(self):
        original = Mock(return_value={'cookie': 'native-recovered'})
        shared = Mock(return_value='lingxi-only')
        self.client.snapshot['_session_recover'] = original
        self.client.snapshot['_shared_lingxi_auth'] = shared
        self.assertEqual(self.client._recover_snapshot()['cookie'], 'native-recovered')
        original.assert_called_once()
        shared.assert_not_called()

    def test_busy_recovery_is_not_reported_as_expired_login(self):
        from core.errors import GatewayError
        self.client.snapshot['_session_recover'] = Mock(side_effect=GatewayError('busy', code='ACCOUNT_BUSY', status=409))
        with self.assertRaises(WelfareError) as raised:
            self.client._recover_snapshot()
        self.assertEqual((raised.exception.code, raised.exception.status), ('ACCOUNT_BUSY', 409))

    def test_ticket_login_error_is_unchanged(self):
        error = WelfareError('需要重新验证', 'APP_LOGIN_REQUIRED', 401)
        with patch.object(LingxiWelfareClient, '_exchange_lingxi_session', side_effect=error):
            with self.assertRaises(WelfareError) as result:
                self.client.run_checkin()
        self.assertIs(result.exception, error)

    def test_coc3_keeps_its_original_flow_and_default_factory_is_installed(self):
        with patch.object(LingxiWelfareClient, '_run_coc_checkin', return_value='original') as original:
            self.assertEqual(self.client._run_coc_checkin('https://dev.coc.10086.cn/coc3/page', 'fixture', 'page', 'channel', 5, emit=Mock()), 'original')
            original.assert_called_once()
        storage = Mock(); storage.load_activity_data.return_value = None
        scheduler = WorkspaceScheduler(storage, accounts=lambda: [], credentials=lambda _: {})
        self.assertIs(scheduler.client_factory, WorkspaceWelfareClient)

    def test_legacy_authentication_failure_never_submits_checkin(self):
        self.coc.connect.side_effect = CocError('fixture auth rejected', 'APP_UID_FAILED')
        with self.assertRaises(WelfareError) as raised:
            self.run_legacy()
        self.assertEqual(raised.exception.code, 'COC_AUTH_FAILED')
        self.session.post.assert_not_called()
        self.coc.close.assert_called_once()

    def test_network_and_unreadable_results_remain_uncertain_without_replay(self):
        for failure in ('network', 'json'):
            with self.subTest(failure=failure):
                self.session.post.reset_mock()
                self.session.post.side_effect = RequestException('fixture timeout') if failure == 'network' else None
                self.session.post.return_value.json.side_effect = ValueError('fixture html')
                with self.assertRaises(WelfareError) as raised:
                    self.run_legacy()
                self.assertEqual(raised.exception.code, 'SIGN_RESULT_UNCERTAIN')
                self.session.post.assert_called_once()


if __name__ == '__main__':
    main()
