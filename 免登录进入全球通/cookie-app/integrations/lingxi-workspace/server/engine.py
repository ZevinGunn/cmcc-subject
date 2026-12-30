import hashlib
import hmac
import re
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from contextlib import nullcontext

from app_login import AppLoginSession, AppLoginError, AppCredentialError
from http_transport import RequestException
from lingxi_client import Account, LingxiError, chat, exchange_cookie, verify_token
from store import TASK_WARMUP_SECONDS, WorkspaceError, now_iso, optional, stamp
from task_fields import preparation_failure
from message_text import CardTextFilter, public_message, summarize_card
from mobile_capture import is_mobile_capture, restore_mobile_session
from credential_health import app_rejected_at, campaign_login_ready


def text(value, name, maximum=2000):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise WorkspaceError(f"{name}不能为空且不能超过 {maximum} 字")
    return value.strip()


def sms_session(value):
    return value.get("source") == "sms" and bool(value.get("cookie"))


def record_app_rejection(store, owner, source, *, at=None, connection=None):
    """Called with the source locked. Never discard credentials or a separate Lingxi result."""
    rejected_at = at or now_iso()
    if stamp(rejected_at) <= max(stamp(source.get(key)) for key in ("sourceUpdatedAt", "appVerifiedAt", "appRejectedAt")):
        return source
    saved = store.put("account", source["id"], owner, {**source, "appRejectedAt": rejected_at},
                      state=source["state"], revision=source["revision"],
                      **({"connection": connection} if connection is not None else {}))
    if connection is None and getattr(store, "on_app_rejected", None):
        store.on_app_rejected(owner, saved)
    return saved


def public_account(value):
    return {**{key: value.get(key) for key in ("id", "phoneMasked", "source", "sourceId", "state", "revision", "updatedAt", "verifiedAt", "lastError", "appVerifiedAt")},
            "credentialKind": "mobile_cache" if is_mobile_capture(value) else value.get("source")}


class Engine:
    def __init__(self, store, secret):
        self.store, self.secret = store, secret.encode()
        self.pending, self.active = {}, {}
        self.guard = threading.Lock()

    def account_id(self, owner, phone):
        return hmac.new(self.secret, f"{owner}:{phone}".encode(), hashlib.sha256).hexdigest()[:32]

    def number_pool(self, owner):
        """Group source records without changing the identifiers bound to jobs."""
        groups = {}
        # 按用户更新会话的时间排序。后台换票或保活不能把旧来源重新推到首位。
        records = self.store.list("account", owner, limit=None)
        for record in sorted(records, key=lambda row: stamp(row.get("sourceUpdatedAt")), reverse=True):
            phone = record.get("phone")
            if not isinstance(phone, str) or not re.fullmatch(r"1[0-9]{10}", phone):
                continue
            if record.get("state") == "disabled":
                continue
            kind = "mobile_cache" if is_mobile_capture(record) else record.get("source")
            if kind not in ("sms", "mobile_cache", "snapshot"):
                continue
            group = groups.setdefault(phone, {
                "id": self.account_id(owner, "pool:" + phone),
                "phoneMasked": phone[:3] + "****" + phone[-4:],
                "sources": [],
            })
            group["sources"].append({
                "id": record["id"], "kind": kind, "state": record.get("state"),
                "revision": record.get("revision"),
                "verifiedAt": record.get("verifiedAt"), "updatedAt": record.get("updatedAt"),
                "appVerifiedAt": record.get("appVerifiedAt"),
                "appRejectedAt": record.get("appRejectedAt"),
                "sourceUpdatedAt": record.get("sourceUpdatedAt"), "smsSession": sms_session(record),
            })
        return sorted(groups.values(), key=lambda item: (item["phoneMasked"], item["id"]))

    def account(self, owner, identity):
        value = self.store.get("account", identity, owner)
        if value["state"] == "disabled":
            raise WorkspaceError("工作台账号已停用", "ACCOUNT_DISABLED", 403)
        return value

    def sms(self, owner, phone):
        if not isinstance(phone, str) or not re.fullmatch(r"1[3-9]\d{9}", phone):
            raise WorkspaceError("请输入正确的 11 位手机号")
        key = self.account_id(owner, phone)
        with self.store.lock("sms:" + key):
            with self.guard:
                self.pending = {k: v for k, v in self.pending.items() if time.monotonic() - v["created"] < 900}
                item = self.pending.get(key)
                if item and time.monotonic() - item["created"] < 60:
                    raise WorkspaceError("验证码发送间隔为 60 秒，请稍后再试", "SMS_COOLDOWN", 429)
                if len(self.pending) >= 1000:
                    raise WorkspaceError("登录请求过多，请稍后重试", "BUSY", 429)
                session = AppLoginSession()
                item = {"session": session, "created": time.monotonic(), "attemptId": secrets.token_hex(16)}
                self.pending[key] = item
            result = session.send_sms(phone)
            return {"attemptId": item["attemptId"], "phoneMasked": result["phone_masked"], "retryAfter": result["retry_after"], "expiresIn": result["expires_in"]}

    def login(self, owner, body):
        phone = text(body.get("phone"), "手机号", 11)
        key = self.account_id(owner, phone)
        with self.store.lock("sms:" + key), self.store.lock("account:" + key):
            item = self.pending.get(key)
            if not item or item["attemptId"] != body.get("attemptId"):
                raise WorkspaceError("请先发送验证码；服务重启后需要重新发送", "SMS_REQUIRED")
            session = item["session"]
            cookie = session.login(phone, body.get("code"), slider_token=body.get("sliderToken", ""))
            self.pending.pop(key, None)
            return self.save_sms_session(owner, {
                "phone": phone, "cookie": cookie, "app_context": session.export_context(), "profile": session.user_info,
            }, secrets.token_hex(32), now_iso(), _locked=True)

    def require_current_login(self, owner, account, *, reverify=False):
        # 旧来源可以用于查看历史，但不能通过重复导入或迟到的核验重新发布为全局主会话。
        if not reverify and app_rejected_at(account):
            raise WorkspaceError("该登录凭据已失效，请重新登录或导入新抓包。", "STALE_SESSION", 409)
        started = stamp(account.get("sourceUpdatedAt"))
        if any(row.get("phone") == account["phone"] and row.get("state") != "disabled"
               and row["id"] != account["id"] and stamp(row.get("sourceUpdatedAt")) > started
               for row in self.store.list("account", owner, limit=None)):
            raise WorkspaceError("该号码已有更新的登录记录，请刷新后核对。", "STALE_SESSION", 409)

    def _check_source_time(self, owner, phone, source_updated_at):
        try:
            event = datetime.fromisoformat(source_updated_at)
            if event.tzinfo is None or event > datetime.now(timezone.utc) + timedelta(minutes=1):
                raise ValueError
        except (TypeError, ValueError):
            raise WorkspaceError("账号更新时间无效", "INVALID_SESSION_TIME", 400)
        if any(row.get("phone") == phone and stamp(row.get("sourceUpdatedAt")) >= event.timestamp()
               for row in self.store.list("account", owner, limit=None)):
            raise WorkspaceError("账号已有更新的登录记录，请刷新后核对。", "STALE_SESSION", 409)

    def save_sms_session(self, owner, session, fingerprint, source_updated_at, *, _locked=False):
        """本机两种短信入口共用。登录与换票独立记账，不能回放验证码。"""
        phone = session.get("phone")
        if (not isinstance(phone, str) or not re.fullmatch(r"1[3-9][0-9]{9}", phone)
                or not isinstance(fingerprint, str) or not re.fullmatch("[a-f0-9]{64}", fingerprint)
                or not isinstance(session.get("cookie"), str) or not session["cookie"].strip()
                or not isinstance(session.get("app_context"), dict) or not isinstance(session.get("profile"), dict)):
            raise WorkspaceError("短信登录记录不完整", "INVALID_SESSION", 400)
        key = self.account_id(owner, phone)
        with (nullcontext() if _locked else self.store.lock("account:" + key)):
            previous = optional(self.store, "account", key, owner)
            if previous and previous.get("sessionFingerprint") == fingerprint:
                self.require_current_login(owner, previous)
                ok = previous.get("state") == "ready" and bool(previous.get("authCode") and previous.get("verifiedAt"))
                return {"account": public_account(previous), "verification": {"ok": ok}}
            if not _locked:
                self._check_source_time(owner, phone, source_updated_at)
            value = {"phone": phone, "phoneMasked": phone[:3] + "****" + phone[-4:], "source": "sms",
                     "cookie": session["cookie"], "app_context": session["app_context"], "profile": session["profile"],
                     "sessionFingerprint": fingerprint, "sourceUpdatedAt": source_updated_at,
                     "authCode": "", "verifiedAt": None, "lastError": None, "appVerifiedAt": source_updated_at}
            saved = self.store.put("account", key, owner, value, state="app_ready", revision=previous["revision"] if previous else None)
            try:
                verified = self._exchange_and_save(owner, key, saved)
            except (LingxiError, RequestException):
                return {"account": public_account(saved), "verification": {"ok": False}}
            return {"account": public_account(verified), "verification": {"ok": True}}

    def link(self, owner, body):
        # 输入仅来自 Node 内部适配层，浏览器不能直接提交 Cookie。
        phone, cookie = body["phone"], body["cookie"]
        key = self.account_id(owner, phone + ":snapshot:" + body["sourceId"])
        with self.store.lock("account:" + key):
            try:
                previous = self.store.get("account", key, owner)
            except WorkspaceError as exc:
                if exc.status != 404:
                    raise
                previous = None
            value = {"phone": phone, "phoneMasked": phone[:3] + "****" + phone[-4:], "source": "snapshot",
                     "sourceId": body["sourceId"], "cookie": cookie, "authCode": "", "verifiedAt": None, "lastError": None}
            return {"account": public_account(self.store.put("account", key, owner, value, state="app_ready", revision=previous["revision"] if previous else None))}

    def ensure_token(self, owner, identity, force=False, verified_at=None):
        value = self.account(owner, identity)
        if value.get("authCode") and not force:
            if verified_at and value.get("verifiedAt") == verified_at and 0 <= (datetime.now(timezone.utc) - datetime.fromisoformat(verified_at)).total_seconds() <= 150:
                return value
            try:
                verify_token(value["authCode"])
                value.update(verifiedAt=now_iso(), lastError=None)
                return self.store.put("account", identity, owner, value, state="ready", revision=value["revision"])
            except LingxiError as exc:
                if not exc.authentication:
                    raise
        try:
            return self._exchange_and_save(owner, identity, value)
        except LingxiError as exc:
            if not exc.authentication:
                raise
            if not is_mobile_capture(value) and value["source"] != "sms":
                raise
            value = self._renew_app(owner, identity, value, reset_ticket=True)
            return self._exchange_and_save(owner, identity, value)

    def _exchange_and_save(self, owner, identity, value):
        token = exchange_cookie(value["cookie"])
        verify_token(token)
        value.update(authCode=token, verifiedAt=now_iso(), lastError=None)
        return self.store.put("account", identity, owner, value, state="ready", revision=value["revision"])

    def import_mobile_capture(self, owner, credentials, renew=False, *, source_updated_at=None):
        # HAR、短信各自持有完整会话，不在来源间拼接主凭据和活动票据。
        phone = credentials["phone"]
        key = self.account_id(owner, phone + ":mobile-capture")
        for existing in self.store.list("account", owner, limit=None):
            if existing.get("phone") == phone and is_mobile_capture(existing):
                key = existing["id"]
                break
        with self.store.lock("account:" + key):
            try:
                previous = self.store.get("account", key, owner)
            except WorkspaceError as exc:
                if exc.status != 404:
                    raise
                previous = None
            if previous and not renew and previous.get("mobile_context", {}).get("captureSha256") == credentials["mobile_context"].get("captureSha256"):
                # 重复上传同一份 HAR 时保留已经轮换的新凭据，不能写回旧会话。
                self.require_current_login(owner, previous)
                return public_account(previous)
            if source_updated_at is not None:
                self._check_source_time(owner, phone, source_updated_at)
            if renew:
                credentials = {**credentials, **restore_mobile_session(credentials["mobile_context"], phone)}
            value = {**credentials, "sourceUpdatedAt": source_updated_at or now_iso(), "phoneMasked": phone[:3] + "****" + phone[-4:], "source": "snapshot",
                     "authCode": "", "verifiedAt": None, "lastError": None}
            if renew:
                value["appVerifiedAt"] = now_iso()
            return public_account(self.store.put("account", key, owner, value, state="app_ready", revision=previous["revision"] if previous else None))

    def refresh(self, owner, identity):
        with self.store.lock("account:" + identity):
            return {"account": public_account(self.ensure_token(owner, identity, force=True))}

    def _renew_app(self, owner, identity, value, *, reset_ticket):
        """在账号锁内保存已轮换的 App 凭据，后续换票失败也不能丢失它。"""
        try:
            if is_mobile_capture(value):
                value.update(restore_mobile_session(value["mobile_context"], value["phone"]))
            else:
                session = AppLoginSession.from_credentials(value)
                session.refresh()
                value.update(cookie=session.cookie, app_context=session.export_context(), profile=session.user_info)
        except AppCredentialError as error:
            if error.login_required and error.code and error.code != "000000":
                record_app_rejection(self.store, owner, value)
            raise
        value.pop("appRejectedAt", None)
        value["appVerifiedAt"] = now_iso()
        if reset_ticket:
            value.update(authCode="", verifiedAt=None, lastError=None)
        return self.store.put("account", identity, owner, value,
                              state="app_ready" if reset_ticket else value["state"], revision=value["revision"])

    def refresh_app(self, owner, identity):
        with self.store.lock("account:" + identity):
            saved = self._renew_app(owner, identity, self.account(owner, identity), reset_ticket=False)
            return {"account": public_account(saved)}

    def verify_capture(self, owner, identity, revision, *, app_current):
        with self.store.lock("account:" + identity):
            value = self.account(owner, identity)
            if not is_mobile_capture(value) and not sms_session(value):
                raise WorkspaceError("仅支持已导入的手机缓存或已登录的短信会话。", "INVALID_CAPTURE", 400)
            if type(revision) is not int or value["revision"] != revision:
                raise WorkspaceError("账号已更新，请刷新后核对最新状态。", "REVISION_CONFLICT", 409)
            # 升级前的短信会话没有代次。只在显式补验时随账号原子保存，不能把补验时间当作新登录。
            if sms_session(value) and not value.get("sessionFingerprint"):
                self.require_current_login(owner, value, reverify=True)
                value["sessionFingerprint"] = secrets.token_hex(32)
                value["legacyLoginAt"] = value.get("appVerifiedAt") or value["updatedAt"]
            # 单独补验灵犀时复用已验证的 App 会话，不反复刷新主凭据。
            if not app_current or app_rejected_at(value):
                value = self._renew_app(owner, identity, value, reset_ticket=True)
            return public_account(self._exchange_and_save(owner, identity, value))

    def create_conversation(self, owner, identity):
        self.account(owner, identity)
        cid = secrets.token_hex(16)
        return self.store.put("conversation", cid, owner, {"accountId": identity, "sessionId": secrets.token_hex(16), "title": "新对话"}, account_id=identity, state="open")

    def messages(self, owner, cid):
        conversation = self.store.get("conversation", cid, owner)
        values = self.store.list("message", owner, cid, 500)
        return sorted((public_message(v) for v in values if v["conversationId"] == cid), key=lambda v: v["createdAt"])

    def stream(self, owner, cid, message, request_id, before_send=None, verified_at=None, account_locked=False):
        message = text(message, "消息")
        if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9-]{16,64}", request_id):
            raise WorkspaceError("消息请求标识无效")
        conversation = self.store.get("conversation", cid, owner)
        identity = conversation["accountId"]
        mid = hashlib.sha256(f"{cid}:{request_id}".encode()).hexdigest()[:32]
        with (nullcontext() if account_locked else self.store.lock("account:" + identity)):
            try:
                previous = self.store.get("message", mid, owner)
            except WorkspaceError as exc:
                if exc.status != 404:
                    raise
                previous = None
            if previous:
                if previous.get("input") != message:
                    raise WorkspaceError("相同请求标识对应了不同消息", "IDEMPOTENCY_CONFLICT", 409)
                yield {"type": "existing", "message": public_message(previous)}
                return
            value = {"conversationId": cid, "input": message, "output": "", "createdAt": now_iso(), "eventCount": 0, "cardCount": 0, "cards": []}
            record = self.store.put("message", mid, owner, value, account_id=cid, state="running")
            stop = threading.Event()
            with self.guard:
                self.active[(owner, cid)] = stop
            state, error = "unknown", None
            text_filter = CardTextFilter()
            try:
                account = self.ensure_token(owner, identity, verified_at=verified_at)
                upstream = Account(auth_code=account["authCode"], session_id=conversation["sessionId"], app_cookie=account["cookie"], app_phone=account["phone"])
                yield {"type": "start", "messageId": mid}
                def check_send():
                    if stop.is_set():
                        raise WorkspaceError("已停止发送", "STOPPED", 409)
                    self.account(owner, identity)
                    if before_send:
                        before_send()
                    value["sentAt"] = now_iso()
                for event in chat(upstream, message, before_send=check_send):
                    value.setdefault("firstReplyAt", now_iso())
                    if stop.is_set():
                        state = "stopped"
                        break
                    value["eventCount"] += 1
                    kind = event["type"]
                    if kind == "delta":
                        visible = text_filter.feed(event["text"])
                        value["output"] += visible
                        if visible:
                            yield {"type": "delta", "text": visible}
                    elif kind == "clear":
                        value["output"] = ""
                        text_filter = CardTextFilter()
                        yield {"type": "clear"}
                    elif kind == "card":
                        value["cardCount"] += 1
                        card = summarize_card(event.get("kind"), event.get("content"))
                        if card and len(value["cards"]) < 24:
                            value["cards"].append(card)
                        else:
                            card = None
                        yield {"type": "card", "kind": event.get("kind"), "card": card}
                    elif kind == "done":
                        tail = text_filter.finish()
                        value["output"] += tail
                        if tail:
                            yield {"type": "delta", "text": tail}
                        state = "completed"
                    if len(value["output"]) > 1_000_000 or value["eventCount"] > 10000:
                        raise WorkspaceError("回复超过接收上限，已保留收到的内容", "RESPONSE_LIMIT", 502)
            except GeneratorExit:
                state = "interrupted"
                raise
            except WorkspaceError as exc:
                state = "stopped" if exc.code == "STOPPED" else "failed"
                if state == "failed":
                    error = {"code": exc.code, "message": str(exc)}
            except (LingxiError, AppCredentialError) as exc:
                state = "failed"
                authentication = getattr(exc, "authentication", False) or getattr(exc, "login_required", False)
                error = {"code": "LOGIN_REQUIRED" if authentication else "UPSTREAM_ERROR", "message": "登录态需要重新验证" if authentication else "灵犀请求失败，已保留收到的内容，请稍后重试"}
                if authentication:
                    current = self.account(owner, identity)
                    current.update(authCode="", lastError=error["code"])
                    self.store.put("account", identity, owner, current, state="login_required", revision=current["revision"])
            except Exception:
                state, error = "failed", {"code": "UPSTREAM_ERROR", "message": "请求未完成，已保留收到的内容；为避免重复发送，请核对记录后再试"}
            finally:
                with self.guard:
                    self.active.pop((owner, cid), None)
                value.update(error=error, finishedAt=now_iso())
                record = self.store.put("message", mid, owner, value, account_id=cid, state=state, revision=record["revision"])
            if error:
                yield {"type": "error", **error}
            yield {"type": "done", "state": state, "messageId": mid, "cardCount": value["cardCount"]}

    def stop(self, owner, cid):
        self.store.get("conversation", cid, owner)
        with self.guard:
            event = self.active.get((owner, cid))
            if event:
                event.set()
        return {"stopping": bool(event)}

    def remove(self, owner, identity):
        with self.store.lock("account:" + identity):
            self.account(owner, identity)
            self.store.delete_account(identity, owner)
        return {"removed": True}

    def create_task(self, owner, body):
        identity = text(body.get("accountId"), "账号", 64)
        message = text(body.get("message"), "消息")
        try:
            due = datetime.fromisoformat(body.get("runAt", "").replace("Z", "+00:00"))
            interval, count = int(body.get("intervalSeconds", 0)), int(body.get("count", 1))
            window, attempts = int(body.get("sendWindowSeconds", 30)), int(body.get("maxAttempts", 1))
        except (ValueError, TypeError, AttributeError):
            raise WorkspaceError("计划时间或重复次数无效")
        if due.tzinfo is None or due <= datetime.now(timezone.utc) or due > datetime.now(timezone.utc) + timedelta(days=366):
            raise WorkspaceError("请选择一年内的未来时间")
        if count < 1 or count > 100 or (count > 1 and not 60 <= interval <= 31536000):
            raise WorkspaceError("重复次数为 1–100 次，多次发送的间隔至少为 60 秒")
        if not 1 <= window <= 300 or not 1 <= attempts <= 3:
            raise WorkspaceError("发送窗口为 1–300 秒，最多尝试 1–3 次")
        prepared = body.get("preparedConversationId")
        if prepared is not None:
            prepared = text(prepared, "预建会话", 64)
        canonical = f"{owner}:{identity}:{due.isoformat()}:{message}:{count}:{interval}"
        if prepared is not None:
            canonical += f":prepared:{prepared}"
        canonical += f":window:{window}:attempts:{attempts}"
        tid = hmac.new(self.secret, canonical.encode(), hashlib.sha256).hexdigest()[:32]
        with self.store.lock('task-create:' + tid) as db, self.store.lock("account:" + identity, connection=db):
            self.account(owner, identity)
            try:
                return self.store.get('task', tid, owner)
            except WorkspaceError as exc:
                if exc.status != 404:
                    raise
            if prepared is not None:
                conversation = self._prepared_conversation(owner, identity, prepared)
            return self.store.put("task", tid, owner, {"accountId": identity, "message": message, "remaining": count, "intervalSeconds": interval,
                "completedCount": 0, "createdAt": now_iso(), "conversationId": None, "lastResult": None,
                "sendWindowSeconds": window, "maxAttempts": attempts, "attemptCount": 0,
                **({"preparedConversationId": prepared, "preparedAt": conversation["updatedAt"]} if prepared is not None else {})}, account_id=identity, state="scheduled", due_at=due)

    def _prepared_conversation(self, owner, identity, cid):
        cid = text(cid, "预建会话", 64)
        conversation = self.store.get("conversation", cid, owner)
        if conversation.get("accountId") != identity or conversation.get("state") != "open" or self.store.list("message", owner, cid, 1):
            raise WorkspaceError("预建会话必须属于当前账号且尚未发送消息。", "INVALID_PREPARED_CONVERSATION", 422)
        return conversation

    def stop_task(self, owner, tid, reason="已停止"):
        for attempt in range(3):
            value = self.store.get("task", tid, owner)
            if value.get("conversationId"):
                self.stop(owner, value["conversationId"])
            for cid in value.get("burstConversations", []):
                self.stop(owner, cid)
            if value["state"] not in ("scheduled", "running"):
                return value
            value["lastResult"] = reason
            try:
                return self.store.put("task", tid, owner, value, account_id=value["accountId"], state="stopped", revision=value["revision"])
            except WorkspaceError as exc:
                if exc.code != "REVISION_CONFLICT" or attempt == 2:
                    raise

    def prepare_task(self, owner, tid):
        with self.store.lock("task:" + tid) as task_connection:
            task = self.store.get("task", tid, owner)
            due = datetime.fromisoformat(task["dueAt"]) if task.get("dueAt") else None
            warmup_seconds = task.get("warmupSeconds", TASK_WARMUP_SECONDS)
            if task["state"] != "scheduled" or due is None or not 0 < (due - datetime.now(timezone.utc)).total_seconds() <= warmup_seconds:
                return {"skipped": True}
            if task.get("preparedFor") == task["dueAt"] and task.get("preparationState") == "ready":
                return {"prepared": True}
            formal = bool(task.get("campaignDate"))
            if formal and task.get("preparationState") == "failed":
                return {"prepared": False}
            stage = "账号锁"
            try:
                with self.store.lock("account:" + task["accountId"], connection=task_connection):
                    stage = "验证"
                    if formal and not campaign_login_ready(self.account(owner, task["accountId"])):
                        raise WorkspaceError("授权已发生变化", "ACCOUNT_DISABLED", 403)
                    account = self.ensure_token(owner, task["accountId"])
                    stage = "会话"
                    if task.get("kind") == "burst":
                        conversations = task.get("burstConversations") or [self.create_conversation(owner, task["accountId"])["id"] for _ in range(task["burstCount"])]
                        task["burstConversations"] = conversations
                        conversation = {"id": conversations[0]}
                    else:
                        conversation = self._prepared_conversation(owner, task["accountId"], task["preparedConversationId"]) if task.get("preparedConversationId") else self.create_conversation(owner, task["accountId"])
                task.update(preparedConversationId=conversation["id"], preparedAt=account["verifiedAt"], preparedFor=task["dueAt"], preparationState="ready", lastResult=None)
                if task.get("kind") == "burst":
                    # 发起时会复核并覆盖 preparedAt。单独保留本次预热完成时间。
                    task["warmupCompletedAt"] = now_iso()
            except Exception as exc:
                failure = preparation_failure(exc, stage)
                task.update(preparationState="failed", warmupFailure=failure,
                            lastResult=f"预热{stage}失败，{failure['reason']}。" + ("本轮不发送。" if formal else "发送前会复查。"))
            current = self.store.get("task", tid, owner)
            if current["state"] != "scheduled" or current["revision"] != task["revision"]:
                return {"skipped": True}
            self.store.put("task", tid, owner, task, account_id=task["accountId"], state="scheduled", due_at=due, revision=current["revision"])
            return {"prepared": task.get("preparationState") == "ready"}

    def run_task(self, owner, tid):
        if self.store.get("task", tid, owner).get("kind") == "burst":
            from campaign import run_burst
            return run_burst(self, owner, tid)
        with self.store.lock("task:" + tid):
            task = self.store.get("task", tid, owner)
            if task["state"] != "scheduled" or datetime.fromisoformat(task["dueAt"]) > datetime.now(timezone.utc):
                return {"skipped": True}
            due = datetime.fromisoformat(task["dueAt"])
            deadline = due + timedelta(seconds=task.get("sendWindowSeconds", 30))
            if datetime.now(timezone.utc) > deadline:
                task.update(lastResult="已超过发送窗口，未补发。", remaining=task["remaining"] - 1, lastScheduledAt=task["dueAt"], lastFinishedAt=now_iso(), lastSentAt=None, lastFirstReplyAt=None, lastReply="")
                self.store.put("task", tid, owner, task, account_id=task["accountId"], state="missed", revision=task["revision"])
                return {"state": "missed"}
            if task.get("lastScheduledAt") != task["dueAt"]:
                task.update(attemptCount=0, attempts=[])
            task.update(attemptCount=task.get("attemptCount", 0) + 1, lastScheduledAt=task["dueAt"], lastStartedAt=now_iso())
            prepared = task.pop("preparedConversationId", None)
            try:
                conversation = self._prepared_conversation(owner, task["accountId"], prepared) if prepared is not None else self.create_conversation(owner, task["accountId"])
            except WorkspaceError:
                task.update(remaining=task["remaining"] - 1, lastResult="会话准备未通过，未发送消息；请核对账号和预建会话。", preparationState="failed", lastFinishedAt=now_iso(), lastSentAt=None, lastFirstReplyAt=None, lastReply="")
                saved = self.store.put("task", tid, owner, task, account_id=task["accountId"], state="failed", revision=task["revision"])
                return {"state": saved["state"]}
            task["conversationId"] = conversation["id"]
            task = self.store.put("task", tid, owner, task, account_id=task["accountId"], state="running", revision=task["revision"])
            final = {"state": "unknown"}
            try:
                def authorize_send():
                    if datetime.now(timezone.utc) > deadline:
                        raise WorkspaceError("已超过发送窗口，未发送", "SEND_DEADLINE", 409)
                    if self.store.get("task", tid, owner)["state"] != "running":
                        raise WorkspaceError("计划已停止", "STOPPED", 409)
                    if prepared is not None and len(self.store.list("message", owner, conversation["id"], 2)) != 1:
                        raise WorkspaceError("预建会话已被其他消息使用，未重复发送。", "INVALID_PREPARED_CONVERSATION", 409)
                for event in self.stream(owner, conversation["id"], task["message"], secrets.token_hex(16), before_send=authorize_send, verified_at=task.get("preparedAt") if task.get("preparedFor") == task.get("lastScheduledAt") else None):
                    if event["type"] == "done":
                        final = event
            except WorkspaceError as exc:
                final = {"state": "failed", "errorCode": exc.code}
            except Exception:
                final = {"state": "unknown", "errorCode": "EXECUTION_INTERRUPTED"}
            current = self.store.get("task", tid, owner)
            if current["state"] == "stopped":
                return {"state": "stopped"}
            completed = final.get("state") == "completed"
            message = self.store.get("message", final["messageId"], owner) if final.get("messageId") else {}
            error_code = (message.get("error") or {}).get("code", final.get("errorCode"))
            has_sent = bool(message.get("sentAt"))
            can_retry = not completed and not has_sent and error_code in ("BUSY", "UPSTREAM_ERROR", "WORKSPACE_UNAVAILABLE") and current["attemptCount"] < current.get("maxAttempts", 1) and datetime.now(timezone.utc) < deadline
            current.update(lastSentAt=message.get("sentAt"), lastFirstReplyAt=message.get("firstReplyAt"), lastFinishedAt=now_iso(), lastReply=message.get("output", "")[:20000])
            current.setdefault("attempts", []).append({"number": current["attemptCount"], "startedAt": current["lastStartedAt"], "sentAt": current["lastSentAt"], "finishedAt": current["lastFinishedAt"], "state": final.get("state"), "errorCode": error_code})
            if can_retry:
                current["lastResult"] = "本次未发送，将在窗口内再次尝试。"
                self.store.put("task", tid, owner, current, account_id=current["accountId"], state="scheduled", due_at=due, revision=current["revision"])
                return {"state": "scheduled", "retry": True}
            current["completedCount"] += int(completed)
            current["remaining"] -= 1
            current["lastResult"] = "已接收回复" if completed else ("请求可能已发送，请核对回复；未自动重发。" if has_sent or final.get("state") == "unknown" else "本次未完成，已停止；请核对账号状态。")
            more = completed and current["remaining"] > 0
            next_due = due + timedelta(seconds=current["intervalSeconds"]) if more else None
            if more:
                current.update(preparationState="waiting", preparedFor=None, preparedAt=None)
            state = "scheduled" if more else "completed" if completed else "missed" if error_code == "SEND_DEADLINE" else "unknown" if has_sent or final.get("state") == "unknown" else "failed"
            saved = self.store.put("task", tid, owner, current, account_id=current["accountId"], state=state, due_at=next_due, revision=current["revision"])
            return {"state": saved["state"]}
