import copy
import sqlite3
import json
from tempfile import TemporaryDirectory
from threading import RLock
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch, Mock

from werkzeug.test import Client
from server import create_app, gateway
from activity_ledger import PAGE_SIZE, project_ledger

SCOPE = "a" * 32
NOW = "2026-12-29T08:00:00+08:00"
PHONES = {"a": "19900001234", "b": "19999991234"}


class LedgerTests(TestCase):
    def test_internal_ledger_uses_local_scheduler_state_only(self):
        with TemporaryDirectory() as folder:
            app = create_app(data_dir=folder, recharge_data_dir=folder + "/recharge")
            pool = app.extensions["account_pool"]
            with patch.object(pool, "_on_credential_rotated", []):
                ids = [pool.upsert_account(phone=phone, cookie="JSESSIONID=fixture-only").id for phone in PHONES.values()]
            client = Client(gateway(app, "fixture"))
            path = "/internal/activity-ledger"
            headers = {"X-Module-Key": "fixture", "X-Directory-Scope": SCOPE}
            peer = {"REMOTE_ADDR": "127.0.0.1"}
            self.assertIn(client.get(path, headers=headers).status_code, (302, 403))
            self.assertEqual(client.get(path, headers={"X-Module-Key": "fixture"}, environ_overrides=peer).status_code, 403)
            sign = app.extensions["checkin_scheduler"]
            for i, aid in enumerate(ids):
                event = dict(time=NOW, state="signed", uncertain=i == 1, message="private result")
                sign.data["tasks"][str(i)] = dict(login_id=aid, clock="08:00", kind="signin", enabled=True, history=[event])
            host = app.extensions["plugin_host"]
            welfare = host.platforms["lingxi-welfare"]["controller"].scheduler
            welfare.data["settings"]["login_ids"] = ids[:1]
            welfare.data["records"][ids[0]] = dict(state="completed", updated_at=NOW, message="private")
            saved = copy.deepcopy(sign.data)
            with patch.object(sign, "status", side_effect=AssertionError("no sync")):
                response = client.get(path, headers=headers, environ_overrides=peer)
            self.assertEqual(saved, sign.data)
            self.assertEqual(response.status_code, 200)
            data = response.json
            self.assertEqual(data["unavailable"], [])
            self.assertNotIn("private", response.text)
            self.assertNotIn("fixture-only", response.text)
            self.assertNotIn(PHONES["a"], response.text)
            self.assertNotIn(ids[0], response.text)
            self.assertTrue({"checkin", "star-day", "net-age", "lingxi-welfare", "wechat-checkin", "seven-day"}
                            .issubset({row["slug"] for row in data["plans"]}))
            signs = [r for r in data["records"] if r["slug"] == "checkin"]
            self.assertEqual({r["phoneMasked"] for r in signs}, {"199****1234"})
            self.assertEqual(len({r["digest"] for r in signs}), 2)
            self.assertEqual({r["state"] for r in signs}, {"done", "unknown"})
            single = client.get(path + "?slug=lingxi-welfare", headers=headers, environ_overrides=peer).json
            self.assertEqual(len(single["plans"]), 1)
            self.assertEqual(len(single["records"]), 1)
            self.assertEqual(single["records"][0]["state"], "done")

    def test_in_flight_checkin_is_visible_and_completed_receipt_is_not_double_counted(self):
        event = dict(time=NOW, state="signed")
        task = dict(login_id="a", kind="signin", clock="08:00", enabled=True, history=[event])
        data = {"tasks": {"id": task}, "daily": {"a:signin:20261229": event,
                "b:flash:20261229T120000": dict(time=NOW, state="running", submitted=True)}}
        scheduler = SimpleNamespace(data=data, lock=RLock())
        result = project_ledger({"checkin_scheduler": scheduler}, PHONES, set(PHONES), {}, SCOPE)
        self.assertEqual(len(result["records"]), 2)
        self.assertEqual({r["state"] for r in result["records"]}, {"done", "running"})

    def test_historical_records_without_account_cannot_be_reassigned_and_are_paged(self):
        history = [dict(time=f"2026-12-29T08:00:00.{i:06}+08:00", state="failed") for i in range(PAGE_SIZE + 1)]
        task = dict(login_id="gone", kind="flash", clock="08:00", enabled=True, history=history)
        scheduler = SimpleNamespace(data={"tasks": {"id": task}}, lock=RLock())
        ext = {"checkin_scheduler": scheduler, "monthly_coupon_scheduler": SimpleNamespace(load_error=True)}
        first = project_ledger(ext, PHONES, {"a", "b"}, {}, SCOPE)
        last = project_ledger(ext, PHONES, {"a", "b"}, {"page": 2}, SCOPE)
        self.assertEqual(first["unavailable"], ["每月话费券"])
        self.assertTrue(first["hasMore"])
        self.assertFalse(last["hasMore"])
        self.assertEqual(len(last["records"]), 1)
        self.assertEqual(len({r["id"] for r in first["records"] + last["records"]}), PAGE_SIZE + 1)
        self.assertNotIn("digest", first["plans"][0])
        self.assertNotIn("phoneMasked", last["records"][0])

    def test_legacy_commands_show_previous_week_and_current_attempts_without_chats(self):
        attempt = dict(index=1, status="success", planned_at=NOW, sent_at=NOW, text="private reply")
        job = dict(login_id="a", run_at=NOW, next_run_at="2027-01-05T00:00:00Z", weekly=True, enabled=True,
                   state="waiting", content="private prompt", attempts=[attempt],
                   history=[dict(run_at="2026-12-22T08:00:00+08:00", attempts=[
                       dict(index=1, status="failed", planned_at="2026-12-22T08:00:00+08:00", error="private detail")])])
        scheduler = SimpleNamespace(lock=RLock(), jobs={"one": job})
        ext = {"lingxi_scheduler": scheduler, "plugin_host": SimpleNamespace(lock=RLock(), platforms={})}
        result = project_ledger(ext, PHONES, set(PHONES), {"slug": "lingxi-tasks"}, SCOPE)
        self.assertEqual(result["plans"][0]["days"], [2])
        self.assertEqual(result["plans"][0]["time"], "08:00:00")
        self.assertEqual([r["state"] for r in result["records"]], ["done", "failed"])
        self.assertIn("完整回复", result["records"][0]["detail"])
        self.assertNotIn("private", str(result))

    def test_rewards_without_time_and_coupon_acceptance_never_invent_completion(self):
        order = dict(login_id="a", state="accepted", created_at=1790000000, operation_id="private-order",
                     previous_attempts=[dict(operation_id="private-old", created_at=1789000000, state="failed")])
        ext = {"coupon_uses": SimpleNamespace(lock=RLock(), data={"private": order}),
               "mobile_rights": SimpleNamespace(lock=RLock(), data={"attempts": {"a": {
                   "private-id": dict(status="success"), "private-unknown": dict(status="unknown")}}})}
        result = project_ledger(ext, PHONES, set(PHONES), {}, SCOPE)
        self.assertEqual([r["state"] for r in result["records"][:2]], ["pending", "failed"])
        self.assertEqual({r["state"] for r in result["records"][2:]}, {"done", "unknown"})
        self.assertFalse(result["records"][-1]["at"])
        self.assertNotIn("private", str(result))

    def test_wednesday_reads_plan_and_account_receipt_without_request_details(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("CREATE TABLE runs(id, payload); CREATE TABLE accounts(run_id, account_id, payload);")
        db.execute("INSERT INTO runs VALUES(?,?)", ("run", json.dumps(dict(mode="plan", run_at=NOW))))
        for aid, state in (("a", "success"), ("b", "completed")):
            db.execute("INSERT INTO accounts VALUES(?,?,?)", ("run", aid, json.dumps(dict(state=state, submissions=2))))
        plans = [dict(id="p", account_ids=["a", "b"], start_time="07:59:59.000", kind="weekly", enabled=True)]
        controller = SimpleNamespace(lock=RLock(), db=db, configured=True, plans=Mock(return_value=plans))
        scheduler = SimpleNamespace(lock=RLock(), jobs={}, plan_controller=controller,
                                    manager=SimpleNamespace(lock=RLock(), accounts={}))
        app = SimpleNamespace(extensions={"scheduler": scheduler})
        result = project_ledger({"recharge_app": app}, PHONES, set(PHONES), {}, SCOPE)
        self.assertEqual(len(result["plans"]), 2)
        self.assertTrue(all(p["days"] == [3] for p in result["plans"]))
        self.assertEqual({r["state"] for r in result["records"]}, {"done", "unknown"})
        self.assertTrue(all("2 次提交" in r["detail"] for r in result["records"]))

    def test_log_mode_preserves_same_mask_and_filters_before_paging(self):
        events = [dict(time=NOW, state="failed", submitted=False, code="private-code",
                       message="连接签到服务失败 private") for _ in range(PAGE_SIZE + 1)]
        tasks = {aid: dict(login_id=aid, kind="signin", enabled=True, clock="08:00",
                           history=events if aid == "a" else [dict(time=NOW, state="signed")]) for aid in PHONES}
        scheduler = SimpleNamespace(lock=RLock(), data={"tasks": tasks, "daily": {"a:signin:20261229": events[-1]}})
        args = dict(mode="logs", phone="1234", day="2026-12-29")
        ext = {"checkin_scheduler": scheduler}
        first, second = [project_ledger(ext, PHONES, set(), {**args, "page": page}, SCOPE) for page in (1, 2)]
        self.assertFalse(first["plans"])
        self.assertTrue(first["hasMore"])
        rows = first["records"] + second["records"]
        self.assertEqual(len({r["id"] for r in rows}), PAGE_SIZE + 2)
        self.assertNotIn("private", str(rows))
        self.assertTrue(any(r.get("submitted") is False and r["detail"] == "签到服务连接失败" for r in rows))
        self.assertFalse(project_ledger(ext, PHONES, set(), dict(args, phone="4567"), SCOPE)["records"])
        self.assertFalse(project_ledger(ext, PHONES, set(), dict(args, day="2026-12-30"), SCOPE)["records"])

    def test_attempt_outcome_is_independent_of_reconciliation_and_team_snapshots(self):
        run = dict(time=NOW, state="success", submitted=True, attempts=[
            dict(index=1, sent_at=NOW, state="uncertain", code="UPSTREAM_NETWORK", message="private"),
            dict(index=2, sent_at=NOW, state="terminal", code="PRIZE_NO_STOCK")])
        task = dict(kind="flash", login_id="a", enabled=True, clock="08:00", history=[run])
        data = dict(tasks=dict(t=task), team_awards=dict(a=dict(status=5, submitted=False, checked_at=NOW)),
                    team_joins=dict(a=dict(month="202612", state="joined")))
        ext = dict(checkin_scheduler=SimpleNamespace(lock=RLock(), data=data))
        result = project_ledger(ext, PHONES, set(), {"mode": "logs"}, SCOPE)
        parts = {r["sequence"]: r for r in result["records"] if "sequence" in r}
        self.assertEqual(parts[1]["state"], "unknown")
        self.assertEqual(parts[2]["detail"], "本场奖品已抢完")
        self.assertEqual(len(result["records"]), 5)
        self.assertEqual(result["records"][-1]["at"], "")
        self.assertNotIn("private", str(result))
        self.assertEqual(len(project_ledger(ext, PHONES, set(), {}, SCOPE)["records"]), 1)
