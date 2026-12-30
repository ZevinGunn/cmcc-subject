"""Retire the embedded package's weekly dispatcher. Keep its independent daily check-in."""
from flask import jsonify, request

ARCHIVED = "旧抢券计划已停用，请在活动中心的周三充值日管理统一计划。"


def retire_weekly_claims(app):
    recharge = app.extensions.get("recharge_app")
    if recharge is None:
        return
    scheduler = recharge.extensions["scheduler"]

    # The pinned package starts one thread for both jobs. Reapply its feature lease
    # to the daily worker. GET /api/accounts also calls _sync_automatic, which would
    # recreate cancelled jobs and rewrite the on-disk history.
    @app.extensions["feature_control"].scoped("recharge", skip_disabled=True)
    def tick_daily():
        if scheduler.daily is not None:
            scheduler.daily.tick()

    scheduler.tick = tick_daily
    scheduler._sync_automatic = lambda: None

    @recharge.before_request
    def block_legacy_claims():
        # This hook runs after the package's origin, CSRF and feature checks.
        if request.method == "POST" and (request.path == "/api/claim" or request.path.startswith("/api/schedules")):
            return jsonify(error=ARCHIVED, code="WEEKLY_CLAIMS_MOVED"), 409

    @recharge.after_request
    def history_only(response):
        if request.path == "/api/accounts" and response.is_json and response.status_code == 200:
            data = response.get_json()
            data.update(automatic=False, prepare_time=None, run_time=None)
            for job in data["jobs"].values():
                job.update(enabled=False, next_run_at=None)
                if job["state"] in {"waiting", "preparing", "armed", "running", "cancelling"}:
                    job.update(state="cancelled", message=ARCHIVED)
            response.set_data(recharge.json.dumps(data))
        return response


def _span(text, start, end, replacement=""):
    """Replace a pinned client section without editing the standalone package."""
    left = text.index(start)
    right = text.index(end, left + len(start))
    return text[:left] + replacement + text[right:]


def archive_markup(html):
    # Keep the old detail deep links, prize queries and continuous check-in screens.
    html = _span(html, '<span class="wed-automatic">自动领取已开启', '</div><div class="wed-table-wrap">',
                 '<span class="wed-note">' + ARCHIVED + '</span>')
    html = _span(html, '<div class="wed-selection">', '<div class="wed-table-wrap">')
    html = _span(html, '<dialog id="wed-stop"', '<dialog id="wed-checkin-config"')
    return (html.replace("每日连续打卡领8折券；每周三 07:55 准备、08:00 抢券。", "连续打卡与原抢券记录")
            .replace("有效账号自动参与，无需预约", "查看账号和打卡进度")
            .replace("新增或恢复登录后自动纳入", "旧抢券记录仅供查询")
            .replace("自动领取 · 北京时间", "原计划").replace("领取任务 ", "抢券记录 ")
            .replace('<th aria-label="选择">选</th>', ''))


def archive_script(script):
    script = _span(script, "  function weeklyClaimAccounts()", "  function week()")
    script = _span(script, "  const stoppable=row=>", "  function accountCell(")
    script = _span(script, "    const clock=new Date(", "    const rows=accountScope().map(login=>")
    script = _span(script, "      const plan=node('td');plan.append(login.status", "      const result=resultCell(",
                   "      const plan=node('td','','已停用');\n")
    script = _span(script, "  async function runWeeklyClaims()", "  function renderPrizes()")
    script = _span(script, "  function updateSelection()", "  function renderTasks()")
    script = _span(script, ",select=node('td'),check=node('input')", "      const login=data.logins.find", ";\n")
    script = _span(script, "if(stoppable(r)){", "if(login.status!=='active')")
    script = _span(script, "  function openStop(", "  $('wed-refresh').addEventListener")
    script = _span(script, "  $('wed-select-all').addEventListener", "  $('wed-checkin-sign').addEventListener",
                   "  document.querySelectorAll('[data-wed-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());\n")
    return (script.replace(" 个有效账号自动参与", " 个有效账号").replace("node('span','','自动')", "node('span','','全部')")
            .replace(",stopping=[]", "").replace("r.status==='已预约'&&!account.activity?.server_time?'等待07:55准备':r.status", "r.status")
            .replace("待周三准备", "待查询").replace("等待程序执行。", "暂无记录。")
            .replace("共享账号池为空，登录后会自动加入每周三领取。", "暂无账号。")
            .replace("tr.append(select,accountCell", "tr.append(accountCell")
            .replace("skipped(job)?'下周自动恢复':'每周三自动执行'", "'原计划已停用'")
            .replace("等待周三自动执行", "暂无记录").replace("每周三 07:55 准备、08:00 领取", "原抢券记录")
            .replace("7,data.logins.length?'当前筛选下没有任务。有效账号会自动加入，无需新建。':'登录共享账号后，将自动生成周三领取任务。');updateSelection();",
                     "6,'当前筛选下没有记录。');"))
