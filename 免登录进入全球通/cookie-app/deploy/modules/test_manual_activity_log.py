from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from werkzeug.test import Client

from server import create_app, gateway
from manual_activity_log import outcome


class ManualLogTests(TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = create_app(data_dir=folder.name, recharge_data_dir=folder.name + "/recharge")
        self.pool = self.app.extensions["account_pool"]
        with patch.object(self.pool, "_on_credential_rotated", []):
            self.aid = self.pool.upsert_account(phone="19900001234", cookie="JSESSIONID=fixture-private").id
        self.client = Client(gateway(self.app, "fixture"))
        self.peer = dict(headers={"X-Module-Key": "fixture", "X-Directory-Scope": "a" * 32},
                         environ_overrides={"REMOTE_ADDR": "127.0.0.1"})

    def rows(self, slug, mode="logs"):
        response = self.client.get("/internal/activity-ledger", query_string={"mode": mode, "slug": slug}, **self.peer)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["unavailable"], [])
        for private in (self.aid, "19900001234", "fixture-private", "secret-sku", "secret-code"):
            self.assertNotIn(private, response.text)
        return response.json["records"]

    def test_queries_are_bounded_read_only_and_distinct_from_ledger(self):
        bills = self.app.extensions["bill_queries"]
        with patch.object(bills, "query", return_value=dict(month="202612", extra="fixture-private")) as query, \
                patch("manual_activity_log.LIMIT", 2):
            for _ in range(3):
                result = self.client.get("/api/bills/query", query_string=dict(login_id=self.aid), **self.peer)
                self.assertEqual(result.json["extra"], "fixture-private")
            self.assertEqual(self.rows("information", "summary"), [])
            self.assertEqual(self.rows("member-benefits"), [])
            rows = self.rows("information")
            self.assertEqual(rows, self.rows("information"))
            self.assertEqual(query.call_count, 3)
        self.assertEqual(len({row["id"] for row in rows}), 2)
        for row in rows:
            self.assertEqual((row["phoneMasked"], row["taskKind"], row["state"]), ("199****1234", "账单查询", "done"))
            self.assertTrue(row["at"].endswith("+08:00"))
            self.assertGreaterEqual(row["durationMs"], 0)
        saved = str(self.app.extensions["storage"].load_activity_data("manual-log-information"))
        for private in ("19900001234", self.aid, "fixture-private"):
            self.assertNotIn(private, saved)

    def test_actual_claim_response_private_fields_and_code_allowlist(self):
        service = self.app.extensions["member_benefits"]
        payload = dict(login_id=self.aid, operation_id="fixture-private", sms_code="secret-code")
        replies = [dict(state="claimed", claimed=True), dict(state="submitted", claimed=False),
                   dict(code="MEMBER_CLAIM_PENDING"), dict(code="secret-code"), dict(ok=True)]
        with patch.object(service, "starbucks_claim", side_effect=replies) as claim:
            for _ in replies:
                self.client.post("/api/member-benefits/starbucks/claim", json=payload, **self.peer)
            rows = self.rows("member-benefits")
            self.assertEqual(claim.call_count, 5)
        self.assertEqual([r["state"] for r in reversed(rows)], ["done", "unknown", "unknown", "unknown", "unknown"])
        self.assertEqual([r["code"] for r in rows if "code" in r], ["MEMBER_CLAIM_PENDING"])
        saved = str(self.app.extensions["storage"].load_activity_data("manual-log-member-benefits"))
        for private in ("secret-code", "fixture-private", self.aid):
            self.assertNotIn(private, saved)

    def test_monthly_snapshots_do_not_fabricate_dates_or_confirm_pending(self):
        service = self.app.extensions["member_benefits"]
        service.campus_results = {self.aid + "|secret-sku": dict(period="2026-12", state="claimed")}
        service.suixin_results = {self.aid + "|secret-sku": dict(period="2026-12", offer_id="secret-sku")}
        service.discount_results = {self.aid + "|secret-sku": dict(period="2026-12", state="submitted")}
        service.claim_results = {"removed": dict(period="2026-12", state="claimed")}
        rows = self.rows("member-benefits")
        self.assertCountEqual([r["state"] for r in rows], ["done", "unknown", "unknown"])
        self.assertTrue(all(r["at"] == "" and "2026-12" in r["detail"] for r in rows))

    def test_authorization_and_transport_are_not_business_success(self):
        self.assertEqual(outcome("/api/services/cancel/confirm", 200, {"status": "accepted"}), "accepted")
        self.assertEqual(outcome("/api/member-benefits/starbucks/claim", 502, {"claimed": True}), "unknown")
        self.assertEqual(outcome("/api/usage/query", 200, {"code": "USAGE_LOGIN_REQUIRED"}), "auth")
        self.assertEqual(outcome("/api/bills/query", 200, {}), "unknown")

    def test_net_age_direct_confirmation_and_manual_verification(self):
        service = self.app.extensions["net_age"]
        payload = dict(id=self.aid, login_id="not-the-account", choice="secret-sku", group="member")
        replies = [dict(operation="fixture-private"), dict(confirmed=False, code="10"),
                   dict(operation="fixture-private", probe=True), dict(confirmed=True)]
        with patch.object(service, "begin", side_effect=replies), \
                patch.object(service, "verification", return_value=dict(confirmed=True, message="fixture-private")):
            for _ in replies:
                self.client.post("/api/net-age/claim", json=payload, **self.peer)
            self.client.post("/api/net-age/verification/submit",
                             json=dict(id=self.aid, operation="fixture-private", code="123456"), **self.peer)
        rows = self.rows("net-age")
        self.assertEqual([r["state"] for r in reversed(rows)], ["pending", "unknown", "skipped", "done", "done"])
        self.assertEqual(rows[0]["taskKind"], "网龄权益验证领取")
        self.assertTrue(all(row["phoneMasked"] == "199****1234" for row in rows))
        saved = str(self.app.extensions["storage"].load_activity_data("manual-log-net-age"))
        for private in ("fixture-private", "secret-sku", self.aid, "'code': '123456'"):
            self.assertNotIn(private, saved)

    def test_net_age_pending_snapshot_is_separate_from_confirmed_order(self):
        service = self.app.extensions["net_age"]
        service.submissions = {self.aid: {
            "flow": dict(submitted_at="2026-12-10T02:01:23+08:00", business_request="secret-sku"),
            "member": dict(accepted=True, trace_id="fixture-private"),
        }}
        rows = self.rows("net-age")
        self.assertEqual([r["state"] for r in rows], ["unknown", "pending"])
        self.assertEqual(rows[0]["at"], "2026-12-10T02:01:23+08:00")
        self.assertEqual(rows[1]["at"], "")

    def test_broken_log_store_cannot_change_a_response(self):
        service = self.app.extensions["member_benefits"]
        with patch.object(service, "query", return_value=dict(members=[])) as query, \
                patch.object(self.app.extensions["storage"], "save_activity_data", side_effect=RuntimeError("secret-code")), \
                self.assertLogs(self.app.logger, "WARNING") as logs:
            result = self.client.get("/api/member-benefits/status", query_string=dict(login_id=self.aid), **self.peer)
            self.assertEqual(result.json, {"members": []})
            query.assert_called_once_with(self.aid)
        self.assertNotIn("secret-code", str(logs.output))
