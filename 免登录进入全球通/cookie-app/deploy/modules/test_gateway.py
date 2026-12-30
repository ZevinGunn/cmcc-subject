from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch
from werkzeug.test import Client
from server import ActivityBridge, create_app, gateway, PREFIX


class ModuleTest(TestCase):
    def test_shared_accounts_follow_center_without_changing_selection(self):
        with TemporaryDirectory() as directory:
            app = create_app(data_dir=directory, recharge_data_dir=directory + '/recharge')
            pool = app.extensions['account_pool']
            bridge = ActivityBridge(pool)
            client = Client(gateway(app, 'fixture'))
            self.assertEqual(client.get("/internal/activity-reports").status_code, 403)
            summary = client.get("/internal/activity-reports?details=1", headers={"X-Module-Key": "fixture"},
                                 environ_overrides={"REMOTE_ADDR": "127.0.0.1"})
            self.assertEqual(summary.status_code, 200)
            self.assertEqual(summary.json["valid"], [])
            self.assertEqual(summary.json["finished"], {})

            def read(path):
                result = client.get('/api/' + path, headers={'X-Module-Key': 'fixture'},
                                    environ_overrides={'REMOTE_ADDR': '127.0.0.1'})
                self.assertEqual(result.status_code, 200)
                return result.json

            def compare(expected, total):
                self.assertEqual(read('activity-account-counts'), dict(total=total, available=len(expected)))
                summary = read('activity-availability')
                self.assertEqual((summary['total'], summary['available']), (total, len(expected)))
                self.assertEqual(len(summary['activities']), 12)
                for slug, counts in summary['activities'].items():
                    self.assertNotIn('unavailable', counts, slug)
                    self.assertEqual(sum(counts.values()), len(expected), slug)
                self.assertNotIn('fixture-only', str(summary))
                exposed = read('activity-accounts')['accounts']
                self.assertEqual([row['id'] for row in exposed], expected)
                self.assertTrue(all(set(row) == {'id', 'name', 'phone_masked', 'status'} for row in exposed))
                self.assertEqual(len(read('accounts')['accounts']), total)
                self.assertEqual([a['id'] for a in bridge.public()], expected)
                rows = read('lingxi-welfare/status')['accounts']
                self.assertEqual([a['id'] for a in rows], [a['id'] for a in pool.list_public()])
                self.assertEqual([a['id'] for a in rows if a['eligible']], expected)
                self.assertFalse(any(row['chosen'] for row in rows))

            compare([], 0)
            # Synthetic imports must not enqueue a network request via login-restored listeners.
            with patch.object(pool, "_on_credential_rotated", []):
                ids = [pool.upsert_account(phone=f'1990000{i:04}', cookie='JSESSIONID=fixture-only').id for i in range(16)]
            compare(ids, 16)
            group = app.extensions['plugin_host'].platforms['native-group']['controller'].scheduler
            group.data['observations'][ids[0]] = {'checked_at': group.now().isoformat()}
            self.assertEqual(read('activity-availability')['activities']['native-group']['confirmed'], 1)
            seven = app.extensions['plugin_host'].platforms['seven-day']['controller'].scheduler
            today = seven.now().date().isoformat()
            seven.data['observations'].update({
                ids[0]: dict(date=today, checked_today=False, completed=True),
                ids[1]: dict(date=today, eligible=True, checked_today=False),
                ids[2]: dict(date=today, eligible=True, checked_today=True),
                ids[3]: dict(date='2001-01-01', eligible=True, claimed=True),
            })
            self.assertEqual(read('activity-availability')['activities']['seven-day'],
                             dict(cycleDone=1, eligible=1, checkedToday=1, unknown=13))
            self.assertEqual(client.get('/internal/directory', headers={'X-Module-Key':'fixture'},
                             environ_overrides={'REMOTE_ADDR':'127.0.0.1'}).status_code, 403)
            def directory(scope):
                return client.get('/internal/directory', headers={'X-Module-Key':'fixture','X-Directory-Scope':scope},
                                  environ_overrides={'REMOTE_ADDR':'127.0.0.1'}).json
            scheduler = app.extensions['plugin_host'].platforms['lingxi-welfare']['controller'].scheduler
            scheduler.data['records'][ids[0]] = dict(state='completed',updated_at='2026-12-13T08:00:00+08:00',message='private')
            scheduler.data['records'][ids[0]]['date'] = '2026-12-13'
            sign = app.extensions['checkin_scheduler']
            sign.data['observations'][ids[0]] = dict(date="20261213", today_state="unsigned", response="private")
            sign.data['observations'][ids[1]] = dict(date="20261213", today_state="private")
            entries = directory('a'*32)
            self.assertEqual(entries[0]['checkin'], dict(day='2026-12-13', state='unsigned'))
            self.assertEqual(entries[1]['checkin']['state'], 'unknown')
            self.assertEqual(entries[0]['welfareDay'], '2026-12-13')
            self.assertEqual(entries[0]['record'],dict(state='completed',at='2026-12-13T08:00:00+08:00'))
            self.assertNotIn('private',str(entries))
            self.assertEqual(len(entries), 16)
            self.assertNotIn('19900000000', str(entries))
            self.assertNotIn('fixture-only', str(entries))
            self.assertNotEqual(entries[0]['digest'], directory('b'*32)[0]['digest'])
            self.assertEqual(entries[0]['state'], 'active')
            pool.get_by_id(ids[0]).status = 'login_required'
            pool.get_by_id(ids[1]).status = 'risk_blocked'
            compare(ids[2:], 16)
            pool.get_by_id(ids[0]).status = 'active'
            pool.remove(ids[-1])
            compare([ids[0], *ids[2:-1]], 15)

    def test_recent_queries_expire_and_do_not_keep_contents(self):
        from activity_availability import RecentQueries
        q = RecentQueries()
        row = {"id": "a", "credential_revision": 1}
        with patch("activity_availability.monotonic", return_value=10):
            q.record("/api/member-benefits/status", {"login_id":"a"}, 200,
                     {"members": ["private"]}, [row])
            self.assertNotIn("private", str(q.records))
            self.assertEqual(q.snapshot([row])["member-benefits"]["a"], "confirmed")
            q.record("/api/coupons", {"login_id":"a"}, 200, {"error":"offline"}, [row])
            self.assertEqual(q.snapshot([row])["coupons"]["a"], "unknown")
            q.record("/api/coupons", {"login_id":"a"}, 401, {}, [row])
            self.assertEqual(q.snapshot([row])["coupons"]["a"], "login")
            self.assertFalse(q.snapshot([dict(row, credential_revision=2)]))
            q.record("/api/net-age/status", {"id":"a"}, 200, {"rows":{}}, [row])
        with patch("activity_availability.monotonic", return_value=910):
            self.assertFalse(q.snapshot([row]))

    def test_session_reasons(self):
        from activity_availability import star_reason, wechat_reason
        row = dict(state='waiting_session', history=[
            dict(kind='prepare', time='2026-12-14T09:30:00', state='login_required'),
            dict(kind='signin', time='2026-12-14T09:35:00', state='waiting_session')])
        self.assertEqual(star_reason(row, '2026-12-14'), 'prepareLogin')
        self.assertEqual(star_reason(row, '2026-12-15'), 'waiting')
        self.assertEqual(star_reason(dict(row, retry_reason='ineligible'), '2026-12-14'), 'ineligible')
        self.assertEqual(wechat_reason(dict(activity_login_required=True)), 'wechatLogin')
        self.assertEqual(wechat_reason(dict(activity_state='unknown')), 'unknown')
        self.assertEqual(wechat_reason(dict(activity_state='signed')), 'confirmed')

    def test_isolated_routes(self):
        with TemporaryDirectory() as directory:
            app = create_app(data_dir=directory, recharge_data_dir=directory + '/recharge')
            client = Client(gateway(app, 'fixture'))
            headers = {'X-Module-Key': 'fixture'}
            self.assertEqual(client.get('/').status_code, 403)
            for path in ('/', '/accounts', '/lingxi-welfare', '/recharge/'):
                page = client.get(path, headers=headers, environ_overrides={'REMOTE_ADDR':'127.0.0.1'})
                self.assertEqual(page.status_code, 200)
                self.assertIn(PREFIX + '/static/workspace.js-asset', page.text)
                self.assertNotIn('&#34;/lingxi-welfare', page.text)
            self.assertIn(PREFIX + '/lingxi-welfare', client.get('/', headers=headers, environ_overrides={'REMOTE_ADDR':'127.0.0.1'}).text)
            def asset(path):
                response = client.get(path, headers=headers, environ_overrides={'REMOTE_ADDR':'127.0.0.1'})
                self.addCleanup(response.close)
                return response

            self.assertEqual(client.get('/static/workspace.css-asset').status_code, 403)
            self.assertEqual(asset('/static/workspace.css-asset?v=1').mimetype, 'text/css')
            script = asset('/static/workspace.js-asset')
            self.assertIn('javascript', script.mimetype)
            self.assertIn('/static/navigation-icons.svg-asset#', script.text)
            self.assertIn('/static/navigation-issues.js-asset', script.text)
            self.assertNotIn("textContent = '" + PREFIX, script.text)
            agenda = asset('/api/panel-agenda').json
            self.assertTrue(any(plan['source'] == 'checkin' for plan in agenda['plans']))
            self.assertTrue(all(set(plan) == {'source','time','enabled'} for plan in agenda['plans']))
            self.assertIn('window.panelCheckin', asset('/static/checkin.js-asset').text)
            self.assertIn('./lingxi-task-model.js-asset', asset('/static/lingxi-tasks.js-asset').text)
            self.assertEqual(asset('/activities/lingxi-welfare/static/lingxi-welfare.css-asset').mimetype, 'text/css')
            script = asset('/activities/lingxi-welfare/static/lingxi-welfare.js-asset')
            self.assertIn('账号中心暂无号码', script.text)
            self.assertIn('account.eligible === true', script.text)
            self.assertNotIn('请先在账号中心导入', script.text)
            status = client.get('/api/lingxi-welfare/status', headers=headers,
                                environ_overrides={'REMOTE_ADDR': '127.0.0.1'})
            self.assertEqual(status.status_code, 200)
            self.assertEqual(status.json['selection_mode'], 'explicit')
            self.assertEqual(client.post('/api/platforms/packages', headers=headers, environ_overrides={'REMOTE_ADDR':'127.0.0.1'}).status_code, 403)


if __name__ == '__main__':
    main()
