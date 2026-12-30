"""Loopback-only host for the pinned upstream application and its schedulers."""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import secrets
import sys
from threading import RLock
import time

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
os.environ["LINGXI_EMBEDDED"] = "1"
os.environ["LINGXI_DATA_DIR"] = str(ROOT / ".workspace/activities")
sys.path[:0] = [str(HERE), str(HERE / "vendor"), str(ROOT / "integrations/lingxi-workspace/server")]

sys.path.insert(0, str(ROOT / 'deploy'))
if __name__ == '__main__':
    from direct_network import install
    install(service="activities")

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from werkzeug.wrappers import Request, Response
from waitress import serve
from store import Store, WorkspaceError
from capture_sync import publish_rejection
import transport
import mobile_session

transport.install()
mobile_session.install()
import app as activity_host
from bridge import AccountBridge, ActivityLogins, ActivityStorage
from account_scope import adapt_account_controls, configure_activity_accounts
from manual_activity_log import register_manual_activity_logs
from activities.coc_client import CocError
import net_age


def require_manual_slider(*_args, **_kwargs):
    raise CocError("此步骤需要人工完成官方滑块验证。", "MANUAL_VERIFICATION_REQUIRED", 422)


net_age.slide_position = require_manual_slider
activity_host.UnifiedLogins = ActivityLogins

REVISION = "2525b0ff49d1"
PANEL_MESSAGE = (HERE / "vendor/static/panel_message.js").read_text(encoding="utf-8")
CLIENT_REVISION = hashlib.sha256(PANEL_MESSAGE.encode() + (HERE / "client.js").read_bytes() + (HERE / "panel.css").read_bytes()).hexdigest()[:12]
PREFIX = "/api/workspace/activities-app"
ROOTS = "api|static|activities|recharge|accounts|lingxi|checkin|star-day|net-age|monthly-coupon|coupons|mobile-rights|member-benefits|information|bills|platforms|seven-day|daily-gold|coupon-verification|favicon.ico|access"
URL_ROOT = re.compile(r'(?<=[\"\'`=(])/(?!/)(?:(?:' + ROOTS + r')(?=[/\"\'`?#\s<>])|(?=[\"\'`?#]))')
PHONE = re.compile(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)")


def safe_text(message):
    return PHONE.sub(r"\1****\2", str(message))[:300]


def rewrite_urls(content, prefix, *, recharge_static=False):
    def replace(match):
        if recharge_static and match.group() in ("/api", "/static", "/"):
            return match.group()
        return prefix + "/" + match.group()[1:]
    return URL_ROOT.sub(replace, content)


class ActivityRuntime:
    def __init__(self, config, owner, workspace):
        self.owner, self.workspace = owner, workspace
        digest = hashlib.sha256(owner.encode()).hexdigest()[:24]
        directory = ROOT / ".workspace/activities" / digest
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        key = hmac.new(base64.b64decode(config["encryptionKey"]), ("activities:" + owner).encode(), hashlib.sha256).digest()
        cipher, aad = AESGCM(key), ("cookie-app-activities-v1:" + owner).encode()

        def protect(payload):
            nonce = secrets.token_bytes(12)
            return nonce + cipher.encrypt(nonce, payload, aad)

        def unprotect(payload):
            return cipher.decrypt(payload[:12], payload[12:], aad)

        self.storage = ActivityStorage(directory / "activities.sqlite3", protect=protect, unprotect=unprotect)
        self.app = activity_host.create_app(enable_recharge=True, storage=self.storage, recharge_data_dir=directory / "recharge")
        secret = hmac.new(config["serviceKey"].encode(), owner.encode(), hashlib.sha256).hexdigest()
        self.app.config.update(SECRET_KEY=secret, SESSION_COOKIE_NAME="lxact_" + digest, SESSION_COOKIE_SECURE=True)
        recharge = self.app.extensions["recharge_app"]
        recharge.add_template_global(True, name="panel_messages_embedded")
        recharge.config.update(SECRET_KEY=secret, SESSION_COOKIE_NAME="lxact_r_" + digest, SESSION_COOKIE_SECURE=True)
        self.app.extensions["coupon_uses"].recharge_captcha = None
        self.bridge = AccountBridge(self.storage, workspace, owner, self.app.extensions["unified_logins"],
                                    self.app.extensions["credential_cache"])
        self.bridge.sync()
        configure_activity_accounts(self.app, self.bridge)
        register_manual_activity_logs(self.app, self.storage, self.app.extensions["unified_logins"].get_id)
        self.app.extensions["feature_control"].set_enabled("lingxi", False)
        self.running = False
        self.lock = RLock()
        from weekly_recharge import WeeklyRecharge
        self.weekly_recharge = WeeklyRecharge(self, config)
        self.recharge_running = False
        saved = self.storage.load_activity_data("cookie-app-runtime") or {}
        if saved.get("background"):
            self.start()
        elif saved.get("rechargeBackground"):
            self.start_recharge()

    def start_recharge(self):
        with self.lock:
            saved = self.storage.load_activity_data("cookie-app-runtime") or {}
            self.storage.save_activity_data("cookie-app-runtime", {**saved, "rechargeBackground": True})
            scheduler = self.app.extensions["recharge_app"].extensions["scheduler"]
            scheduler.daily_enabled = self.running
            scheduler.sync_automatic()
            scheduler.start()
            self.recharge_running = True

    def start(self):
        with self.lock:
            if self.running:
                return
            saved = self.storage.load_activity_data("cookie-app-runtime") or {}
            self.storage.save_activity_data("cookie-app-runtime", {**saved, "background": True})
            for key in ("checkin_scheduler", "monthly_coupon_scheduler", "star_day_scheduler", "net_age_surprise_scheduler", "platform_manager"):
                self.app.extensions[key].start()
            scheduler = self.app.extensions["recharge_app"].extensions["scheduler"]
            scheduler.daily_enabled = True
            scheduler.start()
            self.running = True
            self.recharge_running = True

    def status(self, *, directory=True):
        return {"revision": REVISION, "background": self.running,
                "rechargeBackground": self.recharge_running,
                "accounts": self.bridge.directory() if directory else self.bridge.unified.public(),
                "features": self.app.extensions["feature_control"].public()}

    def record(self, record):
        with self.lock:
            audit = self.storage.load_activity_data("cookie-app-audit") or []
            self.storage.save_activity_data("cookie-app-audit", [record, *audit][:1000])

    def daily_activities(self):
        """只投影当日活动记录，不调用可能创建或刷新任务的 status。"""
        now = datetime.now(timezone(timedelta(hours=8)))
        day, compact = now.date().isoformat(), now.strftime("%Y%m%d")
        ext = self.app.extensions
        sources = dict(self.bridge.sources)
        rows = []

        def add(key, aid, state):
            if aid in sources:
                rows.append({"accountId": sources[aid], "slug": key, "state": state})

        monthly = ext["monthly_coupon_scheduler"]
        with monthly.lock:
            for aid, rec in monthly.data["accounts"].items():
                if rec.get("completed_date") == compact:
                    add("monthly-coupon", aid, "done")
                elif rec.get("attempt_date") == compact:
                    add("monthly-coupon", aid, "failed" if rec.get("error_code") else "unknown")
                elif self.running and rec.get("auto_enabled"):
                    add("monthly-coupon", aid, "pending")
        manager = ext["platform_manager"]
        with manager.lock:
            entry = manager.platforms.get("daily-gold", {})
            gold = getattr(entry.get("controller"), "scheduler", None)
        if gold and not entry.get("stopped") and gold.metadata()["active"]:
            with gold.lock:
                for aid in sources:
                    rec = gold.data["attempts"].get(aid, {}).get(day, {})
                    if gold._done(aid, day):
                        add("daily-gold", aid, "done")
                    elif rec:
                        add("daily-gold", aid, "failed" if rec.get("state") == "failed" else "unknown")
                    elif self.running and gold.data["settings"]["enabled"] and aid not in self.bridge.manual:
                        add("daily-gold", aid, "pending")
        return dict(day=day, rows=rows)

    def integration(self, request):
        directory = request.headers.get("X-Activities-Prefix", PREFIX) == PREFIX
        if request.path == "/integration/daily-activities" and request.method == "GET":
            return Response(json.dumps(self.daily_activities()), content_type="application/json")
        if request.path == "/integration/status" and request.method == "GET":
            return Response(json.dumps(self.status(directory=directory), ensure_ascii=False), content_type="application/json")
        if request.path == "/integration/accounts" and request.method == "POST":
            if not directory:
                return Response('{"error":"请在管理面板中授权活动号码"}', status=403, content_type="application/json")
            payload = request.get_json()
            accounts = self.bridge.attach(payload.get("accountIds"))
            return Response(json.dumps({"accounts": accounts}, ensure_ascii=False), content_type="application/json")
        if request.path == "/integration/start" and request.method == "POST":
            self.start()
            return Response(json.dumps(self.status(directory=directory), ensure_ascii=False), content_type="application/json")
        if request.path == "/integration/recharge/start" and request.method == "POST":
            self.start_recharge()
            return Response(json.dumps(self.status(directory=directory), ensure_ascii=False), content_type="application/json")
        if request.path == "/integration/recharge-directory" and request.method == "GET":
            scheduler = self.weekly_recharge.scheduler
            rows = []
            accounts = scheduler.manager.snapshots()
            with scheduler.lock:
                for account in accounts:
                    aid = self.bridge.sources.get(account.get("login_id"))
                    if not aid:
                        continue
                    job = scheduler.jobs.get(account["id"], {})
                    session = account.get("session_status")
                    if session == "restoring":
                        # The shared binding survives restarts, the in-memory activity session does not.
                        session = ("preparing" if job.get("state") == "preparing" else
                                   "retry" if account.get("error") else "pending")
                    rows.append({"accountId": aid, "authenticated": account.get("authenticated") is True,
                                 "session": session, "state": job.get("state"),
                                 "at": job.get("finished_at") or job.get("run_at")})
            return Response(json.dumps({"rows": rows}), content_type="application/json")
        if request.path == "/integration/number-activities" and request.method == "GET":
            actions = {}
            for row in self.storage.load_activity_data("cookie-app-audit") or []:
                if row.get("method") != "POST":
                    continue
                source = self.bridge.sources.get(row.get("accountId"))
                match = re.match(r"^/(?:recharge/)?api/([a-z-]+)/", row.get("path", ""))
                if not source or not match:
                    continue
                slug = "recharge" if row["path"].startswith("/recharge/") else match[1]
                actions.setdefault((source, slug), {"accountId": source, "slug": slug,
                    "at": row.get("finishedAt"), "httpStatus": row.get("httpStatus")})
            return Response(json.dumps({"actions": list(actions.values())}), content_type="application/json")
        if request.path == "/integration/logs" and request.method == "GET":
            return Response(json.dumps({"logs": self.storage.load_activity_data("cookie-app-audit") or []}, ensure_ascii=False), content_type="application/json")
        return Response('{"error":"接口不存在"}', status=404, content_type="application/json")


class ActivityService:
    def __init__(self, config, workspace=None):
        self.config, self.workspace = config, workspace or Store(config, on_app_rejected=publish_rejection)
        self.runtimes, self.lock = {}, RLock()

    def runtime(self, owner):
        with self.lock:
            if owner not in self.runtimes:
                self.runtimes[owner] = ActivityRuntime(self.config, owner, self.workspace)
            return self.runtimes[owner]

    def restore(self):
        with self.workspace.connect() as db:
            owners = [row["owner"] for row in db.execute("SELECT DISTINCT owner FROM ws_documents WHERE kind='account'").fetchall()]
        for owner in owners:
            self.runtime(owner)

    def __call__(self, environ, start_response):
        request = Request(environ)
        supplied = request.headers.get("X-Workspace-Service", "")
        owner = request.headers.get("X-Workspace-Owner", "")
        prefix = request.headers.get("X-Activities-Prefix", PREFIX)
        if (request.remote_addr not in ("127.0.0.1", "::1") or request.headers.get("Origin")
                or not hmac.compare_digest(supplied, self.config["serviceKey"])
                or not re.fullmatch(r"[A-Za-z0-9_:-]{1,128}", owner)
                or not re.fullmatch(re.escape(PREFIX) + r"(?:/public/[a-f0-9]{12})?", prefix)):
            return Response('{"error":"活动网关认证失败"}', status=403, content_type="application/json")(environ, start_response)
        if request.path == "/integration/recharge-window":
            if request.method != "GET" or prefix != PREFIX:
                return Response(status=403)(environ, start_response)
            with self.lock:
                runtime = self.runtimes.get(owner)
            if not runtime:
                return Response(status=503)(environ, start_response)
            controller = runtime.weekly_recharge.scheduler.plan_controller
            busy = runtime.recharge_running and controller.protected_window()
            return Response(json.dumps({"busy": busy}), content_type="application/json")(environ, start_response)
        if request.path == "/integration/activity-ledger":
            scope = request.headers.get("X-Directory-Scope", "")
            if request.method != "GET" or prefix != PREFIX or not re.fullmatch("[a-f0-9]{32}", scope):
                return Response(status=403)(environ, start_response)
            # Using self.runtime() here would create a host, sync accounts and start saved timers.
            with self.lock:
                runtime = self.runtimes.get(owner)
            if not runtime:
                return Response(status=503)(environ, start_response)
            try:
                from activity_ledger import project_ledger
                ext = runtime.app.extensions
                pool = ext["unified_logins"]
                with pool.lock:
                    phones = {row.id: row.phone for row in pool.records.values()}
                    manual = set(runtime.bridge.manual)
                    active = {row.id for row in pool.records.values()
                              if row.status == "active" and row.id not in runtime.bridge.revoked}
                data = project_ledger(ext, phones, active, request.args, scope, background=runtime.running, manual=manual,
                                      recharge_background=runtime.recharge_running, weekly=runtime.weekly_recharge)
                return Response(json.dumps(data, ensure_ascii=False), content_type="application/json")(environ, start_response)
            except Exception as error:
                logging.warning("活动历史暂不可用 %s", type(error).__name__)
                return Response(status=503)(environ, start_response)
        if request.path == "/integration/health":
            return Response(json.dumps({"revision": REVISION, "available": True}), content_type="application/json")(environ, start_response)
        started = time.time()
        try:
            if request.path == "/integration/sync":
                if request.method != "POST" or prefix != PREFIX:
                    return Response('{"error":"不允许此请求"}', status=403, content_type="application/json")(environ, start_response)
                # 未启动的主体在首次创建 runtime 时同步，单次通知不打开活动或新增账号。
                with self.lock:
                    runtime = self.runtimes.get(owner)
                synced = runtime.bridge.sync() if runtime else 0
                return Response(json.dumps({"synced": synced}), content_type="application/json")(environ, start_response)
            runtime = self.runtime(owner)
            if not request.path.startswith(("/static/", "/integration-client.js", "/integration-panel.css", "/integration/daily-activities")):
                runtime.bridge.sync()
            if request.path.startswith("/integration/"):
                response = runtime.integration(request)
            elif (request.path in ("/", "/accounts", "/lingxi", "/lingxi/tasks", "/access")
                  and not (request.path in ("/", "/accounts") and request.args.get("panel") == "1" and "/public/" not in prefix)):
                target = {"/accounts": "accounts", "/lingxi": "lingxi", "/lingxi/tasks": "commands"}.get(request.path, "activities")
                context = "?publicLinkId=" + prefix.rsplit("/", 1)[1] if "/public/" in prefix else ""
                response = Response(status=303, headers={"Location": "/v2/workspace/" + target + context})
            elif (request.path.startswith(("/api/network", "/api/access", "/api/updates", "/api/platforms/", "/api/lingxi"))
                    or request.path in ("/api/features/lingxi", "/api/chat", "/api/conversation/new", "/api/login", "/api/login/sms", "/api/logins/sms", "/api/logins/login", "/api/logins/relogin", "/api/logins/relogin/sms")):
                response = Response('{"error":"请通过 cookie-app 管理服务设置"}', status=403, content_type="application/json")
            else:
                # Site credentials and browser Origin never enter the embedded application.
                response = Response.from_app(runtime.app, environ)
            if response.mimetype in ("text/html", "text/javascript", "application/javascript", "text/css", "application/json", "image/svg+xml"):
                content = rewrite_urls(response.get_data(as_text=True), prefix,
                                       recharge_static=request.path.startswith("/recharge/static/"))
                if "/public/" not in prefix:
                    content = adapt_account_controls(request.path, content)
                if ("/public/" not in prefix and request.path == "/activities/wechat-checkin/static/web-checkin.js"):
                    # Opening the panel and the account dialog must not request SMS or run a job.
                    content = content.replace("showModal();await sendSms();", "showModal();")
                    content = content.rstrip().removesuffix("refreshOfficial();") + "\nrefreshLocal();"
                if response.mimetype == "text/html":
                    script = (f'<script src="{prefix}/integration-client.js?v={CLIENT_REVISION}"></script>'
                              f'<link rel="stylesheet" href="{prefix}/integration-panel.css?v={CLIENT_REVISION}">')
                    content = content.replace("<head>", "<head>" + script, 1)
                    if "/public/" not in prefix:
                        policy = response.headers.get("Content-Security-Policy", "")
                        response.headers["Content-Security-Policy"] = policy.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
                response.set_data(content)
            if request.path == "/integration-client.js":
                response = Response(PANEL_MESSAGE + "\n" + (HERE / "client.js").read_text().replace("__ACTIVITY_PREFIX__", prefix), content_type="text/javascript")
            if request.path == "/integration-panel.css":
                response = Response((HERE / "panel.css").read_text(), content_type="text/css")
            cookies = response.headers.getlist("Set-Cookie")
            if cookies:
                response.headers.remove("Set-Cookie")
                for cookie in cookies:
                    response.headers.add("Set-Cookie", re.sub(r"Path=([^;]*)", lambda match: "Path=" + prefix + (match[1] if match[1] != "/" else "/"), cookie))
            location = response.headers.get("Location", "")
            if location.startswith("/") and not location.startswith(("//", "/v2/workspace/")):
                response.headers["Location"] = prefix + location
            response.headers.update({"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Activities-Revision": REVISION})
            if "/api/" in request.path and not request.path.endswith(("/status", "/accounts", "/logins")):
                parsed = response.get_json(silent=True) if response.mimetype == "application/json" else None
                if not isinstance(parsed, dict):
                    parsed = {}
                runtime.record({"id": secrets.token_hex(12), "path": request.path, "method": request.method,
                    "startedAt": started, "finishedAt": time.time(), "httpStatus": response.status_code,
                    "message": safe_text((parsed or {}).get("error") or (parsed or {}).get("message") or "请求已返回"),
                    "code": safe_text((parsed or {}).get("code") or ""),
                    "accountId": request.args.get("login_id") or request.args.get("id") or ""})
            return response(environ, start_response)
        except WorkspaceError as error:
            response = Response(json.dumps({"error": str(error), "code": error.code}, ensure_ascii=False), status=error.status, content_type="application/json")
        except Exception as error:
            logging.error("活动服务请求未完成：%s（%s）", request.path, type(error).__name__)
            response = Response('{"error":"活动服务暂不可用，请查看服务日志"}', status=503, content_type="application/json")
        return response(environ, start_response)


if __name__ == "__main__":
    config = json.loads((ROOT / ".workspace/config.json").read_text())
    service = ActivityService(config)
    service.restore()
    serve(service, host="127.0.0.1", port=config["port"] + 1, threads=32, channel_timeout=180, ident="activities")
