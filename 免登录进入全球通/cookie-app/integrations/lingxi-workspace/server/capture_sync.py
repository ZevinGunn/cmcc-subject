"""在本机可信服务间同步同一主体、同一号码的一代主会话。"""
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
import json
import logging
from pathlib import Path
import re

from mobile_capture import is_mobile_capture
from credential_health import app_rejected_at
from store import WorkspaceError

_updates = ThreadPoolExecutor(max_workers=2, thread_name_prefix="module-rejection")


def session_fingerprint(account):
    if is_mobile_capture(account):
        return account["mobile_context"].get("captureSha256")
    if account.get("source") == "sms":
        return account.get("sessionFingerprint")
    return None


def _post(root, route, payload):
    connection = HTTPConnection('127.0.0.1', 5586, timeout=2 if route == 'reject-session' else 15)
    try:
        key = (Path(root) / '.workspace/cmcc-modules/gateway.key').read_text().strip()
        connection.request('POST', '/internal/accounts/' + route, json.dumps(payload, ensure_ascii=False).encode(),
                           {'Content-Type': 'application/json', 'X-Module-Key': key})
        response = connection.getresponse()
        value = json.loads(response.read(16384))
        phone = payload['expectedPhone']
        masked = phone[:3] + '****' + phone[-4:]
        if response.status != 200 or value.get('ok') is not True or value.get('phoneMasked') != masked:
            raise ValueError('sync unavailable')
        return {'ok': True, 'phoneMasked': masked, 'reused': value.get('reused') is True}
    except Exception:
        return {'ok': False, 'message': '工作台已保存，账号中心暂未确认同步。请核对最新会话后重试同步。'}
    finally:
        connection.close()


def publish_rejection(owner, account):
    """不在账号锁内等待其他服务。只发送已提交的同代拒绝证据，不转交凭据。"""
    fingerprint = session_fingerprint(account)
    if not fingerprint or not app_rejected_at(account):
        return
    payload = dict(workspaceOwner=owner, expectedPhone=account["phone"],
                   fingerprint=fingerprint, rejectedAt=account["appRejectedAt"])

    def notify():
        root = Path(__file__).resolve().parents[3]
        for _ in range(2):
            if _post(root, "reject-session", payload)["ok"]:
                return
        logging.warning("共享模块暂未确认主登录失效，待核对")

    _updates.submit(notify)


def sync_module_capture(root, capture, phone, fingerprint, *, owner, source_updated_at, legacy=False):
    return _post(root, 'import-har', {
        'capture': capture, 'expectedPhone': phone, 'fingerprint': fingerprint,
        'workspaceOwner': owner, 'sourceUpdatedAt': source_updated_at, 'legacySession': legacy,
    })


def login_time(account):
    # 老版本文档只有 updatedAt，保活后的时间不能用来替换其他来源。
    return (account.get("sourceUpdatedAt") or account.get("legacyLoginAt") or account.get("createdAt")
            or account.get("appVerifiedAt") or account.get("updatedAt"))


def save_capture(root, engine, owner, credentials, *, sync, renew=False):
    """浏览器和本地导入共用。只转交选中号码的两条原始记录，不持久化 HAR。"""
    selected_capture = credentials.pop('_capture', None)
    account = engine.import_mobile_capture(owner, credentials, renew=renew)
    initial = None
    if sync:
        saved = engine.account(owner, account["id"])
        if saved["revision"] != account["revision"]:
            raise WorkspaceError("账号已更新，请刷新后核对。", "STALE_SESSION", 409)
        initial = sync_module_capture(root, selected_capture, credentials["phone"], session_fingerprint(saved),
                                      owner=owner, source_updated_at=login_time(saved),
                                      legacy=not bool(saved.get("sourceUpdatedAt")))
    return account, initial


def sync_activities(config, owner):
    """通知活动宿主重新读取既有映射。调用方已提交主会话，不持有账号锁。"""
    if not config.get("port"):
        return None
    connection = HTTPConnection("127.0.0.1", config["port"] + 1, timeout=2)
    try:
        connection.request("POST", "/integration/sync", b"{}", {
            "X-Workspace-Service": config["serviceKey"], "X-Workspace-Owner": owner,
            "Content-Type": "application/json"})
        response = connection.getresponse()
        count = json.loads(response.read(1024)).get("synced")
        if response.status != 200 or type(count) is not int or count < 0:
            raise ValueError
        return {"ok": True}
    except Exception:
        logging.warning("活动账号映射同步尚未确认，活动读取时将重新核对")
        return {"ok": False, "message": "活动映射尚未确认，请刷新活动页核对。"}
    finally:
        connection.close()


def verified_session(owner, account):
    """仅同步主会话。授权票及各活动缓存不离开其所属服务。"""
    fingerprint = session_fingerprint(account)
    if (not fingerprint or not account.get('appVerifiedAt') or app_rejected_at(account)
            or account.get('state') in ('disabled', 'login_required')):
        return None
    profile = account.get('profile') or {}
    mobile = is_mobile_capture(account)
    context = account.get('app_context') or {}
    if mobile:
        context = {'xk': account['mobile_context']['envelope'].get('xk'),
                   'validityTerm': profile.get('validityTerm') or ''}
    return {
        'kind': 'mobile_cache' if mobile else 'sms',
        'workspaceOwner': owner, 'expectedPhone': account['phone'], 'fingerprint': fingerprint,
        'sourceUpdatedAt': login_time(account),
        'appVerifiedAt': account['appVerifiedAt'],
        'legacySession': not bool(account.get('sourceUpdatedAt')),
        'session': {'phone': account['phone'], 'cookie': account['cookie'],
                    'app_context': context, 'profile': profile},
    }


def sync_verified(root, engine, owner, result):
    """锁释放后才跨服务写入。延迟完成的核验不覆盖其他登录或更新。"""
    account = result['account']
    current = engine.account(owner, account['id'])
    if current['revision'] != account['revision']:
        return {'ok': False, 'message': '该号码已再次更新，请刷新核对最新状态。'}
    payload = verified_session(owner, current)
    if payload is not None:
        engine.require_current_login(owner, current)
        return _post(root, 'import-session', payload)
    return None


def module_sms(engine, owner, value):
    session = value.get('session')
    if (not isinstance(session, dict) or session.get('phone') != value.get('expectedPhone')
            or not isinstance(session.get('cookie'), str)
            or not re.search(r'(?:^|;\s*)JSESSIONID=[^;\s]+', session['cookie'])
            or re.search(r'[\r\n]', session['cookie']) or not isinstance(session.get('app_context'), dict)):
        raise WorkspaceError('共享登录记录与号码不匹配。', 'INVALID_SESSION', 422)
    context = session['app_context']
    if any(not isinstance(context.get(k), str) or not context[k] or re.search(r'[\r\n]', context[k])
           for k in ('device_id', 'xk')):
        raise WorkspaceError('共享登录记录与号码不匹配。', 'INVALID_SESSION', 422)
    return engine.save_sms_session(owner, session, value.get('fingerprint'), value.get('sourceUpdatedAt'))
