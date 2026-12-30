import base64
import unittest
from unittest.mock import Mock, patch
from captcha import proxy
from store import WorkspaceError


class CaptchaTests(unittest.TestCase):
    def test_path_traversal_unlisted_hosts_and_business_routes_are_rejected(self):
        for resource in ['../secret', 'mgt/decision-captcha/../../secret.js', 'https://example.test/a.js', 'biz-orange/LN/uamsmscode/login', 'mgt/decision-engine/udid/c1']:
            with self.assertRaises(WorkspaceError):
                proxy({'resource': resource, 'method': 'GET'})

    def test_fixed_origin_does_not_forward_site_or_service_credentials(self):
        response = Mock(status_code=200, content=b'fixture', headers={'Content-Type': 'application/javascript'})
        client = Mock(); client.request.return_value = response
        session = Mock(); session.__enter__ = Mock(return_value=client); session.__exit__ = Mock(return_value=False)
        with patch('captcha.requests.Session', return_value=session):
            result = proxy({'resource': 'mgt/decision-captcha/zw-captcha/index.js', 'method': 'GET', 'query': 'v=fixture',
                            'headers': {'Cookie': 'site-secret', 'Authorization': 'private-auth', 'X-Workspace-Service': 'private-internal', 'User-Agent': 'fixture-browser'}})
        args = client.request.call_args
        self.assertEqual(args.args[1], 'https://yxfk.market.chinamobile.com:8081/mgt/decision-captcha/zw-captcha/index.js?v=fixture')
        self.assertEqual(args.kwargs['headers'], {'User-Agent': 'fixture-browser'})
        self.assertFalse(args.kwargs['allow_redirects'])
        self.assertEqual(base64.b64decode(result['body']), b'fixture')

    def test_only_official_verify_paths_accept_posts_and_redirects_are_rejected(self):
        with self.assertRaises(WorkspaceError):
            proxy({'resource': 'mgt/decision-captcha/zw-captcha/index.js', 'method': 'POST'})
        response = Mock(status_code=302, content=b'fixture', headers={})
        session = Mock(); session.__enter__ = Mock(return_value=Mock(request=Mock(return_value=response))); session.__exit__ = Mock(return_value=False)
        with patch('captcha.requests.Session', return_value=session), self.assertRaises(WorkspaceError):
            proxy({'resource': 'mgt/decision-captcha/api/v1', 'method': 'POST', 'body': base64.b64encode(b'fixture').decode()})
