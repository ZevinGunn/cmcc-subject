import copy
import re
from datetime import datetime, timedelta
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import test_integration as fixtures
from test_integration import WorkspaceFixture
from store import WorkspaceError
import service
from recharge.accounts import AccountManager
from recharge.cmcc import ActivityClient, ActivityError, SHANGHAI, parse_server_time
from recharge.plans import RechargePlans
from recharge.scheduler import ClaimScheduler
from weekly_recharge import WeeklyRecharge


TARGET = datetime(2026, 11, 25, 8, tzinfo=SHANGHAI)


class Clock:
    def __init__(self, current=TARGET - timedelta(minutes=10)):
        self.current = current
        self.elapsed = 0.0

    def now(self):
        return self.current + timedelta(seconds=self.elapsed)

    def advance(self, seconds):
        self.elapsed += seconds


class ClockEvent:
    def __init__(self, clock, cancel_at=None):
        self.clock, self.cancel_at = clock, cancel_at

    def is_set(self):
        return self.cancel_at is not None and self.clock.now() >= self.cancel_at

    def wait(self, seconds):
        self.clock.advance(seconds)
        return self.is_set()


class WednesdaySchedulerTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.network = patch('http_transport.requests.Session.request', side_effect=AssertionError('禁止运营商请求'))
        self.network.start()
        self.addCleanup(self.network.stop)
        self.clock = Clock()
        self.client = ActivityClient(profile_dir=Path(self.directory.name) / 'device')
        self.addCleanup(self.client.http.close)
        self.client.mode, self.client.const_id = 'app', 'fixture-device'
        self.client.server_now = self.clock.now
        self.client.renew_app_session = Mock()
        self.state = {'authenticated': True, 'device_ready': True, 'start_hour': 8, 'rd_status': 1, 'prize': None}
        self.client.refresh = Mock(side_effect=lambda **_: copy.deepcopy(self.state))
        self.sent = []

        def submit(endpoint, body=None):
            self.assertEqual(endpoint, 'drawPrize')
            self.sent.append(self.clock.now())
            return {'code': '0', 'msg': '领取成功', 'data': {'actPrizes': [{'name': '测试话费券'}]}}

        self.client.call = Mock(side_effect=submit)
        self.manager = AccountManager(default_client=self.client)
        self.account = self.manager.get()
        self.account.pool_login_id = 'source-a'
        self.pool = [{'id': 'source-a', 'status': 'active', 'credential_revision': 1, 'phone_masked': '199****0001'}]
        self.path = Path(self.directory.name) / 'schedules.json'
        self.scheduler = ClaimScheduler(self.manager, storage=self.path, now=self.clock.now)
        self.scheduler.until_coupon = True
        self.scheduler.configure_automatic(lambda: copy.deepcopy(self.pool), lambda _: self.account, Mock())
        self.scheduler.sync_automatic()

    def execute(self, cancellation=None):
        with patch('recharge.scheduler.time.monotonic', side_effect=lambda: self.clock.elapsed):
            self.scheduler._worker(self.account.id, TARGET, cancellation or ClockEvent(self.clock))
        return self.scheduler.jobs[self.account.id]

    def test_dispatch_at_0750_then_send_only_in_2800ms_window(self):
        self.clock.current = TARGET - timedelta(minutes=10, microseconds=1)
        with patch.object(self.scheduler, '_start_worker') as start:
            self.scheduler.tick()
            start.assert_not_called()
            self.clock.advance(.000001)
            self.scheduler.tick()
            start.assert_called_once_with(self.account.id, TARGET)
        original = self.client.call.side_effect

        def submit(endpoint, body=None):
            if len(self.sent) < 24:
                self.sent.append(self.clock.now())
                return {'code': '160001' if len(self.sent) < 5 else '160002', 'msg': '尚未开始或暂无库存'}
            return original(endpoint, body)

        self.client.call.side_effect = submit
        job = self.execute()
        self.assertEqual(self.sent[0], TARGET - timedelta(milliseconds=800))
        self.assertEqual(len(self.sent), 14)
        self.assertTrue(all((later-earlier).total_seconds() == .2 for earlier, later in zip(self.sent, self.sent[1:])))
        self.assertTrue(all(sent < TARGET + timedelta(seconds=2) for sent in self.sent))
        self.assertEqual(job['state'], 'exhausted')
        self.assertEqual(job['next_run_at'], '2026-12-02T08:00:00+08:00')
        self.assertEqual(self.client.refresh.call_count, 2)
        self.assertEqual(job['submissions'], 14)

    def test_slow_responses_do_not_overlap_or_add_another_half_second(self):
        def submit(*_):
            self.sent.append(self.clock.now())
            self.clock.advance(.8)
            return {'code': '160002', 'msg': '暂无库存'} if len(self.sent) == 1 else {
                'code': '0', 'data': {'actPrizes': [{'name': '测试话费券'}]}}
        self.client.call.side_effect = submit
        self.execute()
        self.assertEqual((self.sent[1] - self.sent[0]).total_seconds(), .8)

    def test_existing_schedule_message_is_updated_without_changing_next_run(self):
        job = self.scheduler.jobs[self.account.id]
        next_run = job['next_run_at']
        job['message'] = '每周三 07:55 自动准备，08:00 开始领取'
        self.scheduler.sync_automatic()
        self.assertIn('07:50', job['message'])
        self.assertNotIn('07:55', job['message'])
        self.assertEqual(job['next_run_at'], next_run)

    def test_timeout_queries_prize_before_another_submission(self):
        self.client.call.side_effect = ActivityError('响应超时', 'UPSTREAM_NETWORK', 502)
        self.client.refresh.side_effect = [self.state, self.state, {**self.state, 'rd_status': 4, 'prize': {'name': '已领取'}}]
        job = self.execute()
        self.assertEqual(job['state'], 'success')
        self.assertEqual(job['submissions'], 1)
        self.assertEqual(self.client.call.call_count, 1)

    def test_empty_success_waits_for_official_prize_confirmation(self):
        self.client.call.return_value = {'code': '0', 'data': {'actPrizes': [{}]}}
        self.client.call.side_effect = None
        self.client.refresh.side_effect = [self.state, self.state,
            {**self.state, 'rd_status': 3}, {**self.state, 'rd_status': 4, 'prize': {'name': '已领取'}}]
        job = self.execute()
        self.assertEqual(job['state'], 'success')
        self.assertEqual(job['submissions'], 1)
        self.assertEqual(job['attempts'], 3)

    def test_official_denial_stops_and_does_not_rejoin_same_week(self):
        for code, status in [('214100', 400), ('GOTO_LOGIN', 401), ('HTTP_ACCESS_LIMIT', 429), ('NO_CHANCES', 400)]:
            with self.subTest(code=code):
                self.scheduler.jobs.clear()
                self.scheduler.sync_automatic()
                self.clock.elapsed = 600
                self.client.call.side_effect = ActivityError('官方拒绝继续', code, status)
                job = self.execute()
                self.assertEqual(job['state'], 'failed')
                self.assertFalse(job['retryable'])
                self.assertEqual(job['submissions'], 1)
                self.scheduler.sync_automatic()
                self.assertFalse(job['enabled'])

    def test_already_received_or_used_stops_without_post(self):
        for state, expected in [(4, 'success'), (5, 'success'), (0, 'completed'), (2, 'completed'), (10, 'completed')]:
            with self.subTest(state=state):
                self.state['rd_status'] = state
                job = self.execute()
                self.assertEqual(job['state'], expected)
                self.assertEqual(job['submissions'], 0)
        self.client.call.assert_not_called()

    def test_cancellation_and_shutdown_prevent_submission(self):
        job = self.execute(ClockEvent(self.clock, TARGET - timedelta(seconds=2.1)))
        self.assertEqual(job['state'], 'cancelled')
        self.client.call.assert_not_called()

    def test_final_connection_check_notices_coupon_received_elsewhere(self):
        self.client.refresh.side_effect = [self.state, {**self.state, 'rd_status': 4, 'prize': {'name': '已领取'}}]
        job = self.execute()
        self.assertEqual(job['state'], 'success')
        self.client.call.assert_not_called()

    def test_no_stock_cannot_extend_window_for_a_status_check(self):
        self.client.refresh.side_effect = [self.state, self.state, {**self.state, 'rd_status': 2}]
        self.client.call.side_effect = None
        self.client.call.return_value = {'code': '160002', 'msg': '暂无库存'}
        job = self.execute()
        self.assertEqual(job['state'], 'exhausted')
        self.assertEqual(job['submissions'], 14)
        self.assertEqual(self.client.call.call_count, 14)

    def test_twenty_attempt_cap_is_enforced_even_with_a_longer_test_window(self):
        self.scheduler.jobs[self.account.id]['end_seconds'] = 10
        self.client.call.side_effect = None
        self.client.call.return_value = {'code': '160002', 'msg': '暂无库存'}
        job = self.execute()
        self.assertEqual(job['submissions'], 20)
        self.assertEqual(self.client.call.call_count, 20)

    def test_busy_response_backs_off_within_the_deadline(self):
        self.client.call.side_effect = None
        self.client.call.return_value = {'code': 'BUSY', 'msg': '活动火爆，请稍后再试'}
        job = self.execute()
        self.assertEqual(job['state'], 'exhausted')
        self.assertEqual(job['submissions'], 3)
        self.assertEqual(job['last_response'], '活动火爆，请稍后再试')

    def test_individual_request_records_measure_response_time(self):
        def submit(endpoint, body=None):
            self.clock.advance(.35)
            return {'code': '0', 'msg': '领取成功', 'data': {'actPrizes': [{'name': '测试券'}]}}
        self.client.call.side_effect = submit
        job = self.execute()
        records = job['request_records']
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['sequence'], 1)
        self.assertEqual(records[0]['duration_ms'], 350)
        self.assertEqual(records[0]['code'], '0')
        self.assertIsNotNone(records[0]['received_at'])

    def test_observed_gateway_busy_response_retries_with_backoff(self):
        self.client.call.side_effect = None
        self.client.call.return_value = {'code': 'GWT_LIMITED', 'msg': '[FL]当前活动太火爆了，请稍后重试吧~'}
        job = self.execute()
        self.assertEqual(job['state'], 'exhausted')
        self.assertEqual(job['submissions'], 3)
        self.assertEqual(job['last_code'], 'GWT_LIMITED')
        self.assertEqual([r['sequence'] for r in job['request_records']], [1, 2, 3])
        self.assertTrue(all(r['code'] == 'GWT_LIMITED' for r in job['request_records']))

    def test_gateway_hold_cannot_extend_legacy_deadline(self):
        self.client.call.side_effect = None
        self.client.call.return_value = {'code': 'GWT_LIMITED', 'msg': '活动太火爆了，请稍后重试', '_retry_after': 60}
        job = self.execute()
        self.assertEqual(job['submissions'], 1)
        self.assertEqual(self.clock.now(), TARGET + timedelta(seconds=2))

    def test_expired_window_never_restarts_preparation(self):
        self.clock.current = TARGET + timedelta(seconds=20)
        with patch.object(self.scheduler, '_start_worker') as start:
            self.scheduler.tick()
            self.scheduler.tick()
            start.assert_not_called()
        job = self.scheduler.jobs[self.account.id]
        self.assertEqual(job['completed_week'], TARGET.date().isoformat())
        self.assertEqual(job['submissions'], 0)
        self.client.refresh.assert_not_called()

    def test_invalid_preparation_never_submits(self):
        self.state['device_ready'] = False
        job = self.execute()
        self.assertFalse(job['preparation_result']['ready'])
        self.assertEqual(job['submissions'], 0)
        self.client.call.assert_not_called()

    def test_response_after_deadline_is_recorded_without_another_send(self):
        def submit(*_):
            self.sent.append(self.clock.now())
            self.clock.advance(4)
            return {'code': '160002', 'msg': '暂无库存'}
        self.client.call.side_effect = submit
        job = self.execute()
        self.assertEqual(job['submissions'], 1)
        self.assertEqual(job['last_received_at'], (TARGET + timedelta(seconds=3.2)).isoformat())

    def test_late_start_does_not_submit_or_spend_entire_day_retrying(self):
        self.clock.current = TARGET + timedelta(seconds=2)
        job = self.execute()
        self.assertEqual(job['state'], 'exhausted')
        self.client.call.assert_not_called()

    def test_restart_does_not_reuse_reserved_budget(self):
        self.scheduler.jobs[self.account.id].update(state='armed', window_reserved=True,
            submissions=0, execution_day=TARGET.date().isoformat())
        self.scheduler._save()
        self.scheduler = ClaimScheduler(self.manager, storage=self.path, now=self.clock.now)
        self.scheduler.until_coupon = True
        self.scheduler.configure_automatic(lambda: self.pool, lambda _: self.account, Mock())
        self.scheduler.sync_automatic()
        self.assertEqual(self.scheduler.jobs[self.account.id]['submissions'], 0)
        self.assertTrue(self.scheduler.jobs[self.account.id]['budget_exhausted'])
        self.execute()
        self.client.call.assert_not_called()

    def test_restart_marks_uncertain_then_checks_existing_prize(self):
        self.scheduler.jobs[self.account.id].update(state='running', uncertain=True, submissions=3, execution_day='2026-11-25')
        self.scheduler._save()
        restored = ClaimScheduler(self.manager, storage=self.path, now=self.clock.now)
        restored.until_coupon = True
        restored.configure_automatic(lambda: self.pool, lambda _: self.account, Mock())
        restored.sync_automatic()
        self.scheduler = restored
        self.state.update(rd_status=4, prize={'name': '已领取'})
        job = self.execute()
        self.assertEqual(job['state'], 'success')
        self.assertEqual(job['submissions'], 3)
        self.client.call.assert_not_called()

    def test_source_revocation_stops_before_post(self):
        self.client.app_material = {'cookie': 'fixture', 'phone': '19900000001', 'profile': {}}
        self.client.app_credentials_provider = Mock(side_effect=ActivityError('来源已停用', 'APP_LOGIN_REQUIRED', 401))
        job = self.execute()
        self.assertEqual(job['state'], 'failed')
        self.assertEqual(job['submissions'], 0)
        self.client.call.assert_not_called()

    def diagnostic(self, mode):
        self.clock.current = TARGET - timedelta(hours=1, seconds=30)
        original = copy.deepcopy(self.scheduler.jobs[self.account.id])
        with patch('recharge.scheduler.threading.Thread.start'):
            batch = self.scheduler.start_diagnostic([self.account.id], mode)
        with patch('recharge.scheduler.time.monotonic', side_effect=lambda: self.clock.elapsed):
            self.scheduler._diagnostic_worker(batch['id'], [self.account], parse_server_time(batch['run_at']),
                                              {self.account.id: ClockEvent(self.clock)})
        self.assertEqual(self.scheduler.jobs[self.account.id], original)
        self.assertFalse(self.scheduler.busy(self.account.id))
        return self.scheduler.diagnostic_runs[batch['id']]

    def test_manual_warmup_uses_primary_cache_without_claiming_or_changing_weekly_job(self):
        batch = self.diagnostic('warmup')
        self.assertEqual(batch['state'], 'completed')
        self.assertEqual(batch['results'][self.account.id]['submissions'], 0)
        self.client.call.assert_not_called()

    def test_one_click_test_starts_next_minute_once_per_account(self):
        self.client.call.side_effect = None
        self.client.call.return_value = {'code': '160002', 'msg': '暂无库存'}
        batch = self.diagnostic('test')
        target = parse_server_time(batch['run_at'])
        self.assertEqual(target.second, 0)
        self.assertEqual(parse_server_time(batch['start_at']), target)
        self.assertEqual(parse_server_time(batch['end_at']), target + timedelta(seconds=30))
        outcome = batch['results'][self.account.id]
        self.assertEqual(outcome['submissions'], 1)
        self.assertEqual(parse_server_time(outcome['last_sent_at']), target)
        self.assertEqual(outcome['last_response'], '暂无库存')

    def test_repeated_click_busy_and_weekly_window_are_rejected_without_replacing_plan(self):
        self.clock.current = TARGET - timedelta(hours=1)
        with patch('recharge.scheduler.threading.Thread.start'):
            self.scheduler.start_diagnostic([self.account.id], 'test')
            with self.assertRaisesRegex(ActivityError, '正在执行'):
                self.scheduler.start_diagnostic([self.account.id], 'test')
        self.scheduler.diagnostic_accounts.clear()
        self.clock.current = TARGET - timedelta(minutes=10, seconds=1)
        with self.assertRaisesRegex(ActivityError, '正式周三任务'):
            self.scheduler.start_diagnostic([self.account.id], 'test')

    def test_close_to_next_minute_still_uses_exact_minute(self):
        self.clock.current = TARGET - timedelta(hours=1, microseconds=100000)
        with patch('recharge.scheduler.threading.Thread.start'):
            batch = self.scheduler.start_diagnostic([self.account.id], 'test')
        self.assertEqual(parse_server_time(batch['start_at']).microsecond, 0)

    def test_diagnostic_notice_enqueue_failure_retries_without_repeating_the_task(self):
        batch = self.diagnostic('warmup')
        self.scheduler.diagnostic_observer = Mock(side_effect=RuntimeError('队列暂不可用'))
        with self.assertLogs(level='ERROR'):
            self.scheduler.notify_diagnostics()
        self.assertFalse(batch.get('notified'))
        self.scheduler.diagnostic_observer.side_effect = None
        self.scheduler.notify_diagnostics()
        self.scheduler.notify_diagnostics()
        self.assertTrue(batch['notified'])
        self.assertEqual(self.scheduler.diagnostic_observer.call_count, 2)
        self.client.call.assert_not_called()

    def test_pending_diagnostic_is_interrupted_on_restart_without_any_replay(self):
        self.clock.current = TARGET - timedelta(hours=1)
        with patch('recharge.scheduler.threading.Thread.start'):
            batch = self.scheduler.start_diagnostic([self.account.id], 'test')
        restored = ClaimScheduler(self.manager, storage=self.path, now=self.clock.now)
        self.assertEqual(restored.diagnostics()[0]['state'], 'interrupted')
        self.assertEqual(restored.diagnostics()[0]['id'], batch['id'])
        self.assertFalse(restored.diagnostic_accounts)
        self.client.call.assert_not_called()

    def test_manual_warmup_interrupted_before_worker_does_not_imply_a_draw(self):
        self.clock.current = TARGET - timedelta(hours=1)
        with patch('recharge.scheduler.threading.Thread.start'):
            self.scheduler.start_diagnostic([self.account.id], 'warmup')
        restored = ClaimScheduler(self.manager, storage=self.path, now=self.clock.now)
        batch, = restored.diagnostics()
        self.assertEqual(batch['state'], 'interrupted')
        self.assertIn('预热中断', batch['message'])
        result = batch['results'][self.account.id]
        self.assertIn('未发起领取', result['message'])
        self.assertNotIn('待确认', result['message'])
        self.client.call.assert_not_called()

    def test_manual_preparation_cannot_reserve_accounts_in_a_managed_window(self):
        controller = self.scheduler.plan_controller = RechargePlans(self.scheduler)
        self.addCleanup(controller.db.close)
        plan, = controller.plans()
        with patch('recharge.scheduler.threading.Thread.start') as spawn:
            for hour in (8, 10):
                target = TARGET.replace(hour=hour)
                if hour == 10:
                    controller.save({**plan, 'start_time': '09:59:57.000', 'end_time': '10:00:27.000'})
                for shift in (-610, -3, 3, 26):
                    self.clock.current = target + timedelta(seconds=shift)
                    with self.assertRaisesRegex(ActivityError, '正式周三任务'):
                        self.scheduler.start_diagnostic([self.account.id], 'warmup')
                self.clock.current = target + timedelta(seconds=26)
                with self.assertRaisesRegex(ActivityError, '正式计划'):
                    controller.test(plan['id'])
                self.assertFalse(self.scheduler.diagnostic_accounts)
                self.assertEqual(controller.history()['total'], 0)
                spawn.assert_not_called()
            self.clock.current = target + timedelta(seconds=27)
            self.scheduler.start_diagnostic([self.account.id], 'warmup')
            spawn.assert_called_once()

    def test_observer_failure_does_not_change_success_to_failure(self):
        self.scheduler.completion_observer = Mock(side_effect=RuntimeError('通知存储暂不可用'))
        with self.assertLogs(level='ERROR'):
            job = self.execute()
        self.assertEqual(job['state'], 'success')

    def test_all_31_accounts_can_have_requests_in_flight(self):
        barrier = threading.Barrier(31)
        self.scheduler.jobs.clear()
        self.manager.accounts.clear()
        self.pool.clear()
        for index in range(31):
            client = ActivityClient(profile_dir=Path(self.directory.name) / str(index))
            self.addCleanup(client.http.close)
            client.mode, client.const_id = 'app', 'synthetic-device'
            client.server_now = self.clock.now
            def submit(*_):
                barrier.wait(timeout=5)
                return {'code': '0', 'data': {'actPrizes': [{'name': '测试话费券'}]}}
            client.call = Mock(side_effect=submit)
            account = self.manager.add('199****%04d' % index)
            account.client.http.close()
            account.client = client
            account.pool_login_id = 'source-' + str(index)
            self.pool.append({'id': account.pool_login_id, 'status': 'active', 'credential_revision': 1})
        self.scheduler.ensure_shared_account = lambda login: next(account for account in self.manager.accounts.values() if account.pool_login_id == login['id'])
        self.scheduler.sync_automatic()
        threads = [threading.Thread(target=self.scheduler._run_until_coupon, args=(identity, threading.Event())) for identity in self.scheduler.jobs]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual([job['state'] for job in self.scheduler.jobs.values()], ['success'] * 31)


class WednesdayNotificationTests(unittest.TestCase):
    def setUp(self):
        self.pool = [{'id': str(index), 'phone_masked': '199****%04d' % index, 'status': 'active' if index < 17 else 'login_required'} for index in range(31)]
        self.workspace = WorkspaceFixture()
        self.saved = {}
        storage = SimpleNamespace(load_activity_data=lambda key: copy.deepcopy(self.saved.get(key)),
                                  save_activity_data=lambda key, document: self.saved.update({key: copy.deepcopy(document)}))
        self.scheduler = SimpleNamespace(jobs={}, now=lambda: TARGET - timedelta(minutes=10),
            snapshots=lambda: {}, manager=SimpleNamespace(snapshots=lambda: []))
        self.runtime = SimpleNamespace(owner='owner-a', workspace=self.workspace, storage=storage,
            bridge=SimpleNamespace(verified_recharge_ids=Mock(return_value=set())),
            app=SimpleNamespace(extensions={'recharge_app': SimpleNamespace(extensions={'scheduler': self.scheduler}),
                                           'unified_logins': SimpleNamespace(public=lambda: copy.deepcopy(self.pool))}))
        self.weekly = WeeklyRecharge(self.runtime, {'serviceKey': 'synthetic-only'})

    def notices(self):
        return [notice for (kind, _, owner), notice in self.workspace.records.items() if kind == 'notification' and owner == 'owner-a']

    def test_second_round_only_accepts_verified_newer_logins_for_the_original_scope(self):
        for row in self.pool:
            row['credential_revision'] = 4
        self.runtime.bridge.sync = Mock()
        self.runtime.bridge.verified_recharge_ids.return_value = {'0'}
        self.scheduler.shared_accounts = lambda: self.pool
        self.assertEqual(self.weekly.recovered_recharge_ids({'0': 3, '1': 4, '2': 2, '17': 1}), {'0'})
        self.runtime.bridge.sync.assert_called_once()
        self.runtime.bridge.verified_recharge_ids.assert_called_once_with(['0', '2'])

    def test_31_number_warmup_and_completion_are_not_duplicated_after_restart(self):
        self.weekly.flush()
        run = self.weekly.run('2026-11-25')
        for account in self.pool[:17]:
            run['prepared'][account['id']] = {'ready': True, 'code': '', 'message': '就绪'}
        self.weekly.flush()
        self.assertEqual(len(self.notices()), 1)
        self.assertIn('17/31', self.notices()[0]['content'])
        self.assertEqual(self.notices()[0]['content'].count('199****'), 31)
        for account in self.pool[:17]:
            run['completed'][account['id']] = {'state': 'success', 'submissions': 25, 'message': '已领取'}
        self.weekly.flush()
        self.assertEqual(len(self.notices()), 2)
        restored = WeeklyRecharge(self.runtime, {'serviceKey': 'synthetic-only'})
        restored.flush()
        self.assertEqual(len(self.notices()), 2)

    def test_managed_warmup_notice_is_once_per_formal_batch_and_replaces_legacy_flush(self):
        self.scheduler.plan_controller = SimpleNamespace(configured=False, managed=True)
        self.pool = self.pool[17:]
        self.weekly.flush()
        self.assertFalse(self.weekly.runs)
        batch = {'id': 'plan-a', 'mode': 'plan', 'start_at': (TARGET - timedelta(seconds=3)).isoformat(),
                 'end_at': (TARGET + timedelta(seconds=27)).isoformat(), 'results': {
                     'a': {'phone_masked': '199****0001', 'prepared_at': TARGET.isoformat(),
                           'state': 'armed', 'message': '预热有效'},
                     'b': {'phone_masked': '199****0002', 'prepared_at': TARGET.isoformat(),
                           'state': 'skipped', 'message': '来源已变更'},
                     'c': {'phone_masked': '199****0003', 'state': 'failed', 'message': 'token=fixture'},
                     'd': {'state': 'completed', 'message': '已参与'}}}
        self.scheduler.plan_prepared(batch)
        self.scheduler.plan_prepared({**batch, 'warmup_stage': 'initial'})
        self.weekly.flush()
        notice, = self.notices()
        self.assertNotIn('manual', notice)
        self.assertIn('就绪 1/4', notice['content'])
        self.assertIn('07:59:57.000～08:00:27.000', notice['content'])
        self.assertIn('199****0002 | 来源已变更', notice['content'])
        self.assertNotIn('fixture', notice['content'])
        self.assertIn('提前 10 分钟', notice['title'])
        self.assertIn('换票未确认', notice['content'])
        self.assertIn(('notification', 'wed-plan-warmup-plan-a', 'owner-a'), self.workspace.records)

    def test_exchange_status_and_eligibility_are_separate_for_both_stages_and_test(self):
        batch = {'id': 'sample', 'mode': 'plan', 'start_at': TARGET.isoformat(),
                 'end_at': (TARGET + timedelta(seconds=30)).isoformat(), 'results': {
                     'a': {'phone_masked': '19900000001', 'exchange_ok': True, 'prepared_at': TARGET.isoformat(),
                           'state': 'armed', 'message': '就绪'},
                     'b': {'phone_masked': '199****0002', 'exchange_ok': True,
                           'state': 'skipped', 'message': '本场已有结果'},
                     'c': {'phone_masked': '199****0003', 'exchange_ok': False, 'state': 'failed',
                           'message': 'Authorization: Bearer fixture'},
                     'd': {'phone_masked': '199****0004', 'exchange_ok': None, 'state': 'skipped'}}}
        for stage in ('initial', 'refresh', 'test'):
            mode = 'test' if stage == 'test' else 'plan'
            self.scheduler.plan_prepared({**batch, 'mode': mode, 'warmup_stage': stage})
            self.scheduler.plan_prepared({**batch, 'mode': mode, 'warmup_stage': stage})
        self.scheduler.plan_prepared({**batch, 'mode': 'test'})
        first, second, manual = self.notices()
        self.assertIn('10 分钟', first['title'])
        self.assertIn('5 分钟', second['title'])
        self.assertIn('一键测试预热', manual['title'])
        self.assertNotIn('manual', first)
        self.assertNotIn('manual', second)
        self.assertTrue(manual['manual'])
        for notice in self.notices():
            content = notice['content']
            self.assertIn('换票成功 2/4 · 就绪 1/4', content)
            self.assertIn('199****0002 | 本场已有结果 | 换票成功', content)
            self.assertIn('换票失败', content)
            self.assertIn('换票未确认', content)
            self.assertNotIn('fixture', content)
            self.assertNotIn('19900000001', content)

    def test_formal_batch_summarizes_business_results_without_exposing_credentials(self):
        batch = {'id': 'result', 'mode': 'plan', 'run_at': TARGET.isoformat(), 'state': 'completed',
                 'results': {
                     'a': {'state': 'success', 'submissions': 1, 'last_code': 0, 'phone_masked': '19900000001'},
                     'b': {'state': 'failed', 'submissions': 1, 'last_code': '160001',
                           'last_received_at': TARGET.isoformat(), 'last_response': '尚未开始'},
                     'c': {'state': 'unknown', 'uncertain': True, 'submissions': 1, 'last_code': '0',
                           'last_received_at': TARGET.isoformat(), 'last_response': 'token=fixture'},
                     'd': {'state': 'skipped', 'submissions': 0, 'message': '预热失败'},
                     'e': {'state': 'interrupted', 'submissions': 1}}}
        self.weekly.diagnostic_completed(batch)
        self.weekly.diagnostic_completed(batch)
        notice, = self.notices()
        self.assertNotIn('manual', notice)
        content = notice['content']
        self.assertIn('领取成功 1 · 未领取 1 · 待确认 2 · 未提交 1', content)
        self.assertIn('199****0001', content)
        self.assertIn('业务码 160001', content)
        self.assertNotIn('19900000001', content)
        self.assertNotIn('fixture', content)

    def test_manual_warmup_does_not_report_a_claim(self):
        batch = {'id': 'manual', 'mode': 'warmup', 'run_at': TARGET.isoformat(), 'state': 'completed',
                 'results': {'a': {'state': 'completed', 'phone_masked': '199****0001'},
                             'b': {'state': 'failed', 'message': 'cookie=fixture'}}}
        self.weekly.diagnostic_completed(batch)
        notice, = self.notices()
        self.assertTrue(notice['manual'])
        self.assertIn('预热就绪 1/2 · 仅预热，未提交领取', notice['content'])
        self.assertNotIn('fixture', notice['content'])

    def test_interrupted_test_push_distinguishes_actual_stop_from_scheduled_time(self):
        batch = {'id': 'cold-start', 'mode': 'test', 'state': 'interrupted',
                 'start_at': TARGET.isoformat(), 'finished_at': (TARGET - timedelta(seconds=48)).isoformat(),
                 'message': '服务重启，预热中断，未发起领取',
                 'results': {str(i): {'phone_masked': self.pool[i]['phone_masked'], 'submissions': 0,
                                      'state': 'interrupted', 'message': '预热中断，未发起领取'} for i in range(27)}}
        self.weekly.diagnostic_completed(batch)
        notice, = self.notices()
        self.assertIn('中断', notice['title'])
        content = notice['content']
        self.assertIn('计划开始 2026-11-25 08:00:00', content)
        self.assertIn('中断记录 2026-11-25 07:59:12', content)
        self.assertIn('未提交 27', content)
        self.assertIn('未发起领取', content)
        self.assertNotIn('未记录 | 未记录', content)
        self.assertEqual(content.count('199****'), 27)

    def test_notification_enqueue_failure_retries_on_next_tick(self):
        self.pool = self.pool[17:]
        with patch.object(self.weekly, 'enqueue', side_effect=WorkspaceError('暂不可用', 'BUSY', 503)):
            with self.assertRaises(WorkspaceError):
                self.weekly.flush()
        self.weekly.flush()
        self.assertEqual(len(self.notices()), 2)

    def test_scope_is_frozen_and_new_account_does_not_block_report(self):
        self.pool = self.pool[17:]
        self.weekly.flush()
        self.pool.append({'id': 'later', 'phone_masked': '199****9999', 'status': 'active'})
        self.weekly.flush()
        self.assertEqual(len(self.notices()), 2)
        self.assertEqual(len(self.weekly.run('2026-11-25')['accounts']), 14)

    def test_persisted_job_results_recover_missed_observers(self):
        jobs = {account['id']: {'run_at': TARGET.isoformat(), 'state': 'success', 'submissions': 3,
            'message': '已领取', 'finished_at': TARGET.isoformat(),
            'preparation_result': {'ready': True, 'message': '就绪', 'code': '', 'checkedAt': TARGET.isoformat()}}
            for account in self.pool[:17]}
        self.scheduler.snapshots = lambda: jobs
        self.scheduler.manager.snapshots = lambda: [{'id': identity, 'login_id': identity} for identity in jobs]
        self.weekly.flush()
        self.assertEqual(len(self.notices()), 2)
        self.assertTrue(all('17/31' in notice['content'] for notice in self.notices()))

    def test_preparation_refreshes_primary_cache_and_resynchronizes_activity_credentials(self):
        self.runtime.bridge = SimpleNamespace(sync_one=Mock(return_value='primary'))
        with patch.object(self.weekly.engine, 'refresh_app') as refresh:
            self.weekly.prepare(SimpleNamespace(pool_login_id='shared'))
        refresh.assert_called_once_with('owner-a', 'primary')
        self.assertEqual([call.args for call in self.runtime.bridge.sync_one.call_args_list], [('shared',), ('shared',)])

    def test_manual_test_pushes_only_last_response_per_number_and_bypasses_quiet_hours(self):
        batch = {'id': 'test-fixture', 'mode': 'test', 'run_at': TARGET.isoformat(), 'state': 'completed', 'results': {
            'a': {'phone_masked': '199****0001', 'submissions': 15, 'last_response': '最后回复' * 20,
                  'last_sent_at': TARGET.isoformat(), 'last_received_at': (TARGET + timedelta(seconds=1)).isoformat(),
                  'history': [{'message': '不推送旧回复'}]},
            'b': {'phone_masked': '199****0002', 'submissions': 0, 'message': '预热未完成'}}}
        self.weekly.diagnostic_completed(batch)
        self.weekly.diagnostic_completed(batch)
        notices = self.notices()
        self.assertEqual(len(notices), 1)
        self.assertTrue(notices[0]['manual'])
        self.assertIn('199****0001 | 2026-11-25 08:00:00 | 2026-11-25 08:00:01 | ' + ('最后回复' * 20)[:30], notices[0]['content'])
        self.assertEqual(notices[0]['content'].count('199****0001'), 1)
        self.assertNotIn('不推送旧回复', notices[0]['content'])
        self.assertIn('199****0002 | 未记录 | 未记录 | 预热未完成', notices[0]['content'])


class WednesdayServiceTests(unittest.TestCase):
    setUp = fixtures.IntegrationTests.setUp
    attach = fixtures.IntegrationTests.attach
    get = fixtures.IntegrationTests.get

    def test_plans_are_owner_scoped_and_mutations_require_csrf(self):
        self.attach()
        markup = self.get('/recharge/').get_data(as_text=True)
        csrf = re.search(r'name="csrf-token" content="([^"]+)"', markup)[1]
        runtime = self.host.runtime('owner-a')
        cookie_name = runtime.app.extensions['recharge_app'].config['SESSION_COOKIE_NAME']
        cookie = self.client.get_cookie(cookie_name, path=service.PREFIX + '/recharge')
        self.client.set_cookie(cookie_name, cookie.value, path='/recharge')
        pool = runtime.weekly_recharge.scheduler.shared_accounts()
        payload = {'name': '隔离验证', 'kind': 'weekly', 'enabled': True, 'auto_concurrency': True,
                   'account_ids': [pool[0]['id']], 'start_time': '08:00:00.000', 'end_time': '08:00:30.000',
                   'max_attempts': 1, 'interval_ms': 1000, 'concurrency': 4}
        response = self.client.post('/recharge/api/plans/save', json=payload, headers=self.headers, environ_overrides=self.peer)
        self.assertEqual(response.status_code, 403)
        headers = {**self.headers, 'X-CSRF-Token': csrf}
        foreign = self.client.post('/recharge/api/plans/save', json={**payload, 'account_ids': ['foreign']}, headers=headers, environ_overrides=self.peer)
        self.assertEqual(foreign.status_code, 400)
        saved = self.client.post('/recharge/api/plans/save', json=payload, headers=headers, environ_overrides=self.peer)
        self.assertEqual(saved.status_code, 200, saved.json)
        controller = runtime.weekly_recharge.scheduler.plan_controller
        self.assertTrue(controller.configured)
        self.assertEqual(self.get('/recharge/api/plans').json['plans'][0]['id'], saved.json['id'])
        other = self.host.runtime('owner-b').weekly_recharge.scheduler.plan_controller
        self.assertEqual(other.plans(), [])
        self.assertFalse(other.configured)
        with self.assertRaises(ActivityError):
            other.get_plan(saved.json['id'])
        self.assertEqual(self.get('/recharge/api/plans/runs?offset=-1').status_code, 400)

    def test_weekly_start_and_restart_do_not_start_other_activities(self):
        self.attach()
        runtime = self.host.runtime('owner-a')
        scheduler = runtime.weekly_recharge.scheduler
        with patch.object(scheduler, 'start'):
            response = self.client.post('/integration/recharge/start', headers=self.headers, environ_overrides=self.peer)
        self.assertTrue(response.json['rechargeBackground'])
        self.assertFalse(response.json['background'])
        self.assertFalse(scheduler.daily_enabled)
        self.assertTrue(runtime.storage.load_activity_data('cookie-app-runtime')['rechargeBackground'])
        with patch('recharge.scheduler.ClaimScheduler.start'):
            restored = service.ActivityRuntime(self.config, 'owner-a', self.workspace)
        self.assertTrue(restored.recharge_running)
        self.assertFalse(restored.running)
        self.assertFalse(restored.weekly_recharge.scheduler.daily_enabled)

    def test_health_check_window_is_owner_scoped_read_only_and_releases_at_end(self):
        path = '/integration/recharge-window'
        self.assertEqual(self.get(path).status_code, 503)
        self.assertFalse(self.host.runtimes)
        self.attach()
        runtime = self.host.runtime('owner-a')
        scheduler = runtime.weekly_recharge.scheduler
        runtime.recharge_running = True
        scheduler.daily_enabled = False
        with patch.object(scheduler, 'now', return_value=TARGET), patch.object(scheduler, '_start_worker') as legacy:
            self.assertEqual(self.get(path).json, {'busy': True})
            with patch.object(scheduler.plan_controller, 'launch') as launch:
                scheduler.tick()
                launch.assert_called_once()
                legacy.assert_not_called()
        self.assertFalse(scheduler.jobs)
        with patch.object(scheduler, 'now', return_value=TARGET + timedelta(seconds=27)):
            self.assertEqual(self.get(path).json, {'busy': False})
        self.assertEqual(self.client.get(path, headers={**self.headers, 'X-Activities-Prefix': service.PREFIX + '/public/9da856cb57ff'},
                                         environ_overrides=self.peer).status_code, 403)
        self.assertFalse(scheduler.workers)

    def test_api_exposes_real_schedule_and_background_state(self):
        self.attach()
        status = self.get('/recharge/api/accounts').json
        self.assertEqual((status['prepare_time'], status['run_time'], status['interval_ms']), ('07:49:57', '07:59:57.000', 200))
        self.assertEqual(status['reheat_time'], '07:54:57')
        self.assertEqual(status['end_time'], '08:00:27.000')
        self.assertEqual(status['max_attempts'], 150)
        self.assertTrue(status['until_coupon'])
        self.assertFalse(status['background'])

    def test_manual_tools_require_csrf_and_use_owner_scoped_accounts(self):
        self.attach()
        markup = self.get('/recharge/').get_data(as_text=True)
        csrf = re.search(r'name="csrf-token" content="([^"]+)"', markup)[1]
        runtime = self.host.runtime('owner-a')
        scheduler = runtime.weekly_recharge.scheduler
        # The real gateway forwards this cookie after stripping the external prefix.
        cookie_name = runtime.app.extensions['recharge_app'].config['SESSION_COOKIE_NAME']
        cookie = self.client.get_cookie(cookie_name, path=service.PREFIX + '/recharge')
        self.client.set_cookie(cookie_name, cookie.value, path='/recharge')
        status = self.get('/recharge/api/accounts').json
        account_id = next(account['id'] for account in status['accounts'] if account['login_id'] == self.identity)
        with patch.object(scheduler, 'start_diagnostic', return_value={'id': 'synthetic-run'}) as start:
            for mode in ('warmup', 'test'):
                path = '/recharge/api/schedules/' + mode
                denied = self.client.post(path, json={'account_ids': [account_id]}, headers=self.headers, environ_overrides=self.peer)
                self.assertEqual(denied.status_code, 403)
                response = self.client.post(path, json={'account_ids': [account_id]},
                    headers={**self.headers, 'X-CSRF-Token': csrf}, environ_overrides=self.peer)
                self.assertEqual(response.status_code, 202, response.json)
                start.assert_called_with([account_id], mode)
            unknown = self.client.post('/recharge/api/schedules/test', json={'account_ids': ['another-owner']},
                headers={**self.headers, 'X-CSRF-Token': csrf}, environ_overrides=self.peer)
            self.assertEqual(unknown.status_code, 404)

    def test_primary_refresh_writes_rotated_cache_before_activity_sync(self):
        self.attach()
        runtime = self.host.runtime('owner-a')
        source = self.workspace.get('account', self.identity, 'owner-a')
        source['mobile_context'] = {'fixture': True}
        self.workspace.put('account', self.identity, 'owner-a', source, state='ready', revision=source['revision'])
        with patch('engine.is_mobile_capture', return_value=True), patch('engine.restore_mobile_session', return_value={
            'cookie': 'JSESSIONID=rotated', 'mobile_context': {'fixture': 'rotated'}, 'profile': {'provinceCode': '100'}}):
            runtime.weekly_recharge.prepare(SimpleNamespace(pool_login_id=self.identity))
        saved = self.workspace.get('account', self.identity, 'owner-a')
        self.assertEqual(saved['cookie'], 'JSESSIONID=rotated')
        self.assertEqual(runtime.app.extensions['unified_logins'].get_id(self.identity).cookie, saved['cookie'])
        self.assertEqual(saved['mobile_context'], {'fixture': 'rotated'})
        self.assertEqual(runtime.weekly_recharge.scheduler.verified_recharge_ids([self.identity]), {self.identity})
