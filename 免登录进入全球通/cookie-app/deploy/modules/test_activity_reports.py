from datetime import datetime
from threading import RLock
from types import SimpleNamespace
from unittest import TestCase

from activity_reports import activity_snapshot, BEIJING


def scheduler(**data):
    return SimpleNamespace(lock=RLock(), load_error=False, running=set(), data=data)


class ActivitySnapshotTests(TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 29, 8, 30, tzinfo=BEIJING)
        self.rows = [dict(id=a, phone_masked=f"199****000{i}", logged_in=a != "c", status="active",
                          breaker=dict(state="closed")) for i, a in enumerate("abc")]
        self.sign = scheduler(tasks={a: dict(login_id=a, kind="signin", enabled=True, clock="08:30")
                                     for a in "abc"}, observations={"a": dict(date="20261229", today_state="signed")},
                              daily={"b:signin:20261229": dict(state="failed")})
        self.welfare = scheduler(settings=dict(enabled=True, time="08:30", login_ids=["a", "b", "c"]),
                                 records={"a": dict(date="2026-12-29", state="already_done"),
                                          "b": dict(date="2026-12-28", state="completed")})
        self.host = SimpleNamespace(lock=RLock(), platforms={"lingxi-welfare": dict(controller=SimpleNamespace(scheduler=self.welfare))})
        self.ext = dict(plugin_host=self.host, checkin_scheduler=self.sign)

    def snapshot(self, now=None):
        return activity_snapshot(self.ext, self.rows, now or self.now)

    def test_wait_for_each_schedule_and_only_use_current_day(self):
        self.assertFalse(self.snapshot(self.now.replace(minute=29))["finished"])
        expected = {"a": "done", "b": "failed", "c": "auth"}
        self.assertEqual(self.snapshot()["finished"], {"checkin": expected})
        self.welfare.data["records"]["b"].update(date="2026-12-29", state="failed", uncertain=True)
        self.welfare.running.add("a")
        self.assertNotIn("welfare", self.snapshot()["finished"])
        self.welfare.running.clear()
        self.assertEqual(self.snapshot()["finished"]["welfare"], dict(expected, b="unknown"))
        self.sign.data["tasks"]["b"].update(state="running")
        self.assertNotIn("checkin", self.snapshot()["finished"])
        self.assertFalse(self.snapshot(self.now.replace(day=30))["finished"])

    def test_disabled_features_invalid_accounts_and_extra_signins(self):
        self.ext["feature_control"] = SimpleNamespace(enabled=lambda key: key not in ("lingxi-welfare", "checkin"))
        self.ext["star_day_scheduler"] = scheduler(settings=dict(signin_enabled=True), accounts={
            "a": dict(observation=dict(date="20261229", today_state="signed")),
            "b": dict(observation=dict(date="20261228", today_state="signed"))})
        self.host.platforms["wechat-checkin"] = dict(controller=SimpleNamespace(scheduler=scheduler(
            settings=dict(enabled=True), attempts={}, observations={"b": dict(sign_date="2026-12-29", today_signed=True)})))
        snapshot = self.snapshot()
        self.assertEqual(snapshot["valid"], ["a", "b"])
        self.assertFalse(snapshot["finished"])
        self.assertEqual(snapshot["activities"], {"star-day": {"a": "done", "b": "unknown"},
                                                   "wechat-checkin": {"a": "unknown", "b": "done"}})

    def test_noon_flash_is_independent_of_signin_and_yesterdays_award(self):
        self.sign.data["tasks"]["flash"] = dict(kind="flash", enabled=True, login_id="a")
        daily = self.sign.data["daily"]
        daily["a:flash:20261228T120000"] = dict(state="success")
        self.assertEqual(self.snapshot()["activities"]["flash"]["a"], "pending")
        daily["a:flash:20261229T120000"] = dict(state="success", uncertain=True)
        self.assertEqual(self.snapshot()["activities"]["flash"]["a"], "unknown")
        daily["a:flash:20261229T120000"]["uncertain"] = False
        self.assertEqual(self.snapshot()["activities"]["flash"]["a"], "done")
