"""Integrate explicit picker choices without enlarging legacy scheduler membership."""
from flask import abort, has_request_context, request


def public_link():
    return has_request_context() and "/public/" in request.headers.get("X-Activities-Prefix", "")


def adapt_account_controls(path, content):
    """Match the pinned activity clients to their actual enrollment scope."""
    if path == "/monthly-coupon":
        return content.replace("所有有效账号默认开启每日检查，每月领取话费券并完成每日打卡。",
                               "勾选账号后可执行一次或设置每日自动检查。新增账号默认不参与。")
    if path == "/static/monthly_coupon.js":
        # The upstream settings API already supports per-login schedules, but the
        # dialog always passes null (global). Scope and snapshot the current choice.
        content = content.replace("应用于所有有效账号，新增或恢复登录后自动纳入，无需选择账号。",
                                  "应用于原计划账号及已开启自动检查的账号。新增账号请先勾选再设置。")
        content = content.replace("$('monthly-configure').disabled=working;", """
    $('monthly-configure').disabled=working;
    $('monthly-configure').textContent=selected.size?'设置所选账号':'自动设置';""")
        return content.replace("$('monthly-auto-time').value=model.automation.time;", """
    $('monthly-auto-time').value=model.automation.time;
    editing = selected.size ? [...selected] : null;
    for (const id of ['monthly-retry-interval', 'monthly-max-retries']) $(id).disabled = !!editing;
    if (editing) {
      const rows = model.accounts.filter(row => selected.has(row.id));
      $('monthly-settings-description').textContent =
        '仅更新所选 ' + editing.length + ' 个账号的开关和时间，重试规则沿用统一设置。';
      $('monthly-auto-enabled').checked = rows.every(row => row.auto_enabled);
      if (rows.length === 1 && rows[0].clock) $('monthly-auto-time').value = rows[0].clock;
    }""")
    if path == "/daily-gold":
        return (content.replace("所有有效账号自动参与，新增或恢复登录后自动纳入。", "新增账号可手动打卡。")
                .replace("应用于所有有效账号，无需逐个选择。", "仅调整原计划账号的自动打卡，新账号可手动参与。"))
    if path == "/activities/daily-gold/static/daily-gold.js":
        return (content.replace("全部有效账号", "仅原计划账号")
                .replace("model.settings.enabled ? date(account.next_run)", "account.manualOnly ? '仅手动' : model.settings.enabled ? date(account.next_run)"))
    return content


def configure_activity_accounts(app, bridge):
    ext = app.extensions
    monthly = ext["monthly_coupon_scheduler"]
    gold_entry = ext["platform_manager"].platforms.get("daily-gold", {})
    gold = getattr(gold_entry.get("controller"), "scheduler", None)
    recharge = ext["recharge_app"]
    weekly = recharge.extensions["scheduler"]
    logins = bridge.unified

    # A configured Wednesday plan always carries explicit login IDs. Automatic mode
    # and continuous check-in retain the pre-integration callback and population.
    def plan_accounts():
        return bridge.registered() if weekly.plan_controller.configured and not public_link() else logins.public()

    weekly.shared_accounts = plan_accounts

    # 原查询直接扫描持久化表，会让只在其他活动手动用过的号码也触发卡券通知查询。
    def notice_accounts():
        with logins.lock:
            return [{**logins.credentials(row["id"]), "id": row["id"]} for row in logins.public()
                    if row["status"] == "active" and row["id"] not in bridge.manual]

    ext["coupon_notices"].snapshots = notice_accounts

    # A monthly manual run must not inherit the legacy global automation switch.
    original_record = monthly._record

    def monthly_record(data, identity):
        new = identity not in data["accounts"]
        record = original_record(data, identity)
        if new and identity in bridge.manual:
            record["auto_enabled"] = False
        return record

    def monthly_accounts():
        if public_link():
            return logins.public()
        selected = getattr(bridge.held, "selected", ())
        records = monthly.data["accounts"]
        return [row for row in bridge.registered() if row["id"] not in bridge.manual or row["id"] in selected
                or records.get(row["id"], {}).get("auto_enabled")]

    monthly._record = monthly_record
    monthly.accounts = monthly_accounts

    if gold:
        # The plugin erases logs for absent identities. Keep manual rows in its
        # housekeeping pass, but make them ineligible for global ticks and refreshes.
        def gold_accounts():
            if public_link():
                return logins.public()
            selected = getattr(bridge.held, "selected", ())
            rows = bridge.registered()
            for row in rows:
                if row["id"] in bridge.manual and row["id"] not in selected:
                    row["status"] = "manual"
            return rows

        perform = gold._perform

        def gold_worker(identity, kind, day):
            previous = getattr(bridge.held, "selected", ())
            try:
                if kind in ("refresh", "signin"):
                    bridge.held.selected = (identity,)
                return perform(identity, kind, day)
            finally:
                bridge.held.selected = previous

        gold.accounts = gold_accounts
        gold._perform = gold_worker

    def select_account():
        if request.url_rule is None:
            return
        if public_link():
            # 部分活动按 ID 直接取凭据，不经过可选列表。公开入口仍只可用原来的成员。
            data = request.get_json(silent=True)
            values = [*request.args.getlist("login_id"), *request.args.getlist("id")]
            if isinstance(data, dict):
                for key in ("login_id", "id", "login_ids", "account_ids"):
                    value = data.get(key)
                    values.extend(value if isinstance(value, list) else [value])
            with logins.lock:
                if any(isinstance(v, str) and (v in bridge.manual or v in bridge.revoked) for v in values):
                    abort(404)
            return
        path = request.path
        if request.method == "GET":
            if path == "/api/monthly-coupon/status":
                bridge.held.selected = bridge.manual.intersection(monthly.data["accounts"])
            elif path in ("/api/coupons", "/api/coupons/pending"):
                bridge.select([request.args.get("login_id")])
            return
        if request.method != "POST":
            return
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return
        if path in ("/api/monthly-coupon/run", "/api/monthly-coupon/settings"):
            bridge.select(data.get("login_ids"))
        elif path == "/api/daily-gold/run":
            bridge.select([data.get("id")])
        elif path == "/api/plans/save":
            bridge.select(data.get("account_ids"))
        elif path.startswith(("/api/mobile-rights/", "/api/coupons/use/")):
            bridge.select([data.get("login_id")])

    def release_account(_error):
        bridge.held.selected = ()

    def add_choices(response):
        if response.status_code != 200 or not response.is_json or public_link():
            return response
        path = request.path
        if request.method == "POST" and path in ("/api/monthly-coupon/settings", "/api/daily-gold/settings"):
            if not (request.get_json(silent=True) or {}).get("login_ids"):
                data = response.get_json()
                data["message"] = "已更新原计划设置，未增加参与账号。"
                response.set_data(app.json.dumps(data))
            return response
        if request.method != "GET":
            return response
        if request.script_root == "/recharge" and path == "/api/accounts":
            # 管理员计划候选包含仅手动账号。不要扩大原活动、签到或公开链接的成员范围。
            data = response.get_json()
            data["plan_logins"] = [{key: row[key] for key in ("id", "phone_masked", "status", "manualOnly")
                                    if key in row} for row in bridge.directory()]
            response.set_data(app.json.dumps(data))
            return response
        if path not in ("/api/mobile-rights/accounts", "/api/coupons/accounts", "/api/monthly-coupon/status",
                        "/api/daily-gold/status") and not (request.script_root == "/recharge" and path == "/api/logins"):
            return response
        # Append idle choices only after the host has computed the existing status.
        # In particular, viewing the page must not create monthly jobs or send probes.
        data = response.get_json()
        current = {row["id"]: row for row in data["accounts"]}
        if path == "/api/monthly-coupon/status":
            for identity, row in current.items():
                row["clock"] = monthly.data["accounts"].get(identity, {}).get("clock")
        for login in bridge.directory():
            if not login.get("manualOnly"):
                continue
            identity = login["id"]
            row = current.get(identity)
            if row is None:
                row = login
                if path == "/api/monthly-coupon/status":
                    row.update(auto_enabled=False, tasks=[], direct_state="unknown", bonus_state="unknown")
                elif path == "/api/daily-gold/status":
                    row.update(records=[], observation={}, last_result={}, running=False)
                data["accounts"].append(row)
            row["manualOnly"] = True
            if path == "/api/daily-gold/status":
                row.update(status=login["status"], next_run=None)
        response.set_data(app.json.dumps(data))
        return response

    for host in (app, recharge):
        host.before_request(select_account)
        host.teardown_request(release_account)
        host.after_request(add_choices)

    bridge.preserve_histories(ext)
