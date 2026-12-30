"""仅用内存账号及模拟网关测真实的保活调度器。"""
from unittest import TestCase
from unittest.mock import Mock

import server  # 与服务入口使用相同的只读上游实现
from core.errors import GatewayError, RiskBlockedError
from core.pool import AccountPool
from keepalive_backoff import WorkspaceKeepalive


class KeepaliveTest(TestCase):
    def setUp(self):
        self.now = 10000
        self.gateway = Mock(last_autologin_at=0)
        self.gateway.refresh.side_effect = GatewayError('fixture', code='213246')
        self.pool = AccountPool(now=lambda: self.now, gateway_factory=lambda *a, **k: self.gateway)
        self.account = self.pool.upsert_account(phone='19900001001', cookie='JSESSIONID=fixture')
        self.aid = self.account.id
        self.loop = WorkspaceKeepalive(self.pool, now=lambda: self.now)

    def test_failed_first_refresh_respects_backoff_each_poll(self):
        for i, delay in enumerate([60, 120, 240, 480, 600, 600], start=1):
            self.assertEqual(self.loop.tick(), {self.aid: 'backoff'})
            self.assertEqual(self.loop.due_at(self.aid), self.now + delay)
            self.assertEqual(self.account.status, 'degraded')
            for _ in range(delay // 5 - 1):
                self.now += 5
                self.assertEqual(self.loop.tick(), {})
            self.assertEqual(self.gateway.refresh.call_count, i)
            self.now += 5

    def test_restart_and_credential_change(self):
        self.loop.tick()
        self.loop = WorkspaceKeepalive(self.pool, now=lambda: self.now)
        self.now += 5
        self.assertEqual(self.loop.tick(), {})
        self.pool.upsert_account(phone=self.account.phone, cookie='JSESSIONID=new')
        self.assertEqual(self.loop.tick(), {self.aid: 'backoff'})
        self.assertEqual(self.gateway.refresh.call_count, 2)
        self.assertEqual(self.loop.tick(), {})

    def test_rate_limit_survives_scheduler_wake_and_restart(self):
        self.gateway.refresh.side_effect = GatewayError('fixture', code='HTTP_429')
        self.loop.tick()
        self.assertEqual(self.loop.due_at(self.aid), self.now + 600)
        self.loop.poke(self.aid)
        self.now += 120
        self.assertEqual(self.loop.tick(), {})
        self.loop = WorkspaceKeepalive(self.pool, now=lambda: self.now)
        self.assertEqual(self.loop.tick(), {})
        self.now += 480
        self.assertEqual(self.loop.tick(), {self.aid: 'backoff'})
        self.assertEqual(self.gateway.refresh.call_count, 2)

    def test_manual_verification_is_not_replaced_by_automatic_refresh(self):
        self.loop.tick()
        with self.assertRaises(GatewayError):
            self.pool.refresh_account(self.aid, force=True)
        self.assertEqual(self.gateway.refresh.call_count, 2)
        self.assertEqual(self.loop.tick(), {})

    def test_server_cooldown_and_login_restrictions_take_priority(self):
        self.gateway.refresh.side_effect = RiskBlockedError('fixture', cooldown_until=self.now + 1200)
        self.assertEqual(self.loop.tick(), {self.aid: 'cooldown'})
        self.now += 610
        self.assertEqual(self.loop.tick(), {})
        self.now += 600
        for status in ['login_required', 'risk_blocked']:
            self.account.status = status
            self.assertEqual(self.loop.tick(), {self.aid: 'skipped_blocked'})
        self.assertEqual(self.gateway.refresh.call_count, 1)

    def test_concurrent_import_does_not_inherit_old_failure(self):
        def rotate(**_):
            self.pool.upsert_account(phone=self.account.phone, cookie='JSESSIONID=new')
            raise GatewayError('fixture', code='213246')

        self.gateway.refresh.side_effect = rotate
        self.loop.tick()
        self.gateway.refresh.side_effect = GatewayError('fixture', code='213246')
        self.assertEqual(self.loop.tick(), {self.aid: 'backoff'})
        self.assertEqual(self.gateway.refresh.call_count, 2)
