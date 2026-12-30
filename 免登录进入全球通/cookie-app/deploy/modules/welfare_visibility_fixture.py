"""Isolated directory and welfare records. No background task or operator request."""
import json
import secrets
import signal
from tempfile import TemporaryDirectory
from waitress import create_server
from server import create_app, gateway, PREFIX


def stop(*_):
    raise SystemExit(0)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, stop)
    with TemporaryDirectory() as directory:
        app = create_app(data_dir=directory, recharge_data_dir=directory+'/recharge')
        pool = app.extensions['account_pool']
        scheduler = app.extensions['plugin_host'].platforms['lingxi-welfare']['controller'].scheduler
        for i in range(16):
            account = pool.upsert_account(phone='1990000'+str(i).zfill(4), cookie='JSESSIONID=fixture')
            if i in (0, 1):
                account.status = 'degraded'
                account.status_message = 'APP 自动续期待确认（214201）'
            elif i == 2:
                account.status = 'risk_blocked'
                account.status_message = '请先在官方 App 核验（214102）'
            scheduler.data['settings']['login_ids'].append(account.id)
            scheduler.data['records'][account.id] = dict(date=scheduler._today(), state='completed', message='fixture-history-'+str(i))
        key = secrets.token_hex(32)
        guarded = gateway(app, key)

        def fixture(environ, start_response):
            if environ['PATH_INFO'] == '/fixture':
                start_response('200 OK', [('Content-Type', 'text/html; charset=utf-8')])
                return [('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">'
                         '<style>html,body{margin:0;height:100%}iframe{width:100%;height:100%;border:0;display:block}</style>'
                         '</head><body><iframe id="welfare" src="'+PREFIX+'/lingxi-welfare"></iframe></body></html>').encode()]
            if environ['PATH_INFO'].startswith(PREFIX):
                environ['PATH_INFO'] = environ['PATH_INFO'][len(PREFIX):] or '/'
            return guarded(environ, start_response)

        server = create_server(fixture, host='127.0.0.1', port=0, threads=4)
        print(json.dumps({'port': server.effective_port, 'key': key}), flush=True)
        try:
            server.run()
        finally:
            server.close()
