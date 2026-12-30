import base64
from contextlib import contextmanager
import copy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import secrets
import sys
import unittest
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch, Mock

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE / 'server'), str(BASE / 'vendor')]
from cryptography.exceptions import InvalidTag
from store import Store, WorkspaceError, now_iso
from engine import Engine, public_account
from main import HTTP_THREADS, create_app
from app_login import aes_encrypt, REQUEST_KEY_14, IV_14, AppLoginSession, AppLoginError
from lingxi_client import parse_sse, LingxiError
from message_text import CardTextFilter


class MemoryStore:
    def __init__(self):
        self.rows, self.locks = {}, set()

    def get(self, kind, identity, owner):
        value = self.rows.get((kind, identity, owner))
        if value is None:
            raise WorkspaceError('missing', 'NOT_FOUND', 404)
        return copy.deepcopy(value)

    def list(self, kind, owner, account_id=None, limit=200):
        return [copy.deepcopy(v) for (k, i, o), v in self.rows.items() if k == kind and o == owner and (account_id is None or v.get('_account') == account_id)][:limit]

    def get_many(self, kind, identities, owner):
        return [copy.deepcopy(v) for (k, i, o), v in self.rows.items() if k == kind and o == owner and i in identities]

    def awaiting_reports(self, kind, owner, prefix):
        return [r for r in self.list(kind, owner, limit=None)
                if ("notification", prefix + r["id"], owner) not in self.rows]

    def put_many(self, writes):
        snapshot = self.rows.copy()
        try:
            for write in writes:
                self.put(**write)
        except Exception:
            self.rows = snapshot
            raise

    def put(self, kind, identity, owner, value, *, account_id='', state='', due_at=None, revision=None):
        old = self.rows.get((kind, identity, owner))
        if (old is None and revision is not None) or (old is not None and old['revision'] != revision):
            raise WorkspaceError('conflict', 'REVISION_CONFLICT', 409)
        saved = {**copy.deepcopy(value), 'id': identity, 'revision': (revision or 0) + 1, 'state': state,
                 'dueAt': due_at.isoformat() if hasattr(due_at, 'isoformat') else due_at, 'updatedAt': now_iso(), '_account': account_id}
        self.rows[(kind, identity, owner)] = saved
        return copy.deepcopy(saved)

    @contextmanager
    def lock(self, scope, *, connection=None):
        if scope in self.locks:
            raise WorkspaceError('busy', 'BUSY', 409)
        self.locks.add(scope)
        try:
            yield
        finally:
            self.locks.remove(scope)


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.engine = Engine(self.store, 'fixture-service-key')
        self.owner, self.aid = 'admin-one', 'a' * 32
        self.store.put('account', self.aid, self.owner, {'phone': '19900000000', 'phoneMasked': '199****0000', 'source': 'sms', 'cookie': 'JSESSIONID=fixture', 'authCode': 'fixture-auth'}, state='ready')

    def conversation(self):
        return self.engine.create_conversation(self.owner, self.aid)

    def test_campaign_accounts_read_one_snapshot_without_cross_source_authorization(self):
        from mobile_capture import PROTOCOL
        from campaign import Campaigns
        store = MemoryStore()
        engine = Engine(store, "fixture-key")
        client = create_app({"serviceKey": "fixture-key"}, store, engine).test_client()
        headers = {"X-Workspace-Service": "fixture-key", "X-Workspace-Owner": "first"}
        url = "/v1/lingxi/campaign/accounts"
        self.assertEqual(client.get(url).status_code, 401)
        mobile = dict(source="snapshot", phone="19900000001", cookie="private-value",
                      mobile_context={"protocol": PROTOCOL}, verifiedAt=now_iso())
        saved = store.put("account", "har", "first", mobile, state="ready")
        store.put("account", "sms", "first", dict(phone=mobile["phone"], source="sms",
                  appVerifiedAt=now_iso()), state="app_ready")
        store.put("account", "disabled", "first", mobile, state="disabled")
        store.put("account", "other", "second", mobile, state="ready")

        def read():
            with patch.object(store, "list", wraps=store.list) as listing:
                response = client.get(url, headers=headers)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(sum(c.args[0] == "account" for c in listing.call_args_list), 1)
            self.assertNotIn(b"19900000001", response.data)
            self.assertNotIn(b"private-value", response.data)
            data = response.json["data"]
            self.assertTrue(data["checkedAt"])
            self.assertEqual(len(data["numbers"]), 1)
            sources = {s["id"]: s for s in data["numbers"][0]["sources"]}
            self.assertEqual(set(sources), {"har", "sms"})
            self.assertEqual([k for k, v in sources.items() if v["eligible"]],
                             Campaigns(engine).valid_accounts("first", list(sources)))
            return sources

        before = read()
        self.assertIn("App", before["har"]["reason"])
        self.assertTrue(before["har"]["canVerify"])
        self.assertFalse(before["sms"]["canVerify"])
        self.assertFalse(any(s["eligible"] for s in before.values()))
        current = store.put("account", "har", "first", dict(mobile, appVerifiedAt=now_iso()),
                            state="ready", revision=saved["revision"])
        after = read()
        self.assertTrue(after["har"]["eligible"])
        self.assertFalse(after["har"]["canVerify"])
        self.assertEqual(after["har"]["revision"], current["revision"])

    def test_shared_number_pool(self):
        from mobile_capture import PROTOCOL
        store = MemoryStore()
        engine = Engine(store, "fixture-key")
        client = create_app({"serviceKey": "fixture-key"}, store, engine).test_client()
        headers = {"X-Workspace-Service": "fixture-key", "X-Workspace-Owner": "first"}
        def add(key, phone, kind="sms", owner="first", state="ready"):
            record = {"phone": phone, "source": kind, "cookie": "private-value"}
            if kind == "har":
                record.update(source="snapshot", mobile_context={"protocol": PROTOCOL})
            store.put("account", key, owner, record, state=state)
        def read():
            response = client.get("/v1/number-pool", headers=headers)
            self.assertEqual(response.status_code, 200)
            self.assertNotIn(b"private-value", response.data)
            self.assertNotIn(b"19900000001", response.data)
            return response.json["data"]["numbers"]
        self.assertEqual(client.get("/v1/number-pool").status_code, 401)
        self.assertEqual(read(), [])
        add("sms1", "19900000001")
        stable = read()[0]["id"]
        add("har1", "19900000001", "har", state="login_required")
        add("sms2", "19911110001")
        add("other", "19900000001", owner="second")
        add("disabled", "19900000002", state="disabled")
        numbers = read()
        self.assertEqual(len(numbers), 2)
        self.assertEqual(numbers[0]["phoneMasked"], numbers[1]["phoneMasked"])
        self.assertEqual({s["kind"] for n in numbers if n["id"] == stable for s in n["sources"]}, {"sms", "mobile_cache"})
        del store.rows[("account", "sms1", "first")]
        self.assertEqual(next(n for n in read() if n["id"] == stable)["sources"][0]["state"], "login_required")
        del store.rows[("account", "har1", "first")]
        self.assertEqual(len(read()), 1)
        headers["X-Workspace-Owner"] = "second"
        self.assertNotEqual(read()[0]["id"], stable)
        for i in range(205):
            add(str(i), f"198{i:08}", owner="second")
        self.assertEqual(len(read()), 206)

    def test_protocol_matches_independent_vectors_and_sse_handles_utf8_crlf_eof(self):
        self.assertEqual(aes_encrypt('你好|login'), 'IHc0peiC5fw0/dox2VYw0g==')
        self.assertEqual(aes_encrypt('你好|login', REQUEST_KEY_14, IV_14), 'hegaOBvjTb9Ipg5zZ4scIg==')
        self.assertEqual(list(parse_sse([b': heartbeat', 'data: 你好\r', '', 'data: second'])), [('message', '你好'), ('message', 'second')])

    def test_encryption_randomized_tamper_detected_and_bound_to_owner(self):
        store = Store({'databaseUrl': 'unused', 'encryptionKey': base64.b64encode(secrets.token_bytes(32)).decode()})
        value = {'cookie': 'fixture-secret', 'refreshToken': 'fixture-refresh'}
        first, second = [store.encrypt('account', 'a', 'one', value) for _ in range(2)]
        self.assertNotEqual(first, second)
        self.assertNotIn('fixture-secret', first)
        raw = base64.b64decode(first)
        self.assertEqual(json.loads(store.cipher.decrypt(raw[:12], raw[12:], store.aad('account', 'a', 'one'))), value)
        for aad in [store.aad('account', 'a', 'two'), store.aad('account', 'b', 'one')]:
            with self.assertRaises(InvalidTag):
                store.cipher.decrypt(raw[:12], raw[12:], aad)
        with self.assertRaises(InvalidTag):
            store.cipher.decrypt(raw[:12], raw[12:-1] + bytes([raw[-1] ^ 1]), store.aad('account', 'a', 'one'))

    def test_owner_isolation_and_public_account_does_not_include_secrets(self):
        with self.assertRaises(WorkspaceError) as raised:
            self.engine.account('admin-two', self.aid)
        self.assertEqual(raised.exception.status, 404)
        exposed = json.dumps(public_account(self.engine.account(self.owner, self.aid)))
        self.assertNotIn('fixture', exposed)
        self.assertNotIn('19900000000', exposed)

    def test_task_and_account_locks_leave_a_connection_for_message_queries(self):
        store = Store({'databaseUrl': 'unused', 'encryptionKey': base64.b64encode(secrets.token_bytes(32)).decode()})
        store.connections = threading.BoundedSemaphore(2)
        with patch('store.psycopg.connect') as connect:
            connect.return_value.__enter__.return_value.execute.return_value.fetchone.return_value = {'locked': True}
            with self.assertRaisesRegex(RuntimeError, '发送失败'):
                with store.lock('task:fixture') as task_connection:
                    with store.lock('account:fixture', connection=task_connection):
                        self.assertTrue(store.connections.acquire(blocking=False), '两把锁只能占一条连接')
                        store.connections.release()
                        with store.connect() as query_connection:
                            query_connection.execute('SELECT 1')
                        raise RuntimeError('发送失败')
            self.assertEqual(connect.call_count, 2, '任务锁及消息查询各占一条连接')
            self.assertTrue(store.connections.acquire(blocking=False))
            self.assertTrue(store.connections.acquire(blocking=False), '异常退出后连接额度须全部归还')
            store.connections.release(); store.connections.release()

    def test_duplicate_message_never_replays_upstream_and_conflict_rejected(self):
        cid = self.conversation()['id']
        with patch('engine.verify_token'), patch('engine.chat', return_value=iter([{'type': 'delta', 'text': '你好'}, {'type': 'done'}])) as upstream:
            first = list(self.engine.stream(self.owner, cid, '测试消息', '1' * 32))
            second = list(self.engine.stream(self.owner, cid, '测试消息', '1' * 32))
            self.assertEqual(first[-1]['state'], 'completed')
            self.assertEqual(second[0]['type'], 'existing')
            self.assertEqual(upstream.call_count, 1)
            with self.assertRaises(WorkspaceError):
                list(self.engine.stream(self.owner, cid, '另一条消息', '1' * 32))

    def test_inline_card_filter_handles_all_chunk_boundaries_and_truncation(self):
        source = '前文<card>{"encryContent":"fixture-secret"}</card>后文<CARD type="x">hidden</CARD>结束'
        for boundary in range(len(source) + 1):
            filtered = CardTextFilter()
            actual = filtered.feed(source[:boundary]) + filtered.feed(source[boundary:]) + filtered.finish()
            self.assertEqual(actual, '前文后文结束', boundary)
        filtered = CardTextFilter()
        self.assertEqual(''.join(filtered.feed(c) for c in source) + filtered.finish(), '前文后文结束')
        filtered = CardTextFilter()
        self.assertEqual(filtered.feed('可见<card>fixture-secret') + filtered.finish(), '可见')
        filtered = CardTextFilter()
        self.assertEqual(filtered.feed('正常 <cardigan>，比较符号 <') + filtered.finish(), '正常 <cardigan>，比较符号 <')

    def test_card_payload_is_not_streamed_or_saved_and_legacy_reads_are_filtered(self):
        cid = self.conversation()['id']
        raw = '前文<card>{"encryContent":"fixture-secret"}</card>后文'
        upstream = [{'type': 'delta', 'text': c} for c in raw] + [{'type': 'card', 'kind': 'Card', 'content': {'private': 'fixture-secret'}}, {'type': 'done'}]
        with patch('engine.verify_token'), patch('engine.chat', return_value=iter(upstream)) as chat:
            events = list(self.engine.stream(self.owner, cid, '测试', '6' * 32))
            self.assertEqual(''.join(e['text'] for e in events if e['type'] == 'delta'), '前文后文')
            self.assertNotIn('fixture-secret', json.dumps(events))
            saved = self.engine.messages(self.owner, cid)[0]
            self.assertEqual((saved['output'], saved['cardCount']), ('前文后文', 1))
            key = ('message', saved['id'], self.owner)
            self.assertEqual(self.store.rows[key]['output'], '前文后文')
            self.store.rows[key]['output'] = raw
            self.assertEqual(self.engine.messages(self.owner, cid)[0]['output'], '前文后文')
            duplicate = list(self.engine.stream(self.owner, cid, '测试', '6' * 32))
            self.assertEqual(duplicate[0]['message']['output'], '前文后文')
            self.assertEqual(chat.call_count, 1)

    def test_partial_failure_preserves_text_and_never_retries_chat(self):
        cid = self.conversation()['id']
        def partial(*args, **kwargs):
            yield {'type': 'delta', 'text': '已收到的分片'}
            raise LingxiError('fixture upstream private response')
        with patch('engine.verify_token'), patch('engine.chat', side_effect=partial) as upstream:
            events = list(self.engine.stream(self.owner, cid, '测试消息', '2' * 32))
        saved = self.engine.messages(self.owner, cid)[0]
        self.assertEqual(saved['output'], '已收到的分片')
        self.assertEqual(saved['state'], 'failed')
        self.assertNotIn('private response', json.dumps(events))
        self.assertEqual(upstream.call_count, 1)

    def test_disconnect_saves_partial_result_and_releases_account_lock(self):
        cid = self.conversation()['id']
        with patch('engine.verify_token'), patch('engine.chat', return_value=iter([{'type': 'delta', 'text': 'partial'}, {'type': 'done'}])):
            stream = self.engine.stream(self.owner, cid, '测试', '3' * 32)
            next(stream); next(stream); stream.close()
        saved = self.engine.messages(self.owner, cid)[0]
        self.assertEqual((saved['state'], saved['output']), ('interrupted', 'partial'))
        self.assertFalse(self.store.locks)

    def test_snapshot_never_refreshes_original_credentials(self):
        value = self.engine.link(self.owner, {'phone': '19900000000', 'cookie': 'JSESSIONID=fixture-snapshot', 'sourceId': 'old-account'})
        with patch('engine.exchange_cookie', side_effect=LingxiError('expired', authentication=True)), patch('engine.AppLoginSession.refresh') as refresh:
            with self.assertRaises(LingxiError):
                self.engine.refresh(self.owner, value['account']['id'])
            refresh.assert_not_called()

    def test_refresh_rotation_is_saved_when_lingxi_exchange_fails_afterwards(self):
        with patch('engine.verify_token', side_effect=LingxiError('expired', authentication=True)), patch('engine.exchange_cookie', side_effect=[LingxiError('expired', authentication=True), LingxiError('offline')]), patch('engine.AppLoginSession.from_credentials') as factory:
            factory.return_value.cookie = 'JSESSIONID=rotated-fixture'
            factory.return_value.export_context.return_value = {'refreshToken': 'new-fixture-refresh'}
            factory.return_value.user_info = {}
            with self.assertRaises(LingxiError):
                self.engine.ensure_token(self.owner, self.aid)
        saved = self.engine.account(self.owner, self.aid)
        self.assertEqual(saved['cookie'], 'JSESSIONID=rotated-fixture')
        self.assertEqual(saved['app_context']['refreshToken'], 'new-fixture-refresh')

    def test_sms_timeout_does_not_allow_automatic_resend(self):
        with patch('engine.AppLoginSession.send_sms', side_effect=AppLoginError('timeout')) as sms:
            with self.assertRaises(AppLoginError):
                self.engine.sms(self.owner, '19900000000')
            with self.assertRaises(WorkspaceError) as raised:
                self.engine.sms(self.owner, '19900000000')
            self.assertEqual(raised.exception.code, 'SMS_COOLDOWN')
            self.assertEqual(sms.call_count, 1)

    def test_cross_account_message_access_and_cancelled_tasks(self):
        cid = self.conversation()['id']
        with self.assertRaises(WorkspaceError):
            self.engine.messages('admin-two', cid)
        future = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
        task = self.engine.create_task(self.owner, {'accountId': self.aid, 'message': '测试', 'runAt': future, 'count': 2, 'intervalSeconds': 60})
        duplicate = self.engine.create_task(self.owner, {'accountId': self.aid, 'message': '测试', 'runAt': future, 'count': 2, 'intervalSeconds': 60})
        self.assertEqual(task['id'], duplicate['id'])
        self.engine.stop_task(self.owner, task['id'])
        with patch('engine.chat') as chat:
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['skipped'])
            chat.assert_not_called()

    def test_stop_before_network_send_does_not_send_chat(self):
        cid = self.conversation()['id']
        network = Mock()
        def fake_chat(account, message, before_send=None):
            before_send()
            network()
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=fake_chat):
            stream = self.engine.stream(self.owner, cid, '测试', '4' * 32)
            self.assertEqual(next(stream)['type'], 'start')
            self.engine.stop(self.owner, cid)
            events = list(stream)
        self.assertEqual(events[-1]['state'], 'stopped')
        network.assert_not_called()

    def test_scheduled_success_reschedules_once_failure_pauses_and_does_not_replay(self):
        future = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
        task = self.engine.create_task(self.owner, {'accountId': self.aid, 'message': '测试', 'runAt': future, 'count': 2, 'intervalSeconds': 60})
        def due_now():
            row = self.store.rows[('task', task['id'], self.owner)]
            row['dueAt'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        due_now()
        def answer(*args, **kwargs):
            kwargs['before_send']()
            yield {'type': 'delta', 'text': '测试回复'}
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=answer) as upstream:
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'scheduled')
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['skipped'])
            self.assertEqual(upstream.call_count, 1)
        due_now()
        with patch('engine.verify_token'), patch('engine.chat', side_effect=LingxiError('network')) as upstream:
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'failed')
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['skipped'])
            self.assertEqual(upstream.call_count, 1)

    def test_http_internal_key_and_owner_required_and_error_redaction(self):
        client = create_app({'serviceKey': 'fixture-key'}, self.store, self.engine).test_client()
        self.assertEqual(client.get('/v1/accounts').status_code, 401)
        headers = {'X-Workspace-Service': 'fixture-key', 'X-Workspace-Owner': self.owner}
        self.assertEqual(client.get('/v1/accounts', headers={**headers, 'Origin': 'https://untrusted.test'}).status_code, 403)
        self.assertEqual(client.get('/v1/accounts', headers={'X-Workspace-Service': 'fixture-key'}).status_code, 401)
        response = client.get('/v1/accounts', headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertNotIn('JSESSIONID', response.text)
        self.assertEqual(response.headers['Cache-Control'], 'no-store')

    def test_prepared_task_reuses_empty_conversation_once_then_creates_next(self):
        conversation = self.conversation()
        future = (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat()
        body = {'accountId': self.aid, 'message': '测试', 'runAt': future, 'count': 2, 'intervalSeconds': 60, 'preparedConversationId': conversation['id']}
        task = self.engine.create_task(self.owner, body)
        self.assertEqual(task['preparedAt'], conversation['updatedAt'])
        def due_now():
            self.store.rows[('task', task['id'], self.owner)]['dueAt'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        def answer(*args, **kwargs):
            kwargs['before_send']()
            yield {'type': 'delta', 'text': '测试回复'}
            yield {'type': 'done'}
        due_now()
        with patch('engine.verify_token'), patch('engine.chat', side_effect=answer) as chat:
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'scheduled')
            first = self.store.get('task', task['id'], self.owner)
            self.assertEqual(first['conversationId'], conversation['id'])
            self.assertNotIn('preparedConversationId', first)
            self.assertEqual(chat.call_args.args[0].session_id, conversation['sessionId'])
            message = self.engine.messages(self.owner, conversation['id'])[0]
            self.assertTrue(message['createdAt'] <= message['sentAt'] <= message['finishedAt'])
            self.assertEqual(self.engine.create_task(self.owner, body)['id'], task['id'])
            due_now()
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'completed')
            self.assertNotEqual(self.store.get('task', task['id'], self.owner)['conversationId'], conversation['id'])
            self.assertEqual(chat.call_count, 2)

    def test_prepared_conversation_rejects_cross_owner_account_and_used_history(self):
        conversation = self.conversation()
        future = (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat()
        body = {'accountId': self.aid, 'message': '测试', 'runAt': future, 'preparedConversationId': conversation['id']}
        foreign = self.store.put('conversation', 'foreign', 'admin-two', {'accountId': self.aid}, state='open')
        with self.assertRaises(WorkspaceError):
            self.engine.create_task(self.owner, {**body, 'preparedConversationId': foreign['id']})
        other = self.store.put('conversation', 'other', self.owner, {'accountId': 'other-account'}, state='open')
        with self.assertRaises(WorkspaceError):
            self.engine.create_task(self.owner, {**body, 'preparedConversationId': other['id']})
        self.store.put('message', 'used', self.owner, {'conversationId': conversation['id']}, account_id=conversation['id'], state='completed')
        with self.assertRaises(WorkspaceError):
            self.engine.create_task(self.owner, body)

    def test_prepared_conversation_invalid_at_run_fails_without_replay(self):
        conversation = self.conversation()
        task = self.engine.create_task(self.owner, {'accountId': self.aid, 'message': '测试', 'runAt': (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat(), 'preparedConversationId': conversation['id']})
        self.store.rows[('task', task['id'], self.owner)]['dueAt'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        del self.store.rows[('conversation', conversation['id'], self.owner)]
        with patch('engine.chat') as chat:
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'failed')
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['skipped'])
            chat.assert_not_called()

    def test_prepared_conversation_used_between_claim_and_send_is_rejected(self):
        conversation = self.conversation()
        task = self.engine.create_task(self.owner, {'accountId': self.aid, 'message': '测试', 'runAt': (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat(), 'preparedConversationId': conversation['id']})
        self.store.rows[('task', task['id'], self.owner)]['dueAt'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        network = Mock()
        def used_before_send(*args, **kwargs):
            self.store.put('message', 'concurrent', self.owner, {'conversationId': conversation['id']}, account_id=conversation['id'], state='completed')
            kwargs['before_send']()
            network()
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=used_before_send):
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'failed')
        network.assert_not_called()

    def scheduled(self, **options):
        task = self.engine.create_task(self.owner, {'accountId': self.aid, 'message': '测试普通问候', 'runAt': (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat(), **options})
        self.store.rows[('task', task['id'], self.owner)]['dueAt'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        return self.store.get('task', task['id'], self.owner)

    def test_preparation_is_idempotent_and_verified_token_is_reused_at_send(self):
        task = self.scheduled()
        row = self.store.rows[('task', task['id'], self.owner)]
        row['dueAt'] = (datetime.now(timezone.utc) + timedelta(seconds=110)).isoformat()
        def answer(*args, **kwargs):
            kwargs['before_send']()
            yield {'type': 'delta', 'text': '合成回复'}
            yield {'type': 'done'}
        with patch('engine.verify_token') as verify, patch('engine.chat', side_effect=answer) as chat:
            self.assertTrue(self.engine.prepare_task(self.owner, task['id'])['prepared'])
            self.assertTrue(self.engine.prepare_task(self.owner, task['id'])['prepared'])
            chat.assert_not_called()
            prepared = self.store.rows[('task', task['id'], self.owner)]
            prepared['dueAt'] = prepared['preparedFor'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'completed')
            self.assertEqual(verify.call_count, 1)
        saved = self.store.get('task', task['id'], self.owner)
        self.assertEqual(saved['lastReply'], '合成回复')
        self.assertTrue(saved['lastStartedAt'] <= saved['lastSentAt'] <= saved['lastFirstReplyAt'] <= saved['lastFinishedAt'])

    def test_missed_window_never_sends_and_fixed_interval_does_not_drift(self):
        expired = self.scheduled(sendWindowSeconds=1)
        self.store.rows[('task', expired['id'], self.owner)]['dueAt'] = (datetime.now(timezone.utc) - timedelta(seconds=2)).isoformat()
        with patch('engine.chat') as chat:
            self.assertEqual(self.engine.run_task(self.owner, expired['id'])['state'], 'missed')
            self.assertTrue(self.engine.run_task(self.owner, expired['id'])['skipped'])
            chat.assert_not_called()
        task = self.scheduled(count=2, intervalSeconds=60)
        def answer(*args, **kwargs):
            kwargs['before_send']()
            yield {'type': 'done'}
        with patch('engine.verify_token'), patch('engine.chat', side_effect=answer):
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'scheduled')
        following = self.store.get('task', task['id'], self.owner)
        self.assertEqual(datetime.fromisoformat(following['dueAt']), datetime.fromisoformat(task['dueAt']) + timedelta(seconds=60))

    def test_only_confirmed_unsent_failures_retry_up_to_three_attempts(self):
        task = self.scheduled(maxAttempts=3)
        with patch('engine.verify_token', side_effect=LingxiError('模拟验证网络不可用')), patch('engine.chat') as chat:
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['retry'])
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['retry'])
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'failed')
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['skipped'])
            chat.assert_not_called()
        saved = self.store.get('task', task['id'], self.owner)
        self.assertEqual(saved['attemptCount'], 3)
        self.assertEqual(saved['remaining'], 0)
        self.assertTrue(all(attempt['sentAt'] is None for attempt in saved['attempts']))

    def test_timeout_after_send_is_unknown_and_never_automatically_replayed(self):
        task = self.scheduled(maxAttempts=3)
        def timeout(*args, **kwargs):
            kwargs['before_send']()
            raise LingxiError('模拟发送后超时')
            yield
        with patch('engine.verify_token'), patch('engine.chat', side_effect=timeout) as chat:
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'unknown')
            self.assertTrue(self.engine.run_task(self.owner, task['id'])['skipped'])
            self.assertEqual(chat.call_count, 1)
        self.assertEqual(self.store.get('task', task['id'], self.owner)['attemptCount'], 1)

    def test_deadline_checked_again_immediately_before_network_request(self):
        task = self.scheduled(sendWindowSeconds=10, maxAttempts=3)
        clock = [datetime.now(timezone.utc)]
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return clock[0]
        network = Mock()
        def slow_preflight(*args, **kwargs):
            clock[0] += timedelta(seconds=20)
            kwargs['before_send']()
            network()
            yield {'type': 'done'}
        with patch('engine.datetime', Clock), patch('engine.verify_token'), patch('engine.chat', side_effect=slow_preflight):
            self.assertEqual(self.engine.run_task(self.owner, task['id'])['state'], 'missed')
        network.assert_not_called()

    def test_task_window_and_attempt_limits_are_enforced(self):
        for options in ({'sendWindowSeconds': 0}, {'sendWindowSeconds': 301}, {'maxAttempts': 0}, {'maxAttempts': 4}):
            with self.assertRaises(WorkspaceError):
                self.scheduled(**options)

    def test_real_http_runs_32_accounts_together_and_keeps_control_requests_responsive(self):
        from waitress import create_server
        from main import create_app
        tasks = []
        for index in range(32):
            aid = f'fixture-account-{index}'
            self.store.put('account', aid, self.owner, {'phone': f'1990000{index:04d}', 'cookie': 'fixture-cookie', 'authCode': 'fixture-token'}, state='ready')
            tasks.append(self.scheduled(accountId=aid))
        server = create_server(create_app({'serviceKey': 'fixture-key'}, self.store, self.engine), host='127.0.0.1', port=0, threads=HTTP_THREADS, map={})
        shutdown = threading.Event()
        def serve():
            try:
                while not shutdown.is_set():
                    server.asyncore.loop(timeout=0.05, count=1, map=server._map)
            finally:
                server.close()
                server.task_dispatcher.shutdown()
        server_thread = threading.Thread(target=serve, daemon=True)
        server_thread.start()
        base = f'http://127.0.0.1:{server.effective_port}'
        headers = {'X-Workspace-Service': 'fixture-key', 'X-Workspace-Owner': self.owner, 'Content-Type': 'application/json'}
        ready, release, sent = threading.Barrier(33), threading.Event(), []
        def answer(*args, **kwargs):
            kwargs['before_send']()
            sent.append(time.monotonic())
            ready.wait(timeout=5)
            release.wait(timeout=5)
            yield {'type': 'delta', 'text': '并发合成回复'}
            yield {'type': 'done'}
        def run(task):
            req = urllib.request.Request(base + '/v1/lingxi/tasks/' + task['id'] + '/run', data=b'{}', headers=headers)
            with urllib.request.urlopen(req, timeout=10) as response:
                return json.load(response)['data']['state']
        try:
            with patch('engine.verify_token'), patch('engine.chat', side_effect=answer), ThreadPoolExecutor(max_workers=32) as pool:
                futures = [pool.submit(run, task) for task in tasks]
                try:
                    ready.wait(timeout=5)
                    began = time.monotonic()
                    with urllib.request.urlopen(urllib.request.Request(base + '/v1/accounts', headers=headers), timeout=2) as response:
                        self.assertEqual(response.status, 200)
                    control_latency = time.monotonic() - began
                finally:
                    release.set()
                self.assertEqual([future.result(timeout=5) for future in futures], ['completed'] * 32)
                self.assertLess(max(sent) - min(sent), 2)
                self.assertLess(control_latency, 1)
                print(f'\n32 账号真实本机 HTTP 合成测试：发起时间差 {(max(sent)-min(sent))*1000:.1f} ms，控制接口 {control_latency*1000:.1f} ms')
        finally:
            release.set()
            shutdown.set()
            server_thread.join(timeout=2)
            self.assertFalse(server_thread.is_alive())


if __name__ == '__main__':
    unittest.main()
