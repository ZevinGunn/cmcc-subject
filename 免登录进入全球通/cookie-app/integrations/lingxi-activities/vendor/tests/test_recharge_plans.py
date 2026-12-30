import copy
import json
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from recharge.cmcc import ActivityError, SHANGHAI
from recharge.plans import RechargePlans, safe


class PlansTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.current = datetime(2026, 12, 23, 8, 0, tzinfo=SHANGHAI)
        self.rows = [{'id': str(i), 'phone_masked': '199****%04d' % i, 'status': 'active'} for i in range(16)]
        self.accounts = {}
        for row in self.rows:
            client = SimpleNamespace(operation_lock=threading.RLock(),
                renew_app_session=Mock(), refresh=Mock(side_effect=lambda **_: self.proof()),
                claim_scheduled=Mock(side_effect=lambda before_submit: (before_submit(), {'code': '0', 'success': True, 'message': '合成成功'})[1]))
            self.accounts[row['id']] = SimpleNamespace(id=row['id'], client=client)
        self.scheduler = SimpleNamespace(storage=Path(self.temp.name)/'schedules.json', lock=threading.RLock(),
            now=lambda: self.current, workers={}, diagnostic_accounts=set(), load_error='', wake=threading.Event(),
            shutdown_event=threading.Event(), shared_accounts=lambda: self.rows, ensure_shared_account=lambda row: self.accounts[row['id']],
            busy=lambda aid: aid in self.scheduler.diagnostic_accounts, prepare_account=None, diagnostic_observer=Mock(), manager=SimpleNamespace(update=Mock()))
        self.controller = RechargePlans(self.scheduler)
        self.addCleanup(self.controller.db.close)
        self.payload = {'name': '周三计划', 'kind': 'weekly', 'date': '', 'enabled': True,
            'account_ids': [r['id'] for r in self.rows], 'start_time': '08:00:00.000', 'end_time': '08:00:30.000',
            'max_attempts': 3, 'interval_ms': 1000, 'concurrency': 2, 'auto_concurrency': False}

    def proof(self, **overrides):
        return dict({'device_ready': True, 'rd_status': 1, 'authenticated': True, 'start_hour': 8,
                     'server_time': self.current.isoformat(), 'uncertain': False}, **overrides)

    def saved(self, **changes):
        return self.controller.save({**self.payload, **changes})

    def run_plan(self, plan=None, *, test=False):
        plan = plan or self.saved()
        with patch('recharge.plans.threading.Thread.start'):
            run = self.controller.launch(plan, self.current, self.current+timedelta(seconds=30), test=test)
        self.controller.execute(run['id'])
        return self.controller.detail(run['id'])

    def test_builtin_candidates_and_first_save_replace_only_the_default(self):
        self.scheduler.until_coupon = True
        self.rows[0]['manualOnly'] = True
        self.rows[1]['status'] = 'login_required'
        plan, = self.controller.plans()
        self.assertEqual(plan['account_ids'], [row['id'] for row in self.rows[2:]])
        self.assertEqual((plan['start_time'], plan['end_time'], plan['max_attempts'], plan['interval_ms']),
                         ('07:59:57.000', '08:00:27.000', 150, 200))
        self.assertFalse(self.controller.configured)
        edited = self.controller.save({**plan, 'account_ids': ['3'], 'enabled': False})
        self.assertEqual(self.controller.plans(), [edited])
        self.assertNotIn('builtin', edited)
        self.assertIsNone(self.controller.launch(plan, *self.controller.occurrence(plan)))
        with patch.object(self.controller, 'launch') as launch:
            self.controller.tick()
            launch.assert_not_called()

    def test_only_this_round_verified_candidates_dispatch(self):
        invalid = [{'authenticated': False}, {'rd_status': None}, {'rd_status': 6}, {'rd_status': 3},
                   {'rd_status': 4}, {'rd_status': 10}, {'uncertain': True}, {'start_hour': 10},
                   {'server_time': None}, {'prize': {'name': 'existing'}}, {'server_time': '2026-12-16T08:00:00+08:00'}]
        for i, fields in enumerate(invalid):
            self.accounts[str(i)].client.refresh.side_effect = lambda fields=fields, **_: self.proof(**fields)
        self.rows[11]['status'] = 'login_required'
        self.accounts['12'].client.refresh.side_effect = ActivityError('预热超时', 'UPSTREAM_NETWORK', 502)
        self.scheduler.verified_recharge_ids = Mock(side_effect=[{'14', '15'}, {'15'}])
        self.scheduler.plan_prepared = Mock()
        result = self.run_plan()
        self.assertEqual(result['submissions'], 1)
        self.assertEqual(self.scheduler.plan_prepared.call_count, 1)
        warmup = self.scheduler.plan_prepared.call_args.args[0]['results']
        self.assertEqual({k for k, r in warmup.items() if r['state'] == 'armed'}, {'14', '15'})
        self.assertFalse(result['results']['14'].get('prepared_at'))
        for aid, item in result['results'].items():
            self.assertEqual(self.accounts[aid].client.claim_scheduled.call_count, int(aid == '15'))
            self.assertEqual(len(item['requests']), int(aid == '15'))
        self.assertFalse(self.scheduler.diagnostic_accounts)

    def test_closed_or_changed_sources_and_inconclusive_receipts_stop(self):
        self.scheduler.verified_recharge_ids = Mock(side_effect=RuntimeError('verification unavailable'))
        self.assertEqual(self.run_plan()['submissions'], 0)
        self.current += timedelta(minutes=1)
        self.scheduler.verified_recharge_ids = None
        def changed(_batch):
            self.accounts['0'].client.app_credential_revision = 42
        self.scheduler.plan_prepared = changed
        for i, error in enumerate([ActivityError('验证', '160001', 403), ActivityError('限流', '160001', 429),
                                   ActivityError('待确认', 'CLAIM_UNCONFIRMED', 409),
                                   ActivityError('已拒绝', '160002', 409, retryable=False),
                                   TimeoutError('无回执')], 1):
            def fail(before_submit, error=error):
                before_submit()
                raise error
            self.accounts[str(i)].client.claim_scheduled.side_effect = fail
        result = self.run_plan(self.saved(account_ids=[str(i) for i in range(6)], start_time='08:01:00.000', end_time='08:01:30.000'))
        self.assertEqual(result['submissions'], 5)
        self.assertFalse(result['results']['0']['requests'])
        for i in range(1, 6):
            item = result['results'][str(i)]
            self.assertEqual((item['state'], len(item['requests'])), ('unknown' if i in (3, 5) else 'failed', 1))

    def run_from_lead(self, size):
        self.current = self.current.replace(hour=7, minute=50)
        plan = self.saved(account_ids=[str(i) for i in range(size)])
        def advance(seconds):
            self.current += timedelta(seconds=seconds)
            return False
        self.scheduler.shutdown_event.wait = advance
        with patch('recharge.plans.threading.Thread.start'):
            self.controller.tick()
        identity, = self.controller.active
        self.controller.execute(identity)
        return self.controller.detail(identity)

    def test_both_exchanges_final_eligibility_and_two_independent_snapshots(self):
        sent = []
        self.scheduler.plan_prepared = lambda batch: sent.append((batch['warmup_stage'], self.current, batch['results']))
        # First valid then expired, first timeout then valid, verification required, always valid.
        self.accounts['0'].client.renew_app_session.side_effect = [None, ActivityError('失效', 'GOTO_LOGIN', 401)]
        self.accounts['1'].client.renew_app_session.side_effect = [TimeoutError(), None]
        self.accounts['2'].client.renew_app_session.side_effect = ActivityError('需验证', '160030', 400)
        self.accounts['4'].client.uncertain = True
        batch = self.run_from_lead(5)
        self.assertEqual([(k, at.strftime('%H:%M:%S')) for k, at, _ in sent],
                         [('initial', '07:50:00'), ('refresh', '07:55:00')])
        self.assertEqual([{k for k,v in rows.items() if v['state'] == 'armed'} for _,_,rows in sent],
                         [{'0', '3'}, {'1', '3'}])
        self.assertEqual([self.accounts[str(i)].client.renew_app_session.call_count for i in range(5)], [2,2,1,2,0])
        self.assertEqual([self.accounts[str(i)].client.claim_scheduled.call_count for i in range(5)], [0,1,0,1,0])
        self.assertEqual(self.accounts['3'].client.refresh.call_count, 3)
        self.assertFalse(batch['results']['0']['prepared_at'])
        self.assertTrue(batch['results']['0']['warmups']['initial']['exchange_ok'])
        self.assertFalse(batch['results']['0']['warmups']['refresh']['exchange_ok'])
        stopped = batch['results']['2']['warmups']['refresh']
        self.assertIsNone(stopped['exchange_ok'])
        self.assertIn('未重复换票', stopped['message'])
        self.assertIn('07:55:00', stopped['checked_at'])
        self.assertEqual(batch['results']['1']['last_code'], '0')
        self.assertFalse(self.scheduler.diagnostic_accounts)
        self.scheduler.diagnostic_observer.assert_called_once()

    def test_expired_primary_only_rejoins_after_verified_replacement(self):
        for row in self.rows:
            row['credential_revision'] = 12
        def before(account):
            if account.client.renew_app_session.called or account.id == '0' and self.current.minute == 55:
                return
            code = '214100' if account.id == '2' else '420000'
            raise ActivityError('需要验证', code, 401, retryable=False)
        self.scheduler.prepare_account = Mock(side_effect=before)
        self.scheduler.recovered_recharge_ids = Mock(return_value={'0', '2', 'outside'})
        batch = self.run_from_lead(3)
        self.scheduler.recovered_recharge_ids.assert_called_once_with({'0': 12, '1': 12})
        self.assertEqual([c.args[0].id for c in self.scheduler.prepare_account.call_args_list].count('2'), 1)
        self.assertEqual(batch['submissions'], 1)
        self.assertEqual(batch['results']['0']['state'], 'success')
        self.assertEqual(batch['results']['0']['warmups']['initial']['last_code'], '420000')
        self.assertEqual(batch['results']['0']['warmups']['refresh']['state'], 'armed')
        self.assertEqual(batch['results']['1']['submissions'], 0)
        self.assertEqual(batch['results']['2']['submissions'], 0)

    def test_zero_initial_success_can_recover_and_outbox_retry_never_repeats_draw(self):
        self.scheduler.plan_prepared = Mock(side_effect=RuntimeError('暂时不可用'))
        client = self.accounts['0'].client
        client.renew_app_session.side_effect = [TimeoutError(), None]
        batch = self.run_from_lead(1)
        self.assertEqual(batch['pending_warmups'], ['initial', 'refresh'])
        self.assertEqual(batch['submissions'], 1)
        self.assertTrue(batch['notified'])
        self.scheduler.plan_prepared = Mock()
        restarted = RechargePlans(self.scheduler)
        self.addCleanup(restarted.db.close)
        restarted.notify()
        restarted.notify()
        snapshots = [call.args[0] for call in self.scheduler.plan_prepared.call_args_list]
        self.assertEqual([(b['warmup_stage'], b['results']['0']['exchange_ok']) for b in snapshots],
                         [('initial', False), ('refresh', True)])
        client.claim_scheduled.assert_called_once()
        self.scheduler.diagnostic_observer.assert_called_once()
        self.assertFalse(restarted.detail(batch['id'])['pending_warmups'])

    def test_manual_test_notifies_both_stages_even_if_no_number_can_draw(self):
        self.scheduler.plan_prepared = Mock()
        self.rows[0]['status'] = 'invalid'
        batch = self.run_plan(self.saved(account_ids=['0']), test=True)
        self.assertEqual(batch['submissions'], 0)
        self.scheduler.plan_prepared.assert_called_once()
        self.assertEqual(self.scheduler.plan_prepared.call_args.args[0]['warmup_stage'], 'test')
        self.scheduler.diagnostic_observer.assert_called_once()

    def test_30_second_window_with_two_checks_and_200_ms_start_spacing(self):
        self.scheduler.until_coupon = True
        self.rows = self.rows[:2]
        self.current = self.current.replace(hour=7, minute=49, second=57)
        start_time = self.current
        def advance(seconds):
            self.current += timedelta(seconds=seconds)
            return False
        self.scheduler.shutdown_event.wait = advance
        self.accounts['0'].client.refresh.side_effect = [self.proof(rd_status=7), self.proof(rd_status=6)]
        self.accounts['1'].client.refresh.side_effect = lambda **_: self.proof(rd_status=7)
        sends = []
        def claim(before_submit):
            before_submit()
            sends.append(self.current)
            advance(.080)  # response latency must not add to the configured start spacing
            raise ActivityError('未开放', '160001', 400)
        self.accounts['1'].client.claim_scheduled.side_effect = claim
        with patch('recharge.plans.threading.Thread.start'):
            self.controller.tick()
        run, = self.controller.active
        with patch('time.monotonic', side_effect=lambda: (self.current-start_time).total_seconds()):
            self.controller.execute(run)
        batch = self.controller.detail(run)
        self.assertEqual(len(sends), 150)
        self.assertEqual(sends[0], start_time+timedelta(minutes=10))
        self.assertLess(sends[-1], datetime.fromisoformat(batch['end_at']))
        self.assertTrue(all(.200 <= (b-a).total_seconds() <= .200002 for a,b in zip(sends, sends[1:])))
        self.assertFalse(self.accounts['0'].client.claim_scheduled.called)
        self.assertEqual(len(batch['results']['1']['requests']), 150)
        self.assertEqual(batch['submissions'], 150)

    def test_fair_rotation_slow_accounts_cannot_take_the_entire_pool(self):
        order = []
        def claim(aid, before_submit):
            before_submit()
            order.append(aid)
            if order.count(aid) == 1:
                raise ActivityError('暂无库存', '160002', 400)
            return {'success': True, 'code': '0'}
        for aid, account in self.accounts.items():
            account.client.claim_scheduled.side_effect = lambda before_submit, key=aid: claim(key, before_submit)
        run = self.run_plan(self.saved(interval_ms=200, concurrency=1))
        self.assertEqual(order[:16], [str(n) for n in range(16)])
        self.assertEqual(len(order), 32)
        self.assertTrue(all(result['state'] == 'success' for result in run['results'].values()))

    def test_thirty_one_candidates_only_sixteen_verified_dispatch_with_bounded_concurrency(self):
        for i in range(16, 31):
            self.rows.append({'id': str(i), 'phone_masked': '199****%04d' % i, 'status': 'active'})
            self.accounts[str(i)] = SimpleNamespace(id=str(i), client=SimpleNamespace(
                operation_lock=threading.RLock(), renew_app_session=Mock(),
                refresh=Mock(side_effect=lambda **_: self.proof()), claim_scheduled=Mock()))
        self.scheduler.until_coupon = True
        self.scheduler.verified_recharge_ids = Mock(return_value={str(i) for i in range(16)})
        plan, = self.controller.plans()
        result = self.run_plan(plan)
        self.assertEqual((result['account_count'], result['submissions']), (31, 16))
        self.assertTrue(all(result['results'][str(i)]['state'] == 'success' for i in range(16)))
        for i in range(16,31):
            self.accounts[str(i)].client.claim_scheduled.assert_not_called()
            self.assertEqual(result['results'][str(i)]['submissions'], 0)

    def test_expiry_while_waiting_for_credentials_never_submits(self):
        def delayed(before_submit):
            self.current += timedelta(seconds=30)
            before_submit()
            self.fail('窗口结束后不应提交')
        self.accounts['0'].client.claim_scheduled.side_effect = delayed
        result = self.run_plan(self.saved(concurrency=1, interval_ms=200))
        self.assertEqual(result['submissions'], 0)
        self.assertFalse(self.accounts['1'].client.claim_scheduled.called)

    def test_overlapping_windows_and_late_edits_cannot_replay_a_submission(self):
        plan = self.saved(account_ids=['0'])
        with self.assertRaisesRegex(ActivityError, '相同号码'):
            self.saved(account_ids=['0'], kind='date', date='2026-12-23', start_time='08:00:01.000')
        self.saved(account_ids=['1'])
        self.saved(account_ids=['0'], start_time='08:00:30.000', end_time='08:00:31.000')
        self.assertEqual(self.run_plan(plan)['submissions'], 1)
        self.current += timedelta(seconds=1)
        edited = self.saved(id=plan['id'], account_ids=['0'], start_time='08:00:01.000')
        restarted = RechargePlans(self.scheduler)
        self.addCleanup(restarted.db.close)
        self.controller = restarted
        replay = self.run_plan(edited)
        self.assertEqual(replay['submissions'], 0)
        self.assertEqual(replay['results']['0']['state'], 'skipped')
        self.assertEqual(self.accounts['0'].client.claim_scheduled.call_count, 1)

    def test_disable_during_prewarm_never_dispatches_a_prepared_account(self):
        plan = self.saved()
        self.scheduler.plan_prepared = lambda batch: self.saved(id=plan['id'], enabled=False)
        result = self.run_plan(plan)
        self.assertEqual(result['state'], 'interrupted')
        self.assertEqual(result['submissions'], 0)
        self.assertFalse(self.scheduler.diagnostic_accounts)
        self.assertTrue(all(r['state'] == 'interrupted' for r in result['results'].values()))

    def test_validation_preserves_existing_plans_and_legacy_mode(self):
        for changes in [{'concurrency': 5}, {'interval_ms': 199}, {'max_attempts': 151}, {'max_attempts': True}, {'enabled': 'true'},
                        {'kind': 'date', 'date': '2026-12-24'}, {'account_ids': ['foreign-owner']},
                        {'end_time': '07:59:00.000'}, {'start_time': '08:00'}, {'auto_concurrency': 1}]:
            with self.assertRaises(ActivityError):
                self.saved(**changes)
            self.assertFalse(self.controller.configured)
        plan = self.saved()
        self.assertEqual(self.controller.get_plan(plan['id']), plan)
        self.assertTrue(self.controller.configured)
        self.saved(id=plan['id'], name='编辑后', enabled=False)
        self.assertEqual(len(self.controller.plans()), 1)

    def test_next_minute_test_once_per_account_and_does_not_modify_plan(self):
        self.current = self.current.replace(second=59, microsecond=900000)
        plan = self.saved()
        # Keep the test clear of the formal prewarm window.
        self.current = self.current.replace(day=22, hour=12, minute=0)
        with patch('recharge.plans.threading.Thread.start'):
            run = self.controller.test(plan['id'])
        self.assertEqual(run['start_at'], '2026-12-22T12:01:00+08:00')
        self.assertEqual(run['settings']['max_attempts'], 1)
        self.current = datetime.fromisoformat(run['start_at'])
        self.controller.execute(run['id'])
        self.assertEqual(self.controller.get_plan(plan['id']), plan)
        for account in self.accounts.values():
            self.assertEqual(account.client.claim_scheduled.call_count, 1)
        result = self.controller.detail(run['id'])
        self.assertEqual(result['submissions'], 16)
        for entry in result['results'].values():
            self.assertEqual(entry['state'], 'success')
            self.assertEqual(entry['requests'][0]['response']['message'], '合成成功')

    def test_busy_never_overrides_hard_rejections_unknown_results_or_one_shot_mode(self):
        later = '活动太火爆了，请稍后重试'
        errors = [ActivityError(later, 'GWT_LIMITED', 429), ActivityError(later, 'GWT_LIMITED', 403),
                  ActivityError(later, 'GWT_LIMITED', 400, retryable=False),
                  ActivityError(later, '160030', 400), ActivityError('禁止访问', 'GWT_LIMITED', 400),
                  ActivityError(later, 'GWT_LIMITED', 400)]
        for i, error in enumerate(errors):
            client = self.accounts[str(i)].client
            def reject(before_submit, error=error, client=client, uncertain=i == 5):
                before_submit()
                client.uncertain = uncertain
                raise error
            client.claim_scheduled.side_effect = reject
        run = self.run_plan(self.saved(account_ids=[str(i) for i in range(len(errors))]))
        self.assertEqual([r['submissions'] for r in run['results'].values()], [1] * len(errors))
        self.assertEqual(run['results']['5']['state'], 'unknown')
        self.current += timedelta(minutes=1)
        self.accounts['5'].client.uncertain = False
        def busy(before_submit):
            before_submit()
            raise ActivityError(later, 'GWT_LIMITED')
        self.accounts['6'].client.claim_scheduled.side_effect = busy
        once = self.run_plan(self.saved(account_ids=['6']), test=True)
        self.assertEqual(once['submissions'], 1)

    def test_rate_limit_stops_and_invalid_accounts_do_not_send(self):
        self.rows[1]['status'] = 'login_required'
        self.accounts['2'].client.refresh.side_effect = lambda **_: self.proof(device_ready=False)
        for aid, error in [('0', ActivityError('活动火爆', 'TRAFFIC_LIMITED', 429)),
                           ('3', ActivityError('会话无效', 'LOGIN_REQUIRED', 401))]:
            def claim(before_submit, error=error):
                before_submit()
                raise error
            self.accounts[aid].client.claim_scheduled.side_effect = claim
        result = self.run_plan()
        self.assertEqual(result['results']['1']['state'], 'skipped')
        self.assertEqual(result['results']['2']['state'], 'failed')
        for aid in ('1', '2'):
            self.assertEqual(self.accounts[aid].client.claim_scheduled.call_count, 0)
        for aid in ('0', '3'):
            self.assertEqual(self.accounts[aid].client.claim_scheduled.call_count, 1)
            self.assertTrue(result['results'][aid]['requests'][0]['received_at'])

    def test_retries_are_bounded_and_capture_each_business_response(self):
        def not_open(before_submit):
            before_submit()
            raise ActivityError('尚未开放', '160001', 409)
        self.accounts['0'].client.claim_scheduled.side_effect = not_open
        calls = []
        def sleep(seconds):
            calls.append(seconds)
            self.current += timedelta(seconds=seconds)
            return False
        self.scheduler.shutdown_event.wait = sleep
        with patch('time.monotonic', side_effect=lambda: self.current.timestamp()):
            run = self.run_plan(self.saved(account_ids=['0'], max_attempts=3))
        rows = run['results']['0']['requests']
        self.assertEqual([r['sequence'] for r in rows], [1, 2, 3])
        self.assertTrue(all(r['response']['code'] == '160001' for r in rows))
        self.assertEqual([s for s in calls if s > 0], [1, 1])

    def test_completed_occurrence_is_not_dispatched_twice_and_history_survives_restart(self):
        plan = self.saved(kind='date', date='2026-12-23')
        run = self.run_plan(plan)
        self.assertIsNone(self.controller.launch(plan, self.current, self.current+timedelta(seconds=30)))
        again = RechargePlans(self.scheduler)
        self.addCleanup(again.db.close)
        self.assertEqual(again.detail(run['id'])['submissions'], 16)
        self.assertEqual(again.history()['total'], 1)
        self.assertEqual(again.history(25)['items'], [])

    def test_interrupted_batch_is_preserved_without_replay(self):
        plan = self.saved()
        with patch('recharge.plans.threading.Thread.start'):
            run = self.controller.launch(plan, self.current, self.current+timedelta(seconds=30))
        again = RechargePlans(self.scheduler)
        self.addCleanup(again.db.close)
        record = again.detail(run['id'])
        self.assertEqual(record['state'], 'interrupted')
        self.assertTrue(all(r['state'] == 'interrupted' for r in record['results'].values()))
        self.assertFalse(again.active)
        self.assertEqual(sum(a.client.claim_scheduled.call_count for a in self.accounts.values()), 0)

    def test_cold_restart_during_first_four_warmups_keeps_every_candidate_identifiable(self):
        self.rows[0]['phone_masked'] = '19900000000'
        plan = self.saved()
        start = self.current + timedelta(minutes=1)
        with patch('recharge.plans.threading.Thread.start'):
            run = self.controller.launch(plan, start, start + timedelta(seconds=30), test=True)
        for aid in plan['account_ids'][:4]:
            self.controller.update_account(run['id'], aid, state='preparing')
        self.rows.clear()  # A later login directory must not rewrite the run's identity.
        again = RechargePlans(self.scheduler)
        self.addCleanup(again.db.close)
        again.notify()
        again.notify()
        self.scheduler.diagnostic_observer.assert_called_once()
        batch = self.scheduler.diagnostic_observer.call_args.args[0]
        self.assertEqual(batch['submissions'], 0)
        self.assertLess(batch['finished_at'], batch['start_at'])
        self.assertNotIn('19900000000', json.dumps(batch))
        self.assertIn('未发起领取', batch['message'])
        self.assertEqual(len(batch['results']), len(plan['account_ids']))
        for aid, item in batch['results'].items():
            self.assertEqual(item['phone_masked'], '199****%04d' % int(aid))
            self.assertIn('未发起领取', item['message'])
            self.assertNotIn('待确认', item['message'])
            self.assertEqual(item['requests'], [])

    def test_restart_preserves_received_results_and_marks_only_outstanding_intents_uncertain(self):
        plan = self.saved(account_ids=['0', '1', '2', '3'])
        with patch('recharge.plans.threading.Thread.start'):
            run = self.controller.launch(plan, self.current, self.current + timedelta(seconds=30))
        identity = run['id']
        self.controller.update_account(identity, '0', state='success', submissions=1, message='已领取')
        self.controller.update_account(identity, '1', state='running', submissions=2, submitted=True,
                                       uncertain=True, last_received_at=self.current.isoformat(), last_response='上轮回执')
        intent = {'sequence': 2, 'sent_at': self.current.isoformat(), 'received_at': None}
        with self.controller.db:
            self.controller.db.execute('INSERT INTO requests VALUES(?,?,?,?)', (identity, '1', 2, json.dumps(intent)))
        self.controller.update_account(identity, '2', state='running', submissions=1, submitted=True,
                                       uncertain=False, last_received_at=self.current.isoformat(), message='活动还未开始')
        again = RechargePlans(self.scheduler)
        self.addCleanup(again.db.close)
        self.assertEqual(again.history()['items'][0]['submissions'], 4)
        rows = again.detail(identity)['results']
        self.assertEqual(rows['0']['state'], 'success')
        self.assertTrue(rows['1']['uncertain'])
        self.assertIn('待确认', rows['1']['message'])
        self.assertIsNone(rows['1'].get('last_received_at'))
        self.assertEqual(rows['1']['last_sent_at'], intent['sent_at'])
        self.assertFalse(rows['2']['uncertain'])
        self.assertEqual(rows['2']['message'], '活动还未开始')
        self.assertIn('未发起领取', rows['3']['message'])
        self.assertIsNone(again.launch(plan, self.current, self.current + timedelta(seconds=30)))
        self.assertFalse(again.active)

    def test_expired_window_no_replay_and_notification_retry_has_no_submissions(self):
        plan = self.saved()
        start = self.current-timedelta(minutes=1)
        run = self.controller.launch(plan, start, start+timedelta(seconds=30))
        self.assertEqual(run['state'], 'completed')
        self.scheduler.diagnostic_observer.side_effect = RuntimeError('暂不可用')
        self.controller.notify()
        self.assertFalse(self.controller.detail(run['id'])['notified'])
        self.scheduler.diagnostic_observer.side_effect = None
        self.controller.notify()
        self.controller.notify()
        self.assertEqual(self.scheduler.diagnostic_observer.call_count, 2)
        self.assertTrue(self.controller.detail(run['id'])['notified'])

    def test_shared_concurrency_cap_and_all_accounts_prepared_before_dispatch(self):
        active, maximum = 0, 0
        lock = threading.Lock()
        def claim(before_submit):
            nonlocal active, maximum
            self.assertTrue(all(a.client.refresh.called for a in self.accounts.values()))
            before_submit()
            with lock:
                active += 1
                maximum = max(maximum, active)
            time.sleep(.005)
            with lock:
                active -= 1
            return {'message': '合成成功'}
        for account in self.accounts.values():
            account.client.claim_scheduled.side_effect = claim
        self.run_plan(self.saved(auto_concurrency=True))
        self.assertEqual(maximum, 4)
        self.assertFalse(self.scheduler.diagnostic_accounts)

    def test_sensitive_response_fields_and_phones_are_not_saved(self):
        result = safe({'token': 'secret', 'phone': '19900004812', 'details': [{'sessionId': 'private'}],
                       'message': 'token=private https://a.test?key=secret'})
        self.assertNotIn('secret', json.dumps(result))
        self.assertNotIn('private', json.dumps(result))
        self.assertEqual(result['phone'], '199****4812')
        self.assertIn('已截断', safe('x'*17000))

    def test_160_synthetic_accounts_with_complete_request_records(self):
        original = copy.copy(self.rows[0])
        template = self.accounts['0']
        for i in range(16, 160):
            identity = str(i)
            self.rows.append({**original, 'id': identity, 'phone_masked': '199****%04d' % i})
            self.accounts[identity] = SimpleNamespace(id=identity, client=SimpleNamespace(
                operation_lock=threading.RLock(), renew_app_session=Mock(),
                refresh=Mock(side_effect=lambda **_: self.proof()),
                claim_scheduled=Mock(side_effect=template.client.claim_scheduled.side_effect)))
        start = time.monotonic()
        run = self.run_plan(self.saved(account_ids=[r['id'] for r in self.rows], auto_concurrency=True), test=True)
        self.assertEqual(len(run['results']), 160)
        self.assertEqual(run['submissions'], 160)
        self.assertTrue(all(len(r['requests']) == 1 and r['requests'][0]['duration_ms'] is not None for r in run['results'].values()))
        self.assertFalse(self.scheduler.diagnostic_accounts)
        self.assertLess(time.monotonic()-start, 10)

    def test_legacy_archive_keeps_all_batches_without_new_claim_or_notification(self):
        batch = {'id': 'old-batch', 'name': '旧测试', 'mode': 'test', 'state': 'completed',
            'run_at': self.current.isoformat(), 'start_at': self.current.isoformat(),
            'results': {'0': {'state': 'success', 'phone_masked': '199****0000', 'submissions': 1,
                'request_records': [{'sequence': 1, 'response': {'message': '已返回', 'token': 'private'}}]}}}
        self.controller.archive(batch)
        self.controller.archive(batch)
        for i in range(15):
            self.controller.archive({**batch, 'id': str(i)})
        self.assertEqual(self.controller.history()['total'], 16)
        detail = self.controller.detail('old-batch')
        self.assertNotIn('private', json.dumps(detail))
        self.assertEqual(detail['results']['0']['requests'][0]['response']['message'], '已返回')
        self.controller.notify()
        self.scheduler.diagnostic_observer.assert_not_called()

    def test_editing_active_plan_keeps_run_configuration_snapshot(self):
        plan = self.saved()
        with patch('recharge.plans.threading.Thread.start'):
            run = self.controller.launch(plan, self.current, self.current+timedelta(seconds=30))
        self.saved(id=plan['id'], enabled=False, max_attempts=1)
        self.assertFalse(self.controller.get_plan(plan['id'])['enabled'])
        self.assertEqual(self.controller.detail(run['id'])['settings']['max_attempts'], 3)


if __name__ == '__main__':
    unittest.main()
