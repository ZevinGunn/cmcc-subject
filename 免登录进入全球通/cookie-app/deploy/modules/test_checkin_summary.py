from copy import deepcopy
from datetime import datetime, timedelta
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from werkzeug.test import Client

from checkin_summary import BEIJING
from server import create_app, gateway


class CheckinSummaryTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = create_app(data_dir=tmp.name, recharge_data_dir=tmp.name + "/recharge")
        self.addCleanup(self.app.extensions["stop_background"])
        self.client = Client(gateway(self.app, "fixture"))
        self.pool = self.app.extensions["account_pool"]
        self.scheduler = self.app.extensions["checkin_scheduler"]
        self.now = datetime(2026, 12, 31, 23, 59, tzinfo=BEIJING)
        self.scheduler.now = lambda: self.now
        self.rows = [
            dict(id="A", phone_masked="199****7890", name="19911117890", status="active",
                 logged_in=True, breaker={"state": "closed"}),
            dict(id="B", phone_masked="199****7890", status="login_required"),
        ]
        self.pool.list_public = lambda: self.rows

    def read(self, query=""):
        return self.client.get("/api/checkin/summary" + query, headers={"X-Module-Key": "fixture"},
                               environ_overrides={"REMOTE_ADDR": "127.0.0.1"})

    def test_read_does_not_refresh_or_create_tasks_and_preserves_inactive_rows(self):
        data = self.scheduler.data
        data["observations"] = {
            "A": dict(date="20261231", today_state="unsigned", month_count=0),
            "B": dict(date="20261231", today_state="signed", month_count=6),
        }
        before = deepcopy(data)
        with patch.object(self.scheduler, "status") as status, \
                patch.object(self.scheduler.executor, "submit") as submit:
            result = self.read()
            self.assertEqual(result.status_code, 200)
            self.assertTrue(result.cache_control.no_store)
            a, b = result.json["accounts"]
            self.assertEqual((a["today_state"], a["month_count"], a["eligible"]), ("unsigned", 0, True))
            self.assertEqual((b["today_state"], b["month_count"], b["eligible"]), ("signed", 6, False))
            self.now += timedelta(minutes=1)
            midnight = self.read().json
            self.assertEqual(midnight["day"], "2027-01-01")
            self.assertEqual(midnight["accounts"][1]["today_state"], "unknown")
            self.assertIsNone(midnight["accounts"][1]["month_count"])
            self.assertEqual(data, before)
            status.assert_not_called()
            submit.assert_not_called()

    def test_only_signin_history_for_this_identity_is_returned(self):
        stamp = self.now.isoformat()
        self.scheduler.data["tasks"] = {
            "old": dict(login_id="A", kind="signin", history=[
                dict(time=stamp, state="failed", message="private", attempts=[{"note": "private"}])]),
            "current": dict(login_id="A", kind="signin", enabled=True, state="running",
                            history=[dict(time="2026-12-31T15:59:05Z", state="private", submitted=True)]),
            "other": dict(login_id="B", kind="signin", history=[dict(time=stamp, state="signed")]),
            "flash": dict(login_id="B", kind="flash", enabled=True, history=[dict(time=stamp, state="failed")]),
            "removed": dict(login_id="missing", kind="signin", history=[dict(time=stamp, state="signed")]),
        }
        result = self.read()
        a, b = result.json["accounts"]
        self.assertEqual([x["state"] for x in a["history"]], ["submitted", "failed"])
        self.assertEqual(a["history"][0]["time"], "2026-12-31T23:59:05.000+08:00")
        self.assertEqual((a["running"], a["signin_enabled"]), (True, True))
        self.assertEqual([x["state"] for x in b["history"]], ["signed"])
        self.assertFalse(b["signin_enabled"])
        self.assertEqual(b["today_state"], "unknown")
        for private in (b"private", b"19911117890", b"attempts", b"missing"):
            self.assertNotIn(private, result.data)

    def test_auth_failure_before_submit_is_distinct_from_uncertain_write(self):
        stamp = self.now.isoformat()
        self.scheduler.data["tasks"] = {
            "a": dict(login_id="A", kind="signin", history=[dict(time=stamp, state="failed", submitted=False,
                      message="连接 APP 活动认证服务失败，请稍后重试 private=19911117890")]),
            "b": dict(login_id="B", kind="signin", history=[dict(time=stamp, state="failed", submitted=True,
                      uncertain=True, message="private=19911117890")]),
        }
        self.scheduler.data["observations"]["B"] = dict(date="20261231", today_state="unsigned")
        self.rows[1]["status"] = "degraded"
        for query in ("?latest=1", ""):
            result = self.read(query)
            a, b = result.json["accounts"]
            self.assertEqual(a["history"][0]["message"], "活动认证连接失败，未提交签到")
            self.assertEqual(a["authorization_note"], "")
            self.assertEqual(b["today_state"], "unknown")
            self.assertFalse(b["eligible"])
            self.assertIn("工作台会话维护失败", b["authorization_note"])
            self.assertIn("请勿重复签到", b["history"][0]["message"])
            self.assertNotIn(b"private", result.data)
            self.assertNotIn(b"19911117890", result.data)
        self.scheduler.data["observations"]["B"]["today_state"] = "signed"
        self.assertEqual(self.read().json["accounts"][1]["today_state"], "signed")

    def test_protection_and_authorization_are_not_signin_results(self):
        self.rows[0]["breaker"] = dict(state="cooldown", reason_message="private")
        self.scheduler.data["tasks"] = {
            "a": dict(login_id="A", kind="signin", history=[dict(time=self.now.isoformat(), state="failed",
                      submitted=False, message="unexpected private")]),
            "b": dict(login_id="B", kind="signin", history=[dict(time=self.now.isoformat(),
                      state="login_required", submitted=False, message="private")]),
        }
        result = self.read()
        a, b = result.json["accounts"]
        self.assertIn("官方核验", a["authorization_note"])
        self.assertIn("签到准备未完成", a["history"][0]["message"])
        self.assertIn("工作台需要重新登录", b["authorization_note"])
        self.assertIn("活动登录需核验", b["history"][0]["message"])
        self.assertNotIn(b"private", result.data)

    def test_bounded_log_and_invalid_fields(self):
        self.rows[0]["phone_masked"] = "19911117890"
        self.scheduler.data["observations"]["A"] = dict(
            date="20261230", today_state="signed", month_count=10, last_signin_at="not-a-date")
        records = [dict(time=(self.now - timedelta(minutes=i)).isoformat(), state="failed") for i in range(45)]
        self.scheduler.data["tasks"]["t"] = dict(login_id="A", kind="signin", history=records + [None, {}])
        a = self.read().json["accounts"][0]
        self.assertEqual(len(a["history"]), 30)
        self.assertEqual(a["history"][0]["time"], self.now.isoformat(timespec="milliseconds"))
        self.assertEqual((a["today_state"], a["month_count"]), ("unknown", 10))
        self.assertIsNone(a["last_signin_at"])
        self.assertNotIn("19911117890", a["phone_masked"])

    def test_summary_limits_logs_and_details_use_only_selected_account(self):
        self.scheduler.data["tasks"] = {
            key: dict(login_id=key, kind="signin", history=[
                {"time": (self.now - timedelta(minutes=i)).isoformat(), "state": "signed"}
                for i in range(40)])
            for key in ("A", "B")
        }
        brief = self.read("?latest=1").json["accounts"]
        self.assertEqual(len(brief), 2)
        self.assertTrue(all(len(a["history"]) == 1 and a["more_history"] for a in brief))
        detail = self.read("?account=B").json["accounts"]
        self.assertEqual([a["id"] for a in detail], ["B"])
        self.assertEqual(len(detail[0]["history"]), 30)
        self.assertFalse(detail[0]["more_history"])
        self.assertEqual(self.read("?account=missing").json["accounts"], [])

    def test_protected_disabled_and_unavailable(self):
        self.assertEqual(self.client.get("/api/checkin/summary").status_code, 403)
        with patch.object(self.app.extensions["feature_control"], "enabled", return_value=False):
            self.assertEqual(self.read().status_code, 403)
        for source in (self.pool, self.scheduler):
            with patch.object(source, "load_error", "private"):
                result = self.read()
                self.assertEqual(result.status_code, 503)
                self.assertNotIn(b"private", result.data)
