from threading import Event, RLock
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock

from core.errors import GatewayError
from welfare_recovery import bind_activity_recovery, current_welfare_account


class WelfareRecoveryTests(TestCase):
    def setUp(self):
        self.scheduler = SimpleNamespace(busy_login=Mock(return_value=True), stop_event=Event())
        class Host:
            lock = RLock()
            def busy_login(self, aid):
                return True
        self.host = Host()
        self.other = Mock(return_value=False)
        self.host.platforms = {
            'own': {'controller': SimpleNamespace(scheduler=self.scheduler, busy_login=Mock(return_value=True))},
            'other': {'controller': SimpleNamespace(scheduler=object(), busy_login=self.other)},
        }
        self.builtin = Mock(return_value=False)
        self.pool = SimpleNamespace(lock=RLock(), _busy_checks=[self.host.busy_login, self.builtin],
            get_by_id=Mock(return_value=SimpleNamespace(phone='19900000000')),
            phone_lock=lambda phone: RLock(),
            refresh_account=Mock(return_value=SimpleNamespace(to_legacy_dict=lambda: {'cookie': 'fresh'})))
        self.app = SimpleNamespace(extensions={'account_pool': self.pool, 'plugin_host': self.host})
        self.original = Mock(return_value={'cookie': 'original'})
        self.legacy = {'cookie': 'stale', '_session_recover': self.original,
                       '_shared_lingxi_auth': Mock(return_value='shared')}
        self.callback = bind_activity_recovery(self.app, self.scheduler, 'aid', self.legacy)['_session_recover']

    def run_owned(self):
        marker = current_welfare_account.set('aid')
        try:
            return self.callback({'cookie': 'stale'})
        finally:
            current_welfare_account.reset(marker)

    def test_current_worker_recovers_only_self_and_keeps_callbacks(self):
        result = self.run_owned()
        self.assertEqual(result['cookie'], 'fresh')
        self.assertIs(result['_session_recover'], self.callback)
        self.assertIs(result['_shared_lingxi_auth'], self.legacy['_shared_lingxi_auth'])
        self.pool.refresh_account.assert_called_once_with('aid', force=True, stale_cookie='stale', allow_busy=True)
        self.original.assert_not_called()
        self.assertEqual(len(self.pool._busy_checks), 2)

    def test_other_plugin_and_builtin_busy_tasks_stop_recovery(self):
        for guard in (self.other, self.builtin):
            guard.return_value = True
            with self.assertRaises(GatewayError) as raised:
                self.run_owned()
            self.assertEqual(raised.exception.code, 'ACCOUNT_BUSY')
            self.pool.refresh_account.assert_not_called()
            guard.return_value = False

    def test_stop_and_finished_task_stop_recovery(self):
        self.scheduler.stop_event.set()
        with self.assertRaises(GatewayError):
            self.run_owned()
        self.scheduler.stop_event.clear()
        self.scheduler.busy_login.return_value = False
        with self.assertRaises(GatewayError):
            self.run_owned()
        self.pool.refresh_account.assert_not_called()

    def test_outside_worker_uses_normal_protection_and_upstream_errors_propagate(self):
        self.assertEqual(self.callback({'cookie': 'stale'}), {'cookie': 'original'})
        self.pool.refresh_account.assert_not_called()
        failure = GatewayError('official rejection', code='FIXTURE')
        self.pool.refresh_account.side_effect = failure
        with self.assertRaises(GatewayError) as raised:
            self.run_owned()
        self.assertIs(raised.exception, failure)
