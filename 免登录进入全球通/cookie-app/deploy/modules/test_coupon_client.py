from unittest import TestCase
from unittest.mock import Mock

from server import coupon_use
from coupon_client import WorkspaceCouponClient, CouponError
from modules.coupons.client import APP_TOKEN_PATH


class CouponAuthenticationTests(TestCase):
    def setUp(self):
        self.snapshot = {'phone': '19900000000', 'cookie': 'JSESSIONID=fixture;UID=fixture',
                         'app_context': {'platform': 'ios', 'device_profile': {'auto_login': {'caid': 'fixture'}}},
                         'credential_revision': 7}
        self.app = Mock()
        self.recover = Mock()
        self.client = WorkspaceCouponClient(lambda: self.snapshot, app_factory=lambda _: self.app,
                                             app_session_recover=self.recover)
        self.client._init_message_authenticate = Mock(return_value=False)

    def test_ambiguous_ticket_failure_never_refreshes_or_marks_primary_expired(self):
        self.assertIs(coupon_use.CouponClient, WorkspaceCouponClient)
        for code in ('000001', '999996', '999997'):
            self.app.call.return_value = (200, {'retCode': code}, {})
            with self.assertRaises(CouponError) as raised:
                with self.client._session():
                    self.fail('A rejected ticket cannot become a wallet session')
            self.assertEqual(raised.exception.code, 'COUPON_AUTH_UNCONFIRMED')
            self.assertEqual(raised.exception.status, 502)
        self.recover.assert_not_called()
        self.assertEqual(self.snapshot['cookie'], 'JSESSIONID=fixture;UID=fixture')

    def test_explicit_expiry_is_preserved(self):
        self.app.call.return_value = (200, {'retCode': '410000'}, {})
        with self.assertRaises(CouponError) as raised:
            self.client._authenticate(Mock(), self.snapshot, Mock())
        self.assertEqual(raised.exception.code, 'APP_SESSION_EXPIRED')
        self.assertEqual(raised.exception.credential_revision, 7)

    def test_successful_ticket_is_preserved(self):
        response = (200, {'retCode': '000000', 'rspBody': {'token': 'fixture'}}, {})
        self.app.call.return_value = response
        self.assertEqual(self.client.app_factory(self.snapshot).call(APP_TOKEN_PATH, {}), response)
