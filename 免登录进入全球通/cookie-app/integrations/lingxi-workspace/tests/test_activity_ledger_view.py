from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from test_workspace import Engine, MemoryStore, create_app
from activity_ledger_view import merge_ledger, read_ledger


def plan(uid, **fields):
    return {**dict(id=uid, slug="checkin", taskKind="签到", enabled=True, time="08:00",
                   digest="a" * 64, phoneMasked="199****4812"), **fields}


class LedgerViewTests(TestCase):
    def test_mask_collisions_business_kinds_days_and_repeat_snapshots(self):
        row = plan("one", days=[3])
        other = [
            plan("one", date="2026-12-30", time="08:00:00.000"),
            plan("masked", digest="b" * 64),
            plan("archived", digest=None),
            plan("flash", taskKind="秒杀"),
            plan("different", slug="wechat-checkin"),
            plan("stopped", enabled=False),
            plan("tuesday", days=[2]),
            plan("later", time="08:00:00.001"),
        ]
        event = dict(id="same", at="2026-12-29T08:00:00+08:00", digest="a" * 64)
        result = merge_ledger({"activities": dict(plans=[row, row], records=[event, event]),
                               "modules": dict(plans=other, records=[event], hasMore=True)}, 1, [])
        self.assertEqual(len(result["plans"]), len(other) + 1)
        self.assertEqual(len(result["records"]), 2)
        self.assertTrue(result["hasMore"])
        self.assertEqual({p["id"] for p in result["plans"] if p["conflict"]}, {"activities-one", "modules-one"})
        self.assertNotIn("digest", str(result))
        self.assertNotIn("a" * 64, str(result))

    @patch("activity_ledger_view.read_local")
    def test_gateway_only_accepts_owner_scoped_loopback_and_filters_private_fields(self, read):
        store = MemoryStore()
        engine = Engine(store, "fixture")
        client = create_app({"serviceKey": "fixture", "port": 2000}, store, engine).test_client()
        headers = {"X-Workspace-Service": "fixture", "X-Workspace-Owner": "admin-one"}
        path = "/v1/admin-activity-ledger/lingxi-tasks/1"
        self.assertEqual(client.get(path).status_code, 401)
        self.assertEqual(client.get(path, headers={**headers, "Origin": "https://example.invalid"}).status_code, 403)
        self.assertEqual(client.get(path, headers=headers, environ_overrides={"REMOTE_ADDR": "192.0.2.2"}).status_code, 403)
        read.assert_not_called()
        row = plan("a" * 32, slug="lingxi-tasks", phoneMasked="19900001234", cookie="private")
        read.side_effect = [dict(plans=[row], records=[]), dict(plans=[], records=[])]
        with patch.object(Path, "read_text", return_value="fixture"):
            response = client.get(path, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json["ok"])
        self.assertEqual(len(response.json["data"]["plans"]), 1)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertNotIn("private", response.text)
        self.assertNotIn("19900001234", response.text)
        self.assertNotIn("digest", response.text)

    @patch("activity_ledger_view.read_local")
    def test_owner_scope_pagination_and_failure_isolation(self, read):
        engine = Engine(MemoryStore(), "fixture")
        read.side_effect = [ValueError("private failure"), dict(plans=[plan("one")], records=[])]
        with patch.object(Path, "read_text", return_value="fixture"):
            result = read_ledger(engine, "owner", {"port": 4000, "serviceKey": "key"}, Path("."), "checkin", 3)
        self.assertIn("共享活动服务", result["unavailable"])
        self.assertNotIn("private", str(result))
        self.assertEqual(result["plans"][0]["channel"], "activities")
        self.assertFalse(result["plans"][0]["conflict"])
        self.assertEqual(read.call_count, 2)
        for call in read.call_args_list:
            self.assertIn("page=3&slug=checkin", call.args[1])
            self.assertEqual(call.args[2]["X-Directory-Scope"], engine.account_id("owner", "directory-v1"))
        self.assertEqual(read.call_args_list[1].args[2]["X-Workspace-Owner"], "owner")

    @patch("activity_ledger_view.read_local")
    def test_log_mode_forwards_filters_and_keeps_receipt_fields_only(self, read):
        store = MemoryStore()
        client = create_app({"serviceKey": "fixture", "port": 2000}, store, Engine(store, "fixture")).test_client()
        headers = {"X-Workspace-Service": "fixture", "X-Workspace-Owner": "admin-one"}
        path = "/v1/admin-activity-logs/recharge/2/2026-12-30/1234"
        self.assertEqual(client.get(path).status_code, 401)
        self.assertEqual(client.get(path + "5", headers=headers).status_code, 400)
        self.assertFalse(read.called)
        item = dict(id="1", slug="recharge", at="2026-12-30T08:00:00+08:00", phoneMasked="199****1234",
                    code="0", sequence=3, durationMs=0, response="secret", digest="secret", submitted=True)
        read.side_effect = [ValueError("private"), dict(plans=[], records=[item], hasMore=True)]
        with patch.object(Path, "read_text", return_value="fixture"):
            res = client.get(path, headers=headers)
        self.assertEqual(res.status_code, 200)
        data = res.json["data"]
        self.assertTrue(data["hasMore"])
        self.assertEqual(data["unavailable"], ["共享活动服务"])
        self.assertNotIn("secret", res.text)
        self.assertEqual(data["records"][0]["durationMs"], 0)
        self.assertIn("mode=logs&day=2026-12-30&phone=1234", read.call_args.args[1])

    @patch("activity_ledger_view.read_local", side_effect=AssertionError("no app requests"))
    @patch("activity_ledger_view.command_activity_logs")
    def test_command_logs_only_read_workspace_and_paginate(self, logs, read):
        logs.return_value = [dict(id=str(i), at="2026-12-30T08:00:00+08:00", slug="commands") for i in range(201)]
        data = read_ledger(Engine(MemoryStore(), "fixture"), "admin-one", {}, Path("."), "commands", 2,
                           logs={"mode": "logs", "phone": "1234"})
        self.assertEqual(len(data["records"]), 1)
        self.assertEqual(data["records"][0]["channel"], "workspace")
        self.assertFalse(data["hasMore"])
        self.assertFalse(read.called)
