"""Check the two Wednesday gates against local owner-scoped snapshots only."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import test_integration as fixtures
from app_login import AppCredentialError
from recharge.cmcc import ActivityError
from store import now_iso


class RechargeAuthorizationTests(unittest.TestCase):
    setUp = fixtures.IntegrationTests.setUp
    verified_account = fixtures.IntegrationTests.verified_account
    get = fixtures.IntegrationTests.get

    def bind(self, *ids):
        self.runtime = self.host.runtime("owner-a")
        self.runtime.bridge.attach(list(ids))
        self.gate = self.runtime.weekly_recharge.scheduler.verified_recharge_ids

    def test_batch_is_read_only_and_checks_the_selected_login_not_the_mask(self):
        other, unselected = "b" * 32, "c" * 32
        self.verified_account()
        self.verified_account(other, phone="19911114812")
        self.verified_account(unselected, phone="19922224812")
        self.bind(self.identity, other, unselected)
        self.workspace.records["account", other, "owner-a"]["state"] = "disabled"
        with patch.object(self.workspace, "list", wraps=self.workspace.list) as reads, \
                patch.object(self.workspace, "put", side_effect=AssertionError("unexpected write")), \
                patch.object(self.runtime.bridge, "sync_one", side_effect=AssertionError("unexpected rebind")):
            self.assertEqual(self.gate([self.identity, other, "missing", self.identity]), {self.identity})
            self.assertEqual([call.args for call in reads.call_args_list],
                             [("credential_health", "owner-a"), ("account", "owner-a")])
        self.assertNotIn(other, self.runtime.bridge.revoked)
        self.assertEqual(self.host.runtime("owner-b").weekly_recharge.scheduler.verified_recharge_ids([self.identity]), set())

    def test_legacy_sms_requires_app_verification_and_accepts_real_refresh_flow(self):
        self.bind(self.identity)
        self.assertEqual(self.gate([self.identity]), set())
        session = SimpleNamespace(cookie="rotated", user_info={}, refresh=Mock(), export_context=lambda: {"device_id": "new"})
        with patch("engine.AppLoginSession.from_credentials", return_value=session):
            self.runtime.weekly_recharge.prepare(SimpleNamespace(pool_login_id=self.identity))
        session.refresh.assert_called_once_with()
        current = self.workspace.records["account", self.identity, "owner-a"]
        self.assertNotIn("sourceUpdatedAt", current)
        self.assertEqual(self.gate([self.identity]), {self.identity})
        current["cookie"] = "changed"
        self.assertEqual(self.gate([self.identity]), set())

    def test_changed_generation_pending_expiry_or_unconfirmed_health_cannot_use_warmup(self):
        checked = datetime.now(timezone.utc) - timedelta(minutes=5)
        self.verified_account(sourceUpdatedAt=(checked - timedelta(minutes=1)).isoformat(), appVerifiedAt=checked.isoformat())
        self.bind(self.identity)
        source = self.workspace.records["account", self.identity, "owner-a"]
        self.assertEqual(self.gate([self.identity]), {self.identity})
        for change in ({"sourceUpdatedAt": checked.isoformat()}, {"profile": {"new": True}},
                       {"app_context": {}}, {"mobile_context": {"new": True}}, {"state": "login_required"},
                       {"appVerifiedAt": (checked - timedelta(days=2)).isoformat()}):
            with self.subTest(fields=list(change)), patch.dict(source, change):
                self.assertEqual(self.gate([self.identity]), set())
        for state in ("login_required", "unconfirmed"):
            row = {"state": state, "accountId": self.identity, "startedAt": now_iso(), "finishedAt": now_iso()}
            with self.subTest(state=state), patch.dict(self.workspace.records,
                    {("credential_health", "probe", "owner-a"): {"results": [row]}}):
                self.assertEqual(self.gate([self.identity]), set())
                row.update(startedAt=(checked - timedelta(hours=1)).isoformat())
                self.assertEqual(self.gate([self.identity]), {self.identity})
                row.update(startedAt=None, finishedAt=None)
                self.assertEqual(self.gate([self.identity]), set())
        self.verified_account("b" * 32, sourceUpdatedAt=now_iso(), appVerifiedAt=now_iso())
        self.assertEqual(self.gate([self.identity]), set())
        self.assertEqual(self.runtime.bridge.sources[self.identity], self.identity)

    def test_error_revocation_or_missing_binding_never_falls_back_to_everyone(self):
        self.verified_account()
        self.bind(self.identity)
        bridge = self.runtime.bridge
        with patch.object(self.workspace, "list", side_effect=RuntimeError("test-only")), self.assertLogs(level="WARNING") as logs:
            self.assertEqual(self.gate([self.identity]), set())
        self.assertNotIn("test-only", str(logs.output))
        saved = bridge.unified.get_id(self.identity)
        with patch.object(saved, "status", "login_required"):
            self.assertEqual(self.gate([self.identity]), set())
        with patch.dict(bridge.sources, {}, clear=True):
            self.assertEqual(self.gate([self.identity]), set())
        bridge.revoked.add(self.identity)
        self.assertEqual(self.gate([self.identity]), set())

    def test_refused_app_remains_visible_but_cannot_use_cached_recharge_session(self):
        self.verified_account()
        self.bind(self.identity)
        bridge = self.runtime.bridge
        saved = bridge.unified.get_id(self.identity)
        original_revision = saved.credential_revision
        saved.token = "stale-ticket"
        cache = bridge.credential_cache
        cache.entries.update({("checkin", saved.id): {}, ("coupon", saved.phone): {}, ("coupon", "other"): {}})
        scheduler = self.runtime.weekly_recharge.scheduler
        scheduler.sync_automatic()
        slot = scheduler.manager.get()
        slot.cached.update(authenticated=True, session_status="active")
        slot.client.app_credential_revision = original_revision
        scheduler.daily.data["records"][saved.id] = {"state": "done"}
        source = self.workspace.records["account", self.identity, "owner-a"]
        source["appRejectedAt"] = now_iso()
        self.assertFalse(self.gate([self.identity]))
        self.assertEqual(bridge.sync(), 0)
        row, = bridge.registered()
        self.assertEqual((row["id"], row["status"], row["logged_in"]), (saved.id, "login_required", False))
        self.assertNotIn(saved.id, bridge.revoked)
        self.assertEqual(saved.token, "")
        self.assertEqual(cache.entries, {("coupon", "other"): {}})
        self.assertFalse(bridge.unified.mark(saved, "active", expected_revision=original_revision))
        with self.assertRaises(AppCredentialError):
            bridge.unified.credentials(saved.id)
        self.assertEqual(self.get("/integration/recharge-directory").json["rows"][0]["session"], "login_required")
        self.assertFalse(self.get("/integration/recharge-directory").json["rows"][0]["authenticated"])
        dashboard = self.get("/recharge/api/accounts").json
        self.assertFalse(dashboard["accounts"][0]["authenticated"])
        self.assertFalse(dashboard["logins"][0]["logged_in"])
        self.assertEqual(dashboard["checkin"]["records"][saved.id]["state"], "done")
        with patch.object(slot.client, "prizes") as prizes:
            self.assertEqual(self.get("/recharge/api/prizes?account_id=" + slot.id).status_code, 401)
            prizes.assert_not_called()
        with patch.object(self.workspace, "list", side_effect=AssertionError("轮询不能重读工作台")):
            self.assertFalse(scheduler.shared_accounts()[0]["logged_in"])
            self.assertFalse(bridge.unified.public()[0]["logged_in"])
        self.assertEqual(saved.credential_revision, original_revision + 1)
        source["appVerifiedAt"] = now_iso()
        self.assertEqual(bridge.sync(), 1)
        self.assertEqual((saved.status, saved.credential_revision), ("active", original_revision + 2))
        self.assertEqual(self.gate([saved.id]), {saved.id})
        row, = self.get("/integration/recharge-directory").json["rows"]
        self.assertEqual((row["session"], row["authenticated"]), ("pending", False))
        slot.client.app_credential_revision = saved.credential_revision
        row, = self.get("/integration/recharge-directory").json["rows"]
        self.assertEqual((row["session"], row["authenticated"]), ("active", True))

    def test_health_failure_survives_attachment_and_rolloff_without_affecting_other_sources(self):
        self.verified_account()
        other = "b" * 32
        self.verified_account(other, phone="19911114812")
        health = ("credential_health", "probe", "owner-a")
        rejected = now_iso()
        self.workspace.records[health] = {"results": [
            {"state": "login_required", "accountId": self.identity, "startedAt": rejected},
            {"state": "unconfirmed", "accountId": other, "startedAt": rejected},
        ]}
        self.bind(self.identity, other)
        bridge = self.runtime.bridge
        self.assertEqual({a["id"]: a["logged_in"] for a in bridge.directory()}, {self.identity: False, other: True})
        self.assertFalse(self.gate([self.identity, other]))
        with self.assertRaises(AppCredentialError):
            bridge.credentials(self.identity)
        self.assertEqual(bridge.credentials(other)["phone"], "19911114812")
        del self.workspace.records[health]
        restarted = fixtures.service.ActivityService(self.config, self.workspace).runtime("owner-a").bridge
        with self.assertRaises(AppCredentialError):
            restarted.credentials(self.identity)
        self.workspace.records[health] = {"results": [
            {"state": "valid", "accountId": self.identity, "startedAt": now_iso()},
        ]}
        restarted.sync()
        self.assertEqual(restarted.verified_recharge_ids([self.identity, other]), {self.identity, other})
        self.assertTrue(all(a["logged_in"] for a in restarted.registered()))

    def test_manual_binding_preserves_scope_and_uses_new_login_inside_account_lock(self):
        self.verified_account()
        bridge = self.host.runtime("owner-a").bridge
        bridge.select([self.identity])
        bridge.held.selected = ()
        source = self.workspace.records["account", self.identity, "owner-a"]
        with bridge.phone_lock(source["phone"]):
            source["appRejectedAt"] = now_iso()
            with self.assertRaises(AppCredentialError):
                bridge.credentials(self.identity)
        row, = self.get("/integration/status").json["accounts"]
        self.assertEqual((row["id"], row["manualOnly"], row["logged_in"]), (self.identity, True, False))
        self.assertFalse(bridge.unified.public())
        source.update(sourceUpdatedAt=now_iso(), appVerifiedAt=now_iso())
        with bridge.phone_lock(source["phone"]):
            self.assertEqual(bridge.credentials(self.identity)["phone"], source["phone"])
        self.assertTrue(bridge.directory()[0]["logged_in"])
        self.assertFalse(bridge.unified.public())

    def test_lingxi_only_failure_does_not_revoke_app_login(self):
        self.verified_account()
        self.bind(self.identity)
        self.workspace.records["account", self.identity, "owner-a"]["state"] = "login_required"
        bridge = self.runtime.bridge
        self.assertEqual(bridge.sync(), 1)
        self.assertTrue(bridge.registered()[0]["logged_in"])
        self.assertEqual(bridge.credentials(self.identity)["cookie"], self.source["cookie"])
        self.assertFalse(self.gate([self.identity]))

    def test_preparation_reports_original_error_and_updates_host_before_next_request(self):
        self.verified_account()
        self.bind(self.identity)
        weekly = self.runtime.weekly_recharge
        account = SimpleNamespace(pool_login_id=self.identity)
        error = AppCredentialError("fixture", code="420000", login_required=True)
        session = SimpleNamespace(refresh=Mock(side_effect=error))
        with patch("engine.AppLoginSession.from_credentials", return_value=session):
            with self.assertRaises(ActivityError) as caught:
                weekly.prepare(account)
            self.assertEqual((caught.exception.code, caught.exception.status), ("420000", 401))
            self.assertFalse(weekly.scheduler.shared_accounts()[0]["logged_in"])
            with self.assertRaises(ActivityError):
                weekly.prepare(account)
        session.refresh.assert_called_once_with()
