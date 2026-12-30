"""Local acceptance and latency checks. No production store or scheduler."""
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
import json
import sys
from math import ceil
from pathlib import Path
import secrets
import subprocess
import tempfile
from threading import Event, Thread
from time import perf_counter, sleep
from unittest.mock import patch

from waitress import create_server
from werkzeug.test import Client
from server import create_app, gateway


def measure(port, key, workers, total, label):
    routes = ['/api/health', '/api/accounts', '/api/lingxi-welfare/status', '/api/features']
    if label == 'pages':
        routes = ['/', '/lingxi-welfare', '/accounts', '/static/workspace.js']

    def visit(index):
        if label == "steady":
            sleep(max(0, start_epoch + index / 50 - perf_counter()))
        path = routes[index % len(routes)]
        start = perf_counter()
        conn = HTTPConnection('127.0.0.1', port, timeout=5)
        try:
            conn.request('GET', path, headers={'X-Module-Key': key})
            response = conn.getresponse()
            body = response.read()
            valid = response.status == 200 and len(body) > 100
            if path.startswith('/api/'):
                payload = json.loads(body)
                if path == '/api/health':
                    valid = valid and payload['status'] == 'ok'
                elif path == '/api/features':
                    valid = valid and len(payload['features']) == 12
                else:
                    valid = valid and len(payload['accounts']) == 34
            return (perf_counter() - start) * 1000, valid
        except (OSError, ValueError, KeyError):
            return (perf_counter() - start) * 1000, False
        finally:
            conn.close()

    start = start_epoch = perf_counter()
    with ThreadPoolExecutor(workers) as executor:
        samples = list(executor.map(visit, range(total)))
    duration = perf_counter() - start
    times = sorted(t for t, ok in samples if ok)
    stats = [round(times[ceil(p * len(times)) - 1], 2) for p in (.5, .95, .99, 1)] if times else []
    print(label, workers, total, 'errors', total-len(times), 'seconds', round(duration, 2),
          'ok/s', round(len(times)/duration, 1), 'p50/p95/p99/max', stats, flush=True)
    return bool(stats and len(times) == total and stats[1] <= 500 and stats[2] <= 1000)


def run(directory, panel_only=False):
    def make_app():
        return create_app(data_dir=directory, recharge_data_dir=directory + '/recharge')

    key = secrets.token_hex(32)
    app = make_app()
    pool = app.extensions['account_pool']
    client = Client(gateway(app, key))
    failures = []

    def check(name, passed):
        print(name, 'PASS' if passed else 'FAIL', flush=True)
        if not passed:
            failures.append(name)

    def call(path, method='GET', body=None):
        return client.open('/api/' + path, method=method, json=body, headers={'X-Module-Key': key},
                           environ_overrides={'REMOTE_ADDR': '127.0.0.1'})

    def status():
        return call('lingxi-welfare/status').json

    def save(**settings):
        return call('lingxi-welfare/settings', 'POST', settings)

    check('empty', not status()['accounts'])
    for action in ('run', 'claim'):
        r = call('lingxi-welfare/' + action, 'POST', {})
        check('empty-' + action, r.status_code == 400 and r.json['code'] == 'NO_TARGET')
    check('invalid-har', call('accounts/import-har', 'POST', {}).status_code == 400)
    check('unknown-account', call('accounts/unknown', 'PATCH', {'name': 'test'}).status_code == 404)
    ids = [pool.upsert_account(phone=f'1990000{i:04}', cookie='JSESSIONID=fixture-only',
                               name=f'测试账号{i}').id for i in range(34)]
    check('deduplicate', pool.upsert_account(phone='19900000000', cookie='JSESSIONID=fixture-only').id == ids[0]
          and len(call('accounts').json['accounts']) == 34)
    check('shared-pool', {a['id'] for a in status()['accounts']} == set(ids))
    check('redaction', all(b'fixture-only' not in call(path).data for path in ['accounts','lingxi-welfare/status']))
    check('rename', call('accounts/'+ids[0], 'PATCH', {'name':'主号'}).json['account']['name'] == '主号')
    check('sort', call('accounts/reorder','POST',{'ids':ids[::-1]}).json['accounts'][0]['id'] == ids[-1])
    check('duplicate-order', call('accounts/reorder','POST',{'ids':[ids[0]]*34}).status_code == 400)
    for count in (1, 16, 30, 31, 34):
        response = save(enabled=False, time='08:30', login_ids=ids[:count])
        actual = status()['settings']['login_ids']
        print('selected/saved',count,len(actual))
        check('selection-'+str(count), response.status_code == 200 and actual == ids[:count])
    client = Client(gateway(make_app(), key))
    check('restart-34', status()['settings']['login_ids'] == ids)
    for action in ('run', 'claim'):
        for value in ([], None, 'invalid'):
            r = call('lingxi-welfare/' + action, 'POST', {'login_ids': value})
            check(f'reject-{action}-{value}', r.status_code == 400)
    save(enabled=False, login_ids=[])
    chosen = sum(a['chosen'] for a in status()['accounts'])
    print('chosen after clear', chosen)
    check('clear-selection', chosen == 0)
    client = Client(gateway(make_app(), key))
    check('restart-empty', not any(a['chosen'] for a in status()['accounts']))
    save(enabled=False, login_ids=ids[:1], auto_claim=False, time='09:00')
    before = status()['settings']
    rejected = save(enabled=True, auto_claim=True, time='25:61')
    after = status()['settings']
    print('invalid time', rejected.status_code, 'changed', [k for k in before if before[k]!=after[k]])
    check('atomic-rejection', rejected.status_code == 400 and before == after)
    for payload in ({'enabled':'false'}, {'login_ids':['missing']}, {'login_ids':[42]}):
        check('bad-input', save(**payload).status_code == 400 and status()['settings'] == before)
    client = Client(gateway(make_app(), key))
    check('restart', status()['settings'] == before and len(status()['accounts']) == 34)
    check('remove', call('accounts/'+ids[0], 'DELETE').status_code == 200 and len(status()['accounts']) == 33)
    check("remove-last-selected", not any(a['chosen'] for a in status()['accounts']))
    app = make_app()
    app.extensions['account_pool'].upsert_account(phone='19900000000', cookie='JSESSIONID=fixture-only')
    if panel_only:
        scheduler = app.extensions["plugin_host"].platforms["wechat-checkin"]["controller"].scheduler
        day = scheduler.now().date().isoformat()
        scheduler.data["attempts"][ids[1]] = {day: {"state": "login_required", "code": "ACTIVITY_LOGIN_REQUIRED"}}
        summary = app.test_client().get("/api/activity-availability")
        check("channel-status", summary.json["activities"]["wechat-checkin"].get("wechatLogin") == 1)
    server = create_server(gateway(app, key), host='127.0.0.1', port=0, threads=6)
    stopped = Event()

    def serve():
        # Close the listener on its own event-loop thread after the last poll.
        try:
            while not stopped.is_set():
                server.asyncore.loop(timeout=0.1, map=server._map, count=1)
        finally:
            server.task_dispatcher.shutdown()
            server.asyncore.close_all(server._map)

    thread = Thread(target=serve, daemon=True)
    thread.start()
    try:
        port = int(server.effective_port)
        if panel_only:
            # PANEL_DIST may point at a staging build instead of the live dist.
            return subprocess.run(
                ['node', '--import', 'tsx', str(Path(__file__).with_name('panel_browser.mjs'))],
                input=json.dumps([port, key]), text=True, timeout=150,
            ).returncode
        for label, workers, count in [('first',1,4),('api',1,100),('api',8,400),('api',16,400),
                                      ('api',34,680),('pages',8,200),('steady',8,1500),('recovery',1,100)]:
            check(label+str(workers),measure(port,key,workers,count,label))
        browser = subprocess.run(['node',str(Path(__file__).with_name('capacity_browser.mjs'))],
                       input=json.dumps([port,key]),text=True,check=False,timeout=150)
        check("browser", browser.returncode == 0)
    finally:
        stopped.set()
        server.pull_trigger()
        thread.join(5)
        check('shutdown', not thread.is_alive())
    print('Failed cases:',failures)
    return int(bool(failures))


if __name__ == '__main__':
    import logging
    logging.disable(logging.CRITICAL)
    from curl_cffi.requests.exceptions import RequestException
    def offline(*args, **kwargs):
        raise RequestException("test offline")

    with tempfile.TemporaryDirectory() as tmp, patch('curl_cffi.requests.Session.request', side_effect=offline):
        raise SystemExit(run(tmp, panel_only="--panel" in sys.argv))
