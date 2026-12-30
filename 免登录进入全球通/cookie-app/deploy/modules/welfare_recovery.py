"""只允许当前福利官工作线程恢复自身会话，其他活动占用继续阻止恢复。"""
from contextvars import ContextVar

from core.errors import GatewayError, AuthRequiredError


current_welfare_account = ContextVar('current_welfare_account', default=None)


def bind_activity_recovery(app, scheduler, aid, legacy):
    original = legacy.get('_session_recover')
    if not callable(original):
        return legacy
    pool = app.extensions['account_pool']
    host = app.extensions['plugin_host']

    def recover(stale):
        if current_welfare_account.get() != aid:
            return original(stale)
        account = pool.get_by_id(aid)
        if account is None:
            raise AuthRequiredError('账号已移除。')
        with pool.phone_lock(account.phone):
            if not scheduler.busy_login(aid) or scheduler.stop_event.is_set():
                raise GatewayError('任务已停止，未恢复会话。', code='ACCOUNT_BUSY', status=409)
            with pool.lock:
                checks = [c for c in pool._busy_checks if getattr(c, '__self__', None) is not host]
            with host.lock:
                others = [entry['controller'] for entry in host.platforms.values()
                          if entry.get('controller') is not None and not entry.get('stopped')
                          and getattr(entry['controller'], 'scheduler', None) is not scheduler]
            if any(check(aid) for check in checks) or any(c.busy_login(aid) for c in others):
                raise GatewayError('其他任务正在使用此号码，已延后会话恢复。', code='ACCOUNT_BUSY', status=409)
            # 核心方法仍执行删除检查、号码锁、凭据版本比较、风控与官方认证。
            value = pool.refresh_account(aid, force=True, stale_cookie=str(stale.get('cookie') or ''),
                                         allow_busy=True).to_legacy_dict()
            value['_session_recover'] = recover
            if callable(legacy.get('_shared_lingxi_auth')):
                value['_shared_lingxi_auth'] = legacy['_shared_lingxi_auth']
            return value

    legacy['_session_recover'] = recover
    return legacy
