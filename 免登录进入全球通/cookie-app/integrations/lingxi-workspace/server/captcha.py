"""仅代理固定官方滑块资源；验证由用户在官方组件中完成。"""
import base64
from pathlib import PurePosixPath
import re
from http_transport import requests
from store import WorkspaceError

ORIGIN = 'https://yxfk.market.chinamobile.com:8081'
ROOT = 'mgt/decision-captcha'


def proxy(value):
    resource, method = value.get('resource', ''), value.get('method', '')
    if not re.fullmatch(r'[A-Za-z0-9_./-]{1,300}', resource) or any(p in ('', '.', '..') for p in resource.split('/')):
        raise WorkspaceError('验证资源地址无效', 'INVALID_RESOURCE', 404)
    static = resource.startswith(ROOT + '/zw-captcha/') and PurePosixPath(resource).suffix.lower() in {'.js', '.css', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.woff', '.woff2', '.ttf'}
    if static or resource in {ROOT + '/api/' + name for name in ('a', 'a2', 'a3', 'p1')} or resource == ROOT + '/api/logo/02aecbb71abe2113e42a602056797e09':
        allowed = {'GET'}
    elif resource in {ROOT + '/api/' + name for name in ('v1', 'v2', 'v3')}:
        allowed = {'POST'}
    elif resource == 'mgt/decision-engine/udid/m1':
        allowed = {'GET', 'POST'}
    else:
        raise WorkspaceError('不支持的验证资源', 'INVALID_RESOURCE', 404)
    if method not in allowed:
        raise WorkspaceError('验证资源不支持此方法', 'INVALID_METHOD', 405)
    query = value.get('query', '')
    if not isinstance(query, str) or len(query) > 16000 or not query.isascii() or any(c in query for c in '\r\n#'):
        raise WorkspaceError('验证参数无效')
    incoming = value.get('headers', {})
    headers = {key: str(incoming[key])[:16000] for key in ('User-Agent', 'Content-Type', 'Accept', 'appId', 'param') if key in incoming}
    # 永远不向验证域名传递站点 Cookie、Authorization 或内部认证密钥。
    raw = base64.b64decode(value.get('body', ''), validate=True)
    if len(raw) > 32000:
        raise WorkspaceError('验证请求过大')
    url = ORIGIN + '/' + resource + ('?' + query if query else '')
    with requests.Session() as client:
        result = client.request(method, url, headers=headers, data=raw if method == 'POST' else None, allow_redirects=False, timeout=(5, 15))
    if 300 <= result.status_code < 400 or len(result.content) > 4_000_000:
        raise WorkspaceError('官方验证服务返回了异常资源', 'CAPTCHA_UPSTREAM_ERROR', 502)
    return {'status': result.status_code, 'contentType': result.headers.get('Content-Type', 'application/octet-stream'), 'body': base64.b64encode(result.content).decode()}
