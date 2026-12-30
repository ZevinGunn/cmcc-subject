"""Only the workspace scheduler can start Wednesday coupon runs in cookie-app."""
import copy
import re
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from werkzeug.test import Client

from server import create_app, gateway
from core.transport import current_feature


class RechargeArchiveTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = create_app(data_dir=tmp.name, recharge_data_dir=tmp.name + '/recharge')
        self.recharge = self.app.extensions['recharge_app']
        self.scheduler = self.recharge.extensions['scheduler']
        self.addCleanup(self.scheduler.stop, wait=True)
        self.client = Client(gateway(self.app, 'fixture'))
        self.headers = {'X-Module-Key': 'fixture'}
        self.peer = {'REMOTE_ADDR': '127.0.0.1'}

    def read(self, path):
        r = self.client.get('/recharge/' + path, headers=self.headers, environ_overrides=self.peer)
        self.addCleanup(r.close)
        self.assertEqual(r.status_code, 200)
        return r

    def test_daily_tick_with_lease_no_weekly_dispatch_no_history_writes(self):
        pool = self.app.extensions["account_pool"]
        with patch.object(pool, "_on_credential_rotated", []):
            login = pool.upsert_account(phone="19900001234", cookie="JSESSIONID=fixture-only")
        scheduler = self.scheduler
        account = scheduler.manager.get()
        account.pool_login_id = login.id
        when = '2026-12-23T08:00:00+08:00'
        # A past-due managed job would be dispatched on every old service startup.
        scheduler.jobs[account.id] = dict(enabled=True, managed=True, weekly=True, state='waiting',
                                          account_id=account.id, run_at=when, next_run_at=when,
                                          history=[dict(time=when, message='old receipt')])
        original = copy.deepcopy(scheduler.jobs)
        with patch.object(scheduler, '_start_worker', side_effect=AssertionError('old claim started')), \
                patch.object(scheduler, '_save', side_effect=AssertionError('changed old jobs')), \
                patch.object(scheduler.daily, 'tick', side_effect=lambda: self.assertTrue(current_feature.get().allowed())) as tick:
            scheduler.tick()
            with patch.object(self.app.extensions['feature_control'], 'enabled', return_value=False):
                scheduler.tick()
            tick.assert_called_once()
            data = self.read('api/accounts').json
            self.assertFalse(data['automatic'])
            self.assertFalse(data['jobs'][account.id]['enabled'])
            self.assertEqual(data['jobs'][account.id]['history'], original[account.id]['history'])
            result = self.client.get('/internal/activity-ledger?slug=recharge',
                                     headers={**self.headers, 'X-Directory-Scope': 'a' * 32},
                                     environ_overrides=self.peer).json
            self.assertEqual(result['unavailable'], [])
            self.assertEqual({p['taskKind']: p['enabled'] for p in result['plans']},
                             {'周三抢券': False, '充值日打卡': True})
            self.assertTrue(any(r['taskKind'] == '抢券过程' for r in result['records']))
            self.assertEqual(scheduler.jobs, original)

    def test_history_ui_and_old_write_paths(self):
        page = self.read('').text
        self.assertIn('旧抢券计划已停用', page)
        self.assertIn('wed-checkin-settings', page)
        self.assertNotIn('wed-claim-now', page)
        self.assertNotIn('wed-stop-selected', page)
        script = self.read('static/workspace.js-asset').text
        self.assertNotIn('/api/schedules', script)
        self.assertNotIn('07:55', script)
        self.assertIn('wed-detail-history', script)
        self.assertIn('/api/checkin/settings', script)
        token = re.search(r'name="csrf-token" content="([^"]+)"', page).group(1)
        post = dict(headers={**self.headers, 'X-CSRF-Token': token}, json={}, environ_overrides=self.peer)
        self.assertEqual(self.client.post('/recharge/api/claim', headers=self.headers,
                                          environ_overrides=self.peer, json={}).status_code, 403)
        for path in ('claim', 'schedules', 'schedules/run-now', 'schedules/cancel'):
            r = self.client.post('/recharge/api/' + path, **post)
            self.assertEqual((r.status_code, r.json['code']), (409, 'WEEKLY_CLAIMS_MOVED'))
        with patch.object(self.app.extensions['feature_control'], 'enabled', return_value=False):
            self.assertEqual(self.client.post('/recharge/api/claim', **post).status_code, 403)
        post['json'] = {'enabled': False, 'time': '00:22'}
        self.assertEqual(self.client.post('/recharge/api/checkin/settings', **post).status_code, 200)
        self.assertEqual(self.read('api/checkin').json['settings'], post['json'])
