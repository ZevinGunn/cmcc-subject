"""Offline rehearsal of a Wednesday batch, up to the PushPlus outbox boundary."""
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from test_integration import WorkspaceFixture
from test_weekly_recharge import Clock, ClockEvent
from app_login import AppCredentialError
from member_benefits_risk_runtime import run_dfp
from recharge.accounts import AccountManager
from recharge.cmcc import ActivityError, BASE, SHANGHAI, parse_server_time
from recharge.plans import RechargePlans
from recharge.scheduler import ClaimScheduler
from weekly_recharge import WeeklyRecharge


OPEN = datetime(2026, 12, 30, 8, tzinfo=SHANGHAI)
START = OPEN - timedelta(seconds=3)
END = OPEN + timedelta(seconds=27)
INITIAL = START - timedelta(minutes=10)
REFRESH = START - timedelta(minutes=5)
CONFIRM = START - timedelta(seconds=30)
BUSY = {'code': 'GWT_LIMITED', 'msg': '[FL]当前活动太火爆了，请稍后重试吧~'}


class WednesdayRehearsal(unittest.TestCase):
    def configure(self, scenarios=(), draw=None):
        self.network = self.enterContext(patch('http_transport.requests.Session.request',
                                               side_effect=AssertionError('禁止联网')))
        root = Path(self.enterContext(TemporaryDirectory()))
        self.clock = Clock(INITIAL - timedelta(seconds=1))
        # Only fake the activity modules' clocks. Thread pool waits keep their real timeout.
        timer = SimpleNamespace(monotonic=lambda: self.clock.elapsed)
        for module in ('cmcc', 'plans', 'window'):
            self.enterContext(patch('recharge.' + module + '.time', timer))

        self.rows = [{'id': scenarios[i] if i < len(scenarios) else str(i),
                      'phone_masked': f'199****{i:04d}', 'credential_revision': 1,
                      'status': 'active' if i < 27 else 'login_required'} for i in range(31)]
        self.accounts = {}
        self.checks = {row['id']: [] for row in self.rows}
        manager = AccountManager(storage=root / 'accounts.json')
        for i, row in enumerate(self.rows):
            account = manager.add(row['phone_masked']) if i else manager.get()
            account.pool_login_id = row['id']
            self.accounts[row['id']] = account
            self.install_upstream(account, row, draw)
        self.scheduler = ClaimScheduler(manager, root / 'schedule.json', now=self.clock.now)
        self.scheduler.configure_automatic(lambda: self.rows, lambda row: self.accounts[row['id']])
        self.scheduler.shutdown_event = ClockEvent(self.clock)
        self.workspace = WorkspaceFixture()
        runtime = SimpleNamespace(
            workspace=self.workspace, owner='rehearsal',
            storage=SimpleNamespace(load_activity_data=lambda _: None),
            bridge=SimpleNamespace(sync_one=lambda aid: aid, sync=lambda: None,
                                   verified_recharge_ids=self.verified),
            app=SimpleNamespace(extensions={'recharge_app': SimpleNamespace(
                extensions={'scheduler': self.scheduler})}))
        self.weekly = WeeklyRecharge(runtime, {'serviceKey': 'synthetic-only'})
        self.weekly.engine.refresh_app = Mock(side_effect=self.primary)
        self.controller = self.open_controller()

    def open_controller(self):
        controller = RechargePlans(self.scheduler)
        self.scheduler.plan_controller = controller
        self.addCleanup(controller.db.close)
        return controller

    def primary(self, owner, aid):
        if aid == 'challenge':
            raise AppCredentialError('需验证', code='214100', login_required=True)
        if aid == 'expired_login' and self.clock.now() >= REFRESH:
            raise AppCredentialError('主登录失效', code='420000', login_required=True)

    def verified(self, ids):
        return set(ids) - ({'changed_source'} if self.clock.now() >= START - timedelta(seconds=1) else set())

    def install_upstream(self, account, row, draw):
        aid = row['id']
        client = account.client
        self.addCleanup(client.http.close)
        client.app_credentials_provider = lambda: dict(row, phone=row['phone_masked'], cookie='synthetic')

        def exchange(**material):
            if aid == 'recovered' and self.clock.now() < REFRESH:
                raise TimeoutError()
            if aid == 'expired_ticket' and self.clock.now() >= REFRESH:
                raise ActivityError('需验证', '160030', 403)
            client.mode, client.const_id, client.app_material = 'app', 'fixture', material

        def payload(endpoint):
            now = self.clock.now()
            if endpoint == '_pub/rec_login':
                return {'code': '0', 'data': {'phone': row['phone_masked'],
                                              'provinceCode': '891' if aid == 'later_round' else '100'}}
            if endpoint == 'queryDrawPrizeInfo':
                self.checks[aid].append(now)
                status = 10 if aid == 'locked' and now >= CONFIRM else 7
                return {'code': '0', 'data': {'rdStatus': status, 'currentTime': now.isoformat()}}
            if endpoint != 'drawPrize':
                raise AssertionError(endpoint)
            if now < OPEN:
                return {'code': '160001', 'msg': '尚未开始'}
            if aid == 'empty_prizes':
                return {'code': '0', 'data': {'actPrizes': []}}
            if aid == 'no_stock':
                if client.total_submissions == 21:
                    # Slower than the interval: the next turn must wait for this reply.
                    self.clock.advance(.35)
                if now >= END - timedelta(milliseconds=200):
                    # The last in-flight reply can arrive after the exclusive deadline.
                    self.clock.advance(.25)
                return {'code': '160002', 'msg': '暂无库存'}
            return {'code': '0', 'data': {'actPrizes': [{'name': '合成话费券'}]}}

        def http(url, **_):
            endpoint = url.removeprefix(BASE)
            if draw and endpoint == 'drawPrize':
                return draw(aid, client.total_submissions)
            if aid == 'limited' and endpoint == 'drawPrize':
                return SimpleNamespace(status_code=429)
            return SimpleNamespace(status_code=200, json=lambda: payload(endpoint))

        client.connect_app = Mock(side_effect=exchange)
        client.http.get = client.http.post = http

    def test_0713_one_click_with_real_desktop_contexts_and_offline_responses(self):
        # Replay the interrupted pre-start test in a fresh directory. All 27
        # candidates reach the desktop engine, with no shared device state.
        self.configure(['limited'])
        self.clock.current = OPEN.replace(hour=7, minute=12, second=6)
        folder = Path(self.enterContext(TemporaryDirectory()))

        def offline_session(aid, client):
            def connect(**material):
                result = run_dfp(mock_server=True, state_path=folder / (aid + '.json'))
                self.assertTrue(result['ok'])
                client.mode, client.const_id, client.app_material = 'app', 'fixture', material
            return connect

        for aid, account in self.accounts.items():
            account.client.connect_app.side_effect = offline_session(aid, account.client)
        plan, = self.controller.plans()
        with patch('recharge.plans.threading.Thread.start', autospec=True) as spawn:
            run = self.controller.test(plan['id'])
        spawn.call_args.args[0].run()
        batch = self.controller.detail(run['id'])
        self.assertEqual((batch['mode'], batch['state'], batch['submissions']), ('test', 'completed', 27))
        self.assertEqual(len(batch['results']), 27)
        for aid, item in batch['results'].items():
            receipt, = item['requests']
            self.assertEqual(parse_server_time(receipt['sent_at']), OPEN.replace(hour=7, minute=13))
            self.assertEqual(receipt['code'], 'HTTP_ACCESS_LIMIT' if aid == 'limited' else '160001')
        warmup, final = self.workspace.list('notification', 'rehearsal')
        self.assertIn('就绪 27/27', warmup['content'])
        self.assertIn('领取成功 0 · 未领取 26 · 待确认 1 · 未提交 0', final['content'])
        for notice in (warmup, final):
            self.assertEqual(notice['content'].count('199****'), 27)
        self.assertEqual(self.controller.plans(), [plan])
        self.network.assert_not_called()

    def run_formal(self):
        self.scheduler.tick()
        self.assertFalse(self.controller.history()['total'])
        self.clock.advance(1)
        with patch('recharge.plans.threading.Thread.start', autospec=True) as spawn:
            self.scheduler.tick()
            self.scheduler.tick()
            spawn.assert_called_once()
        # Run the captured batch synchronously, with its actual worker pools and dispatch loop.
        spawn.call_args.args[0].run()
        summary, = self.controller.history()['items']
        self.network.assert_not_called()
        return self.controller.detail(summary['id'])

    def test_observed_27_gateway_rejections_continue_through_the_formal_window(self):
        def draw(aid, sequence):
            # Replay six not-open and 27 gateway rejections. Keep returning
            # busy for the unobserved part of the window.
            reply = {'code': '160001', 'msg': '活动还未开始'} if int(aid) < 6 and sequence == 1 else BUSY
            return SimpleNamespace(status_code=200, json=lambda: reply)

        self.configure(draw=draw)
        batch = self.run_formal()
        self.assertEqual(len(batch['results']), 27)
        self.assertEqual(parse_server_time(batch['finished_at']), END)
        for aid, item in batch['results'].items():
            receipts = item['requests']
            if int(aid) < 6:
                self.assertEqual(receipts[0]['code'], '160001')
                receipts = receipts[1:]
            self.assertTrue(all(q['code'] == 'GWT_LIMITED' for q in receipts))
            self.assertLess(parse_server_time(receipts[0]['sent_at']), OPEN)
            self.assertTrue(END - timedelta(seconds=1) <= parse_server_time(receipts[-1]['sent_at']) < END)
            for first, second in zip(receipts, receipts[1:]):
                self.assertGreaterEqual(parse_server_time(second['sent_at']) - parse_server_time(first['received_at']),
                                        timedelta(seconds=1))
        first, second, final = self.workspace.list('notification', 'rehearsal')
        self.assertIn('就绪 27/27', first['content'])
        self.assertIn('就绪 27/27', second['content'])
        self.assertIn('未领取 27', final['content'])
        self.assertIn('批次结束 08:00:27', final['content'])

    def test_busy_recovers_without_replaying_a_prize_or_ignoring_a_hold(self):
        def draw(aid, seq):
            if aid == '0':
                return SimpleNamespace(status_code=429)
            if seq == 1:
                return SimpleNamespace(status_code=200, headers={'Retry-After': '60' if aid == '1' else '4'},
                                       json=lambda: BUSY)
            return SimpleNamespace(status_code=200,
                                   json=lambda: {'code': '0', 'data': {'actPrizes': [{'name': '合成话费券'}]}})

        self.configure(draw=draw)
        batch = self.run_formal()
        for aid, item in batch['results'].items():
            if aid in {'0', '1'}:
                self.assertEqual(len(item['requests']), 1)
                continue
            self.assertEqual(item['state'], 'success')
            first, second = item['requests']
            self.assertEqual(parse_server_time(second['sent_at']) - parse_server_time(first['received_at']),
                             timedelta(seconds=4))
        self.assertEqual(parse_server_time(batch['finished_at']), END)

    def test_formal_window_with_31_logins_and_27_candidates(self):
        self.configure(['later_round', 'recovered', 'expired_ticket', 'locked', 'changed_source',
                        'limited', 'empty_prizes', 'no_stock', 'expired_login', 'challenge'])
        batch = self.run_formal()
        results = batch['results']
        self.assertEqual((batch['mode'], batch['state']), ('plan', 'completed'))
        self.assertEqual([parse_server_time(batch[k]) for k in ('start_at', 'end_at')], [START, END])
        self.assertEqual(set(results), {row['id'] for row in self.rows[:27]})
        self.assertFalse(self.scheduler.diagnostic_accounts)
        self.assertEqual(self.checks['recovered'], [REFRESH, CONFIRM])
        self.assertEqual(self.checks['expired_ticket'], [INITIAL])
        self.assertEqual(self.checks['locked'], [INITIAL, REFRESH, CONFIRM])
        self.assertEqual(self.checks['changed_source'], [INITIAL, REFRESH, CONFIRM])
        self.assertEqual(self.checks['expired_login'], [INITIAL])
        self.assertFalse(self.checks['challenge'])
        self.assertEqual(results['expired_login']['warmups']['refresh']['last_code'], '420000')
        self.assertEqual(results['challenge']['warmups']['initial']['last_code'], '214100')
        for i in range(27, 31):
            self.accounts[str(i)].client.connect_app.assert_not_called()

        skipped = {'later_round', 'expired_ticket', 'locked', 'changed_source', 'expired_login', 'challenge'}
        self.assertEqual({aid for aid, item in results.items() if not item['requests']}, skipped)
        self.assertEqual((results['limited']['state'], results['limited']['submissions']), ('unknown', 1))
        self.assertEqual(results['limited']['requests'][0]['response']['http_status'], 429)
        self.assertEqual((results['no_stock']['state'], results['no_stock']['submissions']), ('failed', 150))
        self.assertEqual(results['no_stock']['requests'][20]['duration_ms'], 350)
        self.assertGreater(parse_server_time(results['no_stock']['last_received_at']), END)
        # 18 awarded plus one empty receipt, 15 pre-open attempts each, one 429 and one full window.
        self.assertEqual(batch['submissions'], 19 * 16 + 1 + 150)
        for aid, item in results.items():
            self.assertEqual(item['submissions'], self.accounts[aid].client.total_submissions)
            self.assertEqual(len(item['requests']), item['submissions'])
            if aid in skipped:
                continue
            self.assertEqual(item['warmups']['refresh']['state'], 'armed')
            self.assertEqual(parse_server_time(item['requests'][0]['sent_at']), START)
            previous_send = previous_reply = None
            for sequence, receipt in enumerate(item['requests'], 1):
                sent, reply = map(parse_server_time, (receipt['sent_at'], receipt['received_at']))
                self.assertTrue(START <= sent < END and reply >= sent)
                self.assertEqual(receipt['sequence'], sequence)
                if previous_send:
                    self.assertGreaterEqual(sent - previous_send, timedelta(milliseconds=200))
                    self.assertGreaterEqual(sent, previous_reply)
                previous_send, previous_reply = sent, reply
            if aid not in {'limited', 'no_stock'}:
                self.assertTrue(OPEN <= previous_send < OPEN + timedelta(milliseconds=200))
                self.assertEqual(item['state'], 'unknown' if aid == 'empty_prizes' else 'success')

        self.assertTrue(batch['notified'])
        self.assertFalse(batch['pending_warmups'])
        notices = self.workspace.list('notification', 'rehearsal')
        first, second, final = notices
        self.assertIn('提前 10 分钟预热', first['title'])
        self.assertIn('就绪 24/27', first['content'])
        self.assertIn('提前 5 分钟再次预热', second['title'])
        self.assertIn('就绪 23/27', second['content'])
        self.assertIn('领取成功 18 · 未领取 1 · 待确认 2 · 未提交 6', final['content'])
        self.assertIn('HTTP 429', final['content'])
        self.assertIn('暂无库存', final['content'])
        for notice in notices:
            self.assertEqual(notice['state'], 'pending')
            self.assertNotIn('未关联号码', notice['content'])
            for row in self.rows[:27]:
                self.assertEqual(notice['content'].count(row['phone_masked']), 1)
        # A repeated delivery callback and a cold reopen must not re-enqueue or replay.
        self.weekly.diagnostic_completed(batch)
        restored = self.open_controller()
        self.scheduler.tick()
        self.assertEqual(restored.history()['total'], 1)
        self.assertEqual(restored.detail(batch['id']), batch)
        self.assertEqual(self.workspace.list('notification', 'rehearsal'), notices)
        self.network.assert_not_called()
