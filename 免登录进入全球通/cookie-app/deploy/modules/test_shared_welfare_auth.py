import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from shared_welfare_auth import shared_authorization, WelfareError


class SharedWelfareBridgeTests(TestCase):
    def test_loopback_scope_and_result_validation(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / '.workspace').mkdir()
            (root / '.workspace/config.json').write_text(json.dumps({'port': 3117, 'serviceKey': 'fixture-key'}))
            account = SimpleNamespace(phone='19900000000', meta={
                'shared_workspace_owner': 'owner', 'shared_capture_sha256': 'a' * 64,
            })
            with patch('shared_welfare_auth.HTTPConnection') as connection:
                response = connection.return_value.getresponse.return_value
                response.status = 200
                response.read.return_value = b'{"ok":true,"data":{"authCode":"fixture"}}'
                self.assertEqual(shared_authorization(root, account), 'fixture')
                connection.assert_called_with('127.0.0.1', 3117, timeout=45)
                args = connection.return_value.request.call_args.args
                self.assertEqual(args[:2], ('POST', '/internal/welfare-authorization'))
                self.assertEqual(args[3]['X-Workspace-Owner'], 'owner')
                self.assertEqual(json.loads(args[2])['fingerprint'], 'a' * 64)
                response.status = 409
                response.read.return_value = b'{"ok":false,"errorCode":"AUTH_SOURCE_CHANGED"}'
                with self.assertRaises(WelfareError) as raised:
                    shared_authorization(root, account)
                self.assertEqual(raised.exception.code, 'AUTH_SOURCE_CHANGED')
                self.assertNotIn(account.phone, str(raised.exception))
                account.meta.pop('shared_workspace_owner')
                with self.assertRaises(WelfareError) as raised:
                    shared_authorization(root, account)
                self.assertEqual(raised.exception.code, 'AUTH_SOURCE_UNCONFIRMED')
