from pathlib import Path
import hmac
import os
import re
import sys
from waitress import serve
from activity_availability import RecentQueries, aggregate, star_reason, is_available
from checkin_summary import checkin_summary
from activity_reports import activity_snapshot
from welfare_view import welfare_script
from recharge_archive import retire_weekly_claims, archive_markup, archive_script
from werkzeug.wrappers import Request, Response

ROOT = Path(__file__).resolve().parents[2] / '.workspace/cmcc-modules'
sys.path[:0] = [str(ROOT / '1.0.0-1.2.0'), str(ROOT / 'deps')]
sys.path.append(str(Path(__file__).resolve().parents[1]))
from activity_ledger import project_ledger
from manual_activity_log import register_manual_activity_logs
if __name__ == '__main__':
    from direct_network import install
    install(service="modules")
    if sys.platform == "darwin":
        from functools import partial
        from modules.checkin import video
        from bound_media import play_media
        video.CheckinVideo = partial(video.CheckinVideo, player=play_media)

from web import app as workspace, modules_wiring
from core.credential_cache import CredentialCache
from keepalive_backoff import WorkspaceKeepalive
from checkin_recovery import WorkspaceCheckinScheduler, recovery_accounts
from checkin_transport import WorkspaceCheckinClient
from modules.checkin import client as checkin_client, scheduler as checkin_module
from activities.lingxi_welfare import plugin as welfare_plugin
from welfare_settings import WorkspaceScheduler
from shared_welfare_auth import bind_shared_authorization
from welfare_recovery import bind_activity_recovery
from har_sync import register_capture_sync
from login_state import SharedAccountPool, LoginCredentialCache
from directory_removal import register_directory_removal, removal_version
from coupon_client import WorkspaceCouponClient
from modules.coupons import use as coupon_use
from flask import jsonify, request
from curl_cffi.requests.exceptions import RequestException

# Only the embedded plugin uses this scheduler. Keep both original archives intact.
welfare_plugin.WelfareScheduler = WorkspaceScheduler
coupon_use.CouponClient = WorkspaceCouponClient


def available(rows):
    return [row for row in rows if is_available(row)]


class ActivityPlugins(workspace.PluginHost):
    def __init__(self, *args, accounts, **kwargs):
        super().__init__(*args, accounts=lambda: available(accounts()), **kwargs)


class ActivityBridge(modules_wiring._PoolBridge):
    def public(self):
        rows = recovery_accounts(self.pool)
        return rows if rows is not None else available(super().public())


# Only replace activity list providers in the pinned module process. Account
# maintenance, record lookup and explicit task selections retain their own rules.
workspace.PluginHost = ActivityPlugins
workspace.AccountPool = SharedAccountPool
workspace.CredentialCache = LoginCredentialCache
workspace.AdaptiveKeepalive = WorkspaceKeepalive
modules_wiring._PoolBridge = ActivityBridge
checkin_module.CheckinScheduler = WorkspaceCheckinScheduler
checkin_client.CheckinClient = WorkspaceCheckinClient


def create_app(**kwargs):
    app = workspace.create_app(**kwargs)
    app.extensions['credential_cache'].pool = app.extensions['account_pool']
    register_capture_sync(app)
    register_directory_removal(app)
    register_manual_activity_logs(app, app.extensions["storage"], app.extensions["account_pool"].get_by_id)
    retire_weekly_claims(app)
    host = app.extensions['plugin_host']
    with host.lock:
        # 固定版本的两个活动在宿主初始化期间已构造独立缓存，仍使用原来的分区存储。
        for slug in ('seven-day', 'native-group'):
            plugin = host.platforms.get(slug, {}).get('controller')
            if type(getattr(plugin, 'cache', None)) is CredentialCache:
                plugin.cache = LoginCredentialCache(plugin.cache.storage)
                plugin.cache.pool = app.extensions['account_pool']
                if slug == 'native-group':
                    plugin.devices.cache = plugin.cache
        controller = host.platforms.get('lingxi-welfare', {}).get('controller')
        if controller:
            # 福利官目录保留所有号码及历史，执行时再判断授权是否可用。
            controller.scheduler.accounts = app.extensions['account_pool'].list_public
            original_credentials = controller.scheduler.credentials
            pool = app.extensions['account_pool']

            def welfare_credentials(aid):
                value = original_credentials(aid)
                account = pool.get_by_id(aid)
                if value and account and account.meta.get('shared_capture_sha256'):
                    bind_shared_authorization(Path(__file__).resolve().parents[2], pool, aid, value)
                return bind_activity_recovery(app, controller.scheduler, aid, value) if value else value

            controller.scheduler.credentials = welfare_credentials

    @app.get("/internal/activity-ledger")
    def activity_ledger():
        scope = request.headers.get("X-Directory-Scope", "")
        if (request.remote_addr not in ("127.0.0.1", "::1") or request.headers.get("Origin")
                or not re.fullmatch("[a-f0-9]{32}", scope)):
            return jsonify(error="forbidden"), 403
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(error="unavailable"), 503
        with pool.lock:
            accounts = pool.list_accounts()
            phones = {account.id: account.phone for account in accounts}
            active = {account.id for account in accounts if is_available(account.public_dict())}
        return jsonify(project_ledger(app.extensions, phones, active, request.args, scope, recharge_background=False))

    @app.get("/internal/activity-reports")
    def activity_reports():
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(error="unavailable"), 503
        response = jsonify(activity_snapshot(app.extensions, pool.list_public(), details=request.args.get("details") == "1"))
        response.cache_control.no_store = True
        return response

    @app.get("/internal/directory")
    def shared_directory():
        scope = request.headers.get("X-Directory-Scope", "")
        if not re.fullmatch("[a-f0-9]{32}", scope):
            return jsonify(error="forbidden"), 403
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(error="unavailable"), 503
        host = app.extensions["plugin_host"]
        with host.lock:
            controller = host.platforms.get("lingxi-welfare", {}).get("controller")
        # 仅取调度器已记录的日期和结果。工作台按北京时间核对当天状态。
        checkins, welfare_dates = {}, {}
        sign = app.extensions.get("checkin_scheduler")
        if sign and not sign.load_error:
            with sign.lock:
                for aid, item in sign.data.get("observations", {}).items():
                    if not isinstance(item, dict):
                        continue
                    day = item.get("date")
                    if isinstance(day, str) and re.fullmatch(r"[0-9]{8}", day):
                        state = item.get("today_state")
                        checkins[aid] = {"day": f"{day[:4]}-{day[4:6]}-{day[6:]}",
                                         "state": state if state in ("signed", "unsigned") else "unknown"}
        records, selected = {}, set()
        if controller:
            scheduler = controller.scheduler
            with scheduler.lock:
                selected = set(scheduler.data["settings"]["login_ids"])
                welfare_dates = {aid: rec["date"] for aid, rec in scheduler.data["records"].items()
                                 if isinstance(rec, dict) and isinstance(rec.get("date"), str)
                                 and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", rec["date"])}
                records = {aid: {"state": rec.get("state"), "at": rec.get("updated_at")}
                           for aid, rec in scheduler.data["records"].items() if isinstance(rec, dict)}
        result = []
        with pool.lock:
            for account in pool.list_accounts():
                if not re.fullmatch(r"1[0-9]{10}", account.phone):
                    continue
                row = account.public_dict()
                result.append({
                    "removalVersion": removal_version(scope, account),
                    "moduleAccountId": account.id,
                    "digest": hmac.digest(scope.encode(), account.phone.encode(), "sha256").hex(),
                    "phoneMasked": account.phone[:3] + "****" + account.phone[-4:],
                    "state": "active" if available([row]) else "login_required" if row["status"] == "login_required" else "unconfirmed",
                    "checked": row.get("checked_at"), "record": records.get(account.id),
                    "selected": account.id in selected if selected else row["status"] == "active" and bool(controller),
                    "checkin": checkins.get(account.id), "welfareDay": welfare_dates.get(account.id),
                })
        return jsonify(result)

    @app.get("/api/activity-account-counts")
    def activity_counts():
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(error="账号中心暂不可用"), 503
        rows = pool.list_public()
        return jsonify(total=len(rows), available=len(available(rows)))

    @app.get("/api/activity-accounts")
    def activity_accounts():
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(error="工作台账号暂不可用"), 503
        return jsonify(accounts=[{k: row.get(k) for k in ("id", "name", "phone_masked", "status")}
                                 for row in available(pool.list_public())])

    @app.get("/api/activity-availability")
    def activity_availability():
        pool = app.extensions["account_pool"]
        if pool.load_error:
            return jsonify(error="工作台账号暂不可用"), 503
        rows = pool.list_public()
        return jsonify(aggregate(app.extensions, rows, available(rows)))

    @app.get("/api/panel-agenda")
    def panel_agenda():
        # 只读当前配置，避免调用会主动准备任务的 status 方法。
        with host.lock:
            welfare = host.platforms.get("lingxi-welfare", {}).get("controller")
        rows, missing = [], []
        for source, scheduler, section, prefix in (
            ("checkin", app.extensions.get("checkin_scheduler"), "automation", "signin_"),
            ("star-day", app.extensions.get("star_day_scheduler"), "settings", "signin_"),
            ("welfare", welfare.scheduler if welfare else None, "settings", ""),
        ):
            if scheduler is None or getattr(scheduler, "load_error", None):
                missing.append(source)
                continue
            with scheduler.lock:
                settings = scheduler.data.get(section, {})
                clock = settings.get(prefix + "time")
                enabled = settings.get(prefix + "enabled")
                if isinstance(clock, str) and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?", clock) and type(enabled) is bool:
                    rows.append(dict(source=source, time=clock, enabled=enabled))
                else:
                    missing.append(source)
        response = jsonify(plans=rows, missing=missing)
        response.cache_control.no_store = True
        return response

    @app.get("/api/checkin/summary")
    def local_checkin_summary():
        pool = app.extensions["account_pool"]
        scheduler = app.extensions.get("checkin_scheduler")
        if pool.load_error or scheduler is None or scheduler.load_error:
            return jsonify(error="暂时无法读取本地签到记录"), 503
        # 先读取账号目录，再进入调度器锁，避免两个模块的锁互相等待。
        rows = pool.list_public()
        if "account" in request.args:
            rows = [row for row in rows if row["id"] == request.args["account"]]
        response = jsonify(checkin_summary(rows, scheduler, latest_only=request.args.get("latest") == "1"))
        response.cache_control.no_store = True
        return response

    recent = app.extensions["recent_queries"] = RecentQueries()

    @app.after_request
    def summarize_activity(response):
        if request.method == "GET" and request.path in recent.routes and response.is_json:
            # Recording a hint must never prevent delivery of an upstream response.
            try:
                recent.record(request.path, request.args, response.status_code, response.get_json(silent=True),
                              app.extensions["account_pool"].list_public())
            except Exception as error:
                app.logger.warning("查询状态汇总失败 %s", type(error).__name__)
        if request.path == "/api/star-day/status" and response.status_code == 200 and response.is_json:
            data = response.get_json()
            for row in data["accounts"]:
                if star_reason(row, data["server_time"][:10]) == "prepareLogin":
                    row["message"] = "今天准备活动会话时提示 App 登录失效，尚未重新验证。请核对该号码的工作台授权。"
            response.set_data(app.json.dumps(data))
        elif request.path == "/api/checkin-wechat/status" and response.status_code == 200 and response.is_json:
            data = response.get_json()
            for row in data["accounts"]:
                if row.get("activity_login_required"):
                    row["message"] = "该号码的微信渠道未授权或授权已过期，请选择短信授权。"
            response.set_data(app.json.dumps(data))
        return response

    @app.errorhandler(RequestException)
    def network_failure(_error):
        return jsonify(error="上游连接失败，请稍后重试。", code="UPSTREAM_NETWORK"), 502

    @app.before_request
    def validate_welfare_body():
        if request.method == "POST" and request.path in {
            "/api/lingxi-welfare/settings", "/api/lingxi-welfare/run", "/api/lingxi-welfare/claim",
        }:
            body = request.get_json(silent=True)
            if (not isinstance(body, dict)
                    or ("login_ids" in body and not isinstance(body["login_ids"], list))
                    or any(k in body and not isinstance(body[k], bool) for k in ("force", "save_selection"))):
                return jsonify(error="任务参数无效。", code="BAD_SETTINGS"), 400

    return app


PREFIX = '/api/modules/cmcc-1'
PANEL_MESSAGE = (Path(__file__).resolve().parents[2] / 'integrations/lingxi-activities/vendor/static/panel_message.js').read_text(encoding='utf-8')
PANEL_CSS = Path(__file__).with_name("panel.css").read_text(encoding="utf-8")
# Public static-file routing takes precedence over the protected /api proxy.
# Keep relative ES imports in their directory and leave query/fragment parts intact.
ASSET = re.compile(r"(?:/(?:activities/[\w-]+/|recharge/)?static/[\w./-]+\.(?:css|js|mjs|svg|png|ico|webp|woff2?)|/favicon\.ico)")
ASSET_LINK = re.compile(
    rf"""(?:{re.escape(PREFIX)}{ASSET.pattern}|(?<=['"])\./[\w.-]+\.m?js)(?=[?\x23'"`)]|$)"""
)
LINK = re.compile(r"""(?:(?<=["'`=(])|(?<=&#34;))/(?!/)(?=(?:api|static|activities|recharge|accounts|lingxi|lingxi-welfare|checkin|star-day|net-age|coupons|member-benefits|information|bills|platforms|seven-day|native-group|coupon-verification|favicon\.ico|access)(?:[&/?"'`#\s]|$)|["'`?#]|&#34;)""")


def gateway(app, key):
    @Request.application
    def handle(request):
        if not hmac.compare_digest(request.headers.get('X-Module-Key', ''), key):
            return Response(status=403)
        path = request.path
        if path == "/integration-panel.js-asset" and request.method in ("GET", "HEAD"):
            client = Path(__file__).with_name("panel.js")
            script = PANEL_MESSAGE + "\n" + client.read_text()
            return Response(script, content_type="application/javascript", headers={"Cache-Control": "no-store"})
        if (path.startswith(('/api/access/', '/api/updates', '/api/network'))
                or (path.startswith('/api/platforms/') and request.method != 'GET')):
            return Response('{"error":"服务管理仅限本机维护"}', status=403, content_type='application/json')
        environ = request.environ
        if request.method in ('GET', 'HEAD') and path.endswith('-asset') and ASSET.fullmatch(path[:-6]):
            path = environ['PATH_INFO'] = path[:-6]
        environ.pop('HTTP_X_MODULE_KEY', None)
        response = Response.from_app(app, environ)
        if response.mimetype in ('text/html','text/javascript','application/javascript','text/css','image/svg+xml') or path in ('/api/features','/api/platforms','/api/navigation/issues','/api/navigation/status'):
            def replace(match):
                if match.string.endswith(".textContent = '", 0, match.start()):
                    return "/"
                if path.startswith('/recharge/static/') and match.string.startswith(('/api','/static'), match.start()):
                    return '/'
                return PREFIX + '/'
            content = LINK.sub(replace, response.get_data(as_text=True))
            if path == '/static/checkin.js' and response.status_code == 200:
                content += "\n" + Path(__file__).with_name('checkin_bridge.js').read_text()
            if path == '/activities/lingxi-welfare/static/lingxi-welfare.js' and response.status_code == 200:
                content = welfare_script(content)
            if path in ("/lingxi-welfare", "/activities/lingxi-welfare/static/lingxi-welfare.js"):
                content = (content
                    .replace("暂无可用共享账号，请先在账号中心导入。", "账号中心暂无号码。")
                    .replace("暂无共享账号，请先在「账号中心」导入中国移动 App 抓包。", "暂无可用账号的打卡记录。")
                    .replace("按账号中心排序展示，勾选后将用于手动批量打卡与每日定时打卡。", "同步账号中心全部号码及授权状态。勾选后保存设置，任务仅使用可参与账号。"))
            if path == "/static/member-benefits.js":
                # The original legacy login endpoint includes paused and expired accounts.
                content = content.replace(PREFIX + "/api/logins'", PREFIX + "/api/activity-accounts'")
            if path == "/checkin/wechat":
                content = content.replace(
                    '<section class="web-checkin-summary"', '<p class="web-checkin-note">微信渠道需单独授权。选择号码后，点击「获取验证码」才会发送短信。</p><section class="web-checkin-summary"')
            if path == "/recharge/" and response.status_code == 200 and 'id="wed-activity"' in content:
                content = archive_markup(content)
            if path == "/recharge/static/workspace.js" and response.status_code == 200:
                content = archive_script(content)
            if path.startswith("/recharge/static/") and path.endswith(".js"):
                content = (content.replace("正在自动恢复", "待预热验证")
                           .replace("正在读取数据库中的凭据并恢复会话", "已关联共享账号，待预热时验证活动会话")
                           .replace("restoring:'正在恢复'", "restoring:'待验证'"))
            if path == "/activities/wechat-checkin/static/web-checkin.js":
                # Opening the authorization directory and login dialog must be read-only.
                content = (content.replace("showModal();await sendSms();", "showModal();")
                           .replace("node('button','primary','短信登录')", "node('button','primary','短信授权')")
                           .replace("filter==='all'||", "filter==='all'||filter==='login'&&account.activity_login_required||"))
                content = content.rstrip().removesuffix("refreshOfficial();") + """
const loginFilter=$('web-checkin-filter');
loginFilter.add(new Option('待独立授权','login'));
if(location.hash==='#authorize') loginFilter.value='login';
refreshLocal();
"""
            if not response.is_json:
                content = ASSET_LINK.sub(lambda m: m.group() + "-asset", content)
            if response.mimetype == "text/html" and 'data-workspace=' in content:
                embed = "<script>if(self!==top)document.documentElement.classList.add('panel-embed')</script>"
                content = content.replace("</head>", embed + "<style>" + PANEL_CSS + "</style><script src=\"" + PREFIX + "/integration-panel.js-asset\" defer></script></head>", 1)
            response.set_data(content)
        location = response.headers.get('Location')
        if location and location.startswith('/') and not location.startswith('//'):
            response.headers['Location'] = PREFIX + location
        return response
    return handle


if __name__ == '__main__':
    os.umask(0o077)
    key = (ROOT / 'gateway.key').read_text().strip()
    if len(key) < 48:
        raise RuntimeError('模块密钥未初始化')
    app = create_app(data_dir=ROOT / 'data', recharge_data_dir=ROOT / 'data/recharge')
    if '/lingxi-welfare' not in {r.rule for r in app.url_map.iter_rules()}:
        raise RuntimeError('福利官未加载')
    app.extensions['start_background']()
    try:
        serve(gateway(app, key), host='127.0.0.1', port=5586, threads=6)
    finally:
        app.extensions['stop_background']()
