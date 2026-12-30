"""Share primary credentials without exposing them through the HTTP gateway."""
import copy
import logging
import re
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import wraps
from threading import local

from flask import request
from account_scope import public_link
from app_login import AppCredentialError
from login_storage import DatabaseLoginStorage, LoginStorageError
from unified_logins import SavedLogin, UnifiedLogins
from credential_health import CHECK_WINDOW, app_rejected_at, health_rejections
from engine import record_app_rejection
from store import WorkspaceError, stamp


def primary_material(record):
    return {key: copy.deepcopy(record.get(key)) for key in ("cookie", "app_context", "mobile_context", "profile")}


class ActivityStorage(DatabaseLoginStorage):
    def __init__(self, *args, **kwargs):
        self.bridge = None
        super().__init__(*args, **kwargs)

    def save(self, accounts):
        if self.bridge is not None and not getattr(self.bridge.held, "pulling", False):
            self.bridge.persist(accounts)
        super().save(accounts)


class ActivityLogins(UnifiedLogins):
    """Legacy consumers receive exactly their original scheduling population.

    The pinned host captures bound callbacks while building the app. The bridge
    only becomes available afterwards, so resolve it when the callback runs.
    """
    def public(self):
        with self.lock:
            rows = super().public()
            bridge = getattr(self.storage, "bridge", None)
            if bridge is None:
                return rows  # During construction plugins reconcile stored history by login id.
            selected = getattr(bridge.held, "selected", ())
            return bridge.visible([row for row in rows if row["id"] not in bridge.manual or row["id"] in selected])

    def credentials(self, login_id):
        bridge = getattr(self.storage, "bridge", None)
        if bridge is None:
            return super().credentials(login_id)
        return bridge.credentials(login_id)

    def record_app_rejection(self, saved, revision, started_at):
        """Return False if the rejection can no longer apply to the local login."""
        bridge = getattr(self.storage, "bridge", None)
        if bridge is None:
            return True
        with self.lock:
            source_id = bridge.sources.get(saved.id)
            if not source_id:
                return True  # Standalone activity account, no shared record.
            if (getattr(bridge.held, "source", None) != source_id
                    or self.get(saved.phone) is not saved or saved.credential_revision != revision):
                return False
            try:
                current = bridge.workspace.get("account", source_id, bridge.owner)
                if (current.get("id") != source_id or current.get("state") == "disabled"
                        or current.get("phone") != saved.phone or current.get("cookie") != saved.cookie
                        or current.get("sourceUpdatedAt") != bridge.sessions.get(saved.id)
                        or primary_material(current) != bridge.snapshots.get(saved.id)
                        or max(stamp(current.get("appVerifiedAt")), stamp(current.get("sourceUpdatedAt"))) > started_at):
                    return False
                record_app_rejection(bridge.workspace, bridge.owner, current)
                return True
            except WorkspaceError as error:
                logging.warning("活动主登录拒绝记录未写回（%s）", error.code)
                return error.code not in {"REVISION_CONFLICT", "NOT_FOUND"}


class AccountBridge:
    def __init__(self, storage, workspace, owner, unified, credential_cache):
        self.storage, self.workspace, self.owner, self.unified = storage, workspace, owner, unified
        self.sources = storage.load_activity_data("cookie-app-sources") or {}
        self.manual = set(storage.load_activity_data("cookie-app-manual") or [])
        self.revoked = set()
        self.credential_cache = credential_cache
        self.sessions = storage.load_activity_data("cookie-app-source-sessions") or {}
        self.snapshots = {}
        self.changed = False
        self.lock, self.held = unified.lock, local()
        self.local_phone_lock = unified.phone_lock
        unified.phone_lock = self.phone_lock
        storage.bridge = self

    @contextmanager
    def phone_lock(self, phone):
        with self.local_phone_lock(phone):
            record = self.unified.get(phone)
            source = self.sources.get(record.id) if record else None
            if not source or getattr(self.held, "source", None) == source:
                yield
                return
            source = self.sync_one(record.id)
            with self.workspace.lock("account:" + source):
                previous_source = getattr(self.held, "source", None)
                self.held.source = source
                try:
                    self.sync_one(record.id)
                    yield
                finally:
                    self.held.source = previous_source

    @staticmethod
    def context(source):
        context = copy.deepcopy(source.get("app_context") or {})
        if source.get("mobile_context"):
            context["mobile_capture"] = copy.deepcopy(source["mobile_context"])
        return context

    def source_index(self, *, confirmed_only=False):
        # 授权范围仍由已接入的账号决定。只用同一所有者的完整号码定位新会话。
        rows, latest = {}, {}
        # 历史批次会滚动淘汰。保留已绑定来源最后一次明确拒绝，直到同来源有更新的登录或核验。
        previous = {self.sources[identity]: session["appRejectedAt"]
                    for identity, session in self.sessions.items()
                    if identity in self.sources and isinstance(session, dict) and "appRejectedAt" in session}
        runs = self.workspace.list("credential_health", self.owner, limit=14)
        failed = health_rejections(runs, previous=previous)
        unconfirmed = {}
        if confirmed_only:
            # 结果不明时只阻止本次抢券，不能让其他活动把超时当成掉线。
            for run in runs:
                for item in run.get("results", []):
                    aid = item.get("accountId")
                    checked = stamp(item.get("startedAt")) or stamp(item.get("finishedAt"))
                    if item.get("state") != "valid" and not (item.get("state") == "login_required" and checked):
                        unconfirmed[aid] = max(unconfirmed.get(aid, 0), checked or float("inf"))
        accounts = self.workspace.list("account", self.owner, limit=None)
        now = time.time()
        for row in accounts:
            rejected = app_rejected_at(row, failed.get(row["id"]))
            if rejected:
                rows[row["id"]] = {**row, "_app_rejected_at": rejected}
                continue
            rows[row["id"]] = row
            phone = row.get("phone")
            if (self.verified(row, now) and unconfirmed.get(row["id"], 0) < stamp(row["appVerifiedAt"])
                    and (phone not in latest or self.rank(row) > self.rank(latest[phone]))):
                latest[phone] = row
        return rows, latest

    def verified_recharge_ids(self, ids: list[str]) -> set[str]:
        """只核对已选择的活动绑定，不在预热和执行之间切换来源或更新凭据。"""
        try:
            with self.lock:
                if not ids or self.unified.load_error or self.unified.warning:
                    return set()
                selected = set(ids) - self.revoked
                _, latest = self.source_index(confirmed_only=True)
                verified = set()
                for saved in self.unified.records.values():
                    if saved.id not in selected or saved.status != "active":
                        continue
                    source = latest.get(saved.phone)
                    if not source or self.sources.get(saved.id) != source["id"]:
                        continue
                    # 历史登录没有代次时间，仍须比对完整凭据，保活只更新核验时间可以继续。
                    if (self.sessions.get(saved.id) == source.get("sourceUpdatedAt")
                            and saved.cookie == source["cookie"] and saved.profile == (source.get("profile") or {})
                            and saved.app_context == self.context(source)):
                        verified.add(saved.id)
                return verified
        except Exception as error:
            logging.warning("周三任务无法核对账号来源，跳过本批次（%s）", type(error).__name__)
            return set()

    @staticmethod
    def verified(row, now):
        updated, verified = stamp(row.get("sourceUpdatedAt")), stamp(row.get("appVerifiedAt"))
        phone = row.get("phone")
        return (isinstance(phone, str) and re.fullmatch(r"1[3-9][0-9]{9}", phone)
                and re.fullmatch(r"[a-f0-9]{32}", row["id"])
                and isinstance(row.get("cookie"), str) and row["cookie"]
                and row.get("state") in ("ready", "app_ready")
                and (not row.get("sourceUpdatedAt") or updated > 0)
                and updated <= verified and 0 <= now - verified <= CHECK_WINDOW.total_seconds())

    @staticmethod
    def rank(source):
        # 旧版会话没有来源时间，仅在同为历史记录时按主 App 核验时间择优。
        return (stamp(source.get("sourceUpdatedAt")), stamp(source.get("appVerifiedAt")), source["id"])

    @staticmethod
    def preferred(source, latest):
        candidate = latest.get(source["phone"])
        if candidate and AccountBridge.rank(candidate) > AccountBridge.rank(source):
            return candidate
        return source

    def _available(self, latest):
        # 只读投影。不按掩码合并，也不把被撤销的绑定重新指向同号的另一条记录。
        occupied = {record.id for record in self.unified.records.values()} | self.sources.keys()
        return {row["id"]: row for phone, row in latest.items()
                if phone not in self.unified.records and row["id"] not in occupied}

    def registered(self):
        with self.lock:
            return self.visible(UnifiedLogins.public(self.unified))

    def visible(self, rows):
        available = [row for row in rows if row["id"] not in self.revoked]
        # Four upstream maintenance passes treat an absent login as a permanent
        # deletion. They need an inactive ID, never credentials or a usable row.
        if getattr(self.held, "retaining", False):
            existing = {saved.id for saved in self.unified.records.values()}
            available.extend({"id": identity, "status": "login_required", "logged_in": False}
                             for identity in self.revoked & existing)
        return available

    def preserve_histories(self, ext):
        def retaining(callback):
            @wraps(callback)
            def guarded(*args, **kwargs):
                previous = getattr(self.held, "retaining", False)
                self.held.retaining = True
                try:
                    return callback(*args, **kwargs)
                finally:
                    self.held.retaining = previous
            return guarded

        for slug in ("daily-gold", "seven-day"):
            entry = ext["platform_manager"].platforms.get(slug, {})
            scheduler = getattr(entry.get("controller"), "scheduler", None)
            if scheduler:
                scheduler.tick = retaining(scheduler.tick)

        recharge = ext["recharge_app"]
        weekly = recharge.extensions["scheduler"]
        weekly._sync_automatic = retaining(weekly._sync_automatic)
        read_daily = retaining(weekly.daily.snapshots)
        read_accounts = weekly.manager.snapshots

        def hidden():
            return self.revoked | self.manual if public_link() else self.revoked.copy()

        def daily_snapshot():
            snapshot = read_daily()
            excluded = hidden()
            for identity in snapshot["records"].keys() & excluded:
                snapshot["records"].pop(identity)
            snapshot["active"] = [aid for aid in snapshot["active"] if aid not in excluded]
            return snapshot

        def account_snapshot():
            excluded = hidden()
            with weekly.manager.lock:
                rows = [row for row in read_accounts() if row.get("login_id") not in excluded]
                tickets = {slot.id: slot.client.app_credential_revision for slot in weekly.manager.accounts.values()}
            # 主登录与充值日换票是两种证据。失效保留绑定，重新登录后仍须等待新一代换票。
            with self.lock:
                bound = {saved.id: saved for saved in self.unified.records.values() if saved.id in self.sources}
                for row in rows:
                    saved = bound.get(row.get("login_id"))
                    if not saved:
                        continue
                    ticket_revision = tickets.get(row["id"])
                    if saved.status == "login_required":
                        row.update(authenticated=False, session_status="login_required")
                    elif (row["authenticated"] or ticket_revision is not None) and ticket_revision != saved.credential_revision:
                        row.update(authenticated=False, session_status="restoring", error="")
            return rows

        weekly.daily.snapshots = daily_snapshot
        weekly.manager.snapshots = account_snapshot

        @recharge.before_request
        def reject_revoked_binding():
            # Some legacy actions address a recharge slot directly and could
            # otherwise reuse its cached session after the primary was disabled.
            excluded = hidden()
            data = request.get_json(silent=True) if request.method == "POST" else {}
            if not isinstance(data, dict):
                return
            if request.path == "/api/accounts/batch":
                ids = data.get("account_ids")
                if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
                    return
            elif request.path in ("/api/status", "/api/refresh", "/api/prizes", "/api/claim"):
                ids = [request.args.get("account_id") or data.get("account_id")]
            else:
                return
            logins = {weekly.manager.get(aid).pool_login_id for aid in ids}
            if logins & excluded:
                return {"code": "ACCOUNT_NOT_FOUND", "error": "来源账号已撤销，请重新选择。"}, 404
            with self.lock:
                if any(saved.id in logins and saved.id in self.sources and saved.status == "login_required"
                       for saved in self.unified.records.values()):
                    return {"code": "APP_LOGIN_REQUIRED", "error": "请先在账号中心更新登录。"}, 401

        @recharge.after_request
        def filter_dashboard(response):
            # The same response also contains maps keyed by slot id. Filter only
            # the outgoing copy, leaving the scheduler and archived receipts intact.
            if request.path != "/api/accounts" or response.status_code != 200 or not response.is_json:
                return response
            excluded = hidden()
            with weekly.manager.lock:
                slots = {slot.id for slot in weekly.manager.accounts.values() if slot.pool_login_id in excluded}
            if slots:
                data = response.get_json()
                data["diagnostic_account_ids"] = sorted(set(data["diagnostic_account_ids"]) - slots)
                for identity in slots:
                    data["jobs"].pop(identity, None)
                    for run in data["diagnostics"]:
                        run.get("results", {}).pop(identity, None)
                response.set_data(recharge.json.dumps(data))
            return response

    def directory(self):
        with self.lock:
            _, latest = self.source_index()
            accounts = self.registered()
            for account in accounts:
                if account["id"] in self.manual:
                    account["manualOnly"] = True
            for source in self._available(latest).values():
                # Never feed even a temporary credential into a browser-facing object.
                checked = stamp(source["appVerifiedAt"])
                login = SavedLogin(source["id"], source["phone"], "", {}, "",
                                   created_at=stamp(source.get("sourceUpdatedAt")) or checked, checked_at=checked)
                accounts.append({**login.public(), "manualOnly": True})
            return accounts

    def select(self, identities):
        """Materialize only IDs explicitly used in this activity, never the whole directory."""
        if not isinstance(identities, list) or not 0 < len(identities) <= 200 or not all(isinstance(i, str) for i in identities):
            return
        with self.lock:
            known = {record.id for record in self.unified.records.values()}
            requested = set(identities) - known
            if requested:
                _, latest = self.source_index()
                available = self._available(latest)
                if not requested <= available.keys():
                    return  # The host rejects missing, foreign, or stale IDs.
                # Mark before saving logins. A crash must never enlarge an old all-account job.
                manual = self.manual | requested
                self.storage.save_activity_data("cookie-app-manual", sorted(manual))
                self.manual = manual
                for identity in dict.fromkeys(identities):
                    if identity in requested:
                        self.bind(available[identity])
                self.save_changes()
            self.held.selected = set(identities)

    def bind(self, source):
        phone = source["phone"]
        saved = self.unified.get(phone)
        if saved is None:
            saved = SavedLogin(id=source["id"], phone=phone, cookie=source["cookie"], profile={}, token="")
            self.unified.records[phone] = saved
        self.apply_source(saved, source)

    def attach(self, account_ids):
        if not isinstance(account_ids, list) or not account_ids or len(account_ids) > 200:
            raise WorkspaceError("请选择要接入活动服务的账号", "INVALID_ACCOUNTS", 400)
        with self.lock:
            rows, latest = self.source_index()
            sources = [rows.get(identity) for identity in dict.fromkeys(account_ids)]
            if any(source is None for source in sources):
                raise WorkspaceError("来源账号不存在", "NOT_FOUND", 404)
            if any(source["state"] == "disabled" for source in sources):
                raise WorkspaceError("所选账号已停用", "ACCOUNT_DISABLED", 403)
            for requested in sources:
                self.bind(self.preferred(requested, latest))
            self.save_changes()
        return self.unified.public()

    def save_changes(self):
        if not self.changed:
            return
        # 工作台更新同步到活动库，避免重启后还原旧票和旧状态。此时不要反向写回工作台。
        self.held.pulling = True
        try:
            self.unified.save()
            if self.unified.warning or self.unified.load_error:
                raise LoginStorageError("活动账号更新未能持久化，请重试。")
            self.storage.save_activity_data("cookie-app-sources", self.sources)
            self.storage.save_activity_data("cookie-app-source-sessions", self.sessions)
            self.changed = False
        finally:
            self.held.pulling = False

    def forget_tickets(self, saved):
        # 部分活动以登录 id 为键，部分活动只有手机号。两种缓存都不能沿用旧会话。
        self.credential_cache.forget(saved.id)
        self.credential_cache.forget(saved.phone)
        saved.token = ""

    def apply_source(self, saved, source):
        identity = saved.id
        previous = self.sources.get(identity)
        rejected = source.get("_app_rejected_at")
        # 失效与恢复都换代，即使核验前后的 cookie 相同，也不能接受旧活动票或迟到的写入。
        session = {"appRejectedAt": rejected} if rejected else source.get("sourceUpdatedAt")
        material = primary_material(source)
        context = self.context(source)
        profile = source.get("profile") or {}
        replaced = previous != source["id"] or self.sessions.get(identity) != session
        if (replaced or saved.cookie != source["cookie"] or saved.app_context != context or saved.profile != profile
                or (rejected and (saved.status != "login_required" or saved.token))):
            self.changed = True
            self.forget_tickets(saved)
            saved.cookie, saved.profile, saved.app_context = source["cookie"], copy.deepcopy(profile), context
            saved.credential_revision = max(saved.credential_revision if previous else 0,
                                            self.unified.credential_revisions.get(saved.phone, 0)) + 1
            saved.status, saved.checked_at = "active", 0
            saved.message = "已同步工作台缓存，活动资格以官方响应为准"
        if rejected:
            saved.status, saved.checked_at = "login_required", rejected
            saved.message = "主 App 登录已失效，请在账号中心更新登录。"
        self.unified.credential_revisions[saved.phone] = saved.credential_revision
        self.snapshots[identity] = material
        if replaced:
            self.sessions[identity] = session
            self.sources[identity] = source["id"]
        return rejected

    def sync_one(self, identity, index=None):
        with self.lock:
            source_id = self.sources.get(identity)
            saved = self.unified.get_id(identity)
            if saved is None:
                return
            if not source_id:
                if identity in self.manual:
                    raise AppCredentialError("来源账号已删除，请更新账号。", login_required=True)
                return
            held = getattr(self.held, "source", None)
            if held:
                if held != source_id:
                    raise WorkspaceError("账号已更新，请重试。", "STALE_SESSION", 409)
                try:
                    source = self.workspace.get("account", source_id, self.owner)
                except WorkspaceError as exc:
                    if exc.status != 404:
                        raise
                    source = None
                if source and (rejected := app_rejected_at(source)):
                    source = {**source, "_app_rejected_at": rejected}
                latest = {}
            else:
                rows, latest = index or self.source_index()
                source = rows.get(source_id)
            deleted = not source or source.get("phone") != saved.phone
            disabled = not deleted and source.get("state") == "disabled"
            current = None if deleted or disabled else self.preferred(source, latest)
            unverified = current and identity in self.manual and not current.get("_app_rejected_at") and (
                not self.verified(current, time.time()) if held else latest.get(saved.phone) is not current)
            if deleted or disabled or unverified:
                self.revoked.add(identity)
                if saved.status != "login_required" or saved.token:
                    self.forget_tickets(saved)
                    self.changed = True
                if self.sessions.get(identity) != "revoked":
                    self.sessions[identity] = "revoked"
                    self.changed = True
                saved.status = "login_required"
                saved.message = "来源账号已停用。" if disabled else "来源账号已删除，请在工作台重新接入。"
                if unverified:
                    saved.message = "主 App 核验已过期，请先更新账号。"
                if index is None:
                    self.save_changes()
                raise AppCredentialError(saved.message, login_required=True)
            self.revoked.discard(identity)
            rejected = self.apply_source(saved, current)
            if index is None:
                self.save_changes()
            if rejected:
                raise AppCredentialError(saved.message, code="APP_LOGIN_REQUIRED", login_required=True)
            return self.sources[identity]

    def sync(self):
        with self.lock:
            if not self.sources:
                return 0
            index = self.source_index()
            synced = 0
            for identity in tuple(self.sources):
                try:
                    if self.sync_one(identity, index):
                        synced += 1
                except AppCredentialError:
                    continue
            self.save_changes()
            return synced

    def credentials(self, identity):
        with self.lock:
            self.sync_one(identity)
            return UnifiedLogins.credentials(self.unified, identity)

    def persist(self, accounts):
        for account in accounts:
            source_id = self.sources.get(account["id"])
            previous = self.snapshots.get(account["id"])
            if not source_id or previous is None:
                continue
            context = copy.deepcopy(account.get("app_context") or {})
            mobile = context.pop("mobile_capture", None)
            proposed = {"cookie": account["cookie"], "profile": account.get("profile") or {},
                        "app_context": context or previous.get("app_context"),
                        "mobile_context": mobile or previous.get("mobile_context")}
            if proposed == previous:
                continue
            with self.commit_lock(source_id):
                current = self.workspace.get("account", source_id, self.owner)
                if (current.get("state") == "disabled" or current.get("phone") != account["phone"]
                        or current.get("sourceUpdatedAt") != self.sessions.get(account["id"])
                        or primary_material(current) != previous):
                    raise LoginStorageError("工作台凭据已在其他任务更新，请刷新账号后重试。")
                current.update(proposed)
                refreshed = context.get("refreshed_at")
                before = (previous.get("app_context") or {}).get("refreshed_at") or 0
                if (isinstance(refreshed, (float, int)) and isinstance(before, (float, int))
                        and refreshed > max(before, stamp(current.get("appVerifiedAt")), stamp(current.get("appRejectedAt")))
                        and 0 <= time.time() - refreshed <= 120):
                    current["appVerifiedAt"] = datetime.fromtimestamp(refreshed, timezone.utc).isoformat()
                    current.pop("appRejectedAt", None)
                else:
                    current.pop("appVerifiedAt", None)
                self.workspace.put("account", source_id, self.owner, current,
                                   state=current["state"], revision=current["revision"])
                self.snapshots[account["id"]] = copy.deepcopy(proposed)

    @contextmanager
    def commit_lock(self, source_id):
        if getattr(self.held, "source", None) == source_id:
            yield
        else:
            with self.workspace.lock("account:" + source_id):
                yield
