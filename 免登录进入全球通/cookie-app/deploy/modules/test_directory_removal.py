from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch

from werkzeug.test import Client
from server import create_app, gateway


class RemovalTest(TestCase):
    def test_bound_to_scope_and_current_account_not_mask(self):
        with TemporaryDirectory() as tmp:
            app = create_app(data_dir=tmp, recharge_data_dir=tmp + "/recharge")
            pool = app.extensions["account_pool"]
            # 只隔离模拟凭据写入触发的后台恢复，保留删除监听器。
            with patch.object(pool, "_on_credential_rotated", []):
                first, second = [pool.upsert_account(phone=p, cookie="JSESSIONID=fixture-only")
                                 for p in ("19900000001", "19911110001")]
            client = Client(gateway(app, "fixture"))
            url = "/internal/directory"
            headers = {"X-Module-Key": "fixture", "X-Directory-Scope": "a" * 32}
            local = {"REMOTE_ADDR": "127.0.0.1"}

            def version():
                return client.get(url, headers=headers, environ_overrides=local).json[0]["removalVersion"]

            def remove(v, h=headers):
                return client.delete(url, json={"version": v}, headers=h, environ_overrides=local).status_code

            old = version()
            self.assertEqual(remove(old, {}), 403)
            self.assertEqual(remove(old, {**headers, "Origin": "https://other.example"}), 403)
            self.assertEqual(remove(old, {**headers, "X-Directory-Scope": "b" * 32}), 409)
            first.credential_revision += 1
            self.assertEqual(remove(old), 409)
            current = version()
            busy = True
            pool.register_busy_check(lambda aid: busy)
            self.assertEqual(remove(current), 409)
            busy = False
            self.assertEqual(remove(current), 200)
            self.assertEqual(remove(current), 409)
            self.assertEqual([r.id for r in pool.list_accounts()], [second.id])


if __name__ == "__main__":
    main()
