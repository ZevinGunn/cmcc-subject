from unittest import TestCase
from unittest.mock import Mock, patch

import lingxi_client
from http_transport import requests
from lingxi_transport import LingxiSession, install


class LingxiTransportTests(TestCase):
    def test_only_default_chrome_is_replaced_and_certificate_checks_remain(self):
        with LingxiSession(impersonate="chrome") as session:
            self.assertIsNone(session.impersonate)
            self.assertTrue(session.verify)
        with LingxiSession(impersonate="safari184") as session:
            self.assertEqual(session.impersonate, "safari184")
        with LingxiSession(impersonate="chrome", ja3="fixture") as session:
            self.assertEqual(session.impersonate, "chrome")

    def test_install_is_limited_to_lingxi_and_exchange_never_replays_network_errors(self):
        original = requests.Session
        with patch.object(lingxi_client, 'requests', lingxi_client.requests):
            install()
            self.assertIs(requests.Session, original)
            session = Mock()
            session.__enter__ = Mock(return_value=session)
            session.__exit__ = Mock(return_value=False)
            with patch.object(lingxi_client.requests, 'Session', return_value=session), patch.object(lingxi_client, 'cookie_parameters', return_value={}):
                session.post.side_effect = OSError('fixture offline')
                with self.assertRaises(OSError):
                    lingxi_client.exchange_cookie('fixture')
                session.post.assert_called_once()
                self.assertEqual(session.post.call_args.kwargs['timeout'], (10, 25))
                self.assertFalse(session.post.call_args.kwargs['allow_redirects'])
