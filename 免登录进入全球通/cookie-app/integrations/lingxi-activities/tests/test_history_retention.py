"""A revoked workspace binding is unavailable, not a request to delete activity history."""
from datetime import timedelta
import time
import unittest
from unittest.mock import patch

import test_integration as fixtures


class HistoryRetentionTests(unittest.TestCase):
    # Reuse the synthetic encrypted store, owner and outbound network guard.
    setUp = fixtures.IntegrationTests.setUp
    get = fixtures.IntegrationTests.get
    attach = fixtures.IntegrationTests.attach
    verified_account = fixtures.IntegrationTests.verified_account
    activity_post = fixtures.IntegrationTests.activity_post

    def revoke(self):
        self.workspace.records["account", self.identity, "owner-a"]["state"] = "disabled"
        self.assertEqual(self.get("/integration/status").json["accounts"], [])
        runtime = self.host.runtime("owner-a")
        with self.assertRaisesRegex(Exception, "停用"):
            runtime.bridge.credentials(self.identity)

    def test_tick_retains_seven_day_and_gold_logs_without_dispatch(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        plugins = runtime.app.extensions["platform_manager"].platforms
        self.revoke()
        for slug in ("seven-day", "daily-gold"):
            with self.subTest(slug=slug):
                scheduler = plugins[slug]["controller"].scheduler
                records = [{"state": "ready"}] if slug == "daily-gold" else {"2026-12-29": {"signin": {"state": "signed"}}}
                scheduler.data["observations"][self.identity] = {"signed": True}
                scheduler.data["records"][self.identity] = records
                if slug == "daily-gold":
                    scheduler.data["config_check_after"] = (scheduler.now() + timedelta(hours=1)).isoformat()
                else:
                    scheduler.config_due = time.monotonic() + 60
                with patch.object(scheduler, "metadata", return_value={"active": True, "ended": False}), \
                        patch.object(scheduler.executor, "submit") as dispatch, \
                        patch.object(scheduler, "forget", side_effect=AssertionError("不能清理旧账号记录")):
                    scheduler.tick()
                    dispatch.assert_not_called()
                self.assertEqual(scheduler.data["records"][self.identity], records)
                self.assertFalse(scheduler.accounts())
        self.assertFalse(runtime.bridge.unified.public())
        self.assertFalse(self.get("/api/daily-gold/status").json["accounts"])

    def test_recharge_hidden_slot_retains_job_and_continuous_checkin(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        weekly = runtime.weekly_recharge.scheduler
        weekly.sync_automatic()
        slot = next(row for row in weekly.manager.accounts.values() if row.pool_login_id == self.identity)
        history = [{"state": "success", "time": "2026-12-23T08:00:00+08:00"}]
        self.assertNotIn(slot.id, weekly.jobs)
        # Existing installations can still have archived fixed jobs.
        weekly.jobs[slot.id] = {"enabled": True, "history": history}
        weekly.daily.data["records"][self.identity] = {"state": "done"}
        weekly.daily.data["settings"].update(enabled=True, time="00:00")
        self.revoke()
        with patch.object(weekly.daily.pool, "submit") as dispatch, patch.object(slot.client, "prizes") as prizes:
            weekly.daily.tick()
            response = self.get("/recharge/api/accounts")
            self.assertEqual(response.status_code, 200)
            self.assertFalse(response.json["accounts"])
            self.assertFalse(response.json["logins"])
            self.assertFalse(response.json["jobs"])
            self.assertFalse(response.json["checkin"]["records"])
            self.assertEqual(self.get("/recharge/api/prizes?account_id=" + slot.id).status_code, 404)
            self.assertEqual(self.get("/recharge/api/prizes").status_code, 404)
            prizes.assert_not_called()
            dispatch.assert_not_called()
        self.assertFalse(weekly.jobs[slot.id]["enabled"])
        self.assertTrue(weekly.jobs[slot.id]["blocked_login"])
        self.assertEqual(weekly.jobs[slot.id]["history"], history)
        self.assertEqual(weekly.daily.data["records"][self.identity]["state"], "done")
        self.assertFalse(weekly.shared_accounts())
        self.assertFalse(weekly.daily.accounts())

        # Explicit removal is different from a lost authorization. The old
        # pruning rules still apply once the actual activity login is gone.
        runtime.bridge.unified.forget(self.source["phone"])
        weekly.sync_automatic()
        weekly.daily.snapshots()
        self.assertNotIn(slot.id, weekly.jobs)
        self.assertNotIn(self.identity, weekly.daily.data["records"])

    def test_public_link_cannot_use_private_slot_by_its_recharge_id(self):
        self.verified_account()
        runtime = self.host.runtime("owner-a")
        weekly = runtime.weekly_recharge.scheduler
        slot = weekly.manager.get()
        slot.pool_login_id = self.identity
        result = self.activity_post("/api/monthly-coupon/settings", {"enabled": False, "login_ids": [self.identity]})
        self.assertEqual(result.status_code, 200)
        self.assertTrue(weekly.manager.snapshots())
        self.headers["X-Activities-Prefix"] = fixtures.service.PREFIX + "/public/9da856cb57ff"
        with patch.object(slot.client, "prizes") as prizes:
            self.assertEqual(self.get("/recharge/api/prizes?account_id=" + slot.id).status_code, 404)
            self.assertFalse(self.get("/recharge/api/accounts").json["accounts"])
            prizes.assert_not_called()
        self.assertTrue(weekly.manager.snapshots())
