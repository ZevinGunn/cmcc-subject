"""仅在临时目录内渲染真实签到页和网关资源。该夹具不启动服务或调度器。"""
from base64 import b64encode
from json import dumps
from re import findall
from tempfile import TemporaryDirectory
from unittest.mock import patch

from werkzeug.test import Client

from server import PREFIX, create_app, gateway


def render(root):
    app = create_app(data_dir=root, recharge_data_dir=root + '/recharge')
    pool = app.extensions['account_pool']
    scheduler = app.extensions['checkin_scheduler']
    today = scheduler.now().strftime('%Y%m%d')
    for i, state in enumerate(('signed', 'unsigned', 'unsigned', 'unknown')):
        row = pool.upsert_account(phone='1990000000' + str(i), cookie='JSESSIONID=fixture-only')
        if i == 2:
            row.status = 'login_required'
        scheduler.data['observations'][row.id] = dict(date=today, today_state=state)

    client = Client(gateway(app, 'fixture'))

    def read(path):
        response = client.get(path, headers={'X-Module-Key': 'fixture'},
                              environ_overrides={'REMOTE_ADDR': '127.0.0.1'})
        if response.status_code != 200:
            raise AssertionError(path)
        return response

    # 真实 status() 会主动刷新，因此只使用本地只读摘要，浏览器端拦截所有状态查询。
    summary = read('/api/checkin/summary?latest=1').json
    html = read('/checkin').text
    paths = set(findall(r'(?:src|href)="(' + PREFIX + r'/[^"?]+-asset)', html))
    paths.update(PREFIX + '/static/' + name + '-asset'
                 for name in ('navigation-icons.svg', 'navigation-issues.js', 'app.png'))
    assets = {}
    for path in paths:
        response = read(path[len(PREFIX):])
        try:
            assets[path] = dict(contentType=response.content_type, data=b64encode(response.data).decode())
        finally:
            response.close()
    return dict(prefix=PREFIX, html=html, assets=assets, summary=summary)


if __name__ == '__main__':
    with TemporaryDirectory() as directory, patch('socket.socket.connect', side_effect=AssertionError('禁止网络连接')):
        print(dumps(render(directory)))
