"""仅向本机 Node 网关提供服务；不启动上游 Flask 应用。"""
import hmac
import json
import os
import secrets
from pathlib import Path
import re
import sys
import time

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(1, str(Path(__file__).resolve().parent.parent / "vendor"))

if __name__ == '__main__':
    sys.path.insert(0, str(ROOT / 'deploy'))
    from direct_network import install
    install(service="workspace")

from flask import Flask, Response, jsonify, request, stream_with_context
from waitress import serve
from app_login import AppLoginError
from lingxi_client import LingxiError
if __name__ == "__main__":
    from lingxi_transport import install as install_lingxi_transport
    install_lingxi_transport()
from store import CAMPAIGN_WARMUP_SECONDS, Store, TASK_WARMUP_SECONDS, WorkspaceError, now_iso
from engine import Engine, public_account
from campaign import Campaigns, source_exclusion
from campaign_records import CampaignRecords
from credential_health import CredentialHealth
from activity_directory import activity_directory, read_local
from task_fields import local_now
from activity_ledger_view import read_ledger
from activity_reports import ActivityReports
from captcha import proxy as captcha_proxy
from mobile_capture import extract_mobile_captures
from http_transport import RequestException
from capture_sync import module_sms, publish_rejection, save_capture, session_fingerprint, sync_activities, sync_verified, verified_session
from pool_removal import admin_directory, remove_number
from welfare_authorization import register_welfare_authorization
from werkzeug.exceptions import RequestEntityTooLarge

HTTP_THREADS = 64


def create_app(config, store=None, engine=None):
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = 64 * 1024
    store = store or Store(config, on_app_rejected=publish_rejection)
    engine = engine or Engine(store, config["serviceKey"])
    last_recovery = 0
    campaigns = Campaigns(engine)
    health = CredentialHealth(engine, campaigns)
    reports = ActivityReports(campaigns, health, config, ROOT)
    register_welfare_authorization(app, engine, store)

    @app.before_request
    def authorize():
        if request.remote_addr not in ("127.0.0.1", "::1") or request.headers.get("Origin"):
            raise WorkspaceError("仅允许本机协议网关访问", "FORBIDDEN", 403)
        supplied = request.headers.get("X-Workspace-Service", "")
        if not hmac.compare_digest(supplied, config["serviceKey"]):
            raise WorkspaceError("内部服务认证失败", "UNAUTHORIZED", 401)
        if not request.path.startswith("/internal/") and not re.fullmatch(r"[A-Za-z0-9_:-]{1,128}", request.headers.get("X-Workspace-Owner", "")):
            raise WorkspaceError("缺少有效的账号主体", "UNAUTHORIZED", 401)
        if request.path in ("/v1/accounts/import-har/preview", "/v1/accounts/import-har", "/internal/accounts/module-login"):
            request.max_content_length = 600 * 1024

    @app.after_request
    def private(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    def owner():
        return request.headers["X-Workspace-Owner"]

    def body():
        value = request.get_json(silent=True)
        if not isinstance(value, dict):
            raise WorkspaceError("请求必须为 JSON 对象")
        return value

    @app.errorhandler(Exception)
    def error(exc):
        if isinstance(exc, RequestEntityTooLarge):
            return jsonify(ok=False, message="登录记录过大，请只导出一次 App 启动过程。", errorCode="CAPTURE_TOO_LARGE"), 413
        if isinstance(exc, WorkspaceError):
            return jsonify(ok=False, message=str(exc), errorCode=exc.code), exc.status
        if isinstance(exc, RequestException):
            return jsonify(ok=False, message="灵犀授权验证连接失败，已保存的缓存仍保留，请稍后核对授权。", errorCode="UPSTREAM_NETWORK"), 502
        if isinstance(exc, AppLoginError):
            code = str(exc.code or "APP_LOGIN_FAILED")
            code = code if re.fullmatch(r"[A-Za-z0-9_-]{1,32}", code) else "APP_LOGIN_FAILED"
            return jsonify(ok=False, message=str(exc), errorCode=code, retryAfter=exc.retry_after), 429 if exc.retry_after else 422
        if isinstance(exc, LingxiError):
            return jsonify(ok=False, message="原生登录态未被灵犀接受，请重新验证" if exc.authentication else "灵犀服务暂不可用，请稍后重试", errorCode="LOGIN_REQUIRED" if exc.authentication else "UPSTREAM_ERROR"), 422 if exc.authentication else 502
        # 不返回上游响应、数据库连接串、异常参数或堆栈。
        return jsonify(ok=False, message="工作台服务暂不可用", errorCode="WORKSPACE_UNAVAILABLE"), 503

    @app.get("/v1/status")
    def status():
        with store.connect() as db:
            db.execute("SELECT 1 FROM ws_documents LIMIT 1")
        return jsonify(ok=True, data={"available": True, "protocolRevision": "ecb1431387a8", "scheduler": {"concurrency": 16, "threads": HTTP_THREADS, "warmupSeconds": TASK_WARMUP_SECONDS, "campaignWarmupSeconds": CAMPAIGN_WARMUP_SECONDS, "pollMilliseconds": 1000}, "capabilities": ["sms", "snapshot", "chat", "scheduled_chat", "mobile_har", "readonly_cards", "parallel_scheduled_chat", "weekly_commands"]})

    @app.get("/v1/admin-activity-ledger/<slug>/<int:page>")
    def admin_activity_ledger(slug, page):
        if not 1 <= page <= 99999 or not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", slug):
            raise WorkspaceError("活动或页码无效")
        return jsonify(ok=True, data=read_ledger(engine, owner(), config, ROOT, slug, page))

    @app.get("/v1/admin-activity-logs/<slug>/<int:page>/<day>/<phone>")
    def admin_activity_logs(slug, page, day, phone):
        if (not 1 <= page <= 99999 or slug == "all" or not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", slug)
                or not re.fullmatch(r"any|[0-9]{4}-[0-9]{2}-[0-9]{2}", day)
                or not re.fullmatch(r"any|[0-9]{1,4}", phone)):
            raise WorkspaceError("日志查询条件无效")
        filters = dict(mode="logs", day="" if day == "any" else day, phone="" if phone == "any" else phone)
        return jsonify(ok=True, data=read_ledger(engine, owner(), config, ROOT, slug, page, logs=filters))

    @app.get("/v1/admin-number-pool")
    def admin_number_pool():
        evidence = activity_directory(engine, owner(), config, ROOT)
        return jsonify(ok=True, data=admin_directory(engine, health, owner(), evidence))

    @app.delete("/v1/admin-number-pool/<identity>")
    def delete_number(identity):
        return jsonify(ok=True, data=remove_number(engine, health, owner(), identity, body(), config, ROOT))

    @app.get("/v1/number-pool")
    def number_pool():
        return jsonify(ok=True, data=health.directory(owner()))

    @app.get("/v1/accounts")
    def accounts():
        return jsonify(ok=True, data={"accounts": [public_account(v) for v in store.list("account", owner(), limit=None)]})

    @app.get("/v1/accounts/<identity>")
    def account(identity):
        return jsonify(ok=True, data={"account": public_account(engine.account(owner(), identity))})

    @app.post("/v1/auth/sms")
    def sms():
        return jsonify(ok=True, data=engine.sms(owner(), body().get("phone")))

    def account_result(result, sync, initial=None):
        # 即使灵犀授权暂时失败，已核验的主登录也要立即交给共享模块。
        if sync:
            outcome = initial
            if outcome is None or outcome.get("ok"):
                try:
                    outcome = sync_verified(ROOT, engine, owner(), result) or outcome
                except WorkspaceError:
                    outcome = {"ok": False, "message": "主会话已变化，请刷新核对最新状态。"}
            if outcome is not None:
                result["moduleSync"] = outcome
        activity_sync = sync_activities(config, owner())
        if activity_sync is not None:
            result["activitySync"] = activity_sync
        return jsonify(ok=True, data=result)

    @app.post("/v1/auth/login")
    def login():
        value = body()
        return account_result(engine.login(owner(), value), value.get("syncModules") is True)

    @app.post("/v1/auth/challenge")
    def challenge():
        value = body()
        key = engine.account_id(owner(), str(value.get('phone', '')))
        pending = engine.pending.get(key)
        if not pending or pending['attemptId'] != value.get('attemptId') or not pending['session'].slider_required:
            raise WorkspaceError('当前没有待完成的官方滑块验证', 'NO_CHALLENGE', 409)
        return jsonify(ok=True, data={'available': True})

    @app.post("/v1/captcha/proxy")
    def captcha_resource():
        return jsonify(ok=True, data=captcha_proxy(body()))

    @app.post("/v1/accounts/link")
    def link():
        return jsonify(ok=True, data=engine.link(owner(), body()))

    def captured_accounts(value, include_entries=False):
        raw = json.dumps(value.get("capture"), ensure_ascii=False, separators=(",", ":")).encode()
        if len(raw) > 512 * 1024:
            raise WorkspaceError("登录记录超过 512 KB，请重新导出。", "CAPTURE_TOO_LARGE", 413)
        return extract_mobile_captures(raw, include_entries=include_entries)

    @app.post("/v1/accounts/import-har/preview")
    def preview_capture():
        accounts = captured_accounts(body())
        previews = [{"id": engine.account_id(owner(), item["phone"] + ":mobile-capture"),
                     "phoneMasked": item["phone"][:3] + "****" + item["phone"][-4:],
                     "appVersion": str(item["mobile_context"]["envelope"].get("cv", ""))[:30],
                     "encryptionVersion": item["mobile_context"]["version"]} for item in accounts]
        return jsonify(ok=True, data={"accounts": previews})

    def verify_capture(identity, revision):
        # 只读取当前主体、同一账号来源的核验结果，不跨来源拼接两种授权。
        subject = owner()

        def source():
            return next((row for number in health.directory(subject)["numbers"]
                         for row in number["sources"] if row["id"] == identity), {})

        current = source()
        try:
            app_current = current.get("health") == "valid" and bool(current.get("appVerifiedAt"))
            account = engine.verify_capture(subject, identity, revision, app_current=app_current)
            verified = True
        except (AppLoginError, LingxiError, RequestException):
            account = public_account(engine.account(subject, identity))
            verified = False
        status = source()
        app_ok = status.get("health") == "valid"
        ok = verified and app_ok and status.get("lingxi") == "valid" and status.get("state") == "ready"
        result = {"ok": ok, "appOk": app_ok}
        if not ok:
            result["message"] = ("App 已验证，灵犀换票未通过，请稍后重试。" if app_ok else
                                 "缓存已保存，App 会话未通过核验，请在官方 App 核对登录状态。")
        return {"account": account, "verification": result}

    @app.post("/internal/accounts/module-login")
    def module_login():
        # 仅供本机共享模块在官方登录成功后调用，不再次登录，也不向模块回送同步请求。
        value = body()
        subject = request.headers.get("X-Workspace-Owner", "")
        if (not re.fullmatch(r"[A-Za-z0-9_:-]{1,128}", subject)
                or subject != value.get("workspaceOwner") or subject.startswith("portal:")
                or not isinstance(value.get("expectedPhone"), str)
                or not re.fullmatch(r"1[3-9][0-9]{9}", value["expectedPhone"])
                or not isinstance(value.get("sourceUpdatedAt"), str)):
            raise WorkspaceError("共享账号主体或号码不正确。", "INVALID_SESSION", 400)
        if "capture" in value:
            captures = captured_accounts(value)
            if len(captures) != 1 or captures[0]["phone"] != value["expectedPhone"] or "session" in value:
                raise WorkspaceError("登录记录与号码不匹配。", "INVALID_SESSION", 422)
            account = engine.import_mobile_capture(subject, captures[0], source_updated_at=value["sourceUpdatedAt"])
            result = verify_capture(account["id"], account["revision"])
        else:
            result = module_sms(engine, subject, value)
        account = result["account"]
        current = engine.account(subject, account["id"])
        if current["revision"] != account["revision"]:
            raise WorkspaceError("共享账号已再次更新。", "STALE_SESSION", 409)
        data = {"verification": result["verification"], "fingerprint": session_fingerprint(current),
                "activitySync": sync_activities(config, subject)}
        if "capture" in value:
            data["verifiedSession"] = verified_session(subject, current)
        return jsonify(ok=True, data=data)

    @app.post("/v1/accounts/import-har")
    def import_capture():
        value = body()
        sync = value.get('syncModules') is True
        credentials = next((item for item in captured_accounts(value, include_entries=sync) if engine.account_id(owner(), item["phone"] + ":mobile-capture") == value.get("selectionId")), None)
        if credentials is None:
            raise WorkspaceError("请先预览并选择当前 HAR 中的号码。", "CAPTURE_SELECTION_REQUIRED", 422)
        account, initial = save_capture(ROOT, engine, owner(), credentials, sync=sync)
        if value.get('deferVerification') is True:
            result = {"account": account, "verification": {"ok": False, "pending": True}}
            if initial is not None:
                result["moduleSync"] = initial
            return account_result(result, False)
        if value.get("verifyMobileSession") is True:
            return account_result(verify_capture(account["id"], account["revision"]), sync, initial)
        try:
            result = engine.refresh(owner(), account["id"])
            return account_result({**result, "verification": {"ok": True}}, sync, initial)
        except (AppLoginError, LingxiError, WorkspaceError, RequestException):
            # 导入已完成；不将换票失败伪装成导入失败，不透传上游正文。
            current = public_account(engine.account(owner(), account["id"]))
            return account_result({"account": current, "verification": {"ok": False, "message": "缓存已加密保存，灵犀换票暂未通过。请在账号列表重新验证；官方要求重新登录时需更新抓包。"}}, sync, initial)

    @app.post("/v1/accounts/<identity>/refresh")
    def refresh(identity):
        value = request.get_json(silent=True)
        sync = isinstance(value, dict) and value.get("syncModules") is True
        if isinstance(value, dict) and value.get("verifyMobileSession") is True:
            return account_result(verify_capture(identity, value.get("revision")), sync)
        return account_result(engine.refresh(owner(), identity), sync)

    @app.delete("/v1/accounts/<identity>")
    def remove(identity):
        return jsonify(ok=True, data=engine.remove(owner(), identity))

    @app.get("/v1/lingxi/conversations")
    def conversations():
        values = store.list("conversation", owner())
        for value in values:
            value.pop("sessionId", None)
        return jsonify(ok=True, data={"conversations": values})

    @app.post("/v1/lingxi/conversations")
    def create_conversation():
        value = engine.create_conversation(owner(), body().get("accountId"))
        value.pop("sessionId", None)
        return jsonify(ok=True, data={"conversation": value})

    @app.get("/v1/lingxi/conversations/<cid>")
    def conversation(cid):
        value = store.get("conversation", cid, owner())
        value.pop("sessionId", None)
        return jsonify(ok=True, data={"conversation": value})

    @app.get("/v1/lingxi/conversations/<cid>/messages")
    def messages(cid):
        return jsonify(ok=True, data={"messages": engine.messages(owner(), cid)})

    @app.post("/v1/lingxi/conversations/<cid>/messages")
    def send(cid):
        value = body()
        stream = engine.stream(owner(), cid, value.get("message"), value.get("requestId"))
        # 在返回 HTTP 200 前先处理访问/并发/参数校验。
        first = next(stream)
        def events():
            try:
                yield "data: " + json.dumps(first, ensure_ascii=False) + "\n\n"
                for event in stream:
                    yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"
            finally:
                stream.close()
        return Response(stream_with_context(events()), content_type="text/event-stream; charset=utf-8", headers={"X-Accel-Buffering": "no"})

    @app.post("/v1/lingxi/conversations/<cid>/stop")
    def stop(cid):
        return jsonify(ok=True, data=engine.stop(owner(), cid))

    @app.get("/v1/lingxi/tasks")
    def tasks():
        return jsonify(ok=True, data={"tasks": store.list("task", owner())})

    @app.post("/v1/lingxi/tasks")
    def create_task():
        return jsonify(ok=True, data={"task": engine.create_task(owner(), body())})

    @app.post("/v1/lingxi/tasks/<tid>/stop")
    def stop_task(tid):
        return jsonify(ok=True, data={"task": engine.stop_task(owner(), tid)})

    @app.post("/v1/lingxi/tasks/<tid>/run")
    def run_task(tid):
        return jsonify(ok=True, data=engine.run_task(owner(), tid))

    @app.post("/v1/lingxi/tasks/<tid>/prepare")
    def prepare_task(tid):
        return jsonify(ok=True, data=engine.prepare_task(owner(), tid))

    @app.get("/v1/lingxi/campaign/accounts")
    def campaign_accounts():
        # 同一个来源的状态和补验版本必须来自同一次读取，不能拼接活动模块的授权。
        checked_at = now_iso()
        numbers = []
        for number in health.directory(owner())["numbers"]:
            sources = []
            for source in number["sources"]:
                reason = source_exclusion(source)
                can_verify = ((source["kind"] == "mobile_cache" or bool(source.get("smsSession"))) and bool(source["revision"])
                              and source["state"] not in ("disabled", "login_required")
                              and "login_required" not in (source["health"], source["lingxi"])
                              and "unconfirmed" in (source["health"], source["lingxi"]))
                sources.append({"id": source["id"], "credentialKind": source["kind"],
                                "revision": source["revision"], "canVerify": can_verify,
                                "appCheckUntil": source.get("appCheckUntil"),
                                "lingxiCheckUntil": source.get("lingxiCheckUntil"),
                                "eligible": reason is None, "reason": reason})
            numbers.append({"phoneMasked": number["phoneMasked"], "sources": sources})
        return jsonify(ok=True, data={"checkedAt": checked_at, "numbers": numbers})

    @app.get("/v1/lingxi/campaign")
    def campaign_view():
        return jsonify(ok=True, data=campaigns.view(owner()))

    @app.post("/v1/lingxi/campaign/read")
    def read_campaign():
        return jsonify(ok=True, data=CampaignRecords(campaigns, owner()).read(body()))

    @app.post("/v1/lingxi/campaign")
    def campaign_save():
        return jsonify(ok=True, data=campaigns.save(owner(), body()))

    @app.post("/v1/lingxi/campaign/enabled")
    def campaign_enabled():
        return jsonify(ok=True, data=campaigns.set_enabled(owner(), body()))

    @app.post("/v1/lingxi/campaign/phrase-for-date")
    def campaign_phrase_for_date():
        return jsonify(ok=True, data=campaigns.phrase_for_date(owner(), body()))

    @app.post("/v1/lingxi/campaign/phrase")
    def campaign_phrase():
        return jsonify(ok=True, data=campaigns.save_phrase(owner(), body()))

    @app.post("/v1/lingxi/campaign/test")
    def campaign_test():
        return jsonify(ok=True, data=campaigns.test_send(owner(), body()))

    @app.post("/v1/lingxi/campaign/test-all")
    def campaign_test_all():
        return jsonify(ok=True, data=campaigns.test_send_all(owner(), body()))

    @app.post("/v1/lingxi/campaign/query-prizes")
    def campaign_query_prizes():
        return jsonify(ok=True, data=campaigns.query_prizes(owner(), body()))

    @app.post("/v1/lingxi/campaign/test-notification")
    def campaign_test_notification():
        campaigns.enqueue(owner(), "test-" + secrets.token_hex(8), "灵犀口令推送测试", "138****0000 | 未记录 | 未记录 | 这是一条推送格式测试，不会向运营商发送口令。", manual=True)
        return jsonify(ok=True, data={"queued": True})

    @app.post("/internal/campaigns")
    def campaign_tick():
        for subject in store.campaign_owners():
            try:
                campaigns.tick(subject)
            except WorkspaceError as exc:
                if exc.code != "BUSY":
                    raise
        return jsonify(ok=True, data={"updated": True})

    @app.post("/internal/activity-reports")
    def report_tick():
        subject = request.headers.get("X-Workspace-Owner", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", subject):
            raise WorkspaceError("缺少有效的管理账号", "FORBIDDEN", 403)
        reports.tick(subject, legacy=body().get("legacy", []))
        return jsonify(ok=True, data={"updated": True})

    @app.get("/internal/notifications")
    def notifications():
        return jsonify(ok=True, data={"notifications": store.pending_notifications()})

    @app.get("/internal/credential-health/due")
    def due_health():
        return jsonify(ok=True, data={"owners": [subject for subject in store.account_owners() if health.due(subject)]})

    @app.get("/v1/credential-health")
    def health_status():
        return jsonify(ok=True, data=health.view(owner()))

    def recharge_busy(subject):
        now = local_now()
        if now.weekday() != 2:
            return False
        try:
            window = read_local(config["port"] + 1, "/integration/recharge-window", {
                "X-Workspace-Service": config["serviceKey"], "X-Workspace-Owner": subject})
            if type(window["busy"]) is not bool:
                raise ValueError("invalid window status")
            return window["busy"]
        except Exception as exc:
            app.logger.warning("周三抢券窗口状态不可用，按默认时间避让（%s）", type(exc).__name__)
            return now.hour == 8 and now.minute == 0

    @app.post("/v1/credential-health/run")
    def health_run():
        options = body()
        manual = options.get("manual") is True
        # 网关逐个处理到期主体，实际轮换凭据前再判断。暂缓时不写检查记录，下轮仍会到期。
        if not manual and recharge_busy(owner()):
            return jsonify(ok=True, data={"run": None, "deferred": True})
        collect = (lambda: activity_directory(engine, owner(), config, ROOT)) if options.get("includeModules") is True else None
        return jsonify(ok=True, data={"run": health.run(owner(), manual=manual, collect=collect)})

    @app.post("/v1/notifications/<identity>/claim")
    def claim_notification(identity):
        with store.lock("notification:" + identity + ":" + owner()):
            notice = store.get("notification", identity, owner())
            if notice["state"] != "pending":
                return jsonify(ok=True, data={"claimed": False})
            store.put("notification", identity, owner(), notice, state="submitting", revision=notice["revision"])
            return jsonify(ok=True, data={"claimed": True})

    @app.post("/v1/notifications/<identity>/finish")
    def finish_notification(identity):
        notice = store.get("notification", identity, owner())
        if notice["state"] == "submitting":
            result = body()
            submitted = result.get("submitted") is True
            notice["deliveryMessage"] = str(result.get("deliveryMessage") or ("PushPlus 已受理" if submitted else "推送结果待核对"))[:300]
            store.put("notification", identity, owner(), notice, state="submitted" if submitted else "unknown", revision=notice["revision"])
        return jsonify(ok=True, data={"updated": True})

    @app.get("/internal/due")
    def due():
        nonlocal last_recovery
        if time.monotonic() - last_recovery >= 60:
            store.recover()
            last_recovery = time.monotonic()
        return jsonify(ok=True, data={"tasks": store.due()})

    return app


if __name__ == "__main__":
    config = json.loads(Path(os.environ.get("WORKSPACE_CONFIG", ROOT / ".workspace/config.json")).read_text())
    app = create_app(config)
    serve(app, host="127.0.0.1", port=config.get("port", 3117), threads=HTTP_THREADS, channel_timeout=150, ident="workspace")
