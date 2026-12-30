"""凭目录快照移除单个工作台账号，必须从本机密钥网关调用。"""
import hmac
import re

from flask import jsonify, request


def removal_version(scope, account):
    value = f"remove:{account.id}:{account.phone}:{account.created_at}:{account.credential_revision}"
    return hmac.digest(scope.encode(), value.encode(), "sha256").hex()


def register_directory_removal(app):
    @app.delete("/internal/directory")
    def remove_directory_account():
        scope = request.headers.get("X-Directory-Scope", "")
        if (request.remote_addr not in ("127.0.0.1", "::1") or request.headers.get("Origin")
                or not re.fullmatch("[a-f0-9]{32}", scope)):
            return jsonify(ok=False), 403
        body = request.get_json(silent=True)
        expected = body.get("version") if isinstance(body, dict) else None
        if not isinstance(expected, str) or not re.fullmatch("[a-f0-9]{64}", expected):
            return jsonify(ok=False), 400
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(ok=False), 503
        with pool.lock:
            match = next((a for a in pool.list_accounts()
                          if hmac.compare_digest(removal_version(scope, a), expected)), None)
        if not match:
            return jsonify(ok=False), 409
        # 与导入及保活共用单号锁。不要在全局锁内等待号码锁或调用调度器监听器。
        lock = pool.phone_lock(match.phone)
        if not lock.acquire(blocking=False):
            return jsonify(ok=False), 409
        try:
            current = pool.get_by_phone(match.phone)
            if (not current or not hmac.compare_digest(removal_version(scope, current), expected)
                    or pool.is_busy(current.id) or not pool.remove(current.id)):
                return jsonify(ok=False), 409
            return jsonify(ok=True, removed=True)
        finally:
            lock.release()
