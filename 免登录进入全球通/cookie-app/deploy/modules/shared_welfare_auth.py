"""以本机密钥获取当前共享授权，不复制或轮换另一套 App 缓存。"""
from http.client import HTTPConnection
import json
import re
from types import SimpleNamespace

from activities.lingxi_welfare.api import WelfareError


def bind_shared_authorization(root, pool, identity, credentials):
    def current():
        with pool.lock:
            account = pool.get_by_id(identity)
            if account and account.meta.get('shared_rejected_at'):
                raise WelfareError('App 登录已失效，请重新登录。', 'APP_LOGIN_REQUIRED', 401)
            if not account or account.meta.get('app_login_revision', 0) > credentials['credential_revision']:
                raise WelfareError('账号已重新登录，请刷新后核对。', 'AUTH_SOURCE_CHANGED', 409)
            return SimpleNamespace(phone=account.phone, meta={
                'shared_workspace_owner': account.meta.get('shared_workspace_owner'),
                'shared_capture_sha256': account.meta.get('shared_capture_sha256')})

    def authorize():
        source = current()
        token = shared_authorization(root, source)
        if source != current():
            raise WelfareError('换票期间账号已更新，请刷新后核对。', 'AUTH_SOURCE_CHANGED', 409)
        return token

    credentials['_shared_lingxi_auth'] = authorize


def shared_authorization(root, account):
    owner = account.meta.get('shared_workspace_owner')
    fingerprint = account.meta.get('shared_capture_sha256')
    if not owner:
        raise WelfareError('请在账号中心重新导入并同步此号码的共享缓存。', 'AUTH_SOURCE_UNCONFIRMED', 409)
    config = json.loads((root / '.workspace/config.json').read_text())
    connection = HTTPConnection('127.0.0.1', config['port'], timeout=45)
    try:
        connection.request('POST', '/internal/welfare-authorization',
            json.dumps({'phone': account.phone, 'fingerprint': fingerprint}),
            {'Content-Type': 'application/json', 'X-Workspace-Service': config['serviceKey'],
             'X-Workspace-Owner': owner})
        response = connection.getresponse()
        value = json.loads(response.read(65536))
        token = (value.get('data') or {}).get('authCode')
        if response.status != 200 or value.get('ok') is not True or not isinstance(token, str) or not token:
            code = value.get('errorCode')
            code = code if isinstance(code, str) and re.fullmatch(r'[A-Z0-9_]{1,64}', code) else 'SHARED_AUTH_UNCONFIRMED'
            raise WelfareError('共享灵犀授权未确认，请在账号中心核对该号码。', code,
                               response.status if response.status in (401, 403, 409, 422, 429, 502, 503) else 502)
        return token
    except WelfareError:
        raise
    except Exception as exc:
        raise WelfareError('共享授权服务暂时不可用，本次未提交打卡。', 'SHARED_AUTH_UNAVAILABLE', 503) from exc
    finally:
        connection.close()
