"""目录删除测试全程仅使用内存中的合成账号。"""
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from test_workspace import MemoryStore, Engine, create_app, WorkspaceError
from campaign import Campaigns


class TransactionStore(MemoryStore):
    @contextmanager
    def connect(self):
        snapshot = deepcopy(self.rows)
        try:
            yield self
        except Exception:
            self.rows = snapshot
            raise

    def put(self, *args, connection=None, **kwargs):
        return super().put(*args, **kwargs)

    def execute(self, sql, params):
        if "DELETE FROM" in sql:
            owner, aid, updated = params
            key = ("account", aid, owner)
            if key not in self.rows or self.rows[key]["updatedAt"] != updated:
                return SimpleNamespace(rowcount=0)
            del self.rows[key]
            return SimpleNamespace(rowcount=1)
        owner, ids = params
        rows = [{**v, "kind": kind, "account_id": v["_account"]} for (kind, _, actor), v in self.rows.items()
                if owner == actor and (kind == "campaign" or kind == "task" and v["_account"] in ids
                                      and v["state"] in ("scheduled", "running"))]
        return SimpleNamespace(fetchall=lambda: rows)

    def decode(self, row):
        return deepcopy(row)


class DirectoryRemoval(TestCase):
    def setUp(self):
        self.store = TransactionStore()
        engine = Engine(self.store, "fixture")
        self.client = create_app({"serviceKey": "fixture"}, self.store, engine).test_client()
        self.headers = {"X-Workspace-Service": "fixture", "X-Workspace-Owner": "one"}
        for aid, phone in [("a", "19900000001"), ("b", "19911110001"), ("c", "19900000001")]:
            self.store.put("account", aid, "one", {"phone": phone, "source": "sms"}, state="ready")
        self.store.put("account", "other", "two", {"phone": "19900000001", "source": "sms"}, state="ready")
        self.store.put("campaign", "both", "one", {"enabled": True, "accountIds": ["a", "b"]})
        self.store.put("campaign", "last", "one", {"enabled": True, "accountIds": ["c"]})
        for state in ("scheduled", "completed"):
            self.store.put("task", state, "one", {"accountId": "a"}, account_id="a", state=state)
        self.identity = engine.account_id("one", "pool:19900000001")
        self.evidence = dict(modules=[dict(id=self.identity, phoneMasked="199****0001", state="active",
            checkedAt=None, selected=False, record=None, removalVersion="e" * 64)], recharge=[], unavailable=[])
        self.enterContext(patch("main.activity_directory", return_value=self.evidence))
        self.enterContext(patch("pool_removal.activity_directory", return_value=self.evidence))
        self.remove_module = self.enterContext(patch("pool_removal.remove_module"))
        self.version = self.get_version()

    def get_version(self):
        response = self.client.get("/v1/admin-number-pool", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("19900000001", response.text)
        self.assertNotIn("e" * 64, response.text)
        return next(n["removalVersion"] for n in response.json["data"]["numbers"] if n["id"] == self.identity)

    def remove(self, owner="one"):
        response = self.client.delete("/v1/admin-number-pool/" + self.identity, json={"version": self.version},
                                      headers={**self.headers, "X-Workspace-Owner": owner})
        return response.status_code

    def test_merged_sources_and_mask_collision(self):
        self.assertEqual(self.remove("two"), 409)
        self.assertEqual(self.remove(), 200)
        self.assertEqual(self.remove(), 409)
        self.remove_module.assert_called_once()
        self.assertEqual([n["id"] for n in self.store.list("account", "one")], ["b"])
        self.assertTrue(self.store.get("account", "other", "two"))
        self.assertEqual(self.store.get("campaign", "both", "one")["accountIds"], ["b"])
        self.assertFalse(self.store.get("campaign", "last", "one")["enabled"])
        self.assertEqual(self.store.get("task", "completed", "one")["state"], "completed")
        self.assertEqual(self.store.get("task", "scheduled", "one")["state"], "stopped")

    def test_stale_busy_and_unavailable(self):
        self.store.rows["account", "a", "one"]["updatedAt"] = "2021-01-01T00:00:00Z"
        self.assertEqual(self.remove(), 409)
        self.version = self.get_version()
        with self.store.lock("account:a"):
            self.assertEqual(self.remove(), 409)
        self.evidence["unavailable"].append("账号中心")
        self.assertEqual(self.remove(), 503)
        self.remove_module.assert_not_called()
        self.assertEqual(len(self.store.list("account", "one")), 3)

    def test_module_timeout_rolls_back_local_changes(self):
        self.remove_module.side_effect = TimeoutError()
        before = deepcopy(self.store.rows)
        self.assertEqual(self.remove(), 503)
        self.assertEqual(before, self.store.rows)

    def test_deletion_before_plan_or_task_lock(self):
        engine = Engine(self.store, "fixture")
        lock = self.store.lock

        @contextmanager
        def delete_first(scope, **kwargs):
            if scope == "campaign:one":
                self.store.rows.pop(("account", "a", "one"))
            if scope == "account:c":
                self.store.rows.pop(("account", "c", "one"))
            with lock(scope, **kwargs):
                yield

        with patch.object(self.store, "lock", delete_first):
            with self.assertRaises(WorkspaceError) as plan:
                Campaigns(engine).save("one", {"accountIds": ["a"]})
            self.assertEqual(plan.exception.code, "NOT_FOUND")
            with self.assertRaises(WorkspaceError) as task:
                engine.create_task("one", {"accountId": "c", "message": "合成测试",
                    "runAt": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()})
            self.assertEqual(task.exception.code, "NOT_FOUND")
        self.assertEqual(len(self.store.list("task", "one")), 2)

    def test_local_only(self):
        self.evidence["modules"] = []
        self.version = self.get_version()
        self.assertEqual(self.remove(), 200)
        self.remove_module.assert_not_called()

    def test_module_only(self):
        for aid in ("a", "c"):
            del self.store.rows["account", aid, "one"]
        self.version = self.get_version()
        self.assertEqual(self.remove(), 200)
        self.remove_module.assert_called_once()
