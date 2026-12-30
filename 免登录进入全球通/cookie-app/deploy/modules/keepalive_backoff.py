"""嵌入工作台的保活退避。仅调整自动调度，不改变凭据、授权和手动核验。"""
from core.keepalive import AdaptiveKeepalive


class WorkspaceKeepalive(AdaptiveKeepalive):
    def _remember_failure(self, account):
        state = account.keepalive
        if account.status != 'degraded' or not state.consecutive_failures:
            return
        # 网关仅留下 HTTP 状态码时按完整冷却窗口等待。更长的上游保护不能缩短。
        delay = self._compute_backoff(state.consecutive_failures)
        if state.last_error_code == 'HTTP_429':
            delay = max(delay, self.retry_max, 600)
        until = max(account.checked_at + delay, account.breaker.cooldown_until,
                    self._due.get(account.id, 0) if self._revisions.get(account.id) == account.credential_revision else 0)
        self._due[account.id] = state.next_due_at = until
        self._revisions[account.id] = account.credential_revision
        state.backoff_seconds = delay

    def tick(self):
        # 上游仅在成功时保存版本。新导入或服务启动后的首次失败被误判成换票，
        # 下次轮询便跳过 _due。用已持久化的失败时间恢复等待，保留上游调度逻辑。
        before = {}
        with self.pool.lock:
            for account in self.pool.list_accounts():
                before[account.id] = account.credential_revision
                self._remember_failure(account)

        outcomes = super().tick()
        with self.pool.lock:
            for aid, result in outcomes.items():
                if result not in ('backoff', 'error_backoff', 'deferred_busy', 'cooldown'):
                    continue
                account = self.pool.get_by_id(aid)
                if account and account.credential_revision == before.get(aid):
                    self._revisions[aid] = before[aid]
                    self._remember_failure(account)
        return outcomes
