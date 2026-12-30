import json
from pathlib import Path
import sqlite3
import sys
from threading import RLock
from types import SimpleNamespace
from unittest import TestCase

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from activity_ledger import PAGE_SIZE, Projection, project_ledger
from recharge_logs import collect_requests
sys.path.pop(0)


NOW = "2026-12-30T07:59:57+08:00"
PHONES = {"a": "19900001234", "b": "19999991234", "c": "18800005678"}


class RechargeLogTests(TestCase):
    def setUp(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE requests(run_id TEXT,account_id TEXT,sequence INTEGER,payload TEXT,"
                   " PRIMARY KEY(run_id,account_id,sequence))")
        self.controller = SimpleNamespace(db=db, lock=RLock())
        self.runs = {"private-run": dict(plan_id="private-plan", run_at=NOW, mode="plan", state="running")}

    def request(self, seq, code, aid="a", run="private-run", **fields):
        item = dict(sent_at=NOW, received_at=NOW, duration_ms=34.77, code=code, message="private receipt",
                    response={"code": code, "http_status": 200, "token": "private token"})
        item.update(fields)
        self.controller.db.execute("INSERT INTO requests VALUES(?,?,?,?)", (run, aid, seq, json.dumps(item)))

    def logs(self, limit=200, **query):
        view = Projection("x" * 32, PHONES, set(PHONES), set(), query)
        view.slug = "recharge"
        collect_requests(view, self.controller, {"legacy": "a"}, self.runs, query, limit)
        result = list(view.records.values())
        self.assertNotIn("private", str(result))
        for phone in PHONES.values():
            self.assertNotIn(phone, str(result))
        return result

    def test_receipt_fields_and_incomplete_live_requests(self):
        self.request(1, "160001")
        self.request(2, "160002")
        self.request(3, "0", response={"success": True, "code": "0", "prizes": ["private"]})
        self.request(4, "0")
        self.request(5, "UPSTREAM_NETWORK")
        self.request(6, None, received_at=None, duration_ms=None)
        self.request(7, PHONES["b"])
        self.request(8, "0", response={"success": 1})
        self.request(9, "0", response={"success": True, "code": "160002"})
        self.request(10, "GWT_LIMITED")
        rows = {r["sequence"]: r for r in self.logs()}
        self.assertEqual([rows[i]["state"] for i in range(1, 11)], [
            "failed", "failed", "done", "unknown", "unknown", "running", "unknown", "unknown", "unknown", "failed"])
        self.assertEqual(rows[2]["code"], "160002")
        self.assertIn("库存", rows[2]["detail"])
        self.assertEqual(rows[3]["durationMs"], 35)
        self.assertEqual(rows[3]["batch"], NOW)
        self.assertTrue(rows[3]["submitted"])
        self.assertNotIn("durationMs", rows[6])
        self.assertNotIn("code", rows[7])
        self.assertNotIn("submitted", rows[6])
        self.runs["private-run"]["state"] = "interrupted"
        self.assertEqual(next(r for r in self.logs() if r["sequence"] == 6)["state"], "unknown")

    def test_live_response_replaces_matching_intent_only(self):
        self.request(1, None, received_at=None, duration_ms=None)
        intent, = self.logs()
        self.assertEqual(intent["state"], "running")
        self.controller.db.execute("UPDATE requests SET payload=?", (json.dumps(dict(
            sent_at=NOW, received_at="2026-12-30T07:59:58+08:00", code="0", duration_ms=1000,
            response={"success": True, "code": "0"})),))
        final, = self.logs()
        self.assertEqual((final["id"], final["at"]), (intent["id"], NOW))
        self.assertEqual((final["state"], final["durationMs"]), ("done", 1000))

    def test_legacy_aliases_filters_and_stable_paging_for_tied_sends(self):
        self.runs["legacy"] = dict(run_at=NOW, mode="test", state="completed")
        for aid in PHONES:
            for seq in range(1, 151):
                self.request(seq, "160002", aid)
        self.request(1, "160001", "legacy", "legacy", sent_at="2026-12-29T23:59:59Z")
        filters = dict(phone="1234", day="2026-12-30")
        all_rows = self.logs(500, **filters)
        self.assertEqual(len(all_rows), 301)
        latest = sorted(self.logs(201, **filters), key=lambda r: (r["at"], r["id"]), reverse=True)
        expected = sorted(all_rows, key=lambda r: (r["at"], r["id"]), reverse=True)
        self.assertEqual(latest, expected[:201])
        self.assertEqual(latest[0]["taskKind"], "抢券测试请求")
        self.assertEqual(latest[0]["phoneMasked"], "199****1234")
        self.assertEqual(len(self.logs(phone="78")), 150)
        self.assertFalse(self.logs(phone="9999"))
        self.assertFalse(self.logs(day="2026-12-29"))

    def test_logs_join_summaries_without_altering_normal_ledger_or_source(self):
        db = self.controller.db
        db.executescript("CREATE TABLE runs(id,payload); CREATE TABLE accounts(run_id,account_id,payload);")
        db.execute("INSERT INTO runs VALUES(?,?)", ("private-run", json.dumps(self.runs["private-run"])))
        for aid in ("a", "b"):
            account = dict(state="failed", submissions=110, message="private", last_received_at=NOW)
            db.execute("INSERT INTO accounts VALUES(?,?,?)", ("private-run", aid, json.dumps(account)))
            for seq in range(1, 111):
                self.request(seq, "160002", aid)
        db.execute("PRAGMA query_only=ON")
        self.controller.plans = lambda: []
        scheduler = SimpleNamespace(lock=RLock(), jobs={}, plan_controller=self.controller,
                                    manager=SimpleNamespace(lock=RLock(), accounts={}))
        ext = {"recharge_app": SimpleNamespace(extensions={"scheduler": scheduler})}

        def read(**query):
            result = project_ledger(ext, PHONES, set(PHONES), {"slug": "recharge", **query}, "x" * 32)
            self.assertEqual(result["unavailable"], [])
            self.assertNotIn("private", str(result))
            return result

        self.assertEqual(len(read()["records"]), 2)
        first, second = read(mode="logs"), read(mode="logs", page=2)
        self.assertEqual(len(first["records"]), PAGE_SIZE)
        self.assertTrue(first["hasMore"])
        self.assertFalse(second["hasMore"])
        records = first["records"] + second["records"]
        self.assertEqual(len({r["id"] for r in records}), 222)
        self.assertEqual(sum("sequence" in r for r in records), 220)

    def test_preparation_uses_observed_time_not_future_dispatch_time(self):
        view = Projection("x" * 32, PHONES, set(PHONES), set(), {"mode": "logs"})
        view.slug = "recharge"
        run = dict(self.runs["private-run"], id="private-run", created_at="2026-12-30T07:49:57+08:00")
        prepared = "2026-12-30T07:50:12+08:00"
        view.recharge_result("a", run, dict(state="armed", prepared_at=prepared))
        view.recharge_result("b", run, dict(state="failed", checked_at=prepared))
        view.recharge_result("c", run, dict(state="waiting"))
        self.assertCountEqual([r["at"] for r in view.records.values()], [prepared, prepared, run["created_at"]])
        self.assertTrue(all(r["batch"] == NOW for r in view.records.values()))
        view.records.clear()
        view.recharge_result("a", run, dict(state="failed", prepared_at=prepared, last_received_at=NOW))
        self.assertCountEqual([(r["at"], r["state"]) for r in view.records.values()],
                              [(prepared, "done"), (NOW, "failed")])

    def test_two_exchanges_are_distinct_from_the_final_outcome(self):
        view = Projection("x" * 32, PHONES, set(PHONES), set(), {"mode": "logs"})
        view.slug = "recharge"
        run = dict(self.runs["private-run"], id="private-run")
        first, second = "2026-12-30T07:50:01+08:00", "2026-12-30T07:55:02+08:00"
        view.recharge_result("a", run, dict(state="success", prepared_at=second, last_received_at=NOW, warmups={
            "initial": dict(checked_at=first, state="failed", exchange_ok=False,
                            message="private session", last_code="UPSTREAM_NETWORK"),
            "refresh": dict(checked_at=second, prepared_at=second, state="armed", exchange_ok=True)}))
        rows = list(view.records.values())
        self.assertEqual([(r["at"], r["state"]) for r in rows], [(first, "failed"), (second, "done"), (NOW, "done")])
        self.assertIn("换票失败", rows[0]["detail"])
        self.assertIn("换票成功", rows[1]["detail"])
        self.assertFalse(rows[1]["submitted"])
        self.assertNotIn("private", str(rows))

    def test_expired_app_is_not_an_exchange_or_a_draw(self):
        view = Projection("x" * 32, PHONES, set(PHONES), set(), {"mode": "logs"})
        view.slug = "recharge"
        run = dict(self.runs["private-run"], id="private-run", mode="test")
        error = dict(checked_at=NOW, state="failed", exchange_ok=None, last_code="420000")
        view.recharge_result("a", run, dict(error, submissions=0, warmups={"test": error}))
        warm, end = view.records.values()
        self.assertEqual((warm["state"], end["state"]), ("auth", "auth"))
        self.assertIn("未换票", warm["detail"])
        self.assertIn("重新登录", end["detail"])
        self.assertFalse(end["submitted"])

    def test_no_submission_whitelists_only_fixed_local_decisions(self):
        view = Projection("x" * 32, PHONES, set(PHONES), set(), {"mode": "logs"})
        view.slug = "recharge"
        run = dict(self.runs["private-run"], id="private-run", created_at="2026-12-30T07:49:57+08:00")
        view.recharge_result("a", run, dict(state="skipped", submissions=0, message="开抢前复核超时，未提交"))
        view.recharge_result("b", run, dict(state="failed", submissions=0, last_code="APP_LOGIN_REQUIRED",
                                           message="账号中心登录无效，未参与 private"))
        first, second = view.records.values()
        self.assertFalse(first["submitted"])
        self.assertEqual(first["detail"], "开抢前复核超时，未提交")
        self.assertEqual(second["code"], "APP_LOGIN_REQUIRED")
        self.assertNotIn("private", str(view.records))
