import base64
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE / "server"), str(BASE / "vendor"), str(Path(__file__).parent)]
from app_login import aes_encrypt, aes_decrypt, REQUEST_KEY_14, RESPONSE_KEY_14, IV_14, AppLoginError, AppCredentialError
from engine import Engine, public_account
from http_transport import RequestException
from lingxi_client import LingxiError
from mobile_capture import APP_HOST, INIT_PATH, AUTO_LOGIN_PATH, ONE_KEY_AUTO_LOGIN_PATH, PROTOCOL, read_mobile_capture, restore_mobile_session, extract_mobile_captures
from test_workspace import MemoryStore
from main import create_app
from message_text import public_card, summarize_card, public_message

PHONE = "19900000000"
COOKIE = "JSESSIONID=fixture-session; UID=fixture-uid; Comment=fixture-time; Path=/; HttpOnly; ticketID=fixture-ticket"


def envelope(body, xk="null"):
    return {"cv": "12.0.5", "sv": "fixture-os", "sn": "fixture-device", "st": 2, "xk": xk,
            "cid": "fixture-client", "ctid": "fixture-client", "imei": "fixture-device", "packageName": "fixture.ios",
            "reqBody": body}


def fixture():
    init = envelope({"cellNum": PHONE, "cellNums": PHONE})
    login = envelope({"cellNum": "fixture-opaque-cache", "sysTime": "fixture-time", "sendSmsFlag": "0", "devToken": "fixture-device-token"}, "fixture-xk")
    return {"protocol": PROTOCOL, "version": 14, "init_version": 14, "envelope": login, "init_envelope": init,
            "user_agent": "fixture-ios-user-agent", "captureSha256": "fixture-digest"}


def wire_response(value, cookie=""):
    response = Mock(status_code=200)
    response.text = aes_encrypt(json.dumps(value), RESPONSE_KEY_14, IV_14)
    response.headers.get.side_effect = lambda name, default=None: "14" if name == "x-pen" else default
    response.headers.get_list.return_value = [cookie] if cookie else []
    return response


def har_entry(path, body, response_body, cookie=""):
    content = aes_encrypt(json.dumps(response_body), RESPONSE_KEY_14, IV_14)
    return {"request": {"url": APP_HOST + path, "method": "POST", "headers": [{"name": "x-qen", "value": "14"}, {"name": "User-Agent", "value": "fixture-ios-user-agent"}],
                        "postData": {"text": aes_encrypt(json.dumps(body), REQUEST_KEY_14, IV_14)}},
            "response": {"status": 200, "headers": [{"name": "x-pen", "value": "14"}] + ([{"name": "Set-Cookie", "value": cookie}] if cookie else []),
                         "content": {"text": base64.b64encode(content.encode()).decode(), "encoding": "base64"}}}


class MobileCaptureTests(unittest.TestCase):
    def capture(self, alter=None):
        context = fixture()
        entries = [har_entry(INIT_PATH, context["init_envelope"], {"retCode": "000000", "rspBody": {"ssv": "fixture-xk"}}),
                   har_entry(AUTO_LOGIN_PATH, context["envelope"], {"retCode": "000000", "rspBody": {"userName": PHONE, "validityTerm": "fixture-validity"}}, COOKIE)]
        if alter:
            alter(entries)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "capture.har"
        path.write_text(json.dumps({"log": {"entries": entries}}))
        return path

    def transport(self, login=None, cookie=COOKIE):
        transport = Mock()
        transport.post.side_effect = [wire_response({"retCode": "000000", "rspBody": {"ssv": "new-fixture-xk"}}),
                                      wire_response(login or {"retCode": "000000", "rspBody": {"userName": PHONE, "validityTerm": "new-fixture-validity", "extra": "private-unused"}}, cookie)]
        return transport

    def test_complete_identity_pair_survives_parallel_clock_order(self):
        def skew(entries):
            entries[0]['startedDateTime'] = '2026-12-21T15:28:13.810Z'
            entries[1]['startedDateTime'] = '2026-12-21T15:28:13.679Z'
        raw = self.capture(skew).read_bytes()
        self.assertEqual(extract_mobile_captures(raw)[0]['phone'], PHONE)
        self.assertNotIn('_capture', extract_mobile_captures(raw)[0])
        pair = extract_mobile_captures(raw, include_entries=True)[0]['_capture']['log']['entries']
        self.assertEqual(len(pair), 2)
        self.assertIn(INIT_PATH, pair[0]['request']['url'])
        self.assertIn(AUTO_LOGIN_PATH, pair[1]['request']['url'])
        split = json.dumps({'log': {'entries': pair}}, sort_keys=True, indent=4).encode()
        self.assertEqual(extract_mobile_captures(raw)[0]['mobile_context']['captureSha256'],
                         extract_mobile_captures(split)[0]['mobile_context']['captureSha256'])

    def test_capture_accepts_case_and_autologon_path_variants(self):
        for init_path, login_path in [
            ("/biz-orange/dn/init/startinit", "/biz-orange/ln/uamrandcodelogin/autologon"),
            ("/biz-orange/DN/init/startInit/", "/biz-orange/LN/uamonekeylogin/autoLogon"),
        ]:
            entries = [har_entry(init_path, fixture()["init_envelope"], {"retCode": "000000", "rspBody": {"ssv": "fixture-xk"}}),
                       har_entry(login_path, fixture()["envelope"], {"retCode": "000000", "rspBody": {"userName": PHONE, "validityTerm": "fixture-validity"}}, COOKIE)]
            directory = tempfile.TemporaryDirectory()
            self.addCleanup(directory.cleanup)
            path = Path(directory.name) / "capture.har"
            path.write_text(json.dumps({"log": {"entries": entries}}))
            value = read_mobile_capture(path)
            self.assertEqual(value["phone"], PHONE)
            self.assertIn(value["mobile_context"]["login_path"], (AUTO_LOGIN_PATH, ONE_KEY_AUTO_LOGIN_PATH))

    def test_capture_extracts_only_matched_success_and_preserves_full_sso_string(self):
        value = read_mobile_capture(self.capture())
        self.assertEqual((value["phone"], value["cookie"]), (PHONE, COOKIE))
        self.assertEqual(value["mobile_context"]["protocol"], PROTOCOL)
        self.assertEqual(len(value["mobile_context"]["captureSha256"]), 64)
        self.assertNotIn("userName", value["profile"])
        self.assertNotIn("capture.har", json.dumps(value))

    def test_arbitrary_origin_mixed_identity_and_oversized_capture_are_rejected(self):
        for alter in [lambda entries: entries[1]["request"].update(url="https://example.invalid" + AUTO_LOGIN_PATH),
                      lambda entries: entries[1]["request"]["postData"].update(text=aes_encrypt(json.dumps({**fixture()["envelope"], "cid": "different-device"}), REQUEST_KEY_14, IV_14)),
                      lambda entries: entries[0]["request"].update(url="https://example.invalid" + INIT_PATH)]:
            with self.assertRaises(AppLoginError):
                read_mobile_capture(self.capture(alter))
        with patch("mobile_capture.MAX_CAPTURE_BYTES", 10), self.assertRaises(AppLoginError):
            read_mobile_capture(self.capture())

    def test_capture_accepts_query_parameters_and_trailing_slashes(self):
        def alter(entries):
            entries[0]["request"]["url"] = APP_HOST + INIT_PATH + "/?client=ios&timestamp=fixture"
            entries[1]["request"]["url"] = APP_HOST + AUTO_LOGIN_PATH + "?channel=app"
        value = read_mobile_capture(self.capture(alter))
        self.assertEqual(value["phone"], PHONE)

    def test_initialization_body_package_matches_without_rewriting_capture(self):
        context = fixture()
        initial = context["init_envelope"]
        initial["reqBody"]["pkgName"] = initial.pop("packageName")
        def alter(entries):
            entries[0] = har_entry(INIT_PATH, initial, {"retCode": "000000", "rspBody": {"ssv": "fixture-xk"}})
        value = read_mobile_capture(self.capture(alter))
        self.assertEqual(value["mobile_context"]["init_envelope"], initial)
        self.assertNotIn("packageName", value["mobile_context"]["init_envelope"])

        for overrides in ({"pkgName": "different-package"}, {"cid": "different-device"}, {"packageName": "conflicting-outer"}, {"packageName": ""}):
            invalid = copy.deepcopy(initial)
            invalid["reqBody"]["pkgName"] = overrides.get("pkgName", initial["reqBody"]["pkgName"])
            invalid.update({key: value for key, value in overrides.items() if key != "pkgName"})
            def mismatch(entries):
                entries[0] = har_entry(INIT_PATH, invalid, {"retCode": "000000", "rspBody": {"ssv": "fixture-xk"}})
            with self.subTest(overrides=overrides), self.assertRaises(AppLoginError):
                read_mobile_capture(self.capture(mismatch))

    def test_one_key_capture_restores_at_original_allowlisted_path(self):
        value = read_mobile_capture(self.capture(lambda entries: entries[1]["request"].update(url=APP_HOST + ONE_KEY_AUTO_LOGIN_PATH)))
        self.assertEqual(value["mobile_context"]["login_path"], ONE_KEY_AUTO_LOGIN_PATH)
        transport = self.transport()
        result = restore_mobile_session(value["mobile_context"], PHONE, transport)
        self.assertEqual(transport.post.call_args_list[1].args[0], APP_HOST + ONE_KEY_AUTO_LOGIN_PATH)
        self.assertEqual(result["mobile_context"]["login_path"], ONE_KEY_AUTO_LOGIN_PATH)
        sent = json.loads(aes_decrypt(transport.post.call_args_list[1].kwargs["data"], REQUEST_KEY_14, IV_14))
        self.assertEqual(sent["reqBody"], value["mobile_context"]["envelope"]["reqBody"])

    def test_invalid_restore_path_is_rejected_before_any_network_request(self):
        for path in ("https://example.invalid/login", "/biz-orange/LN/uamonekeylogin/sendSms", ONE_KEY_AUTO_LOGIN_PATH + "?extra=1", None, []):
            transport = Mock()
            context = {**fixture(), "login_path": path}
            with self.subTest(path=path), self.assertRaises(AppLoginError):
                restore_mobile_session(context, PHONE, transport)
            transport.post.assert_not_called()

    def test_missing_login_response_does_not_preview_as_success(self):
        for change in ({"status": 0}, {"content": {}}, {"headers": []}):
            with self.subTest(change=change), self.assertRaises(AppLoginError):
                read_mobile_capture(self.capture(lambda entries: entries[1]["response"].update(change)))

    def test_restore_refreshes_initialization_and_preserves_original_device_and_cache(self):
        context = fixture()
        original = copy.deepcopy(context)
        transport = self.transport()
        result = restore_mobile_session(context, PHONE, transport)
        self.assertEqual(context, original)
        self.assertEqual(result["cookie"], COOKIE)
        self.assertEqual(result["mobile_context"]["envelope"]["xk"], "new-fixture-xk")
        self.assertNotIn("extra", result["profile"])
        calls = transport.post.call_args_list
        self.assertEqual([c.args[0] for c in calls], [APP_HOST + INIT_PATH, APP_HOST + AUTO_LOGIN_PATH])
        sent = json.loads(aes_decrypt(calls[1].kwargs["data"], REQUEST_KEY_14, IV_14))
        self.assertEqual(sent["reqBody"], original["envelope"]["reqBody"])
        self.assertEqual(sent["cid"], original["envelope"]["cid"])
        self.assertNotIn("Cookie", calls[1].kwargs["headers"])
        self.assertEqual(calls[1].kwargs["headers"]["User-Agent"], original["user_agent"])
        self.assertFalse(calls[1].kwargs["allow_redirects"])

    def test_official_challenge_stops_and_never_calls_sms_or_retries(self):
        transport = self.transport({"retCode": "214100", "retDesc": "private-provider-description", "rspBody": {}})
        with self.assertRaises(AppCredentialError) as raised:
            restore_mobile_session(fixture(), PHONE, transport)
        self.assertTrue(raised.exception.login_required)
        self.assertNotIn("private-provider", str(raised.exception))
        self.assertEqual(transport.post.call_count, 2)
        invalid = fixture()
        invalid["envelope"]["reqBody"]["sendSmsFlag"] = "1"
        transport.reset_mock()
        with self.assertRaises(AppLoginError):
            restore_mobile_session(invalid, PHONE, transport)
        transport.post.assert_not_called()

    def test_uncertain_network_does_not_automatically_replay(self):
        transport = Mock()
        transport.post.side_effect = RequestException("private-network-detail")
        with self.assertRaises(AppLoginError) as raised:
            restore_mobile_session(fixture(), PHONE, transport)
        self.assertNotIn("private-network-detail", str(raised.exception))
        self.assertEqual(transport.post.call_count, 1)

    def test_account_mismatch_and_missing_cookie_are_not_accepted(self):
        for transport in [self.transport({"retCode": "000000", "rspBody": {"userName": "18800000000"}}), self.transport(cookie="")]:
            with self.assertRaises(AppLoginError):
                restore_mobile_session(fixture(), PHONE, transport)

    def test_har_command_verification_requires_current_app_and_lingxi_on_the_same_source(self):
        from campaign import Campaigns
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        account = engine.import_mobile_capture('owner', read_mobile_capture(self.capture()))
        aid = account['id']
        selected = [aid]
        plan = Campaigns(engine)
        # A prior successful command test can verify Lingxi without verifying the new App session.
        with patch('engine.exchange_cookie', return_value='old-ticket'), patch('engine.verify_token'):
            account = engine.refresh('owner', aid)['account']
        self.assertEqual(plan.valid_accounts('owner', selected, preheat=True), [])
        def check(revision):
            return client.post('/v1/accounts/' + aid + '/refresh', headers=headers,
                               json={'verifyMobileSession': True, 'revision': revision})

        rotated = {'cookie': 'rotated-cookie', 'mobile_context': fixture(), 'profile': {}}
        with patch('engine.restore_mobile_session', return_value=rotated) as restore, \
                patch('engine.exchange_cookie', return_value='new-ticket') as exchange, \
                patch('engine.verify_token', side_effect=[LingxiError('private-provider'), None]):
            response = check(account['revision'])
            restore.assert_called_once()
            exchange.assert_called_once_with('rotated-cookie')
            partial = response.json['data']
            self.assertFalse(partial['verification']['ok'])
            self.assertTrue(partial['verification']['appOk'])
            self.assertEqual(plan.valid_accounts('owner', selected, preheat=True), [])
            self.assertFalse(engine.account('owner', aid)['authCode'])
            self.assertEqual(check(account['revision']).status_code, 409)
            response = check(partial['account']['revision'])
            restore.assert_called_once()
        for secret in [PHONE, 'rotated-cookie', 'new-ticket', 'private-provider']:
            self.assertNotIn(secret, response.text + json.dumps(partial))
        self.assertTrue(response.json['data']['verification']['ok'])
        self.assertEqual(plan.valid_accounts('owner', selected), selected)
        self.assertEqual(plan.valid_accounts('owner', selected, preheat=True), selected)
        self.assertEqual(store.list('task', 'owner'), [])

    def test_rejected_app_does_not_grant_command_eligibility_or_exchange(self):
        from campaign import Campaigns
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        aid = engine.account_id('owner', PHONE + ':mobile-capture')
        payload = {'capture': json.loads(self.capture().read_text()), 'selectionId': aid, 'verifyMobileSession': True}
        with patch('engine.restore_mobile_session', side_effect=AppLoginError('private-error')), \
                patch('engine.exchange_cookie', return_value='fixture') as exchange, patch('engine.verify_token'):
            response = client.post('/v1/accounts/import-har', headers=headers, json=payload)
            exchange.assert_not_called()
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json['data']['verification']['appOk'])
        self.assertFalse(response.json['data']['verification']['ok'])
        self.assertNotIn('private-error', response.text)
        self.assertEqual(engine.account('owner', aid)['cookie'], COOKIE)
        self.assertEqual(Campaigns(engine).valid_accounts('owner', [aid]), [])

    def test_import_is_independent_idempotent_and_private(self):
        store = MemoryStore()
        engine = Engine(store, "fixture-service-key")
        credentials = read_mobile_capture(self.capture())
        account = engine.import_mobile_capture("owner", credentials)
        repeated = engine.import_mobile_capture("owner", credentials)
        self.assertEqual(account["id"], repeated["id"])
        self.assertNotEqual(account["id"], engine.account_id("owner", PHONE))
        self.assertNotEqual(account["id"], engine.account_id("other-owner", PHONE + ":mobile-capture"))
        self.assertIsNone(account.get("sourceId"))
        public = json.dumps(public_account(engine.account("owner", account["id"])))
        for secret in [PHONE, "fixture-opaque-cache", "fixture-device-token", "fixture-session", "mobile_context"]:
            self.assertNotIn(secret, public)

    def test_rotation_is_saved_before_failed_exchange_and_ordinary_snapshot_unchanged(self):
        store = MemoryStore()
        engine = Engine(store, "fixture-service-key")
        account = engine.import_mobile_capture("owner", read_mobile_capture(self.capture()))
        renewed = {"cookie": "JSESSIONID=rotated-fixture", "mobile_context": {**fixture(), "rotation": "fixture-new"}, "profile": {}}
        with patch("engine.exchange_cookie", side_effect=[LingxiError("expired", authentication=True), LingxiError("offline")]), patch("engine.restore_mobile_session", return_value=renewed) as restore:
            with self.assertRaises(LingxiError):
                engine.refresh("owner", account["id"])
        saved = engine.account("owner", account["id"])
        self.assertEqual((saved["cookie"], saved["mobile_context"]["rotation"]), (renewed["cookie"], "fixture-new"))
        restore.assert_called_once()
        ordinary = engine.link("owner", {"phone": PHONE, "cookie": "fixture-old-module", "sourceId": "fixture-source"})["account"]
        with patch("engine.exchange_cookie", side_effect=LingxiError("expired", authentication=True)), patch("engine.restore_mobile_session") as restore:
            with self.assertRaises(LingxiError):
                engine.refresh("owner", ordinary["id"])
            restore.assert_not_called()

    def test_transient_exchange_error_does_not_trigger_main_login(self):
        store = MemoryStore()
        engine = Engine(store, "fixture-service-key")
        account = engine.import_mobile_capture("owner", read_mobile_capture(self.capture()))
        with patch("engine.exchange_cookie", side_effect=LingxiError("offline")), patch("engine.restore_mobile_session") as restore:
            with self.assertRaises(LingxiError):
                engine.refresh("owner", account["id"])
            restore.assert_not_called()

    def test_preview_is_private_owner_bound_and_makes_no_network_requests(self):
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
        capture = json.loads(self.capture().read_text())
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        with patch('engine.exchange_cookie') as exchange, patch('engine.restore_mobile_session') as restore:
            response = client.post('/v1/accounts/import-har/preview', json={'capture': capture}, headers=headers)
            self.assertEqual(response.status_code, 200)
            item = response.json['data']['accounts'][0]
            self.assertEqual(item['phoneMasked'], '199****0000')
            self.assertEqual(item['id'], engine.account_id('owner', PHONE + ':mobile-capture'))
            for secret in [PHONE, 'fixture-session', 'fixture-opaque-cache', 'mobile_context']:
                self.assertNotIn(secret, response.get_data(as_text=True))
            exchange.assert_not_called()
            restore.assert_not_called()
        self.assertEqual(store.rows, {})
        response = client.post('/v1/accounts/import-har', json={'capture': capture, 'selectionId': engine.account_id('different-owner', PHONE + ':mobile-capture')}, headers=headers)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(store.rows, {})

    def test_web_import_saves_independent_credentials_and_reports_partial_verification(self):
        for accepted in (True, False):
            store = MemoryStore()
            engine = Engine(store, 'fixture-service-key')
            client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
            capture = json.loads(self.capture().read_text())
            selected = engine.account_id('owner', PHONE + ':mobile-capture')
            headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
            with patch('engine.exchange_cookie', return_value='fixture-auth', side_effect=None if accepted else LingxiError('private-provider-detail')), patch('engine.verify_token'):
                response = client.post('/v1/accounts/import-har', json={'capture': capture, 'selectionId': selected, 'renew': True, 'owner': 'attacker'}, headers=headers)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json['data']['verification']['ok'], accepted)
            self.assertEqual(response.json['data']['account']['credentialKind'], 'mobile_cache')
            saved = engine.account('owner', selected)
            self.assertEqual(saved['cookie'], COOKIE)
            for secret in [PHONE, 'fixture-session', 'fixture-auth', 'fixture-opaque-cache', 'private-provider-detail']:
                self.assertNotIn(secret, response.get_data(as_text=True))

    def test_network_verification_failure_keeps_successful_import_response(self):
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
        selected = engine.account_id('owner', PHONE + ':mobile-capture')
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        with patch('engine.exchange_cookie', side_effect=RequestException('private-url', code=28)), patch('engine.restore_mobile_session') as restore:
            response = client.post('/v1/accounts/import-har',
                json={'capture': json.loads(self.capture().read_text()), 'selectionId': selected}, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json['data']['verification']['ok'])
        self.assertEqual(engine.account('owner', selected)['cookie'], COOKIE)
        self.assertNotIn('private-url', response.text)
        restore.assert_not_called()

    def test_batch_import_can_save_and_share_without_external_verification(self):
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
        selected = engine.account_id('owner', PHONE + ':mobile-capture')
        body = {'capture': json.loads(self.capture().read_text()), 'selectionId': selected,
                'syncModules': True, 'deferVerification': True}
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        with patch('capture_sync.sync_module_capture', return_value={'ok': True}) as sync, patch.object(engine, 'refresh') as refresh:
            response = client.post('/v1/accounts/import-har', json=body, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json['data']['moduleSync']['ok'])
        self.assertEqual(response.json['data']['verification'], {'ok': False, 'pending': True})
        self.assertEqual(engine.account('owner', selected)['cookie'], COOKIE)
        self.assertEqual(len(sync.call_args.args[1]['log']['entries']), 2)
        refresh.assert_not_called()
        self.assertNotIn('_capture', engine.account('owner', selected))

    def test_shared_import_failure_preserves_saved_cache_and_does_not_store_raw_entries(self):
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        client = create_app({'serviceKey': 'fixture-service-key'}, store, engine).test_client()
        selected = engine.account_id('owner', PHONE + ':mobile-capture')
        body = {'capture': json.loads(self.capture().read_text()), 'selectionId': selected, 'syncModules': True}
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        with patch('capture_sync.sync_module_capture', return_value={'ok': False}), patch('engine.exchange_cookie', return_value='fixture-auth'), patch('engine.verify_token'):
            response = client.post('/v1/accounts/import-har', json=body, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json['data']['verification']['ok'])
        self.assertFalse(response.json['data']['moduleSync']['ok'])
        saved = engine.account('owner', selected)
        self.assertNotIn('_capture', saved)
        self.assertNotIn('entries', json.dumps(saved))
        self.assertNotIn(COOKIE, response.text)

    def test_duplicate_import_does_not_overwrite_rotated_credentials(self):
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        credentials = read_mobile_capture(self.capture())
        account = engine.import_mobile_capture('owner', credentials)
        saved = engine.account('owner', account['id'])
        saved['cookie'] = 'fixture-rotated-current'
        store.put('account', saved['id'], 'owner', saved, state='ready', revision=saved['revision'])
        engine.import_mobile_capture('owner', credentials)
        self.assertEqual(engine.account('owner', account['id'])['cookie'], 'fixture-rotated-current')

    def test_capture_grouped_by_endpoint_uses_request_time(self):
        capture = json.loads(self.capture().read_text())
        init, login = capture['log']['entries']
        init['startedDateTime'] = '2026-12-13T23:14:20+08:00'
        login['startedDateTime'] = '2026-12-13T15:14:21Z'
        capture['log']['entries'] = [login, init]
        self.assertEqual(extract_mobile_captures(json.dumps(capture).encode())[0]['phone'], PHONE)
        login['startedDateTime'] = '2026-12-13T15:14:19Z'
        with self.assertRaises(AppLoginError):
            extract_mobile_captures(json.dumps(capture).encode())

    def test_capture_can_preview_multiple_numbers_and_skip_malformed_initialization(self):
        first = json.loads(self.capture().read_text())['log']['entries']
        context = fixture()
        context['init_envelope']['reqBody']['cellNum'] = '18800000000'
        second = [har_entry(INIT_PATH, context['init_envelope'], {'retCode': '000000', 'rspBody': {'ssv': 'fixture-xk'}}),
                  {'request': {'url': APP_HOST + INIT_PATH, 'method': 'POST'}},
                  har_entry(AUTO_LOGIN_PATH, context['envelope'], {'retCode': '000000', 'rspBody': {'userName': '18800000000'}}, COOKIE)]
        values = extract_mobile_captures(json.dumps({'log': {'entries': first + second}}).encode())
        self.assertEqual([value['phone'] for value in values], ['18800000000', PHONE])

    def test_web_capture_size_limit_is_scoped_and_malformed_records_are_safe(self):
        store = MemoryStore()
        client = create_app({'serviceKey': 'fixture-service-key'}, store, Engine(store, 'fixture-service-key')).test_client()
        headers = {'X-Workspace-Service': 'fixture-service-key', 'X-Workspace-Owner': 'owner'}
        capture = json.loads(self.capture().read_text())
        capture['ignored'] = 'x' * 70000
        self.assertEqual(client.post('/v1/accounts/import-har/preview', json={'capture': capture}, headers=headers).status_code, 200)
        capture['ignored'] = 'x' * (600 * 1024)
        self.assertEqual(client.post('/v1/accounts/import-har/preview', json={'capture': capture}, headers=headers).status_code, 413)
        for invalid in [None, {}, {'log': {'entries': 'private-invalid'}}, {'log': {'entries': [None, 'private-invalid', {}]}}]:
            response = client.post('/v1/accounts/import-har/preview', json={'capture': invalid}, headers=headers)
            self.assertEqual(response.status_code, 422)
            self.assertNotIn('private-invalid', response.get_data(as_text=True))

    def test_readonly_card_schema_drops_action_urls_ciphertexts_and_unknown_fields(self):
        raw = {'cardNumber': '8080', 'data': {'x': ['上月', '本月'], 'y': ['12.00', '23.45']}, 'encryContent': 'fixture-secret', 'url': 'https://invalid/?token=fixture-secret'}
        card = summarize_card('Card', raw)
        self.assertEqual(card['items'][1], {'label': '本月', 'value': '23.45'})
        self.assertNotIn('fixture-secret', json.dumps(card))
        self.assertEqual(summarize_card('Bubble', {'txt': '账单查询', 'returnTxt': 'private-action', 'analyticsData': 'fixture-secret'}), {'kind': 'suggestion', 'title': '账单查询'})
        self.assertIsNone(public_card({'kind': 'comparison', 'items': {'private': 'fixture-secret'}}))
        self.assertIsNone(summarize_card('Card', {'cardNumber': 'unknown', 'encryContent': 'fixture-secret'}))
        history = public_message({'output': 'hello<card>fixture-secret</card>', 'cards': [{**card, 'url': 'fixture-secret'}]})
        self.assertNotIn('fixture-secret', json.dumps(history))

    def test_card_summaries_stream_and_history_remain_consistent_without_raw_payloads(self):
        store = MemoryStore()
        engine = Engine(store, 'fixture-service-key')
        account = engine.import_mobile_capture('owner', read_mobile_capture(self.capture()))
        cid = engine.create_conversation('owner', account['id'])['id']
        events = [{'type': 'card', 'kind': 'Bubble', 'content': {'txt': '查询账单', 'returnTxt': 'private-action', 'encryContent': 'private-cipher'}},
                  {'type': 'delta', 'text': '**测试回复**'}, {'type': 'done'}]
        with patch('engine.exchange_cookie', return_value='fixture-auth'), patch('engine.verify_token'), patch('engine.chat', return_value=iter(events)):
            output = list(engine.stream('owner', cid, '普通测试', 'a' * 32))
        card = next(event['card'] for event in output if event['type'] == 'card')
        history = engine.messages('owner', cid)[0]
        self.assertEqual(history['cards'], [card])
        self.assertEqual(history['cardCount'], 1)
        for private in ['private-action', 'private-cipher']:
            self.assertNotIn(private, json.dumps(output))
            self.assertNotIn(private, json.dumps(list(store.rows.values()), default=str))
