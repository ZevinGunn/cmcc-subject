"""供本机福利官使用匹配当前主会话的灵犀授权。"""
import re

from flask import jsonify, request
from store import WorkspaceError
from capture_sync import session_fingerprint


def register_welfare_authorization(app, engine, store):
    @app.post('/internal/welfare-authorization')
    def authorization():
        owner = request.headers.get('X-Workspace-Owner', '')
        if not re.fullmatch(r'[A-Za-z0-9_:-]{1,128}', owner):
            raise WorkspaceError('缺少账号归属。', 'UNAUTHORIZED', 401)
        value = request.get_json(silent=True)
        if (not isinstance(value, dict) or not re.fullmatch(r'1[3-9][0-9]{9}', str(value.get('phone', '')))
                or not re.fullmatch('[a-f0-9]{64}', str(value.get('fingerprint', '')))):
            raise WorkspaceError('共享授权参数不完整。', 'INVALID_INPUT', 400)
        matches = [a for a in store.list('account', owner, limit=None)
                   if a['state'] != 'disabled' and a.get('phone') == value['phone']
                   and session_fingerprint(a) == value['fingerprint']]
        if len(matches) != 1:
            raise WorkspaceError('共享账号来源已变化，请更新并同步账号。', 'AUTH_SOURCE_CHANGED', 409)
        # 同口令任务使用相同来源、账号锁和授权验证。不会切换到另一套主会话。
        with store.lock('account:' + matches[0]['id']):
            current = engine.account(owner, matches[0]['id'])
            if (current.get('phone') != value['phone']
                    or session_fingerprint(current) != value['fingerprint']):
                raise WorkspaceError('共享账号来源已变化，请重新同步。', 'AUTH_SOURCE_CHANGED', 409)
            engine.require_current_login(owner, current)
            account = engine.ensure_token(owner, matches[0]['id'])
        token = account.get('authCode')
        if not isinstance(token, str) or not token:
            raise WorkspaceError('灵犀授权尚未确认。', 'AUTH_UNCONFIRMED', 422)
        return jsonify(ok=True, data={'authCode': token})
