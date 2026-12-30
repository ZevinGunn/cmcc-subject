from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from server import ActivityBridge, create_app
from checkin_recovery import WorkspaceCheckinScheduler, recovery_accounts
from modules.checkin.scheduler import CheckinTaskError


class CheckinRecoveryTest(TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.boot()
        # Import fixtures without activating unrelated plugin restoration workers.
        with patch.object(self.pool, "_on_credential_rotated", []):
            account = self.pool.upsert_account(phone="19900001001", cookie="JSESSIONID=fixture")
        self.aid = account.id
        account.status = "degraded"
        self.pool.storage.save_account(account)
        data = self.scheduler.data
        for aid in (self.aid, "deleted"):
            task = self.scheduler._task(data, aid, "signin")
            task["clock"] = "09:35"
            record = dict(time="2026-12-25T10:00:00+08:00", state="signed", submitted=True)
            task["history"] = [record]
            data["observations"][aid] = dict(date="20261225", today_state="signed")
            data["daily"][aid + ":signin:20261225"] = record
        self.scheduler._commit(data)

    def boot(self):
        app = create_app(data_dir=self.tmp.name, recharge_data_dir=self.tmp.name + "/recharge")
        self.addCleanup(app.extensions["stop_background"], wait=True)
        self.pool = app.extensions["account_pool"]
        self.scheduler = app.extensions["checkin_scheduler"]

    def test_preserves_history_without_enabling_degraded_account(self):
        self.boot()
        self.assertFalse(self.scheduler.load_error)
        data = self.scheduler.data
        task, = data["tasks"].values()
        self.assertEqual((task["login_id"], task["clock"]), (self.aid, "09:35"))
        self.assertEqual(task["history"][0]["state"], "signed")
        self.assertEqual(list(data["observations"]), [self.aid])
        self.assertEqual(list(data["daily"]), [self.aid + ":signin:20261225"])
        self.assertEqual(self.scheduler.accounts(), [])
        self.assertEqual(ActivityBridge(self.pool).public(), [])
        with patch.object(self.scheduler.executor, "submit") as submit:
            self.scheduler.check_startup()
            with self.assertRaises(CheckinTaskError):
                self.scheduler.run([self.aid])
            submit.assert_not_called()

    def test_real_removal_still_forgets_task_and_history(self):
        self.boot()
        self.assertTrue(self.pool.remove(self.aid))
        for key in ("tasks", "daily", "observations"):
            self.assertEqual(self.scheduler.data[key], {})
        self.boot()
        for key in ("tasks", "daily", "observations"):
            self.assertEqual(self.scheduler.data[key], {})

    def test_unreadable_directory_does_not_prune_or_leave_filter_bypassed(self):
        self.pool.load_error = "unavailable"
        storage = self.scheduler.storage
        before = storage.load_checkin_data()
        with patch.object(storage, "save_checkin_data") as save:
            scheduler = WorkspaceCheckinScheduler(None, ActivityBridge(self.pool).public, storage=storage)
            self.addCleanup(scheduler.shutdown)
            self.assertTrue(scheduler.load_error)
            save.assert_not_called()
        self.assertIsNone(recovery_accounts(self.pool))
        self.assertEqual(storage.load_checkin_data(), before)
