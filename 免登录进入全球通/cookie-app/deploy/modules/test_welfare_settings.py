"""Exercise selection, scheduling and storage without external calls."""
from datetime import datetime
from unittest import TestCase, main
from unittest.mock import Mock

from server import WorkspaceScheduler
from activities.lingxi_welfare.scheduler import WelfareError
from core.config import SHANGHAI


class SettingsTest(TestCase):
    def setUp(self):
        self.ids = [str(i) for i in range(34)]
        self.rows = [dict(id=i, status="active", logged_in=True, breaker={"state":"closed"}, phone_masked="199****"+str(i).zfill(4)) for i in self.ids]
        self.store = Mock()
        self.store.load_activity_data.return_value = None
        self.clock = datetime(2026, 12, 12, 10, 0, tzinfo=SHANGHAI)
        self.client = Mock()
        self.client.run_checkin.return_value = dict(state="completed", message="fixture")
        self.scheduler = self.make()

    def make(self):
        return WorkspaceScheduler(self.store, accounts=lambda: self.rows, now=lambda: self.clock,
                                  credentials=lambda aid: {}, client_factory=lambda _: self.client)

    def test_manual_selection_and_restart(self):
        s = self.scheduler
        s.update_settings(dict(auto_claim=False))
        result = s.run(login_ids=self.ids + self.ids[:1], save_selection=True)
        s.worker_thread.join(5)
        self.assertFalse(s.worker_thread.is_alive())
        self.assertEqual(result["login_ids"], self.ids)
        self.assertEqual(self.client.run_checkin.call_count, 34)
        self.assertTrue(all(not c.kwargs["auto_claim"] for c in self.client.run_checkin.call_args_list))
        self.store.load_activity_data.return_value = self.store.save_activity_data.call_args.args[1]
        loaded = self.make()
        self.assertEqual(loaded.status()["settings"]["login_ids"], self.ids)
        loaded.tick()
        self.assertIsNone(loaded.worker_thread)

    def test_write_failure_and_retry(self):
        s = self.scheduler
        old = s.status()["settings"]
        self.store.save_activity_data.side_effect = OSError("disk full")
        for operation in [lambda: s.update_settings(dict(enabled=False)),
                          lambda: s.run(login_ids=self.ids, save_selection=True)]:
            with self.assertRaises(WelfareError) as error:
                operation()
            self.assertEqual(error.exception.code, "SAVE_FAILED")
            self.assertEqual(s.status()["settings"], old)
            self.assertFalse(s.running)
            self.assertIsNone(s.worker_thread)
        self.store.save_activity_data.side_effect = None
        self.assertFalse(s.update_settings(dict(enabled=False))["settings"]["enabled"])

    def test_schedule_filters(self):
        s = self.scheduler
        s.update_settings(dict(login_ids=self.ids[:4], time="10:01", enabled=True))
        s.tick()
        self.assertIsNone(s.worker_thread)
        self.clock = self.clock.replace(minute=1)
        self.rows[0]["status"] = "expired"
        for aid, state in zip(self.ids[1:3], ("failed", "already_done")):
            s.data["records"][aid] = dict(date="2026-12-12", state=state)
        s.tick()
        s.worker_thread.join(5)
        self.assertEqual(self.client.run_checkin.call_count, 1)
        self.assertEqual(s.data["records"]["3"]["state"], "completed")
        self.assertEqual(s.status()["settings"]["login_ids"], self.ids[:4])

    def test_no_implicit_targets(self):
        s = self.scheduler
        s.update_settings(dict(login_ids=["1"], time="00:00", enabled=True))
        self.rows.pop(1)
        s.tick()
        self.assertIsNone(s.worker_thread)
        s.forget("1")
        s.tick()
        self.assertIsNone(s.worker_thread)
        with self.assertRaises(WelfareError):
            s.run()
        self.client.run_checkin.assert_not_called()

    def test_all_accounts_and_history_remain_visible_when_authorization_changes(self):
        s = self.scheduler
        s.update_settings(dict(login_ids=self.ids[:4]))
        s.data['records']['1'] = dict(date='2026-12-12', state='completed', message='合成历史记录')
        self.rows[1].update(status='degraded', message='自动续期待确认（214201）')
        self.rows[2].update(status='risk_blocked', logged_in=False, message='请在 App 核验（214102）')
        self.rows[3].update(status='login_required', logged_in=False)
        result = s.status()
        self.assertEqual(len(result['accounts']), 34)
        by_id = {row['id']: row for row in result['accounts']}
        self.assertFalse(by_id['1']['eligible'])
        self.assertEqual(by_id['1']['availability_label'], '续期待确认')
        self.assertEqual(by_id['1']['record']['message'], '合成历史记录')
        self.assertTrue(by_id['1']['chosen'])
        self.assertEqual(by_id['2']['availability_label'], '需 App 核验')
        self.assertEqual(s.status()['settings']['login_ids'], self.ids[:4])
        self.client.run_checkin.assert_not_called()
        self.rows[1].update(status='active', message='已恢复')
        self.assertTrue(s.status()['accounts'][1]['eligible'])
        self.assertEqual(len(s.status()['accounts']), 34)
        self.client.run_checkin.assert_not_called()

    def test_manual_force_cannot_send_to_ineligible_visible_accounts(self):
        s = self.scheduler
        self.rows[0].update(status='degraded')
        self.rows[1].update(status='risk_blocked', logged_in=False)
        self.rows[2].update(breaker={'state':'open'})
        self.rows[3].update(logged_in=False)
        result = s.run(login_ids=self.ids[:5], force=True)
        s.worker_thread.join(5)
        self.assertEqual(result['login_ids'], ['4'])
        self.assertEqual(self.client.run_checkin.call_count, 1)

    def test_state_is_rechecked_before_each_account_and_preserves_record(self):
        s = self.scheduler
        row = s._account_rows()[0]
        s.data['records']['0'] = dict(state='completed', message='历史不变')
        self.rows[0].update(status='degraded')
        s._run_one('0', row, '2026-12-12')
        self.client.run_checkin.assert_not_called()
        self.assertEqual(s.data['records']['0']['message'], '历史不变')

    def test_directory_does_not_expose_extra_credentials(self):
        self.rows[0].update(cookie='private-cookie', token='private-token', profile={'private':True})
        self.assertNotIn('private', str(self.scheduler.status()))


if __name__ == "__main__":
    main()
