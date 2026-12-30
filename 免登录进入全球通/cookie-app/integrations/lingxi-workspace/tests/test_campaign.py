from datetime import datetime, timedelta
import time
import unittest
from threading import Event, Lock
from unittest.mock import patch

from campaign import Campaigns, BEIJING, DEFAULTS, run_burst, local_now
from store import CAMPAIGN_WARMUP_SECONDS
from engine import Engine, AppCredentialError, AppLoginError, LingxiError
from store import WorkspaceError, now_iso
from test_workspace import MemoryStore


class CampaignTests(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.engine = Engine(self.store, 'fixture-key')
        self.campaign = Campaigns(self.engine)
        self.owner, self.aid = 'fixture-owner', 'a' * 32
        self.now = datetime(2026, 11, 19, 9, 48, 0, tzinfo=BEIJING)
        self.store.put('account', self.aid, self.owner, {'phone': '19900000000', 'phoneMasked': '199****0000', 'cookie': 'fixture-cookie', 'authCode': 'fixture-auth', 'verifiedAt': now_iso(), 'source': 'sms', 'appVerifiedAt': now_iso()}, state='ready')

    def result_notices(self):
        return [n for n in self.store.list("notification", self.owner) if not n["id"].startswith(("plan-", "warmup-"))]

    def enable(self):
        return self.campaign.save(self.owner, {**DEFAULTS, 'enabled': True, 'accountIds': [self.aid],
            'phrase': {'date': '2026-11-19', 'message': '当日测试口令'}})

    def phrase(self, message='当日测试口令'):
        return self.campaign.save_phrase(self.owner, {'date': '2026-11-19', 'message': message})

    def test_app_refusal_after_warmup_blocks_dispatch_even_with_a_ready_lingxi_ticket(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable()
            task = self.campaign.make_task(self.owner, self.aid, '合成口令', self.now,
                self.now + timedelta(seconds=2), 1, 'f' * 32, self.now.date().isoformat())
            task.update(preparedFor=task['dueAt'], preparedAt=now_iso(), preparationState='ready',
                        burstConversations=[self.engine.create_conversation(self.owner, self.aid)['id']])
            self.store.put('task', task['id'], self.owner, task, state='scheduled', due_at=self.now, revision=task['revision'])
            account = self.engine.account(self.owner, self.aid)
            account['appRejectedAt'] = now_iso()
            self.store.put('account', self.aid, self.owner, account, state='ready', revision=account['revision'])
            with patch.object(self.engine, 'ensure_token') as token, patch('engine.chat') as chat:
                self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'], 'failed')
                token.assert_not_called()
                chat.assert_not_called()

    def test_switch_off_during_burst_prevents_subsequent_sends(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable()
            task = self.campaign.make_task(self.owner, self.aid, '合成口令', self.now,
                self.now + timedelta(seconds=0.4), 2, 'f' * 32, self.now.date().isoformat())
            task.update(preparedFor=task['dueAt'], preparedAt=now_iso(), preparationState="ready",
                        burstConversations=[self.engine.create_conversation(self.owner, self.aid)['id'] for _ in range(2)])
            self.store.put('task', task['id'], self.owner, task, state='scheduled', due_at=self.now, revision=task['revision'])
            closed, guard, sent = Event(), Lock(), []
            calls = []
            def chat(_account, _message, before_send):
                with guard:
                    calls.append(1)
                    first = len(calls) == 1
                if not first:
                    self.assertTrue(closed.wait(3))
                before_send()
                sent.append(1)
                if first:
                    self.campaign.set_enabled(self.owner, {'enabled':False})
                    closed.set()
                yield {'type':'done'}
            with patch('engine.verify_token'), patch('engine.chat', side_effect=chat):
                self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'],'stopped')
            self.assertEqual(len(sent),1)
            self.assertFalse(self.campaign.settings(self.owner)['enabled'])

    def test_legacy_empty_plan_does_not_remind_or_reuse_prior_day_phrase(self):
        with patch('campaign.local_now', return_value=self.now):
            self.store.put('campaign', 'weekly', self.owner, dict(DEFAULTS, enabled=True, accountIds=[self.aid]))
            self.store.put('phrase', '2026-11-18', self.owner, {'message': '昨天的口令'})
            self.campaign.tick(self.owner, self.now.replace(minute=49))
            self.assertEqual(self.store.list('notification', self.owner), [])
            for _ in range(3):
                self.campaign.tick(self.owner, self.now.replace(minute=58))
            notices = self.store.list('notification', self.owner)
            self.assertFalse(notices)
            self.assertEqual(self.store.list('task', self.owner), [])

    def test_phrase_creates_one_idempotent_five_send_task_and_manual_stop_is_not_recreated(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable(); self.phrase()
            self.campaign.tick(self.owner, self.now)
            self.assertEqual(self.store.list('task', self.owner), [], f'未到提前{CAMPAIGN_WARMUP_SECONDS}秒，不创建任务')
            self.campaign.tick(self.owner, self.now.replace(minute=55))
            self.campaign.tick(self.owner, self.now.replace(minute=55))
            tasks = self.store.list('task', self.owner)
            self.assertEqual(len(tasks), 1)
            self.assertEqual(tasks[0]['burstCount'], 5)
            self.assertEqual(tasks[0]['dueAt'], '2026-11-19T10:00:00+08:00')
            self.assertEqual(tasks[0]['endAt'], '2026-11-19T10:00:05+08:00')
            self.engine.stop_task(self.owner, tasks[0]['id'])
            self.campaign.tick(self.owner, self.now.replace(minute=55))
            self.assertEqual(self.store.list('task', self.owner)[0]['state'], 'stopped')

    def test_editing_phrase_cancels_old_task_and_changed_time_rebuilds_with_new_identity(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable(); self.phrase()
            self.campaign.tick(self.owner, self.now.replace(minute=55))
            old = self.store.list('task', self.owner)[0]
            self.phrase('修改口令')
            self.campaign.tick(self.owner, self.now.replace(minute=55))
            tasks = self.store.list('task', self.owner)
            self.assertEqual(len(tasks), 2)
            self.assertEqual(self.store.get('task', old['id'], self.owner)['state'], 'stopped')
            self.assertEqual([task['message'] for task in tasks if task['state'] == 'scheduled'], ['修改口令'])
            self.campaign.save(self.owner, {**DEFAULTS, 'enabled': False, 'accountIds': [self.aid]})
            self.assertTrue(all(task['state'] == 'stopped' for task in self.store.list('task', self.owner)))

    def test_disable_then_enable_resumes_unstarted_plan_and_reminder_edit_keeps_it(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable(); self.phrase()
            self.campaign.tick(self.owner, self.now.replace(minute=58))
            original = self.store.list('task', self.owner)[0]
            self.campaign.save(self.owner, {**DEFAULTS, 'enabled': True, 'accountIds': [self.aid], 'reminderTime': '09:49:00'})
            self.assertEqual(self.store.get('task', original['id'], self.owner)['state'], 'scheduled')
            self.campaign.save(self.owner, {**DEFAULTS, 'enabled': False, 'accountIds': [self.aid]})
            self.assertEqual(self.store.get('task', original['id'], self.owner)['state'], 'stopped')
            self.enable(); self.campaign.tick(self.owner, self.now.replace(minute=58))
            self.assertEqual(self.store.get('task', original['id'], self.owner)['state'], 'scheduled')
            self.campaign.save(self.owner, {**DEFAULTS, 'enabled': True, 'accountIds': [self.aid], 'startTime': '09:59:58'})
            self.campaign.tick(self.owner, self.now.replace(minute=58))
            scheduled = [task for task in self.store.list('task', self.owner) if task['state'] == 'scheduled']
            self.assertEqual(len(scheduled), 1)
            self.assertNotEqual(scheduled[0]['id'], original['id'])
            self.assertEqual(scheduled[0]['dueAt'], '2026-11-19T09:59:58+08:00')

    def test_day_and_window_boundaries_and_owner_validation(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable(); self.phrase()
            self.campaign.tick(self.owner, self.now.replace(day=20, minute=59))
            self.campaign.tick(self.owner, self.now.replace(hour=10, minute=0, second=6))
            self.assertEqual(self.store.list('task', self.owner), [])
            with self.assertRaises(WorkspaceError):
                self.campaign.save('other-owner', {**DEFAULTS, 'enabled': True, 'accountIds': [self.aid]})
            self.campaign.save(self.owner, {**DEFAULTS, 'accountIds': [self.aid], 'burstCount': 10})
            for overrides in [{'burstCount': 11}, {'weekdays': []}, {'endTime': '09:59:58'}, {'startTime': 'garbage'}, {'enabled': 'true'}, {'accountIds': [self.aid, self.aid]}]:
                with self.assertRaises(WorkspaceError):
                    self.campaign.save(self.owner, {**DEFAULTS, 'accountIds': [self.aid], **overrides})
        with patch('campaign.local_now', return_value=self.now.replace(hour=10, minute=0)):
            self.assertEqual(self.phrase('发送时间后仍可修改')['phrase']['message'], '发送时间后仍可修改')

    def test_save_accepts_more_than_sixteen_distinct_accounts(self):
        ids = []
        for index in range(20):
            aid = f'{index:032x}'
            ids.append(aid)
            self.store.put('account', aid, self.owner, {'phone': f'1990000{index:04d}', 'phoneMasked': f'199****{index:04d}', 'cookie': 'fixture-cookie', 'authCode': 'fixture-auth', 'verifiedAt': now_iso(), 'source': 'sms', 'appVerifiedAt': now_iso()}, state='ready')
        self.campaign.save_phrase(self.owner, {'date': local_now().date().isoformat(), 'message': '合成口令'})
        saved = self.campaign.save(self.owner, {**DEFAULTS, 'enabled': True, 'accountIds': ids})
        self.assertEqual(saved['settings']['accountIds'], ids)

    def test_trigger_uses_configured_millisecond_without_implicit_lead(self):
        start = datetime(2026, 11, 19, 10, 0, 0, 100000, tzinfo=BEIJING)
        end = datetime(2026, 11, 19, 10, 0, 5, tzinfo=BEIJING)
        task = self.campaign.make_task(self.owner, self.aid, '测试', start, end, 10, 'f' * 32, '2026-11-19', start)
        self.assertEqual(task['dueAt'], '2026-11-19T10:00:00.100000+08:00')
        self.assertEqual(task['sendWindowSeconds'], 4.9)

    def test_save_normalizes_legacy_seconds_and_accepts_milliseconds(self):
        self.campaign.save_phrase(self.owner, {'date': local_now().date().isoformat(), 'message': '合成口令'})
        saved = self.campaign.save(self.owner, {**DEFAULTS, 'enabled': True, 'accountIds': [self.aid], 'startTime': '09:59:59.1', 'endTime': '10:00:00.100', 'reminderTime': '09:50:00'})
        self.assertEqual(saved['settings']['startTime'], '09:59:59.100')
        self.assertEqual(saved['settings']['endTime'], '10:00:00.100')
        self.assertNotIn('reminderTime', saved['settings'])

    def test_notification_summary_has_only_masked_phone_times_and_thirty_character_reply(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable(); self.phrase()
            self.campaign.tick(self.owner, self.now.replace(minute=58))
            task = self.store.list('task', self.owner)[0]
            task.update(burstResults=[{'state': 'completed', 'sentAt': self.now.isoformat(), 'finishedAt': (self.now + timedelta(seconds=2)).isoformat(), 'output': '联系19912345678' + '好' * 100}])
            self.store.put('task', task['id'], self.owner, task, account_id=self.aid, state='completed', revision=task['revision'])
            for _ in range(2):
                self.campaign.tick(self.owner, self.now.replace(hour=10, minute=1))
            notices = self.result_notices()
            self.assertEqual(len(notices), 1)
            content = notices[0]['content']
            self.assertFalse(notices[0].get('manual', False))
            self.assertNotIn('19912345678', content)
            self.assertNotIn('19900000000', content)
            columns = content.splitlines()[0].split(' | ')
            self.assertEqual(len(columns), 4)
            self.assertEqual(len(columns[3]), 30)
            self.assertEqual(columns[0], '199****0000')
            self.assertEqual(columns[1], '2026-11-19 09:48:00')
            self.assertEqual(columns[2], '2026-11-19 09:48:02')

    def test_manual_test_results_preserve_origin_after_scheduler_resumes(self):
        for kind in ('single', 'batch'):
            with self.subTest(kind=kind), patch('campaign.local_now', return_value=self.now):
                self.setUp()
                self.enable(); self.phrase()
                if kind == 'single':
                    self.campaign.test_send(self.owner, {'accountId': self.aid, 'message': '测试口令'})
                else:
                    self.campaign.test_send_all(self.owner)
                for task in self.store.list('task', self.owner):
                    self.store.put('task', task['id'], self.owner, task, account_id=self.aid, state='completed', revision=task['revision'])
                Campaigns(self.engine).tick(self.owner, self.now + timedelta(minutes=2))
                notices = self.result_notices()
                self.assertEqual(len(notices), 1)
                self.assertIs(notices[0]['manual'], True)

    def test_summary_uses_last_round_per_account_and_preserves_complete_history(self):
        second = 'b' * 32
        self.store.put('account', second, self.owner, {'phoneMasked': '138****0001', 'cookie': 'fixture-cookie', 'authCode': 'fixture-auth', 'phone': '13800000001', 'source': 'sms', 'appVerifiedAt': now_iso(), 'verifiedAt': now_iso()}, state='ready')
        with patch('campaign.local_now', return_value=self.now):
            self.phrase()
            self.campaign.save(self.owner, {**DEFAULTS, 'accountIds': [self.aid, second]})
            self.phrase()
            self.campaign.test_send_all(self.owner)
            tasks = self.store.list('task', self.owner)
            histories = [
                [
                    {'number': 3, 'state': 'completed', 'sentAt': (self.now + timedelta(seconds=2)).isoformat(), 'finishedAt': (self.now + timedelta(seconds=3)).isoformat(), 'output': '联系19912345678\n\t' + '好' * 60},
                    {'number': 1, 'state': 'completed', 'sentAt': self.now.isoformat(), 'finishedAt': (self.now + timedelta(seconds=10)).isoformat(), 'output': '第一轮较晚返回'},
                    {'number': 2, 'state': 'completed', 'output': '第二轮回复'},
                ],
                [
                    {'number': 2, 'state': 'unknown', 'sentAt': (self.now + timedelta(seconds=4)).isoformat(), 'firstReplyAt': (self.now + timedelta(seconds=5)).isoformat(), 'finishedAt': (self.now + timedelta(seconds=20)).isoformat(), 'error': '最后一轮等待响应失败'},
                    {'number': 1, 'state': 'completed', 'output': '以前成功的回复'},
                ],
            ]
            for index, (task, history) in enumerate(zip(tasks, histories)):
                task.update(burstResults=history)
                self.store.put('task', task['id'], self.owner, task, account_id=task['accountId'], state='completed' if index == 0 else 'unknown', revision=task['revision'])
                if index == 0:
                    self.campaign.tick(self.owner, self.now)
                    self.assertEqual(self.result_notices(), [])
            for _ in range(2):
                self.campaign.tick(self.owner, self.now)
            notices = self.result_notices()
            self.assertEqual(len(notices), 1)
            self.assertEqual(notices[0]['content'].splitlines(), [
                '199****0000 | 2026-11-19 09:48:02 | 2026-11-19 09:48:03 | 联系199****5678 ' + '好' * 16,
                '138****0001 | 2026-11-19 09:48:04 | 2026-11-19 09:48:05 | 最后一轮等待响应失败',
            ])
            for task, history in zip(tasks, histories):
                self.assertEqual(self.store.get('task', task['id'], self.owner)['burstResults'], history)

    def test_five_sends_proceed_while_first_response_waits_and_replay_is_blocked(self):
        start = local_now() - timedelta(milliseconds=10)
        end = start + timedelta(seconds=0.4)
        task = self.campaign.make_task(self.owner, self.aid, '合成测试', start, end, 5, 'b' * 32)
        starts = []
        def chat(_account, _message, before_send):
            before_send(); starts.append(time.monotonic())
            time.sleep(0.5)
            yield {'type': 'delta', 'text': '完成'}
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat):
            reply = run_burst(self.engine, self.owner, task['id'])
            self.assertEqual(reply['state'], 'completed')
            self.assertEqual(len(starts), 5)
            self.assertLess(max(starts) - min(starts), 0.4)
            self.assertEqual(run_burst(self.engine, self.owner, task['id']), {'skipped': True})
        saved = self.store.get('task', task['id'], self.owner)
        self.assertEqual(saved['completedCount'], 5)
        self.assertEqual(len(self.store.list('message', self.owner)), 5)
        self.assertTrue(all(datetime.fromisoformat(reply['sentAt']) <= end for reply in saved['burstResults']))

    def test_failed_result_write_finishes_batch_without_replaying_the_message(self):
        start = local_now() - timedelta(milliseconds=10)
        task = self.campaign.make_task(self.owner, self.aid, '收尾测试', start, start + timedelta(seconds=1), 1, '7' * 32)
        original_put = self.store.put
        failed_writes = []
        def put(kind, identity, owner, payload, **kwargs):
            if kind == 'task' and payload.get('burstResults') and not failed_writes:
                failed_writes.append(identity)
                raise OSError('synthetic database connection failure')
            return original_put(kind, identity, owner, payload, **kwargs)
        def chat(_account, _message, before_send):
            before_send()
            yield {'type': 'delta', 'text': '已回复'}
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat) as network, patch.object(self.store, 'put', side_effect=put):
            self.assertEqual(run_burst(self.engine, self.owner, task['id']), {'state': 'unknown'})
            self.assertEqual(run_burst(self.engine, self.owner, task['id']), {'skipped': True})
            self.assertEqual(network.call_count, 1)
        saved = self.store.get('task', task['id'], self.owner)
        self.assertEqual(saved['remaining'], 0)
        self.assertTrue(saved['lastFinishedAt'])
        self.assertEqual(self.store.list('message', self.owner)[0]['output'], '已回复')

    def test_early_dispatch_prepares_messages_but_waits_for_exact_send_target(self):
        due = local_now() + timedelta(seconds=0.2)
        task = self.campaign.make_task(self.owner, self.aid, '提前准备测试', due, due + timedelta(seconds=1), 1, '9' * 32)
        starts = []
        def chat(_account, _message, before_send):
            before_send()
            starts.append(local_now())
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat):
            self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'], 'completed')
        self.assertEqual(len(starts), 1)
        self.assertGreaterEqual(starts[0], due)
        self.assertLess((starts[0] - due).total_seconds(), 0.15)

    def test_message_setup_starts_early_but_keeps_the_exact_millisecond_target(self):
        due = local_now() + timedelta(seconds=3, milliseconds=100)
        task = self.campaign.make_task(self.owner, self.aid, '消息准备测试', due, due + timedelta(seconds=1), 1, '8' * 32)
        prepared, sent = [], []
        def chat(_account, _message, before_send):
            prepared.append(local_now())
            before_send()
            sent.append(local_now())
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat):
            self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'], 'completed')
        self.assertLess(prepared[0], due - timedelta(seconds=2))
        self.assertGreaterEqual(sent[0], due, '本地准备提前不能使实际请求提前')
        self.assertLess((sent[0] - due).total_seconds(), 0.15)

    def test_sixteen_accounts_prepare_before_target_and_send_only_once(self):
        from concurrent.futures import ThreadPoolExecutor
        due = local_now() + timedelta(seconds=0.3)
        tasks, sent = [], []
        for index in range(16):
            aid = f'account-{index}'
            self.store.put('account', aid, self.owner, {'phone': '19900000000', 'cookie': 'fixture', 'authCode': 'fixture', 'source': 'sms', 'verifiedAt': now_iso(), 'appVerifiedAt': now_iso()}, state='ready')
            tasks.append(self.campaign.make_task(self.owner, aid, '并发等待', due, due + timedelta(seconds=1), 1, f'{index:032x}'))
        def chat(_account, _message, before_send):
            before_send()
            sent.append(local_now())
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat), ThreadPoolExecutor(max_workers=16) as pool:
            results = list(pool.map(lambda task: run_burst(self.engine, self.owner, task['id']), tasks))
        self.assertEqual([result['state'] for result in results], ['completed'] * 16)
        self.assertEqual(len(sent), 16)
        self.assertTrue(all(stamp >= due for stamp in sent))
        self.assertLess((max(sent) - due).total_seconds(), 0.15)

    def test_expired_and_busy_account_do_not_send_or_retry(self):
        start = local_now() - timedelta(seconds=10)
        expired = self.campaign.make_task(self.owner, self.aid, '测试', start, start + timedelta(seconds=2), 5, 'c' * 32)
        with patch('engine.chat') as chat:
            self.assertEqual(run_burst(self.engine, self.owner, expired['id'])['state'], 'missed')
            chat.assert_not_called()
        start = local_now() - timedelta(milliseconds=10)
        busy = self.campaign.make_task(self.owner, self.aid, '测试', start, start + timedelta(seconds=2), 5, 'd' * 32)
        with self.store.lock('account:' + self.aid), patch('engine.chat') as chat:
            self.assertEqual(run_burst(self.engine, self.owner, busy['id'])['state'], 'failed')
            chat.assert_not_called()

    def test_failure_stage_is_safe_and_reaches_push_once(self):
        for failure, reason in [
            (AppCredentialError("private", code="420000", login_required=True), "App 需重新登录（420000）"),
            (AppCredentialError("private", code="private"), "App 状态未确认"),
            (AppLoginError("private"), "App 验证未完成"),
            (LingxiError("private", authentication=True), "灵犀授权未通过"),
            (LingxiError("private"), "灵犀服务未确认"),
            (TimeoutError("private"), "请求超时"),
            (ValueError("private"), "内部异常"),
        ]:
            with self.subTest(reason=reason), patch.object(self.engine, 'ensure_token', side_effect=failure), patch('engine.chat') as chat:
                task = self.campaign.test_send(self.owner, dict(accountId=self.aid, message='测试'))['task']
                self.assertFalse(self.engine.prepare_task(self.owner, task['id'])['prepared'])
                self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'], 'failed')
                saved = self.store.get('task', task['id'], self.owner)
                self.assertEqual(saved['warmupFailure']['reason'], reason)
                self.assertEqual(saved['preparationFailure']['stage'], '验证')
                self.assertTrue(saved['lastFinishedAt'])
                self.assertNotIn('private', str(saved))
                self.campaign.tick(self.owner)
                self.campaign.tick(self.owner)
                notice = self.store.get('notification', 'test-' + task['id'], self.owner)
                self.assertIn(reason + '，未发送', notice['content'])
                self.assertNotIn('private', notice['content'])
                self.assertTrue(notice['manual'])
                chat.assert_not_called()

    def test_recovered_preparation_is_not_reported_as_failed(self):
        task = self.campaign.test_send(self.owner, dict(accountId=self.aid, message='测试'))['task']
        with patch.object(self.engine, 'ensure_token', side_effect=TimeoutError()):
            self.engine.prepare_task(self.owner, task['id'])
        def chat(_account, _message, before_send):
            before_send()
            yield {'type': 'delta', 'text': '成功回复'}
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat) as sender, patch('campaign.time.sleep'):
            self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'], 'completed')
            sender.assert_called_once()
        saved = self.store.get('task', task['id'], self.owner)
        self.assertEqual(saved['preparationState'], 'ready')
        self.assertEqual(saved['warmupFailure']['code'], 'TIMEOUT')
        self.campaign.tick(self.owner)
        self.assertIn('成功回复', self.store.get('notification', 'test-' + task['id'], self.owner)['content'])

    def test_test_button_schedules_only_one_send_and_prevents_duplicate_running_test(self):
        task = self.campaign.test_send(self.owner, {'accountId': self.aid, 'message': '测试'})['task']
        self.assertEqual(task['burstCount'], 1)
        self.assertTrue(task['isTest'])
        with self.assertRaises(WorkspaceError) as raised:
            self.campaign.test_send(self.owner, {'accountId': self.aid, 'message': '测试'})
        self.assertEqual(raised.exception.code, 'BUSY')

    def test_all_test_requires_saved_today_phrase_and_groups_configured_accounts(self):
        second = 'b' * 32
        self.store.put('account', second, self.owner, {'phone': '13800000001', 'phoneMasked': '138****0001', 'cookie': 'fixture-cookie', 'authCode': 'fixture-auth', 'verifiedAt': now_iso(), 'source': 'sms', 'appVerifiedAt': now_iso()}, state='ready')
        with patch('campaign.local_now', return_value=self.now):
            self.store.put('campaign', 'weekly', self.owner, dict(DEFAULTS, accountIds=[self.aid, second]))
            with self.assertRaises(WorkspaceError) as raised:
                self.campaign.test_send_all(self.owner)
            self.assertEqual(raised.exception.code, 'PHRASE_REQUIRED')
            self.phrase('已保存口令')
            result = self.campaign.test_send_all(self.owner)
            self.assertEqual(result['accountIds'], [self.aid, second])
            self.assertEqual(result['testStartAt'], '2026-11-19T09:49:00+08:00')
            self.assertEqual(result['testEndAt'], '2026-11-19T09:49:10+08:00')
            self.assertEqual(result['triggerAt'], '2026-11-19T09:49:00+08:00')
            tasks = self.store.list('task', self.owner)
            self.assertEqual(len(tasks), 2)
            self.assertEqual({task.get('testRunId') for task in tasks}, {result['runId']})
            self.assertTrue(all(task['dueAt'] == '2026-11-19T09:49:00+08:00' for task in tasks))
            self.assertTrue(all(task['message'] == '已保存口令' and task['burstCount'] == 1 for task in tasks))

            for task in tasks:
                task.update(state='completed', burstResults=[{'state': 'completed', 'sentAt': self.now.isoformat(), 'finishedAt': (self.now + timedelta(seconds=2)).isoformat(), 'output': '测试响应' + '很长' * 30}])
                self.store.put('task', task['id'], self.owner, task, account_id=task['_account'], state='completed', revision=task['revision'])
            self.campaign.tick(self.owner, self.now.replace(hour=10, minute=1))
            notices = self.store.list('notification', self.owner)
            self.assertEqual(len(notices), 1)
            self.assertEqual(notices[0]['title'], '灵犀口令一键测试结果 · 默认计划 · 有效 0 · 无效 0 · 待确认 2')
            lines = notices[0]['content'].splitlines()
            self.assertEqual(len(lines), 2)
            self.assertTrue(all(len(line.split(' | ')[3]) == 30 for line in lines))
            self.assertTrue(all('T' not in line and '+08:00' not in line for line in lines))
            self.assertTrue(lines[0].startswith('199****0000 | 2026-11-19 09:48:00 | 2026-11-19 09:48:02 | '))

    def test_all_test_uses_server_time_ignores_old_window_and_handles_midnight(self):
        late = self.now.replace(hour=23, minute=59, second=59, microsecond=800000)
        with patch('campaign.local_now', return_value=late):
            self.enable(); self.phrase('已保存口令')
            result = self.campaign.test_send_all(self.owner, {'startTime': '09:47:00', 'endTime': 'bad'})
            self.assertEqual(result['scheduledAt'], '2026-11-20T00:00:00+08:00')
            self.assertEqual(result['triggerAt'], '2026-11-20T00:00:00+08:00')
            self.assertEqual(result['testEndAt'], '2026-11-20T00:00:10+08:00')
            self.assertEqual(result['phraseDate'], '2026-11-19')
            run = self.store.get('test_run', result['runId'], self.owner)
            self.assertEqual(run['scheduledAt'], result['scheduledAt'])
            with self.assertRaises(WorkspaceError) as raised:
                self.campaign.test_send_all(self.owner)
            self.assertEqual(raised.exception.code, 'BUSY')

    def test_prize_query_requires_today_phrase_selected_accounts_and_owner_access(self):
        with patch('campaign.local_now', return_value=self.now):
            self.store.put('phrase', '2026-11-18', self.owner, {'message': '旧口令'})
            with self.assertRaises(WorkspaceError) as raised:
                self.campaign.query_prizes(self.owner)
            self.assertEqual(raised.exception.code, 'PHRASE_REQUIRED')
            self.phrase()
            with self.assertRaises(WorkspaceError) as raised:
                self.campaign.query_prizes(self.owner)
            self.assertEqual(raised.exception.code, 'NO_ACCOUNTS')
            self.store.put('campaign', 'weekly', 'other-owner', {**DEFAULTS, 'accountIds': [self.aid]})
            self.store.put('phrase', '2026-11-19', 'other-owner', {'message': '他人口令'})
            with self.assertRaises(WorkspaceError) as raised:
                self.campaign.query_prizes('other-owner')
            self.assertEqual(raised.exception.code, 'NOT_FOUND')
            self.assertEqual(self.store.list('prize_query', self.owner), [])

    def test_prize_query_waits_for_each_full_reply_and_pushes_once_after_all_accounts(self):
        second = 'b' * 32
        self.store.put('account', second, self.owner, {'phone': '13800000001', 'phoneMasked': '138****0001', 'cookie': 'fixture', 'authCode': 'fixture', 'source': 'sms', 'verifiedAt': now_iso(), 'appVerifiedAt': now_iso()}, state='ready')
        with patch('campaign.local_now', return_value=self.now):
            self.phrase()
            self.campaign.save(self.owner, {**DEFAULTS, 'enabled': False, 'accountIds': [self.aid, second]})
            self.phrase('查询当天口令')
            accepted = self.campaign.query_prizes(self.owner)
            run = self.store.get('prize_query', accepted['runId'], self.owner)
            self.assertEqual(self.store.list('task', self.owner), [], 'HTTP 接口只创建持久批次，不等待对话')
            with self.assertRaises(WorkspaceError) as raised:
                self.campaign.query_prizes(self.owner)
            self.assertEqual(raised.exception.code, 'BUSY')
            self.campaign.tick(self.owner, self.now)
            self.assertEqual(len(self.store.list('task', self.owner)), 1)
            sent = []
            def chat(account, message, before_send):
                before_send()
                sent.append((account.app_phone, message))
                yield {'type': 'delta', 'text': '奖品回复' + '好' * 50}
                self.campaign.tick(self.owner, self.now)
                self.assertEqual(len(self.store.list('task', self.owner)), len(sent), '首段响应不能提前派发下一号')
                self.assertEqual(self.store.list('notification', self.owner), [])
                yield {'type': 'done'}
            with patch('engine.verify_token'), patch('engine.chat', side_effect=chat):
                self.assertEqual(self.engine.run_task(self.owner, run['taskIds'][0])['state'], 'completed')
                # 请求返回后重建调度对象，继续同一持久批次，不重发前一个号码。
                resumed = Campaigns(self.engine)
                resumed.tick(self.owner, self.now + timedelta(minutes=2))
                second_task = self.store.get('task', run['taskIds'][1], self.owner)
                self.assertEqual(second_task['dueAt'], (self.now + timedelta(minutes=2)).isoformat())
                self.assertEqual(second_task['burstCount'], 1)
                with patch('campaign.local_now', return_value=self.now + timedelta(minutes=2)):
                    self.assertEqual(self.engine.run_task(self.owner, second_task['id'])['state'], 'completed')
            for _ in range(2):
                resumed.tick(self.owner, self.now + timedelta(minutes=3))
            self.assertEqual(sent, [('19900000000', '查询当天口令'), ('13800000001', '查询当天口令')])
            self.assertEqual(len(self.store.list('message', self.owner)), 2)
            notices = self.store.list('notification', self.owner)
            self.assertEqual(len(notices), 1)
            self.assertEqual(notices[0]['title'], '灵犀口令奖品查询结果')
            self.assertIs(notices[0]['manual'], True)
            lines = [line.split(' | ') for line in notices[0]['content'].splitlines()]
            self.assertEqual([line[0] for line in lines], ['199****0000', '138****0001'])
            self.assertTrue(all(len(line) == 4 and len(line[3]) == 30 for line in lines))
            self.assertEqual(self.store.get('prize_query', run['id'], self.owner)['state'], 'completed')
            view = resumed.view(self.owner)['runs'][0]
            self.assertEqual((view['kind'], view['completedCount'], view['accountCount']), ('prize-query', 2, 2))
            self.assertEqual(len(view['tasks']), 2)

    def test_prize_query_keeps_phrase_snapshot_and_continues_after_unconfirmed_result(self):
        with patch('campaign.local_now', return_value=self.now):
            self.store.put('account', 'second', self.owner, {'phoneMasked': '138****0001', 'phone': '13800000001', 'source': 'sms', 'verifiedAt': now_iso(), 'appVerifiedAt': now_iso()}, state='ready')
            self.phrase()
            self.campaign.save(self.owner, {**DEFAULTS, 'accountIds': [self.aid, 'second']})
            self.phrase('点击时的当天口令')
            accepted = self.campaign.query_prizes(self.owner)
            run = self.store.get('prize_query', accepted['runId'], self.owner)
            self.campaign.tick(self.owner, self.now)
            self.phrase('修改后的口令')
            self.campaign.save(self.owner, {**DEFAULTS, 'accountIds': ['second']})
            first = self.store.get('task', run['taskIds'][0], self.owner)
            self.assertEqual(first['state'], 'scheduled', '修改口令计划不能取消查询批次')
            self.store.put('task', first['id'], self.owner, {**first, 'burstResults': [{'state': 'unknown', 'error': '请求结果待核对'}]}, account_id=self.aid, state='unknown', revision=first['revision'])
            self.campaign.tick(self.owner, self.now + timedelta(days=1))
            second = self.store.get('task', run['taskIds'][1], self.owner)
            self.assertEqual(second['message'], '点击时的当天口令')
            self.assertEqual(self.result_notices(), [])
            self.store.put('task', second['id'], self.owner, {**second, 'burstResults': [{'state': 'completed', 'output': '本次查询回复'}]}, account_id='second', state='completed', revision=second['revision'])
            for _ in range(2):
                self.campaign.tick(self.owner, self.now + timedelta(days=1))
            self.assertEqual(self.store.get('prize_query', run['id'], self.owner)['state'], 'failed')
            self.assertEqual(len(self.result_notices()), 1)
            self.assertIn('请求结果待核对', self.result_notices()[0]['content'])

    def test_prize_query_batch_logs_survive_task_list_limit(self):
        with patch('campaign.local_now', return_value=self.now):
            self.enable(); self.phrase()
            accepted = self.campaign.query_prizes(self.owner)
            self.campaign.tick(self.owner, self.now)
            original_list = self.store.list
            def limited(kind, owner, *args, **kwargs):
                return [] if kind == 'task' else original_list(kind, owner, *args, **kwargs)
            with patch.object(self.store, 'list', side_effect=limited):
                view = self.campaign.view(self.owner)
            query = next(run for run in view['runs'] if run['id'] == accepted['runId'])
            self.assertEqual(len(query['tasks']), 1)
            self.assertEqual(query['state'], 'running')

    def test_prize_query_http_queues_without_sending_and_ignores_client_phrase(self):
        from main import create_app
        app = create_app({'serviceKey': 'fixture-service-key'}, self.store, self.engine)
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': self.owner}
        with patch('campaign.local_now', return_value=self.now), patch('engine.chat') as chat:
            self.enable(); self.phrase('服务端当天口令')
            response = app.test_client().post('/v1/lingxi/campaign/query-prizes', headers=headers,
                json={'owner': 'other-owner', 'message': '伪造口令', 'accountIds': ['other']})
            self.assertEqual(response.status_code, 200)
            accepted = response.get_json()['data']
            run = self.store.get('prize_query', accepted['runId'], self.owner)
            self.assertEqual(run['message'], '服务端当天口令')
            self.assertEqual(run['accountIds'], [self.aid])
            self.assertEqual(self.store.list('task', self.owner), [])
            chat.assert_not_called()
            self.assertEqual(app.test_client().post('/v1/lingxi/campaign/query-prizes', headers=headers, json={}).status_code, 409)

    def test_stop_during_burst_prevents_remaining_sends(self):
        start = local_now() - timedelta(milliseconds=10)
        task = self.campaign.make_task(self.owner, self.aid, '测试', start, start + timedelta(seconds=0.4), 5, 'e' * 32)
        started = []
        def chat(_account, _message, before_send):
            before_send(); started.append(time.monotonic())
            self.engine.stop_task(self.owner, task['id'])
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=chat):
            self.assertEqual(run_burst(self.engine, self.owner, task['id'])['state'], 'stopped')
        self.assertEqual(len(started), 1)


if __name__ == '__main__':
    unittest.main()
