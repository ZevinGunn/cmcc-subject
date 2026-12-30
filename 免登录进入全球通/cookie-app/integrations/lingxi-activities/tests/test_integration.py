import base64
import copy
from contextlib import contextmanager
import json
import re
from pathlib import Path
import secrets
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import service
from bridge import primary_material
from mobile_session import CapturedAppSession, CapturedTransport
from store import WorkspaceError, now_iso
from werkzeug.test import Client
from werkzeug.wrappers import Response
from checkin_client import CheckinClient, CheckinError
from recharge.cmcc import ActivityClient, ActivityError
from http_transport import requests


class WorkspaceFixture:
    def __init__(self):
        self.records = {}
        self.held = set()

    def list(self, kind, owner, limit=None):
        return [copy.deepcopy(row) for (k, _, scope), row in self.records.items()
                if kind == k and scope == owner][:limit]

    def get(self, kind, identity, owner):
        if (kind, identity, owner) not in self.records:
            raise WorkspaceError("记录不存在", "NOT_FOUND", 404)
        return copy.deepcopy(self.records[(kind, identity, owner)])

    def put(self, kind, identity, owner, record, *, state="", revision=None):
        key = kind, identity, owner
        old = self.records.get(key)
        if old and old["revision"] != revision:
            raise WorkspaceError("版本冲突", "REVISION_CONFLICT", 409)
        saved = {**copy.deepcopy(record), "id": identity, "state": state, "revision": (revision or 0) + 1}
        self.records[key] = saved
        return copy.deepcopy(saved)

    @contextmanager
    def lock(self, scope):
        if scope in self.held:
            raise WorkspaceError("账号忙碌", "BUSY", 409)
        self.held.add(scope)
        try:
            yield
        finally:
            self.held.remove(scope)


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root_patch = patch.object(service, "ROOT", Path(self.directory.name))
        self.root_patch.start()
        self.addCleanup(self.root_patch.stop)
        self.network_patch = patch("http_transport.requests.Session.request", side_effect=AssertionError("本地集成测试禁止联网"))
        self.network_patch.start()
        self.addCleanup(self.network_patch.stop)
        self.config = {"serviceKey": "service-secret-" * 4, "encryptionKey": base64.b64encode(secrets.token_bytes(32)).decode()}
        self.workspace = WorkspaceFixture()
        self.host = service.ActivityService(self.config, self.workspace)
        self.client = Client(self.host, Response)
        self.headers = {"X-Workspace-Service": self.config["serviceKey"], "X-Workspace-Owner": "owner-a"}
        self.peer = {"REMOTE_ADDR": "127.0.0.1"}
        self.identity = "a" * 32
        self.source = self.workspace.put("account", self.identity, "owner-a", {
            "phone": "19900004812", "phoneMasked": "199****4812", "cookie": "JSESSIONID=fixture-only",
            "source": "sms", "profile": {}, "app_context": {"device_id": "captured-device"},
        }, state="ready")

    def test_channel_entry_is_read_only(self):
        response = self.get("/activities/wechat-checkin/static/web-checkin.js")
        self.assertEqual(response.status_code, 200)
        self.addCleanup(response.close)
        self.assertTrue(response.text.endswith("refreshLocal();"))
        self.assertNotIn("showModal();await sendSms();", response.text)
        self.assertIn("addEventListener('click',sendSms)", response.text)

    def test_ledger_does_not_create_host_sync_accounts_or_start_workers(self):
        path = "/integration/activity-ledger"
        headers = {**self.headers, "X-Directory-Scope": "a" * 32}
        def fetch():
            return self.client.get(path, headers=headers, environ_overrides=self.peer)
        self.assertEqual(self.get(path).status_code, 403)
        self.assertEqual(fetch().status_code, 503)
        self.assertEqual(self.host.runtimes, {})
        self.assertEqual(self.client.get(path, headers={**headers, "X-Activities-Prefix": service.PREFIX + "/public/9da856cb57ff"},
                                         environ_overrides=self.peer).status_code, 403)
        self.attach()
        runtime = self.host.runtime("owner-a")
        aid = next(iter(runtime.bridge.sources))
        monthly = runtime.app.extensions["monthly_coupon_scheduler"]
        sign = runtime.app.extensions["checkin_scheduler"]
        sign.data["tasks"]["plan"] = dict(kind="signin", login_id=aid, enabled=True, clock="08:00")
        monthly.data["accounts"][aid] = {"clock": "08:05", "auto_enabled": True, "completed_date": "20261229",
                                         "history": [{"time": "2026-12-29T08:06:00+08:00", "message": "fixture-private"}]}
        with patch.object(runtime.bridge, "sync", side_effect=AssertionError("read only")), \
                patch.object(runtime, "start", side_effect=AssertionError("no start")):
            response = fetch()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["unavailable"], [])
        self.assertFalse(runtime.running)
        self.assertFalse(runtime.recharge_running)
        self.assertFalse(any(p["enabled"] for p in response.json["plans"]))
        self.assertTrue({"monthly-coupon", "daily-gold", "checkin"}.issubset({p["slug"] for p in response.json["plans"]}))
        result = next(r for r in response.json["records"] if r["slug"] == "monthly-coupon")
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["phoneMasked"], "199****4812")
        for secret in (aid, "fixture-private", "fixture-only", "19900004812"):
            self.assertNotIn(secret, response.text)

    def test_point_and_youth_claims_save_only_confirmed_receipts(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        aid = next(iter(runtime.bridge.sources))
        manager = runtime.app.extensions["mobile_rights"]
        payload = {"login_id": aid, "id": "secret-reward"}
        with patch.object(manager, "point_claim", return_value={"claimed_amount": "20"}):
            self.assertEqual(self.activity_post("/api/mobile-rights/points-claim", payload).status_code, 200)
        with patch.object(manager, "youth_claim", return_value={"message": "secret-result"}):
            self.assertEqual(self.activity_post("/api/mobile-rights/youth-claim", {**payload, "code": "123456"}).status_code, 200)
        headers = {**self.headers, "X-Directory-Scope": "a" * 32}
        response = self.client.get("/integration/activity-ledger?mode=logs&slug=mobile-rights",
                                   headers=headers, environ_overrides=self.peer)
        self.assertEqual(response.json["unavailable"], [])
        self.assertEqual({r["taskKind"]: r["state"] for r in response.json["records"]},
                         {"AI 豆领取": "done", "新青年领取": "unknown"})
        self.assertNotIn("secret", response.text)
        self.assertNotIn(aid, response.text)

    def test_ledger_manual_account_only_in_explicit_monthly_plan(self):
        self.verified_account()
        runtime = self.host.runtime("owner-a")
        with patch.object(runtime.app.extensions["monthly_coupon_scheduler"].executor, "submit"):
            payload = {"login_ids": [self.identity]}
            self.assertEqual(self.activity_post("/api/monthly-coupon/run", payload).status_code, 200)
            headers = {**self.headers, "X-Directory-Scope": "a" * 32}
            path = "/integration/activity-ledger"
            before = self.client.get(path, headers=headers, environ_overrides=self.peer)
            self.assertEqual(before.json["plans"], [])
            self.assertEqual(self.activity_post("/api/monthly-coupon/settings", {**payload, "enabled": True}).status_code, 200)
            after = self.client.get(path, headers=headers, environ_overrides=self.peer)
            self.assertEqual([p["slug"] for p in after.json["plans"]], ["monthly-coupon"])

    def test_daily_activities_are_scoped_and_read_only(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        monthly = runtime.app.extensions["monthly_coupon_scheduler"]
        aid = next(iter(runtime.bridge.sources))
        today = service.datetime.now(service.timezone(service.timedelta(hours=8))).strftime("%Y%m%d")
        monthly.data["accounts"] = {aid: {"completed_date": today, "message": "private"},
                                    "other": {"completed_date": today}}
        with patch.object(runtime.bridge, "sync", side_effect=AssertionError("报告只能读取记录")):
            response = self.get("/integration/daily-activities")
        self.assertEqual(response.status_code, 200)
        self.assertIn({"accountId": self.identity, "slug": "monthly-coupon", "state": "done"}, response.json["rows"])
        self.assertNotIn("private", response.text)
        self.assertNotIn("other", response.text)

    def test_recharge_directory(self):
        self.attach()
        scheduler = self.host.runtime("owner-a").weekly_recharge.scheduler
        account = next(iter(scheduler.manager.accounts.values()))
        account.pool_login_id = self.identity
        account.cached.update(authenticated=False, session_status="restoring")
        scheduler.jobs[account.id] = {"state":"success", "finished_at":"2026-12-09T08:00:01+08:00"}
        response = self.get("/integration/recharge-directory")
        self.assertEqual(response.json["rows"], [{"accountId":self.identity, "authenticated":False,
            "session":"pending", "state":"success", "at":"2026-12-09T08:00:01+08:00"}])
        self.assertNotIn("fixture", response.text)
        for job, error, expected in [("preparing", "", "preparing"), ("failed", "private", "retry")]:
            scheduler.jobs[account.id]["state"] = job
            account.error = error
            result = self.get("/integration/recharge-directory")
            self.assertEqual(result.json["rows"][0]["session"], expected)
            self.assertNotIn("private", result.text)

    def test_pool_activity_summary(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        for method, aid, stamp in [("POST", self.identity, 1), ("POST", self.identity, 2),
                                   ("GET", self.identity, 3), ("POST", "unlinked", 4)]:
            runtime.record({"accountId": aid, "path": "/api/checkin/run", "method": method,
                            "finishedAt": stamp, "httpStatus": 200, "message": "private"})
        path = "/integration/number-activities"
        self.assertEqual(self.get(path).json["actions"], [
            {"accountId": self.identity, "slug": "checkin", "at": 2, "httpStatus": 200}])
        self.assertFalse(self.client.get(path, headers={**self.headers, "X-Workspace-Owner": "owner-b"},
                                         environ_overrides=self.peer).json["actions"])

    def get(self, path, **kwargs):
        return self.client.get(path, headers=self.headers, environ_overrides=self.peer, **kwargs)

    def attach(self):
        return self.client.post("/integration/accounts", json={"accountIds": [self.identity]}, headers=self.headers, environ_overrides=self.peer)

    def verified_account(self, identity=None, phone="19900004812", **changes):
        identity = identity or self.identity
        revision = self.workspace.records.get(("account", identity, "owner-a"), {}).get("revision")
        return self.workspace.put("account", identity, "owner-a", {
            **self.source, "phone": phone, "appVerifiedAt": now_iso(), **changes,
        }, state="app_ready", revision=revision)

    def activity_post(self, path, payload):
        return self.client.post(path, json=payload, headers=self.headers, environ_overrides=self.peer)

    def test_activity_options_are_owner_scoped_deduplicated_and_passive(self):
        self.verified_account()  # Imported before sourceUpdatedAt was introduced.
        self.verified_account("b"*32, "19911114812")  # Same mask, distinct number.
        self.verified_account("c"*32, sourceUpdatedAt=now_iso(), cookie="new-proof")
        self.verified_account("d"*32, "19922224812", appVerifiedAt="2001-01-01T00:00:00Z")
        self.verified_account("e"*32, "19933334812", appVerifiedAt=None)
        self.verified_account("f"*32, "19944444812", sourceUpdatedAt="bad")
        self.verified_account("1"*32, "19955554812")
        self.workspace.records["account", "1"*32, "owner-a"]["state"] = "disabled"
        self.verified_account("2"*32, "199****4812")
        self.verified_account("3"*32, "19966664812")
        self.workspace.put("credential_health", "check", "owner-a", {"results": [{
            "accountId": "3"*32, "state": "login_required", "finishedAt": now_iso()}]})
        self.workspace.put("account", "4"*32, "owner-b", {
            **self.source, "phone": "19977774812", "appVerifiedAt": now_iso()}, state="ready")
        runtime = self.host.runtime("owner-a")
        ext = runtime.app.extensions
        monthly = ext["monthly_coupon_scheduler"]
        with patch.object(monthly.executor, "submit", side_effect=AssertionError("展示号码不能触发查询")):
            for path in ("/integration/status", "/api/monthly-coupon/status", "/api/daily-gold/status",
                         "/api/mobile-rights/accounts", "/api/coupons/accounts", "/recharge/api/logins"):
                with self.subTest(path=path):
                    response = self.get(path)
                    self.assertEqual(response.status_code, 200, response.text[:100])
                    accounts = response.json["accounts"]
                    self.assertCountEqual([row["id"] for row in accounts], ["b"*32, "c"*32])
                    self.assertTrue(all(row["manualOnly"] and row["status"] == "active" for row in accounts))
                    for private in ("19911114812", "new-proof", "JSESSIONID", "captured-device"):
                        self.assertNotIn(private, response.text)
        self.assertEqual(runtime.bridge.sources, {})
        self.assertEqual(runtime.storage.load(), [])
        self.assertFalse(monthly.data["accounts"])
        self.assertFalse(runtime.running or runtime.recharge_running)
        self.assertFalse(runtime.weekly_recharge.scheduler.shared_accounts())
        self.assertFalse(runtime.weekly_recharge.scheduler.daily.accounts())
        self.assertFalse(self.get("/api/logins").json["accounts"])
        self.assertFalse(self.get("/recharge/api/accounts").json["logins"])

    def test_manual_rights_and_coupons_use_current_source_and_honor_revocation(self):
        self.verified_account()
        runtime = self.host.runtime("owner-a")
        ext = runtime.app.extensions
        manager = ext["mobile_rights"]
        def query(login_id):
            auth = manager._snapshot(login_id)
            return {"ok": auth["cookie"] == "JSESSIONID=fixture-only"}
        with patch.object(manager, "query", side_effect=query):
            self.assertEqual(self.activity_post("/api/mobile-rights/query", {"login_id": self.identity}).json, {"ok": True})
        self.assertEqual(runtime.bridge.sources, {self.identity: self.identity})
        self.assertEqual(runtime.bridge.unified.public(), [])
        self.assertFalse(ext["monthly_coupon_scheduler"].accounts())
        self.assertFalse(runtime.weekly_recharge.scheduler.shared_accounts())
        self.assertFalse(runtime.weekly_recharge.scheduler.daily.accounts())
        self.assertFalse(self.get("/api/logins").json["accounts"])
        self.verified_account("b"*32, sourceUpdatedAt=now_iso(), cookie="updated")
        self.assertEqual(manager._snapshot(self.identity)["cookie"], "updated")
        self.assertEqual(runtime.bridge.sources, {self.identity: "b"*32})
        self.assertEqual([row["id"] for row in self.get("/api/coupons/accounts").json["accounts"]], [self.identity])
        with patch.object(ext["coupon_uses"], "query", return_value={"items": []}) as read:
            response = self.get("/api/coupons?login_id=" + self.identity)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(read.call_args.args, (self.identity,))
        self.assertEqual(ext["coupon_notices"].snapshots(), [])
        self.headers["X-Activities-Prefix"] = service.PREFIX + "/public/9da856cb57ff"
        with patch.object(ext["coupon_uses"], "query") as forbidden:
            self.assertEqual(self.get("/api/coupons?login_id=" + self.identity).status_code, 404)
            self.assertEqual(self.get("/api/coupons/pending?login_id=" + self.identity).status_code, 404)
            self.assertEqual(self.activity_post("/api/coupons/use/prepare", {"login_id": self.identity}).status_code, 404)
            forbidden.assert_not_called()
        del self.headers["X-Activities-Prefix"]
        self.workspace.records["account", "b"*32, "owner-a"]["state"] = "disabled"
        self.assertFalse(self.get("/api/mobile-rights/accounts").json["accounts"])
        self.assertFalse(self.get("/integration/status").json["accounts"])
        with self.assertRaisesRegex(Exception, "停用"):
            manager._snapshot(self.identity)
        with patch.object(manager, "query", side_effect=AssertionError("不得查询已撤销账号")):
            self.assertEqual(self.activity_post("/api/mobile-rights/query", {"login_id": self.identity}).status_code, 404)
        restarted = service.ActivityService(self.config, self.workspace).runtime("owner-a")
        self.assertFalse(restarted.status()["accounts"])
        self.assertFalse(restarted.running or restarted.recharge_running)

    def test_discovery_preserves_independent_authorizations_and_public_scope(self):
        self.verified_account()
        self.verified_account("b"*32, "19911114812")
        runtime = self.host.runtime("owner-a")
        login = runtime.bridge.unified.remember(self.source["phone"], "separate-cookie", {}, "separate-ticket")
        self.assertCountEqual([row["id"] for row in self.get("/integration/status").json["accounts"]], [login.id, "b"*32])
        self.assertFalse(runtime.bridge.sources)
        self.assertEqual((login.token, login.cookie), ("separate-ticket", "separate-cookie"))
        dashboard = self.get("/recharge/api/accounts").json
        self.assertEqual([row["id"] for row in dashboard["logins"]], [login.id])
        self.assertCountEqual([row["id"] for row in dashboard["plan_logins"]], [login.id, "b"*32])
        manual = next(row for row in dashboard["plan_logins"] if row["id"] == "b"*32)
        self.assertEqual(manual, dict(id="b"*32, phone_masked="199****4812", status="active", manualOnly=True))
        self.headers["X-Activities-Prefix"] = service.PREFIX + "/public/9da856cb57ff"
        self.assertNotIn("plan_logins", self.get("/recharge/api/accounts").json)
        for path in ("/integration/status", "/api/mobile-rights/accounts", "/api/daily-gold/status", "/recharge/api/logins"):
            self.assertEqual([row["id"] for row in self.get(path).json["accounts"]], [login.id])
        self.assertEqual(self.activity_post("/api/mobile-rights/query", {"login_id": "b"*32}).status_code, 404)
        self.assertEqual(self.attach().status_code, 403)
        self.assertFalse(runtime.bridge.sources)

    def test_manual_account_requires_fresh_proof_after_first_use(self):
        self.verified_account()
        runtime = self.host.runtime("owner-a")
        settings = {"enabled": False, "login_ids": [self.identity]}
        self.assertEqual(self.activity_post("/api/monthly-coupon/settings", settings).status_code, 200)
        self.verified_account(appVerifiedAt="2001-01-01T00:00:00Z")
        self.assertFalse(self.get("/integration/status").json["accounts"])
        with self.assertRaisesRegex(Exception, "核验已过期"):
            runtime.bridge.credentials(self.identity)
        self.verified_account()
        restarted = service.ActivityService(self.config, self.workspace).runtime("owner-a")
        row, = restarted.status()["accounts"]
        self.assertEqual((row["id"], row["status"], row["manualOnly"]), (self.identity, "active", True))
        self.assertFalse(restarted.bridge.unified.public())

    def test_monthly_manual_choice_never_inherits_global_automatic_setting(self):
        self.verified_account()
        runtime = self.host.runtime("owner-a")
        monthly = runtime.app.extensions["monthly_coupon_scheduler"]
        self.assertTrue(monthly.data["automation"]["enabled"])
        with patch.object(monthly.executor, "submit") as submit:
            payload = {"login_ids": [self.identity]}
            self.assertEqual(self.activity_post("/api/monthly-coupon/run", payload).status_code, 200)
            self.assertEqual(submit.call_args.args[1:], (self.identity, True))
            self.assertFalse(monthly.data["accounts"][self.identity]["auto_enabled"])
            self.assertEqual(monthly.credentials(self.identity)["cookie"], "JSESSIONID=fixture-only")
            self.assertEqual(monthly.accounts(), [])
            self.assertEqual(self.activity_post("/api/monthly-coupon/settings", {"enabled": True}).status_code, 200)
            self.assertFalse(monthly.data["accounts"][self.identity]["auto_enabled"])
            self.assertEqual(self.activity_post("/api/monthly-coupon/settings", {**payload, "enabled": True}).status_code, 200)
            self.assertEqual([row["id"] for row in monthly.accounts()], [self.identity])
        restarted = service.ActivityService(self.config, self.workspace).runtime("owner-a")
        self.assertFalse(restarted.bridge.unified.public())
        self.assertEqual([row["id"] for row in restarted.app.extensions["monthly_coupon_scheduler"].accounts()], [self.identity])
        self.assertFalse(restarted.weekly_recharge.scheduler.shared_accounts())

    def test_gold_explicit_query_preserves_history_without_automatic_checkin(self):
        self.verified_account()
        runtime = self.host.runtime("owner-a")
        gold = runtime.app.extensions["platform_manager"].platforms["daily-gold"]["controller"].scheduler
        def connect(provider):
            self.assertEqual(provider()["cookie"], "JSESSIONID=fixture-only")
            client = Mock()
            client.observe.return_value = {"signed": False, "prizes": []}
            return client
        with patch.object(gold, "_available"), patch.object(gold, "client_factory", side_effect=connect) as factory:
            with patch.object(gold.executor, "submit") as submit:
                result = self.activity_post("/api/daily-gold/run", {"id": self.identity, "kind": "refresh"})
                self.assertEqual(result.status_code, 200)
                worker, *args = submit.call_args.args
                worker(*args)  # After the request-local selection has been cleared.
                factory.assert_called_once()
                self.assertEqual(gold.data["records"][self.identity][-1]["state"], "ready")
                self.activity_post("/api/daily-gold/refresh", {})
                submit.assert_called_once()
        row, = self.get("/api/daily-gold/status").json["accounts"]
        self.assertEqual(row["status"], "active")
        self.assertIsNone(row["next_run"])
        self.assertEqual(gold.accounts()[0]["status"], "manual")
        gold.data["config_check_after"] = (gold.now() + service.timedelta(hours=1)).isoformat()
        gold.data["settings"].update(enabled=True, start_time="00:00:00")
        with patch.object(gold, "metadata", return_value={"active": True}), patch.object(gold, "_enqueue") as enqueue:
            gold.tick()
            enqueue.assert_not_called()
        restarted = service.ActivityService(self.config, self.workspace).runtime("owner-a")
        restored = restarted.app.extensions["platform_manager"].platforms["daily-gold"]["controller"].scheduler
        self.assertEqual(restored.data["records"][self.identity][-1]["state"], "ready")

    def test_new_recharge_accounts_only_join_explicit_plan(self):
        self.verified_account()
        self.verified_account("b"*32, "19911114812")
        runtime = self.host.runtime("owner-a")
        scheduler = runtime.weekly_recharge.scheduler
        self.assertFalse(scheduler.shared_accounts())
        config = {"name": "模拟", "kind": "weekly", "enabled": False, "auto_concurrency": False,
                  "start_time": "08:00:00.000", "end_time": "08:00:01.000", "max_attempts": 1,
                  "concurrency": 1, "interval_ms": 1000, "account_ids": [self.identity]}
        self.assertEqual(self.activity_post("/recharge/api/plans/save", config).status_code, 403)
        self.assertFalse(runtime.bridge.sources)
        page = self.get("/recharge/")
        csrf = re.search(r'name="csrf-token" content="([^"]+)"', page.text)[1]
        cookie = page.headers["Set-Cookie"].split(";", 1)[0]
        result = Client(self.host, Response, use_cookies=False).post("/recharge/api/plans/save",
            headers={**self.headers, "Cookie": cookie, "X-CSRF-Token": csrf}, json=config, environ_overrides=self.peer)
        self.assertEqual(result.status_code, 200)
        self.assertEqual([row["id"] for row in scheduler.shared_accounts()], [self.identity])
        self.assertEqual(scheduler.plan_controller.plans()[0]["account_ids"], [self.identity])
        self.assertFalse(scheduler.daily.accounts())
        self.assertFalse(runtime.recharge_running or runtime.running)
        plans = self.get("/recharge/static/plans.js")
        self.addCleanup(plans.close)
        self.assertIn("!a.manualOnly", plans.text)

    def test_internal_auth_and_owner_isolation(self):
        self.assertEqual(self.client.get("/integration/status", environ_overrides=self.peer).status_code, 403)
        self.assertEqual(self.client.get("/integration/status", headers={**self.headers, "Origin": "https://untrusted.example"}, environ_overrides=self.peer).status_code, 403)
        self.assertEqual(self.client.get("/integration/status", headers=self.headers, environ_overrides={"REMOTE_ADDR": "192.0.2.4"}).status_code, 403)
        self.assertEqual(self.attach().status_code, 200)
        other = self.client.get("/integration/status", headers={**self.headers, "X-Workspace-Owner": "owner-b"}, environ_overrides=self.peer).json
        self.assertEqual(other["accounts"], [])
        failed = self.client.post("/integration/accounts", json={"accountIds": [self.identity]}, headers={**self.headers, "X-Workspace-Owner": "owner-b"}, environ_overrides=self.peer)
        self.assertEqual(failed.status_code, 404)

    def test_pages_assets_and_background_default(self):
        self.assertEqual(self.attach().status_code, 200)
        status = self.get("/integration/status").json
        self.assertFalse(status["background"])
        self.assertEqual(len(status["accounts"]), 1)
        self.assertNotIn("JSESSIONID", json.dumps(status))
        for path in ("/checkin", "/checkin/wechat", "/star-day", "/recharge/", "/monthly-coupon", "/net-age", "/seven-day", "/daily-gold", "/mobile-rights", "/member-benefits", "/coupons", "/information", "/platforms"):
            with self.subTest(path=path):
                response = self.get(path)
                self.assertEqual(response.status_code, 200, response.get_data(as_text=True)[:200])
                self.assertIn(service.PREFIX + "/integration-client.js", response.get_data(as_text=True))
                self.assertIn("/integration-client.js?v=" + service.CLIENT_REVISION, response.get_data(as_text=True))
                self.assertNotIn("JSESSIONID", response.get_data(as_text=True))
                self.assertNotIn("访问密码", response.get_data(as_text=True).split("</title>")[0])
                for asset in re.findall(r'(?:src|href)="(' + re.escape(service.PREFIX) + r'/[^"?#]+)', response.get_data(as_text=True)):
                    if "/static/" in asset:
                        resource = self.get(asset.removeprefix(service.PREFIX))
                        self.assertEqual(resource.status_code, 200, asset)
                        resource.close()
                response.close()
        response = self.get("/static/workspace.js")
        self.assertEqual(response.status_code, 200)
        self.assertIn(service.PREFIX + "/api/", response.get_data(as_text=True))
        self.assertEqual(self.get("/api/access/status").status_code, 403)
        response.close()

    def test_primary_rotation_is_saved_and_revocation_stops_access(self):
        self.workspace.records[("account", self.identity, "owner-a")]["appVerifiedAt"] = "2026-12-17T00:00:00+00:00"
        self.attach()
        runtime = self.host.runtime("owner-a")
        saved = runtime.app.extensions["unified_logins"].get_id(self.identity)
        saved.cookie = "JSESSIONID=rotated-fixture"
        runtime.app.extensions["unified_logins"].save()
        current = self.workspace.get("account", self.identity, "owner-a")
        self.assertEqual(current["cookie"], saved.cookie)
        self.assertEqual(current["state"], "ready")
        self.assertNotIn("appVerifiedAt", current)
        del self.workspace.records[("account", self.identity, "owner-a")]
        with self.assertRaisesRegex(Exception, "来源账号已删除"):
            runtime.bridge.credentials(self.identity)

    def test_sync_endpoint_is_local_owner_scoped_and_never_enrolls_accounts(self):
        path = "/integration/sync"
        for headers in ({}, {**self.headers, "Origin": "https://invalid.example"},
                        {**self.headers, "X-Activities-Prefix": service.PREFIX + "/public/9da856cb57ff"}):
            self.assertEqual(self.client.post(path, headers=headers, environ_overrides=self.peer).status_code, 403)
        response = self.client.post(path, headers=self.headers, environ_overrides=self.peer)
        self.assertEqual(response.json, {"synced": 0})
        self.assertFalse(self.host.runtimes)
        self.attach()
        runtime = self.host.runtime("owner-a")
        other = self.workspace.put("account", "b" * 32, "owner-a", {
            **self.source, "phone": "19911114812", "sourceUpdatedAt": now_iso(), "appVerifiedAt": now_iso(),
        }, state="ready")
        self.workspace.put("account", "c" * 32, "owner-b", {
            **self.source, "cookie": "foreign", "sourceUpdatedAt": now_iso(), "appVerifiedAt": now_iso(),
        }, state="ready")
        response = self.client.post(path, headers=self.headers, environ_overrides=self.peer)
        self.assertEqual(response.json, {"synced": 1})
        self.assertEqual(runtime.bridge.sources, {self.identity: self.identity})
        self.assertIsNone(runtime.bridge.unified.get(other["phone"]))
        self.assertEqual(runtime.bridge.credentials(self.identity)["cookie"], self.source["cookie"])

    def test_new_session_resets_only_derived_tickets_and_keeps_activity_identity(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        saved = runtime.bridge.unified.get_id(self.identity)
        saved.status, saved.token, saved.checked_at = "login_required", "old-ticket", 10
        first = saved.credential_revision
        cache = runtime.app.extensions["credential_cache"]
        cache.entries.update({("checkin", self.identity): {}, ("coupon", saved.phone): {}, ("coupon", "other"): {}})
        har = self.workspace.put("account", "b" * 32, "owner-a", {
            **self.source, "cookie": "new-session", "source": "snapshot", "mobile_context": {"version": 14},
            "sourceUpdatedAt": now_iso(), "appVerifiedAt": now_iso(),
        }, state="app_ready")
        response = self.client.post("/integration/sync", headers=self.headers, environ_overrides=self.peer)
        self.assertEqual(response.json, {"synced": 1})
        self.assertEqual(runtime.bridge.sources, {self.identity: har["id"]})
        self.assertEqual((saved.id, saved.cookie, saved.token, saved.status, saved.checked_at),
                         (self.identity, har["cookie"], "", "active", 0))
        self.assertEqual(saved.app_context["mobile_capture"], har["mobile_context"])
        self.assertEqual(cache.entries, {("coupon", "other"): {}})
        self.assertEqual(saved.credential_revision, first + 1)
        self.assertFalse(runtime.bridge.unified.mark(saved, "login_required", "late", expected_revision=first))
        self.attach()
        self.assertEqual(saved.credential_revision, first + 1)
        self.assertEqual(runtime.bridge.sources[self.identity], har["id"])
        # 无需打开页面，后台读凭据时也按真实号码切回最新的短信来源。
        self.workspace.put("account", self.identity, "owner-a", {
            **self.source, "cookie": "new-sms", "sourceUpdatedAt": now_iso(), "appVerifiedAt": now_iso(),
        }, state="ready", revision=self.source["revision"])
        current = runtime.bridge.credentials(self.identity)
        self.assertEqual(current["cookie"], "new-sms")
        self.assertNotIn("mobile_capture", current["app_context"])
        self.assertEqual(saved.credential_revision, first + 2)
        self.workspace.records["account", self.identity, "owner-a"]["state"] = "disabled"
        with self.assertRaisesRegex(Exception, "停用"):
            runtime.bridge.credentials(self.identity)
        self.assertEqual(saved.status, "login_required")

    def test_only_verified_app_rotation_updates_proof_and_stale_writer_cannot_undo_login(self):
        self.attach()
        bridge = self.host.runtime("owner-a").bridge
        saved = bridge.unified.get_id(self.identity)
        verified = time.time()
        with bridge.phone_lock(saved.phone):
            bridge.unified.rotate_credentials(saved.phone, expected_revision=saved.credential_revision,
                cookie="rotated", app_context={"refreshed_at": verified})
        source = self.workspace.get("account", self.identity, "owner-a")
        self.assertEqual(source["cookie"], "rotated")
        self.assertAlmostEqual(service.datetime.fromisoformat(source["appVerifiedAt"]).timestamp(), verified, places=5)
        self.workspace.put("account", self.identity, "owner-a",
                           dict(source, sourceUpdatedAt=now_iso(), appVerifiedAt=now_iso()),
                           state="ready", revision=source["revision"])
        saved.cookie = "late-write"
        bridge.unified.save()
        self.assertTrue(bridge.unified.warning)
        self.assertEqual(self.workspace.get("account", self.identity, "owner-a")["cookie"], "rotated")
        bridge.sync()
        self.assertEqual(saved.cookie, "rotated")

    def test_unverified_import_never_displaces_other_source_or_revives_old_errors(self):
        self.attach()
        bridge = self.host.runtime("owner-a").bridge
        saved = bridge.unified.get_id(self.identity)
        self.workspace.put("account", "c" * 32, "owner-a", {
            **self.source, "sourceUpdatedAt": now_iso(), "cookie": "unverified",
        }, state="app_ready")
        self.assertEqual(bridge.credentials(self.identity)["cookie"], self.source["cookie"])
        saved.token = "old-ticket"
        bridge.unified.mark(saved, "login_required", "old-login")
        self.workspace.put("account", self.identity, "owner-a", {
            **self.source, "sourceUpdatedAt": now_iso(), "appVerifiedAt": now_iso(),
        }, state="ready", revision=self.source["revision"])
        bridge.sync()
        self.assertEqual(saved.token, "")
        restored = service.ActivityService(self.config, self.workspace).runtime("owner-a")
        fresh = restored.bridge.unified.get_id(self.identity)
        self.assertEqual((fresh.status, fresh.token, fresh.credential_revision), ("active", "", saved.credential_revision))
        bridge.unified.mark(saved, "login_required", "needs-login")
        restarted = service.ActivityService(self.config, self.workspace).runtime("owner-a")
        reloaded = restarted.bridge.unified.get_id(self.identity)
        self.assertEqual(reloaded.status, "login_required")
        self.assertEqual(reloaded.credential_revision, saved.credential_revision)

    def test_admin_panel_pages_keep_auth_and_allow_only_same_origin_frames(self):
        self.attach()
        for path in ("/?panel=1", "/accounts?panel=1", "/checkin?panel=1", "/recharge/?panel=1"):
            with self.subTest(path=path):
                response = self.get(path)
                self.assertEqual(response.status_code, 200)
                self.assertIn("frame-ancestors 'self'", response.headers["Content-Security-Policy"])
                html = response.get_data(as_text=True)
                self.assertIn("/integration-panel.css?v=" + service.CLIENT_REVISION, html)
                self.assertLess(html.index("/integration-client.js"), html.index("/static/"))
        self.headers["X-Activities-Prefix"] = service.PREFIX + "/public/9da856cb57ff"
        for path in ("/?panel=1", "/accounts?panel=1"):
            self.assertEqual(self.get(path).status_code, 303)
        self.assertIn("frame-ancestors 'none'", self.get("/checkin").headers["Content-Security-Policy"])
        self.assertEqual(self.get("/integration-panel.css").mimetype, "text/css")

    def test_rewrite_keeps_external_urls_and_recharge_namespace(self):
        prefix = service.PREFIX + "/public/9da856cb57ff"
        source = "fetch('/api/checkin');const root='/';const a='/recharge/api/status';const ext='https://10086.cn/api/test';const img=\"/static/a.svg\""
        rewritten = service.rewrite_urls(source, prefix)
        self.assertIn("fetch('" + prefix + "/api/checkin')", rewritten)
        self.assertIn("'" + prefix + "/recharge/api/status'", rewritten)
        self.assertIn("https://10086.cn/api/test", rewritten)
        self.assertIn("'" + prefix + "/'", rewritten)
        recharge = service.rewrite_urls("api('/api/accounts');fetch(base+'/static/tasks.html')", prefix, recharge_static=True)
        self.assertEqual(recharge, "api('/api/accounts');fetch(base+'/static/tasks.html')")

    def test_public_navigation_and_primary_controls_remain_in_workspace(self):
        self.headers["X-Activities-Prefix"] = service.PREFIX + "/public/9da856cb57ff"
        for source, target in (("/", "activities"), ("/accounts", "accounts"),
                               ("/lingxi", "lingxi"), ("/lingxi/tasks", "commands")):
            with self.subTest(source=source):
                response = self.get(source)
                self.assertEqual(response.status_code, 303)
                self.assertEqual(response.headers["Location"],
                                 "/v2/workspace/" + target + "?publicLinkId=9da856cb57ff")
        for path in ("/api/login", "/api/logins/relogin", "/api/lingxi/tasks",
                     "/api/features/lingxi", "/api/network/settings", "/api/access/status",
                     "/api/updates/install", "/api/platforms/delete"):
            with self.subTest(path=path):
                response = self.client.post(path, json={}, headers=self.headers, environ_overrides=self.peer)
                self.assertEqual(response.status_code, 403)
        response = self.get("/integration-client.js")
        self.assertIn("/public/9da856cb57ff", response.get_data(as_text=True))

    def test_encrypted_storage_survives_restart(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        self.assertNotIn(b"fixture-only", runtime.storage.path.read_bytes())
        restarted = service.ActivityService(self.config, self.workspace)
        status = restarted.runtime("owner-a").status()
        self.assertEqual(status["accounts"][0]["id"], self.identity)
        self.assertFalse(status["background"])

    def test_captured_device_envelope_is_not_replaced(self):
        capture = {"version": 14, "user_agent": "captured-ios-agent", "envelope": {"cid": "captured-cid", "ctid": "captured-ctid", "st": "2", "packageName": "captured-package", "xk": "captured-xk", "reqBody": {}}, "init_envelope": {"reqBody": {"deviceId": "captured-id"}}}
        flow = CapturedAppSession.from_credentials({"cookie": "JSESSIONID=fixture", "phone": "19900004812", "app_context": {"mobile_capture": capture}})
        envelope = flow.envelope({"cellNum": "fixture"})
        self.assertEqual(envelope["cid"], "captured-cid")
        self.assertEqual(envelope["st"], "2")
        self.assertEqual(flow.initialization_body()["deviceId"], "captured-id")
        self.assertEqual(flow.export_context()["mobile_capture"], capture)

    def test_query_transport_keeps_captured_user_agent(self):
        transport = Mock()
        flow = CapturedAppSession.from_credentials({"cookie": "JSESSIONID=fixture", "phone": "19900004812",
            "app_context": {"mobile_capture": {"version": 14, "user_agent": "captured-ios-agent", "envelope": {}}}})
        flow.transport = transport
        with patch.object(service.mobile_session.OriginalSession, "call", autospec=True) as upstream:
            upstream.side_effect = lambda session, path, body: session.transport.post("https://client.app.coc.10086.cn/test", headers={"User-Agent": "android-default"})
            flow.call("/test", {})
        self.assertEqual(transport.post.call_args.kwargs["headers"]["User-Agent"], "captured-ios-agent")
        self.assertIs(flow.transport, transport)

    def test_deleted_activity_login_does_not_break_sync(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        runtime.app.extensions["unified_logins"].forget("19900004812")
        runtime.bridge.sync()
        self.assertIsNone(runtime.bridge.credentials(self.identity))

    def test_official_maintenance_is_distinct_from_login_expiry(self):
        response = Mock(status_code=302, headers={"location": "/qwhdhub/notice/upgrade"})
        transport = Mock()
        transport.post.return_value = response
        with self.assertRaises(CheckinError) as caught:
            CheckinClient(lambda: {})._post(transport, "user/info")
        self.assertEqual(caught.exception.code, "UPSTREAM_MAINTENANCE")
        self.assertEqual(caught.exception.status, 503)
        with self.assertRaises(ActivityError) as caught:
            ActivityClient._follow(transport, "https://wx.10086.cn/qwhdhub/notice/upgrade")
        self.assertEqual(caught.exception.code, "UPSTREAM_MAINTENANCE")

    def test_repeated_attach_preserves_identity_and_revision(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        saved = runtime.app.extensions["unified_logins"].get_id(self.identity)
        saved.credential_revision = 5
        created = saved.created_at
        self.attach()
        self.assertIs(runtime.app.extensions["unified_logins"].get_id(self.identity), saved)
        self.assertEqual(saved.credential_revision, 5)
        self.assertEqual(saved.created_at, created)

    def test_campaign_sms_uses_injected_encryption_and_keeps_primary_cache(self):
        self.attach()
        runtime = self.host.runtime("owner-a")
        scheduler = runtime.app.extensions["star_day_scheduler"]
        transport = Mock(headers={}, cookies=requests.Cookies())

        def post(url, **_kwargs):
            if url.endswith("/login.action"):
                transport.cookies.set("access_token", "synthetic-campaign-token", domain="qqt.cmicrwx.cn")
            return Mock(status_code=200, json=lambda: {"status": "1"})

        transport.post.side_effect = post
        scheduler.sms.session_factory = lambda: transport
        original = primary_material(self.workspace.get("account", self.identity, "owner-a"))
        for path, payload in (("/api/star-day/login/sms", {"login_id": self.identity}),
                              ("/api/star-day/login/submit", {"login_id": self.identity, "code": "012345"})):
            response = self.client.post(path, json=payload, headers=self.headers, environ_overrides=self.peer)
            self.assertEqual(response.status_code, 200, response.json)
            self.assertNotIn("synthetic-campaign-token", response.get_data(as_text=True))
        self.assertEqual(primary_material(self.workspace.get("account", self.identity, "owner-a")), original)
        self.assertNotIn(b"synthetic-campaign-token", runtime.storage.path.read_bytes())


if __name__ == "__main__":
    unittest.main()
