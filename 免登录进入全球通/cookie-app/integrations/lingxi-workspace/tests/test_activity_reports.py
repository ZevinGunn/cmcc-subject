from datetime import datetime, timedelta
from pathlib import Path
from unittest import TestCase
from unittest.mock import Mock, patch

from test_workspace import MemoryStore, Engine
from activity_reports import ActivityReports, noon_text
from campaign import BEIJING, Campaigns


class ActivityReportTests(TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 29, 12, tzinfo=BEIJING)
        self.store = MemoryStore()
        self.store.report_tasks = Mock(return_value=[])
        self.campaigns = Campaigns(Engine(self.store, "fixture"))
        self.health = Mock()
        self.reports = ActivityReports(self.campaigns, self.health, {"port": 1000, "serviceKey": "fixture"}, Path("."))
        self.snapshot = dict(day="2026-12-29", phones={"m": "199****0123"}, valid=["m"],
                             finished={"welfare": {"m": "done"}, "checkin": {"m": "failed"}},
                             activities={"checkin": {"m": "failed"}, "welfare": {"m": "done"}})
        self.directory = {"numbers": [
            dict(id="one", health="valid", phoneMasked="199****0123", sources=[{"id": "w"}, {"id": "x", "moduleAccountId": "m"}]),
            dict(id="two", health="valid", phoneMasked="199****0123", sources=[{"id": "other"}]),
            dict(id="bad", health="login_required", phoneMasked="199****9999", sources=[{"id": "expired"}])]}
        self.health.directory.return_value = self.directory
        self.evidence = {"unavailable": [], "recharge": []}
        for p in (patch.object(Path, "read_text", return_value="fixture"),
                  patch("activity_reports.activity_directory", return_value=self.evidence)):
            p.start()
            self.addCleanup(p.stop)

    def notices(self):
        return self.store.list("notification", "admin")

    @patch("activity_reports.read_local")
    def test_before_noon_after_noon_and_restart(self, read):
        self.store.put("account", "w", "admin", {"sourceId": "app"})
        read.side_effect = lambda port, path, headers: self.snapshot if port == 5586 else dict(
            day="2026-12-29", rows=[dict(accountId="w", slug="daily-gold", state="done")])
        self.reports.tick("admin", self.now - timedelta(seconds=1))
        self.assertEqual(len(self.notices()), 2)
        self.assertIn("失败 1", self.notices()[1]["content"])
        self.health.directory.assert_not_called()
        self.reports.tick("admin", self.now, [dict(slug="cloud", id="app", state="done")])
        with patch("activity_reports.read_local", side_effect=AssertionError) as unused:
            ActivityReports(self.campaigns, self.health, {}, Path(".")).tick("admin", self.now)
            unused.assert_not_called()
        self.assertEqual(len(self.notices()), 3)
        message = self.notices()[-1]["content"]
        self.assertIn("有效账号 2", message)
        self.assertIn("199****0123  3/4", message)
        self.assertIn("199****0123  暂无适用活动", message)
        self.assertNotIn("9999", message)
        self.assertNotIn("fixture", message)

    @patch("activity_reports.read_local", side_effect=TimeoutError)
    def test_missing_source_retries_then_marks_missing(self, read):
        self.reports.tick("admin", self.now)
        self.assertFalse(self.notices())
        self.reports.tick("admin", self.now + timedelta(minutes=5))
        notice, = self.notices()
        self.assertIn("暂未取得记录", notice["content"])
        self.assertNotIn("完成 0", notice["content"])

    def test_tests_ordinary_replies_and_previous_day_are_not_success(self):
        task = dict(kind="burst", accountId="w", state="completed", campaignDate="2026-12-29", burstResults=[
            dict(number=1, state="completed", output="你好")])
        tasks = [task, dict(task, planId="test", isTest=True), dict(task, planId="old", campaignDate="2026-12-28")]
        content = noon_text(self.now, self.directory, {}, self.evidence, [], tasks, {})
        self.assertEqual(content.count("历史计划  完成"), 1)
        self.assertIn("有回复待确认 1", content)
        task["burstResults"].append(dict(number=2, state="completed", output="口令正确！"))
        self.assertIn("历史计划  完成 1/1", noon_text(self.now, self.directory, {}, self.evidence, [], tasks, {}))
