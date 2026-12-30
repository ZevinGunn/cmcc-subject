from datetime import datetime, timedelta
import unittest
from unittest.mock import patch

from app_login import AppCredentialError, AppLoginError
from campaign import BEIJING, Campaigns
from credential_health import CredentialHealth, campaign_login_ready, health_rejections
from capture_sync import publish_rejection, verified_session
from engine import Engine, record_app_rejection
from main import create_app
from store import WorkspaceError
from test_workspace import MemoryStore


class CredentialHealthTests(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.engine = Engine(self.store, 'fixture-secret')
        self.health = CredentialHealth(self.engine, Campaigns(self.engine))
        self.owner = 'admin-one'
        self.now = datetime(2026, 11, 24, 8, 0, tzinfo=BEIJING)
        for i, identity in enumerate(('one', 'two')):
            self.store.put('account', identity, self.owner, {'phone': f'1990000000{i}', 'phoneMasked': f'199****000{i}',
                'source': 'sms', 'cookie': 'fixture-cookie', 'app_context': {'refreshToken': 'old-refresh'}}, state='ready')

    def test_eight_beijing_once_per_owner_and_restart_keeps_results(self):
        self.assertFalse(self.health.due(self.owner, self.now - timedelta(microseconds=1)))
        self.assertTrue(self.health.due(self.owner, self.now))
        with patch('credential_health.local_now', return_value=self.now), patch.object(self.engine, 'refresh_app') as refresh:
            run = self.health.run(self.owner)
            restarted = CredentialHealth(self.engine, Campaigns(self.engine))
            self.assertEqual(restarted.run(self.owner)['id'], run['id'])
            self.assertEqual(refresh.call_count, 2)
            self.assertFalse(restarted.due(self.owner, self.now))
            self.assertTrue(restarted.due(self.owner, self.now + timedelta(days=1)))
        self.assertEqual(run['state'], 'completed')
        self.assertEqual({row['state'] for row in run['results']}, {'valid'})
        notices = self.store.list('notification', self.owner)
        self.assertEqual(len(notices), 1)
        self.assertIn('有效 2/2', notices[0]['content'])
        self.assertFalse(notices[0].get('manual', False))
        self.assertNotIn('fixture-cookie', str(notices))
        self.assertNotEqual(self.health.daily_id('other', '2026-11-24'), run['id'])

    def test_manual_health_notification_keeps_manual_origin(self):
        with patch('credential_health.local_now', return_value=self.now), patch.object(self.engine, 'refresh_app'):
            self.health.run(self.owner, manual=True)
        notices = self.store.list('notification', self.owner)
        self.assertEqual(len(notices), 1)
        self.assertIs(notices[0]['manual'], True)

    def test_wednesday_automatic_check_waits_for_the_owner_window_and_resumes_next_poll(self):
        client = create_app({"serviceKey": "local-fixture", "port": 4100}, self.store, self.engine).test_client()
        headers = {"X-Workspace-Service": "local-fixture", "X-Workspace-Owner": self.owner}
        self.store.account_owners = lambda: [self.owner]
        now = self.now + timedelta(days=1, hours=2)
        with patch("credential_health.local_now", return_value=now), patch("main.local_now", return_value=now), \
                patch("main.read_local", side_effect=[{"busy": True}, {"busy": False}]) as read, \
                patch.object(self.engine, "refresh_app") as refresh:
            def due():
                return client.get("/internal/credential-health/due", headers=headers).json["data"]["owners"]

            def execute():
                return client.post("/v1/credential-health/run", headers=headers, json={}).json["data"]

            self.assertEqual(due(), [self.owner])
            self.assertEqual(execute(), {"run": None, "deferred": True})
            read.assert_called_once_with(4101, "/integration/recharge-window", headers)
            refresh.assert_not_called()
            self.assertEqual(self.store.list("credential_health", self.owner), [])
            self.assertEqual(self.store.list("notification", self.owner), [])
            self.assertEqual(due(), [self.owner])
            self.assertEqual(execute()["run"]["state"], "completed")
            self.assertEqual(refresh.call_count, 2)
            self.assertEqual(due(), [])
            self.assertEqual(read.call_count, 2)

    def test_wednesday_health_fallback_is_one_minute_only_and_manual_checks_are_untouched(self):
        client = create_app({"serviceKey": "local-fixture", "port": 4100}, self.store, self.engine).test_client()
        headers = {"X-Workspace-Service": "local-fixture", "X-Workspace-Owner": self.owner}
        wednesday = self.now + timedelta(days=1)
        for at, manual, reply, blocked in (
            (wednesday, False, TimeoutError(), True),
            (wednesday + timedelta(seconds=59, milliseconds=999), False, {"busy": "false"}, True),
            (wednesday + timedelta(minutes=1), False, ConnectionError(), False),
            (wednesday, False, {"busy": False}, False),
            (self.now, False, {"busy": True}, False),
            (wednesday, True, {"busy": True}, False),
        ):
            with self.subTest(at=at, manual=manual, reply=reply), patch("main.local_now", return_value=at), \
                    patch("main.read_local", side_effect=[reply]) as read, \
                    patch.object(CredentialHealth, "run", return_value={"state": "completed"}) as run:
                response = client.post("/v1/credential-health/run", headers=headers, json={"manual": manual})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(read.called, not manual and at.weekday() == 2)
                self.assertEqual(run.called, not blocked)
                if not blocked:
                    run.assert_called_once_with(self.owner, manual=manual, collect=None)

    def test_network_failure_is_unconfirmed_retried_and_not_reported_expired(self):
        with patch('credential_health.local_now', return_value=self.now), patch.object(self.engine, 'refresh_app', side_effect=AppLoginError('network')):
            first = self.health.run(self.owner)
            self.assertEqual(first['state'], 'waiting')
            self.assertEqual(self.store.list('notification', self.owner), [])
        for seconds in (31, 62):
            with patch('credential_health.local_now', return_value=self.now + timedelta(seconds=seconds)), patch.object(self.engine, 'refresh_app', side_effect=AppLoginError('network')):
                run = self.health.run(self.owner)
        self.assertEqual(run['state'], 'completed')
        self.assertTrue(all(row['state'] == 'unconfirmed' and row['attempts'] == 3 for row in run['results']))
        self.assertNotIn('失效', self.store.list('notification', self.owner)[0]['content'])

    def test_rejected_credentials_and_busy_are_distinct_and_partial_results_survive(self):
        def refresh(_owner, identity):
            if identity == 'one':
                raise AppCredentialError('expired', code='214101', login_required=True)
            raise WorkspaceError('busy', 'BUSY', 409)
        with patch('credential_health.local_now', return_value=self.now), patch.object(self.engine, 'refresh_app', side_effect=refresh):
            run = self.health.run(self.owner)
        self.assertEqual({row['state'] for row in run['results']}, {'login_required', 'busy'})
        with patch('credential_health.local_now', return_value=self.now + timedelta(seconds=31)), patch.object(self.engine, 'refresh_app') as refresh:
            run = self.health.run(self.owner)
            refresh.assert_called_once_with(self.owner, 'two')
        self.assertEqual(run['state'], 'completed')
        notices = self.store.list('notification', self.owner)
        self.assertEqual(len(notices), 2)
        self.assertIn('失效，需要重新登录', notices[0]['content'])
        self.assertNotIn('199****0001', notices[0]['content'])
        self.assertNotIn('199****0000', notices[1]['content'])
        self.assertFalse(self.health.due(self.owner, self.now))

    def test_split_recovery_and_same_number(self):
        run = {'id':'retry', 'date':'2026-11-24', 'results':[
            {'accountId':aid, 'state':state, 'phoneMasked':phone, 'finishedAt':self.now.isoformat()}
            for aid,state,phone in [('one','valid','199****0000'),('two','login_required','199****0001')]]}
        original = self.health.campaigns.enqueue
        def interrupted(*args, **kwargs):
            if args[1] == 'app-health-retry':
                raise RuntimeError('restart')
            original(*args, **kwargs)
        with patch.object(self.health.campaigns, 'enqueue', side_effect=interrupted):
            with self.assertRaises(RuntimeError):
                self.health.notify(self.owner, run)
        self.health.notify(self.owner, run)
        self.health.notify(self.owner, run)
        self.assertEqual(len(self.store.list('notification', self.owner)), 2)
        self.store.rows[('account','two',self.owner)]['phone'] = '19900000000'
        self.health.notify(self.owner, {**run,'id':'same'})
        self.assertIn('有效 1/1',self.store.get('notification','app-health-same',self.owner)['content'])

    def test_module_identity_and_recharge_outage(self):
        from activity_directory import activity_directory
        import hashlib, hmac
        def response(port, path, headers):
            if port != 5586:
                raise TimeoutError()
            scope = headers["X-Directory-Scope"].encode()
            return [{"digest": hmac.digest(scope, phone.encode(), hashlib.sha256).hex(),
                     "phoneMasked":"199****0000", "checked":0, "state":"active"}
                    for phone in ("19900000000", "19910000000")]
        with patch("activity_directory.read_local",side_effect=response), patch("activity_directory.Path.read_text",return_value="fixture"):
            evidence = activity_directory(self.engine, self.owner, {"port": 1234, "serviceKey":"fixture"}, ".")
        data = self.health.directory(self.owner, evidence)
        self.assertEqual(data["unavailable"], ["周三充值日"])
        self.assertEqual(len(data["numbers"]), 3)
        self.assertEqual(sorted(len(n["sources"]) for n in data["numbers"]), [1,1,2])
        self.assertNotIn("19900000000", str(data))
        self.assertNotIn("digest", str(data))

    def test_directory_calendar_independent_of_app_and_welfare_health(self):
        now = datetime(2026, 12, 31, 23, 59, tzinfo=BEIJING)
        day = "2026-12-31"
        aid = self.engine.account_id(self.owner, "pool:19900000000")
        module = dict(id=aid, phoneMasked='199****0000', checkedAt=now.isoformat(), state='active',
                      record=dict(state='already_done', at=now.isoformat()), selected=True, welfareDay=day,
                      checkin=dict(day=day, state='unsigned'))
        other = dict(module, id="different", state="login_required", checkin=dict(day=day, state="signed"),
                     record=dict(state="failed", at=now.isoformat()))
        evidence = dict(modules=[module, other], recharge=[], unavailable=[])
        with patch("credential_health.local_now", return_value=now):
            data = self.health.directory(self.owner, evidence)
            self.assertEqual(data["day"], day)
            rows = {n["id"]: n for n in data["numbers"]}
            self.assertEqual((rows[aid]["checkinToday"], rows[aid]["welfareToday"]), ("unsigned", "completed"))
            self.assertEqual((rows["different"]["checkinToday"], rows["different"]["welfareToday"]),
                             ("signed", "failed"))
        with patch("credential_health.local_now", return_value=now + timedelta(minutes=1)):
            data = self.health.directory(self.owner, evidence)
            row = next(n for n in data["numbers"] if n["id"] == aid)
            self.assertEqual(data["day"], "2027-01-01")
            self.assertEqual((row["checkinToday"], row["welfareToday"]), ("unknown", "unknown"))
            self.assertEqual(row["welfare"], "valid")

    def test_cross_service_evidence_and_daily_notifications(self):
        now = datetime.now(BEIJING)
        aid = self.engine.account_id(self.owner, "pool:19900000000")
        module = dict(id=aid, phoneMasked='199****0000', checkedAt=now.isoformat(), state='active',
                      record=dict(state='completed', at=now.isoformat()), selected=True)
        evidence = dict(modules=[module, dict(module, id="other", state="login_required")],
                        recharge=[dict(accountId="one", authenticated=False, session="restoring",
                                      state="success", at=now.isoformat())], unavailable=[])
        data = self.health.directory(self.owner, evidence)
        self.assertEqual(len(data["numbers"]), 3)
        number = next(n for n in data["numbers"] if n["id"] == aid)
        self.assertEqual(len(number["sources"]), 2)
        self.assertEqual(number["health"], "valid")
        self.assertEqual(number["lingxi"], "unconfirmed")
        self.assertEqual(number["recharge"], "unconfirmed")
        self.assertEqual(number["welfare"], "valid")
        self.assertEqual({row["name"] for row in number["activities"]}, {"灵犀福利官","周三充值日"})
        with patch.object(self.engine,"refresh_app"):
            run = self.health.run(self.owner, collect=lambda: evidence)
            self.health.notify(self.owner, run)
        messages = self.store.list("notification", self.owner)
        self.assertEqual(len(messages), 2)
        self.assertIn("失效 1/3", str(messages))
        self.assertIn("福利官有效", str(messages))
        self.assertIn("充值日待确认", str(messages))
        self.assertNotIn("fixture-cookie", str(data))

    def test_pool_recent_stale_and_activity(self):
        now = datetime.now(BEIJING) + timedelta(seconds=1)
        self.store.put('credential_health','day',self.owner,{'results':[
            {'accountId':'one','state':'valid','finishedAt':now.isoformat()},
            {'accountId':'two','state':'busy','finishedAt':now.isoformat()}]},state='completed')
        self.store.put('task','job',self.owner,{'accountId':'one','kind':'burst','message':'sensitive'},state='completed')
        with patch('credential_health.local_now',return_value=now):
            data = self.health.directory(self.owner)
        self.assertEqual(data['time'],'08:00:00')
        self.assertEqual([n['health'] for n in data['numbers']],['valid','unconfirmed'])
        self.assertEqual(data['numbers'][0]['activities'][0]['name'],'灵犀口令')
        self.assertNotIn('sensitive', str(data))
        with patch('credential_health.local_now',return_value=now + timedelta(hours=27)):
            self.assertTrue(all(n['health']=='unconfirmed' for n in self.health.directory(self.owner)['numbers']))

    def test_app_refresh_saves_rotated_credentials_without_lingxi_exchange(self):
        with patch('engine.AppLoginSession.from_credentials') as restore, patch('engine.exchange_cookie') as exchange:
            session = restore.return_value
            session.cookie, session.user_info = 'rotated-cookie', {'provinceCode': '100'}
            session.export_context.return_value = {'refreshToken': 'new-refresh', 'device_id': 'same-device'}
            self.engine.refresh_app(self.owner, 'one')
        record = self.store.get('account', 'one', self.owner)
        self.assertEqual(record['cookie'], 'rotated-cookie')
        self.assertEqual(record['app_context']['refreshToken'], 'new-refresh')
        self.assertTrue(record['appVerifiedAt'])
        exchange.assert_not_called()

    def test_lingxi_metadata_update_does_not_invalidate_verified_app_identity(self):
        now = datetime.now(BEIJING) + timedelta(seconds=1)
        record = self.store.get('account', 'one', self.owner)
        record['appVerifiedAt'] = (now - timedelta(hours=1)).isoformat()
        record['authCode'] = 'fixture-auth'
        self.store.put('account', 'one', self.owner, record, state='ready', revision=record['revision'])
        with patch('engine.verify_token'):
            self.engine.ensure_token(self.owner, 'one')
        with patch('credential_health.local_now', return_value=now):
            number = self.health.directory(self.owner)['numbers'][0]
        self.assertEqual(number['health'], 'valid')
        with patch('credential_health.local_now', return_value=now + timedelta(hours=27)):
            self.assertEqual(self.health.directory(self.owner)['numbers'][0]['health'], 'unconfirmed')
        self.store.put('credential_health', 'newer-check', self.owner, {'results': [
            {'accountId': 'one', 'state': 'login_required', 'finishedAt': now.isoformat()}]}, state='completed')
        with patch('credential_health.local_now', return_value=now):
            self.assertEqual(self.health.directory(self.owner)['numbers'][0]['health'], 'login_required')
        changed = self.store.get('account', 'one', self.owner)
        changed.pop('appVerifiedAt')
        changed['cookie'] = 'new-primary-cookie'
        with patch('test_workspace.now_iso', return_value=(now + timedelta(seconds=1)).isoformat()):
            self.store.put('account', 'one', self.owner, changed, state='ready', revision=changed['revision'])
        with patch('credential_health.local_now', return_value=now + timedelta(seconds=2)):
            self.assertEqual(self.health.directory(self.owner)['numbers'][0]['health'], 'unconfirmed')

    def test_app_rejection_wins_over_last_success_without_erasing_lingxi_or_exporting_secrets(self):
        now = datetime.now(BEIJING)
        previous = (now - timedelta(hours=2)).isoformat()
        first = self.store.get("account", "one", self.owner)
        first.update(appVerifiedAt=previous, verifiedAt=previous, sourceUpdatedAt=previous,
                     authCode="fixture-ticket", sessionFingerprint="a" * 64)
        self.store.put("account", "one", self.owner, first, state="ready", revision=first["revision"])
        self.store.put("credential_health", "yesterday", self.owner, {"results": [
            dict(accountId="one", state="valid", finishedAt=previous)]}, state="completed")
        self.store.on_app_rejected = publish_rejection
        with patch("engine.AppLoginSession.from_credentials") as restore, patch("capture_sync._updates.submit") as enqueue:
            restore.return_value.refresh.side_effect = AppCredentialError("expired", code="420000", login_required=True)
            with self.assertRaises(AppCredentialError):
                self.engine.refresh_app(self.owner, "one")
            enqueue.assert_called_once()
        current = self.engine.account(self.owner, "one")
        self.assertFalse(campaign_login_ready(current))
        self.assertEqual(current["authCode"], "fixture-ticket")
        self.assertIsNone(verified_session(self.owner, current))
        with self.assertRaises(WorkspaceError):
            self.engine.require_current_login(self.owner, current)
        with patch("capture_sync._post", return_value={"ok": True}) as post:
            enqueue.call_args.args[0]()
            post.assert_called_once()
            self.assertEqual(post.call_args.args[1:], ("reject-session", dict(workspaceOwner=self.owner,
                             expectedPhone=first["phone"], fingerprint="a"*64, rejectedAt=current["appRejectedAt"])))
        for hours in (0, 30):
            with patch("credential_health.local_now", return_value=now + timedelta(hours=hours, seconds=1)):
                row = self.health.directory(self.owner)["numbers"][0]
            self.assertEqual(row["health"], "login_required")
            self.assertIsNone(row["sources"][0]["appCheckUntil"])
            self.assertNotIn("appRejectedAt", str(row))
            self.assertNotIn("fixture", str(row))
            if hours == 0:
                self.assertEqual(row["lingxi"], "valid")
        with patch("engine.AppLoginSession.from_credentials") as restore:
            session = restore.return_value
            session.cookie, session.user_info, session.export_context.return_value = "new-cookie", {}, {}
            self.engine.refresh_app(self.owner, "one")
        renewed = self.engine.account(self.owner, "one")
        self.assertTrue(campaign_login_ready(renewed))
        self.assertNotIn("appRejectedAt", renewed)
        record_app_rejection(self.store, self.owner, renewed, at=current["appRejectedAt"])
        self.assertEqual(self.health.directory(self.owner)["numbers"][0]["health"], "valid")

    def test_inconclusive_errors_cannot_revoke_app_credentials(self):
        for error in (AppLoginError("timeout"), AppCredentialError("busy", code="unknown"),
                      AppCredentialError("missing token", code="000000", login_required=True)):
            with patch("engine.AppLoginSession.from_credentials") as restore:
                restore.return_value.refresh.side_effect = error
                with self.assertRaises(AppLoginError):
                    self.engine.refresh_app(self.owner, "one")
            self.assertNotIn("appRejectedAt", self.engine.account(self.owner, "one"))

    def test_only_a_newer_success_supersedes_a_historical_refusal(self):
        previous = (self.now - timedelta(seconds=10)).isoformat()
        runs = [{"results": [dict(accountId="one", state="login_required", startedAt=previous),
                             dict(accountId="one", state="busy", finishedAt=self.now.isoformat()),
                             dict(accountId="two", state="login_required")]}]
        self.assertEqual(health_rejections(runs), {"one": self.now.timestamp() - 10})
        passed = {"results": [dict(accountId="one", state="valid", finishedAt=self.now.isoformat())]}
        self.assertEqual(health_rejections([passed, *runs]), {})

    def test_old_check_finishing_after_new_app_verification_cannot_revoke_it(self):
        now = datetime.now(BEIJING)
        first = self.engine.account(self.owner, 'one')
        first.update(appVerifiedAt=(now - timedelta(minutes=1)).isoformat())
        self.store.put('account', 'one', self.owner, first, state='ready', revision=first['revision'])
        self.store.put('credential_health', 'late', self.owner, {'results': [
            dict(accountId='one', state='login_required', startedAt=(now - timedelta(minutes=2)).isoformat(),
                 finishedAt=now.isoformat())]}, state='completed')
        self.assertEqual(self.health.directory(self.owner)['numbers'][0]['health'], 'valid')

    def test_notification_is_recovered_after_completion_before_enqueue(self):
        with patch('credential_health.local_now', return_value=self.now), patch.object(self.engine, 'refresh_app'), patch.object(self.health, 'notify', side_effect=RuntimeError('restart')):
            with self.assertRaises(RuntimeError):
                self.health.run(self.owner)
        self.assertTrue(self.health.due(self.owner, self.now))
        with patch('credential_health.local_now', return_value=self.now), patch.object(self.engine, 'refresh_app') as refresh:
            self.health.run(self.owner)
            refresh.assert_not_called()
        self.assertEqual(len(self.store.list('notification', self.owner)), 1)


if __name__ == '__main__':
    unittest.main()
