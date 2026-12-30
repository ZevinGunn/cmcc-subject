"""Exercise the actual embedded scheduler wiring with synthetic sessions only."""
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from server import create_app
from core.transport import FeatureSession, RequestException
from curl_cffi import CurlECode, CurlInfo
from modules.checkin.client import CheckinError


class CheckinTransportTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        app = create_app(data_dir=tmp.name, recharge_data_dir=tmp.name + '/recharge')
        self.addCleanup(app.extensions['stop_background'], wait=True)
        self.provider = lambda: {'cookie': 'JSESSIONID=fixture', 'phone': '19900000001'}
        self.client = app.extensions['checkin_scheduler'].client_factory(self.provider)

    def test_main_session_retains_feature_guard_and_tls_without_browser_profile(self):
        self.assertIsNotNone(self.client.credential_cache)
        self.assertIsNotNone(self.client.app_session_recover)
        with self.client.session_factory() as first, self.client.session_factory() as second:
            self.assertIsInstance(first, FeatureSession)
            self.assertIsNot(first, second)
            self.assertIsNone(first.impersonate)
            self.assertTrue(first.verify)
            self.assertFalse(first.trust_env)
            self.assertIn(CurlInfo.APPCONNECT_TIME, first.curl_infos)
            first.cookies.set('session', 'only-first')
            self.assertIsNone(second.cookies.get('session'))

    def test_connect_timeout_reports_stage_without_url_or_credentials(self):
        info = {CurlInfo.CONNECT_TIME: 0.023, CurlInfo.APPCONNECT_TIME: 0.0}
        failure = RequestException('sensitive-body', CurlECode.OPERATION_TIMEDOUT,
                                   response=SimpleNamespace(infos=info))
        with self.client.session_factory() as session, patch.object(
                FeatureSession, 'request', side_effect=failure) as send:
            with self.assertLogs('checkin.transport', level='WARNING') as events:
                with self.assertRaises(RequestException) as caught:
                    session.get('https://wx.10086.cn/qwhdsso/appTokenLogin?sid=private-id',
                                headers={'Cookie': 'secret-cookie'}, timeout=(10, 20))
            self.assertIs(caught.exception, failure)
            send.assert_called_once()
            self.assertEqual(len(events.output), 1)
            self.assertIn('stage=tls', events.output[0])
            self.assertIn('curl=28', events.output[0])
            for value in ('sensitive-body', 'secret-cookie', 'private-id', 'https://'):
                self.assertNotIn(value, events.output[0])

    def test_ambiguous_write_is_never_replayed(self):
        before = Mock()
        failure = RequestException('timeout', CurlECode.OPERATION_TIMEDOUT)
        with self.client.session_factory() as session, patch.object(
                FeatureSession, 'request', side_effect=failure) as send:
            with self.assertRaises(CheckinError) as caught:
                self.client._post(session, 'mark31/domark', snapshot=self.provider(), before_submit=before)
            self.assertTrue(caught.exception.uncertain)
            before.assert_called_once()
            send.assert_called_once()

    def test_official_state_controls_submit_and_confirmation(self):
        for states, expected, count in [([1], 'already_signed', 0), ([0, 1], 'signed', 1),
                                        ([0, 0], 'failed', 1)]:
            pending = iter(states)
            before = Mock()
            writes = []

            def reply(method, url, **kwargs):
                self.assertEqual(method, 'POST')
                if url.endswith('/info/commonInfo'):
                    data = {'sysTime': '2026-12-28T08:00:00+08:00', 'isMark31': True}
                elif url.endswith('/mark31/markstatus'):
                    data = {'markstatus': [{'date': '20261228', 'status': next(pending)}],
                            'userinfo': {}}
                elif url.endswith('/mark31/domark'):
                    writes.append(kwargs['json'])
                    data = {}
                else:
                    self.assertTrue(url.endswith('/markSeckill/secConfig'))
                    data = {}
                return SimpleNamespace(status_code=200, json=lambda: {'code': 'SUCCESS', 'data': data})

            with self.subTest(expected=expected), patch.object(self.client.credential_cache, 'connect'), \
                    patch.object(FeatureSession, 'request', side_effect=reply):
                result = self.client.signin(before_submit=before)
                self.assertEqual(result['state'], expected)
                self.assertEqual(before.call_count, count)
                self.assertEqual(writes, [{'date': '20261228'}] * count)

    def test_diagnostic_codes_distinguish_network_stages(self):
        from checkin_transport import _stage
        for code, expected in [(6, 'dns'), (7, 'tcp'), (35, 'tls'), (45, 'interface'), (60, 'tls')]:
            self.assertEqual(_stage(code, {}), expected)
        self.assertEqual(_stage(28, {}), 'unknown')
        self.assertEqual(_stage(28, {CurlInfo.APPCONNECT_TIME: 0.07}), 'http')
