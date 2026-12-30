"""Exercise embedded App renewal against a simulated, owner-scoped workspace."""
import time
import unittest
from unittest.mock import patch

import test_integration as fixtures
from app_login import AppCredentialError, AppLoginError
from mobile_session import CapturedAppSession
from store import WorkspaceError, now_iso, stamp


class CapturedSessionTests(unittest.TestCase):
    def setUp(self):
        self.flow = CapturedAppSession.from_credentials({
            "cookie": "JSESSIONID=fixture", "phone": "19900004812",
            "app_context": {"mobile_capture": {"version": 14, "user_agent": "fixture", "envelope": {}}},
        })

    def test_rejection_and_unknown_gateway_result_have_different_verdicts(self):
        for code, required in (("420000", True), ("214102", True), ("temporary", False), ("?", False)):
            with self.subTest(code=code), patch.object(self.flow, "call", return_value=(None, {"retCode": code}, None)), \
                    self.assertRaises(AppCredentialError) as caught:
                self.flow.refresh()
            self.assertEqual(caught.exception.login_required, required)

    def test_expired_cookie_with_successful_official_recovery_is_not_a_rejection(self):
        restored = {"cookie": "renewed", "profile": {}, "mobile_context": {"envelope": {"xk": "new"}}}
        with patch.object(self.flow, "call", return_value=(None, {"retCode": "410000"}, None)), \
                patch("mobile_session.restore_mobile_session", return_value=restored):
            self.assertEqual(self.flow.refresh(), "renewed")


class AppRejectionTests(unittest.TestCase):
    verified_account = fixtures.IntegrationTests.verified_account

    def setUp(self):
        fixtures.IntegrationTests.setUp(self)
        self.verified_account(sourceUpdatedAt=now_iso())
        self.runtime = self.host.runtime("owner-a")
        self.bridge = self.runtime.bridge
        self.bridge.attach([self.identity])
        self.saved = self.bridge.unified.get_id(self.identity)

    def current(self):
        return self.workspace.get("account", self.identity, "owner-a")

    def maintain(self, failure):
        with patch.object(CapturedAppSession, "from_credentials") as factory:
            factory.return_value.refresh.side_effect = failure
            self.assertFalse(self.runtime.app.extensions["session_maintenance"].check(self.saved))
            factory.return_value.refresh.assert_called_once_with()

    def test_app_rejection_records_evidence_only_and_excludes_preheated_credentials(self):
        original = self.current()
        self.maintain(AppCredentialError("rejected", code="420000", login_required=True))
        current = self.current()
        self.assertGreater(stamp(current.pop("appRejectedAt")), stamp(original["appVerifiedAt"]))
        self.assertEqual(current, dict(original, revision=original["revision"] + 1))
        self.assertEqual(self.bridge.verified_recharge_ids([self.identity]), set())

    def test_network_or_unknown_response_and_forced_refresh_without_token_are_not_rejections(self):
        original = self.current()
        for failure in (AppLoginError("timeout"), AppCredentialError("temporary", code="unknown"),
                        AppCredentialError("missing refresh token", code="000000", login_required=True)):
            with self.subTest(error=str(failure)):
                self.maintain(failure)
                self.assertEqual(self.current(), original)

    def test_business_ticket_error_alone_is_never_written_back(self):
        original = self.current()
        with self.bridge.phone_lock(self.saved.phone):
            self.bridge.unified.mark(self.saved, "login_required", "activity ticket expired",
                                     expected_revision=self.saved.credential_revision)
        self.assertEqual(self.current(), original)

    def test_late_rejection_cannot_overwrite_new_login_or_verification(self):
        for key in ("appVerifiedAt", "sourceUpdatedAt", "cookie", "phone", "state"):
            with self.subTest(field=key):
                def late_rejection():
                    current = self.workspace.records["account", self.identity, "owner-a"]
                    current[key] = {"cookie": "new", "state": "disabled", "phone": "19911114812"}.get(key, now_iso())
                    raise AppCredentialError("late", code="420000", login_required=True)

                with patch.dict(self.workspace.records["account", self.identity, "owner-a"]):
                    self.maintain(late_rejection)
                    self.assertNotIn("appRejectedAt", self.current())
                    self.assertEqual(self.saved.status, "active")

    def test_detached_or_superseded_login_cannot_record_a_rejection(self):
        self.bridge.unified.record_app_rejection(self.saved, self.saved.credential_revision, time.time())
        with self.bridge.phone_lock(self.saved.phone):
            self.bridge.unified.record_app_rejection(self.saved, self.saved.credential_revision - 1, time.time())
        self.assertNotIn("appRejectedAt", self.current())

    def test_revision_conflict_keeps_new_account_and_does_not_log_details(self):
        with patch.object(self.workspace, "put", side_effect=WorkspaceError("private", "REVISION_CONFLICT", 409)), \
                self.assertLogs(level="WARNING") as logs:
            self.maintain(AppCredentialError("expired", code="420000", login_required=True))
        self.assertNotIn("private", str(logs.output))
        self.assertNotIn("appRejectedAt", self.current())
        self.assertEqual(self.saved.status, "active")

    def test_verified_renewal_clears_older_rejection_only(self):
        with self.bridge.phone_lock(self.saved.phone):
            self.workspace.records["account", self.identity, "owner-a"]["appRejectedAt"] = now_iso()
            self.saved.app_context["refreshed_at"] = time.time()
            self.saved.cookie = "rotated"
            self.bridge.unified.save()
        current = self.current()
        self.assertEqual(current["cookie"], "rotated")
        self.assertNotIn("appRejectedAt", current)
        self.assertAlmostEqual(stamp(current["appVerifiedAt"]), self.saved.app_context["refreshed_at"], places=5)
