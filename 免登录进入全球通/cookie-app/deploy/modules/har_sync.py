"""账号中心与工作台间的受限双向同步。不回传凭据，不在持有号码锁时访问对端。"""
from contextlib import ExitStack
from http.client import HTTPConnection
import json
from pathlib import Path
import re
import secrets
from urllib.parse import urlsplit

from flask import g, jsonify, request
from core.config import APP_HOST
from core.errors import HarImportError, StorageError
from core.har_importer import parse_har_captures
from core.models import AppProfile
from login_state import LoginConflict, check_source, iso_time, login_source, timestamp


_DIRECT = {'/api/accounts/import-har': 'mobile_cache', '/api/logins/import-ios': 'mobile_cache',
           '/api/accounts/sms/login': 'sms'}
_ROOT = Path(__file__).resolve().parents[2]
_OWNER = re.compile(r'[A-Za-z0-9_:-]{1,128}')
_FINGERPRINT = re.compile(r'[a-f0-9]{64}')
_PHONE = re.compile(r'1[3-9][0-9]{9}')


def _sync_workspace(body):
    config = json.loads((_ROOT / '.workspace/config.json').read_text())
    connection = HTTPConnection('127.0.0.1', config['port'], timeout=55)
    try:
        connection.request('POST', '/internal/accounts/module-login', json.dumps(body), {
            'Content-Type': 'application/json', 'X-Workspace-Service': config['serviceKey'],
            'X-Workspace-Owner': body['workspaceOwner']})
        response = connection.getresponse()
        value = json.loads(response.read(16384))
        if response.status == 200 and value.get('ok') is True:
            return value['data']
    finally:
        connection.close()


def _direct_pair(captures, snapshot):
    # 仅允许两条可重新配对且与本地实际保存身份一致的官方记录。其他旧格式仍可在当前模块使用。
    from core.har_importer import _extract_har_objects
    initial, login = [], []
    for text in captures:
        for document in _extract_har_objects(text):
            for entry in document['log'].get('entries', []):
                target = urlsplit(entry['request']['url'])
                if target.scheme + '://' + target.netloc != APP_HOST:
                    continue
                path = target.path.rstrip('/').lower()
                if path == '/biz-orange/dn/init/startinit':
                    initial.append(entry)
                if re.fullmatch('/biz-orange/ln/uam(randcode|onekey)login/auto(login|logon)', path):
                    login.append(entry)
    if len(initial) != 1 or len(login) != 1:
        return None
    capture = {'log': {'version': '1.2', 'entries': [initial[0], login[0]]}}
    raw = json.dumps(capture, ensure_ascii=False, separators=(',', ':'))
    if len(raw.encode()) > 512 * 1024:
        return None
    parsed = parse_har_captures([raw])
    if (parsed.phone, parsed.cookie, parsed.xk) == (snapshot.phone, snapshot.cookie, snapshot.xk):
        return capture


def _publish(pool, source):
    snapshot = source['snapshot']
    body = dict(expectedPhone=snapshot.phone, workspaceOwner=source['owner'], sourceUpdatedAt=source['iso'])
    if source['kind'] == 'sms':
        body.update(fingerprint=secrets.token_hex(32), session={
            'phone': snapshot.phone, 'cookie': snapshot.cookie, 'profile': snapshot.profile,
            'app_context': {'xk': snapshot.xk, 'device_id': snapshot.device_id,
                            'refreshToken': snapshot.refresh_token, 'validityTerm': snapshot.validity_term,
                            'refreshed_at': source['updated']}})
    else:
        body['capture'] = _direct_pair(source.get('captures', ()), source.get('pair_identity', snapshot))
        if not body['capture']:
            return None
    data = _sync_workspace(body)
    if not data:
        return None
    digest = data.get('fingerprint', body.get('fingerprint'))
    if not isinstance(digest, str) or not _FINGERPRINT.fullmatch(digest) or ('fingerprint' in body and body['fingerprint'] != digest):
        return None
    if source.get('fingerprint') and source['fingerprint'] != digest:
        return None
    with pool.phone_lock(snapshot.phone):
        account = pool.get_by_id(snapshot.id)
        # 保活轮换不改变主登录代次。响应迟到时不可改写后续登录或已删除账号。
        if (not account or account.meta.get('app_login_revision') != source.get('app_login_revision', snapshot.credential_revision)
                or account.meta.get('shared_workspace_owner') != source['owner']):
            return None
        pool.update_meta(account.id, {'shared_capture_sha256': digest})
        verified = data.get('verifiedSession')
        if verified is not None:
            if (source['kind'] != 'mobile_cache' or verified.get('kind') != 'mobile_cache'
                    or verified.get('workspaceOwner') != source['owner'] or verified.get('expectedPhone') != snapshot.phone
                    or verified.get('fingerprint') != digest):
                return None
            updated = timestamp(verified.get('sourceUpdatedAt'))
            check_source(account, source['owner'], updated, digest)
            _import_session(pool, account, verified, source['owner'], digest, updated, True)
    return {'ok': True, 'verified': (data.get('verification') or {}).get('ok') is True,
            'activity_pending': (data.get('activitySync') or {}).get('ok') is False}


def _session_fields(value, phone):
    session = value.get('session')
    if not isinstance(session, dict) or session.get('phone') != phone:
        raise ValueError
    context, cookie, profile = session.get('app_context'), session.get('cookie'), session.get('profile')
    if (not isinstance(context, dict) or not isinstance(profile, dict) or not isinstance(cookie, str)
            or not re.search(r'(?:^|;\s*)JSESSIONID=[^;\s]+', cookie) or '\n' in cookie or '\r' in cookie):
        raise ValueError
    if type(context.get('validityTerm')) is int and context['validityTerm'] > 0:
        context = {**context, 'validityTerm': str(context['validityTerm'])}
    for field in ('xk', 'device_id', 'refreshToken', 'validityTerm'):
        raw = context.get(field, '')
        if not isinstance(raw, str) or '\r' in raw or '\n' in raw:
            raise ValueError
    if not context.get('xk'):
        raise ValueError
    return dict(cookie=cookie, profile=profile, xk=context['xk'], refresh_token=context.get('refreshToken', ''),
                validity_term=context.get('validityTerm', ''))


def _import_session(pool, existing, value, owner, digest, updated, reused):
    phone = value['expectedPhone']
    fields = _session_fields(value, phone)
    verified = timestamp(value['appVerifiedAt']) if value.get('appVerifiedAt') else 0
    kind = value.get('kind', 'sms')
    if kind == 'mobile_cache' and (not reused or not verified or existing.meta.get('shared_workspace_owner') != owner):
        raise LoginConflict()
    if kind not in ('sms', 'mobile_cache'):
        raise ValueError
    if reused:
        if existing.meta.get('shared_login_kind') not in (None, kind):
            raise LoginConflict()
        if (not verified or verified <= max(existing.keepalive.last_ok_at, existing.meta.get('shared_rejected_at', 0))
                or existing.breaker.is_blocked()
                or existing.status == 'risk_blocked'):
            return existing, True
        if kind == 'mobile_cache':
            fields['profile'] = {**existing.profile, **fields['profile']}
        if existing.status == 'active' and all(getattr(existing, key) == field for key, field in fields.items() if field):
            # 同一会话再次确认成功，推进核验时间，防止较早轮换的回执随后覆盖。
            with pool.lock:
                existing.keepalive.last_ok_at = verified
                pool._persist(existing)
            return existing, True
        # 已绑定来源的核验只轮换会话，不改设备、活动配置、独立授权或当前来源。
        snap = pool.rotate_credentials(phone, expected_revision=existing.credential_revision, **fields)
        if not snap:
            raise LoginConflict()
        return existing, False
    device = value['session']['app_context'].get('device_id')
    if not device or kind != 'sms':
        raise ValueError
    with login_source(owner, digest, updated, 'sms', verified):
        account = pool.upsert_account(phone=phone, device_id=device, app_profile=AppProfile.default_android(),
                                      status_message='工作台短信登录已同步，后台自动维护', **fields)
    return account, False


def register_capture_sync(app):
    @app.errorhandler(LoginConflict)
    def conflict(_):
        return jsonify(ok=False, error='账号来源或版本已变化，请刷新后核对。', code='ACCOUNT_SOURCE_CHANGED'), 409

    @app.before_request
    def mark_direct_login():
        kind = _DIRECT.get(request.path)
        if not kind or request.method != 'POST':
            return
        owner = request.headers.get('X-Module-Owner')
        if not owner:
            return
        if not _OWNER.fullmatch(owner) or request.remote_addr not in ('127.0.0.1', '::1'):
            return jsonify(ok=False), 403
        now = iso_time()
        g.login_stack = ExitStack()
        start = timestamp(now)
        g.login_source = g.login_stack.enter_context(login_source(owner, None, start, kind, start if kind == 'sms' else 0))
        g.login_source['iso'] = now

    @app.teardown_request
    def clear_direct_login(_):
        if stack := g.pop('login_stack', None):
            stack.close()

    @app.after_request
    def sync_direct_login(response):
        source = g.get('login_source')
        if not source or 'snapshot' not in source or response.status_code != 201:
            return response
        try:
            result = _publish(app.extensions['account_pool'], source)
        except Exception:
            # 原登录已保存，不要重发短信、覆盖成功结果或返回上游数据。
            result = None
        payload = response.get_json()
        activity_pending = result and result.pop('activity_pending')
        payload['workspaceSync'] = result or {'ok': False, 'verified': False}
        if not result:
            payload['message'] += ' 工作台同步尚未确认，请核对账号状态。'
        elif not result['verified']:
            payload['message'] += ' 工作台已同步，灵犀授权尚未确认。'
        if activity_pending:
            payload['message'] += ' 活动账号映射更新尚未确认。'
        response.set_data(app.json.dumps(payload))
        response.cache_control.no_store = True
        return response

    @app.post('/internal/accounts/reject-session')
    @app.post('/internal/accounts/import-session')
    @app.post('/internal/accounts/import-har')
    def import_capture():
        if request.remote_addr not in ('127.0.0.1', '::1') or request.headers.get('Origin'):
            return jsonify(ok=False), 403
        value = request.get_json(silent=True)
        if not isinstance(value, dict) or not isinstance(value.get('expectedPhone'), str) or not _PHONE.fullmatch(value['expectedPhone']):
            return jsonify(ok=False), 400
        owner, digest, phone = value.get('workspaceOwner'), value.get('fingerprint'), value['expectedPhone']
        session = request.path.endswith('/import-session')
        rejection = request.path.endswith('/reject-session')
        if not isinstance(digest, str) or not _FINGERPRINT.fullmatch(digest):
            return jsonify(ok=False), 422
        if (owner is not None or session or rejection) and (not isinstance(owner, str) or not _OWNER.fullmatch(owner)):
            return jsonify(ok=False), 400
        pool = app.extensions['account_pool']
        if pool.load_error:
            return jsonify(ok=False), 503
        try:
            if rejection:
                rejected = timestamp(value.get('rejectedAt'))
                applied = pool.reject_shared_login(phone, owner, digest, rejected)
                return jsonify(ok=True, phoneMasked=phone[:3] + '****' + phone[-4:], applied=applied)
            updated = timestamp(value['sourceUpdatedAt']) if 'sourceUpdatedAt' in value else 0
            if session:
                if not updated or len(request.get_data()) > 512 * 1024:
                    return jsonify(ok=False), 422
            else:
                capture = value.get('capture')
                entries = capture.get('log', {}).get('entries') if isinstance(capture, dict) else None
                if not isinstance(entries, list) or len(entries) != 2:
                    return jsonify(ok=False), 422
                text = json.dumps(capture, ensure_ascii=False, separators=(',', ':'))
                if len(text.encode()) > 512 * 1024:
                    return jsonify(ok=False), 413
                if parse_har_captures([text]).phone != phone:
                    return jsonify(ok=False), 422
            with pool.phone_lock(phone):
                existing = pool.get_by_phone(phone)
                check_source(existing, owner, updated, digest)
                reused = bool(existing and existing.meta.get('shared_capture_sha256') == digest)
                # 无登录时间的旧会话只允许补齐缺失号码或刷新同一代，禁止覆盖任何其他代次。
                if value.get('legacySession') and existing and not reused:
                    raise LoginConflict()
                if session:
                    account, reused = _import_session(pool, existing, value, owner, digest, updated, reused)
                elif reused:
                    account = existing
                    if account.meta.get('shared_login_kind') not in (None, 'mobile_cache'):
                        raise LoginConflict()
                    metadata = {}
                    if owner and not account.meta.get('shared_workspace_owner'):
                        metadata['shared_workspace_owner'] = owner
                    if updated and updated > (account.meta.get('shared_login_at') or 0):
                        metadata['shared_login_at'] = updated
                    if metadata:
                        pool.update_meta(account.id, metadata)
                else:
                    with login_source(owner, digest, updated, 'mobile_cache'):
                        account, _ = pool.import_har([text])
                    if account.meta.get('shared_capture_sha256') != digest:
                        pool.update_meta(account.id, {'shared_capture_sha256': digest, 'shared_workspace_owner': owner})
        except LoginConflict:
            raise
        except StorageError:
            return jsonify(ok=False), 503
        except (HarImportError, AttributeError, ValueError, TypeError, OverflowError):
            return jsonify(ok=False), 422
        if not reused:
            app.extensions['keepalive'].poke(account.id)
        return jsonify(ok=True, phoneMasked=account.phone_masked, reused=reused)
