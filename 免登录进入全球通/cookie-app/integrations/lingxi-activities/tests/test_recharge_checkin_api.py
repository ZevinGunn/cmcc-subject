"""Exercise check-in through the mounted host without submitting or renewing a real login."""
import re
import unittest
from unittest.mock import Mock, patch

import test_integration as fixtures
from http_transport import RequestException
from recharge.cmcc import ActivityClient
from werkzeug.test import Client
from werkzeug.wrappers import Response


class RechargeCheckinApiTests(unittest.TestCase):
    verified_account = fixtures.IntegrationTests.verified_account
    get = fixtures.IntegrationTests.get

    def setUp(self):
        fixtures.IntegrationTests.setUp(self)
        self.verified_account()
        self.runtime = self.host.runtime("owner-a")
        self.runtime.bridge.attach([self.identity])
        page = self.get("/recharge/")
        self.assertIn('data-api-base="/api/workspace/activities-app/recharge"', page.text)
        self.headers.update({"Cookie": page.headers["Set-Cookie"].split(";", 1)[0],
                             "X-CSRF-Token": re.search(r'name="csrf-token" content="([^"]+)"', page.text)[1]})
        self.client = Client(self.host, Response, use_cookies=False)
        self.upstream = Mock(_credential_binding=None)
        self.upstream.get.return_value = Mock(status_code=200, url="https://wx.10086.cn/qwhdsso/login",
                                              text="var loginPath = '/appTokenLogin?sid=fixture';")
        self.upstream.post.return_value.status_code = 200

    def test_standalone_and_embedded_pages_load_the_same_message_script_once(self):
        self.assertNotIn('/static/panel_message.js', self.get('/recharge/').text)
        embedded = self.get('/integration-client.js').text
        recharge = self.runtime.app.extensions['recharge_app']
        with patch.dict(recharge.jinja_env.globals, panel_messages_embedded=False):
            local = self.runtime.app.test_client()
            markup = local.get('/recharge/').text
            self.assertEqual(markup.count('/static/panel_message.js'), 1)
            self.assertLess(markup.index('/static/panel_message.js'), markup.index('/static/workspace.js'))
            with local.get('/static/panel_message.js') as asset:
                self.assertEqual(asset.status_code, 200)
                self.assertIn('window.panelResponse', asset.text)
                self.assertIn(asset.text, embedded)

    def query(self, submit=False):
        with patch.object(ActivityClient, "call", return_value={"code": "GOTO_LOGIN"}) as call, \
                patch("recharge.cmcc.requests.Session", return_value=self.upstream), \
                patch.object(self.runtime.weekly_recharge.engine, "refresh_app") as refresh:
            response = self.client.post("/recharge/api/checkin/run", headers=self.headers, environ_overrides=self.peer,
                                        json={"login_id": self.identity, "submit": submit})
        call.assert_called_once_with("querySignActInfo")
        self.upstream.post.assert_called_once()
        refresh.assert_not_called()
        self.assertEqual(self.runtime.bridge.unified.get_id(self.identity).status, "active")
        self.assertTrue(response.is_json)
        self.assertNotIn("private", response.text)
        return response

    def test_business_rejection_is_json_conflict_without_replaying_or_expiring_the_app(self):
        self.upstream.post.return_value.json.return_value = {"code": "ERROR", "msg": "private"}
        response = self.query()
        self.assertEqual((response.status_code, response.json["code"]), (409, "APP_SSO_FAILED"))
        record = self.runtime.weekly_recharge.scheduler.daily.snapshots()["records"][self.identity]
        self.assertEqual(record["error_code"], "APP_SSO_FAILED")
        self.assertTrue(record["blocked"])
        self.assertFalse(record.get("pending"))

    def test_submit_keeps_the_existing_failed_before_submission_contract(self):
        self.upstream.post.return_value.json.return_value = {"code": "ERROR"}
        response = self.query(submit=True)
        self.assertEqual((response.status_code, response.json["code"]), (400, "APP_SSO_FAILED"))

    def test_upstream_http_error_is_still_a_gateway_error(self):
        self.upstream.post.return_value.status_code = 503
        response = self.query()
        self.assertEqual((response.status_code, response.json["code"]), (502, "APP_SSO_HTTP"))

    def test_transport_failure_is_still_a_network_error(self):
        self.upstream.post.side_effect = RequestException("private")
        response = self.query()
        self.assertEqual((response.status_code, response.json["code"]), (502, "UPSTREAM_NETWORK"))

    def test_missing_upstream_code_is_a_malformed_response_not_a_business_rejection(self):
        self.upstream.post.return_value.json.return_value = {"msg": "private"}
        response = self.query()
        self.assertEqual((response.status_code, response.json["code"]), (502, "APP_SSO_FORMAT"))
