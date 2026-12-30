"""Read scheduler-owned evidence only. Never poll a client or refresh a login."""
from datetime import datetime, timedelta, timezone
import hmac
import json
import logging
import re

from recharge_logs import collect_requests

BEIJING = timezone(timedelta(hours=8))
PAGE_SIZE = 200
TITLES = {
    "checkin": "签到有礼", "lingxi-welfare": "灵犀福利官", "star-day": "星动日",
    "net-age": "网龄专区", "monthly-coupon": "每月话费券", "wechat-checkin": "微信渠道签到",
    "seven-day": "7日打卡分百万", "daily-gold": "天天转金喜", "native-group": "App 通话组队",
    "recharge": "周三充值日", "lingxi-tasks": "灵犀定时发送",
    "information": "账单与套餐信息", "member-benefits": "会员权益领取",
    "coupons": "我的卡券", "mobile-rights": "权益领取 · AI 豆",
}
KINDS = {"signin": "签到", "flash": "秒杀", "draw": "抽奖", "claim": "领奖", "rush": "抢购",
         "refresh": "查询", "inspect": "查询", "check": "核对", "prepare": "预热"}
LABELS = {"done": "已完成", "running": "执行中", "failed": "执行失败", "skipped": "已跳过",
          "auth": "需重新授权", "ineligible": "不符合活动条件", "unknown": "结果待核实", "pending": "等待执行"}
CLOCK = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?")


def receipt(item, slug):
    """A finished batch or a transport success is not proof of an award."""
    state = item.get("state")
    if item.get("uncertain"):
        return "unknown", "已提交，结果待核实" if item.get("submitted") else LABELS["unknown"]
    if slug == "lingxi-tasks" and state == "success":
        return "done", "收到完整回复，未核对奖励"
    if slug == "coupons" and state in ("accepted", "payment_required", "submitted", "closed"):
        return {"accepted": ("pending", "已受理，到账待确认"), "payment_required": ("pending", "待支付"),
                "submitted": ("unknown", "已提交，结果待核实"), "closed": ("skipped", "订单已关闭")}[state]
    if state == "partial":
        return "unknown", "部分完成"
    if slug == "recharge" and state == "completed":
        return "unknown", "本轮已结束，未确认领券成功"
    if state in ("auth_failed", "login_required") or item.get("failure_kind") == "authentication":
        return "auth", LABELS["auth"]
    if state == "ineligible" or item.get("failure_kind") == "ineligible":
        return "ineligible", LABELS["ineligible"]
    if state in ("running", "preparing", "armed", "stopping", "queued", "receiving"):
        return "running", LABELS["running"]
    if state in ("skipped", "cancelled", "stopped", "missed"):
        return "skipped", LABELS["skipped"]
    if state in ("waiting", "pending", "deferred"):
        return "pending", LABELS["pending"]
    if state in ("failed", "error", "rate_limited", "exhausted", "interrupted") or (not state and item.get("code")):
        return "failed", ("请求受限" if state == "rate_limited" else
                          "执行失败，未提交" if item.get("submitted") is False else LABELS["failed"])
    success = {"signed": "签到成功", "already_signed": "今日已签到", "already_claimed": "已领取",
               "already_done": "此前已完成", "completed": "已完成", "success": "执行成功"}
    if state in success or item.get("confirmed") is True:
        return "done", success.get(state, "已确认完成")
    return "unknown", LABELS["unknown"]


def instant(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.astimezone(BEIJING) if parsed.tzinfo else parsed.replace(tzinfo=BEIJING)


# No payloads, account tags or free-form upstream messages cross this boundary.
LOG_ERRORS = {
    "APP_LOGIN_REQUIRED": ("auth", "App 需要重新登录"),
    "LOGIN_REQUIRED": ("auth", "活动会话需重新授权"),
    "AUTH_FAILED": ("auth", "活动授权未通过"),
    "VERIFICATION_REQUIRED": ("auth", "需完成官方验证"),
    "INELIGIBLE": ("ineligible", "不符合活动条件"),
    "GWT_LIMITED": ("failed", "活动请求受限"),
    "TRAFFIC_LIMITED": ("failed", "活动请求受限"),
    "UPSTREAM_NETWORK": ("failed", "活动服务连接异常"),
    "UPSTREAM_FORMAT": ("unknown", "响应格式异常，结果待核实"),
    "SIGN_RECORD_FAILED": ("unknown", "打卡结果待核实"),
    "TIMEOUT": ("unknown", "请求超时，结果待核实"),
    "STOPPED": ("skipped", "任务已停止"),
    "NET_ERROR": ("failed", "服务繁忙"),
    "NOT_TIME_IN": ("failed", "不在活动时间内"),
    "PRIZE_NO_STOCK": ("failed", "本场奖品已抢完"),
    "PRIZE_LIMIT_DAY": ("failed", "当天领取次数已用完"),
    "PRIZE_LIMIT_WEEK": ("failed", "本周领取次数已用完"),
    "PRIZE_LIMIT_MONTH": ("failed", "本月领取次数已用完"),
    "PRIZE_RESTRIC_LIMIT": ("failed", "领取次数已达上限"),
    "PRIZE_ISSUE_FAILED": ("unknown", "奖品发放待核实"),
}
LOG_STATES = {
    "retryable": ("failed", "本次未成功，可重试"),
    "terminal": ("failed", "本次未成功，停止重试"),
    "submitted": ("unknown", "已提交，结果待核实"),
    "verification_required": ("auth", "需完成官方验证"),
    "waiting_session": ("pending", "正在等待活动授权"),
    "retry": ("pending", "等待重试"),
    "unsigned": ("failed", "未签到"),
    "confirmed": ("done", "已确认完成"),
}


def log_fields(row, event):
    code = str(event.get("code", ""))
    if code in LOG_ERRORS or code == "SUCCESS" or re.fullmatch(r"-?[0-9]{1,9}", code):
        row["code"] = code
    if type(event.get("submitted")) is bool:
        row["submitted"] = event["submitted"]
    if event.get("uncertain") or event.get("state") == "uncertain":
        row.update(state="unknown", detail=LABELS["unknown"])
        return
    if row["state"] == "done":
        return
    if row["slug"] == "recharge" and code == "420000" and not row.get("submitted"):
        row.update(state="auth", detail="App 续期被拒，请重新登录或导入新缓存")
        return
    if code in LOG_ERRORS and row["state"] in ("failed", "unknown"):
        row["state"], row["detail"] = LOG_ERRORS[code]
    elif event.get("state") in LOG_STATES:
        row["state"], row["detail"] = LOG_STATES[event["state"]]
    if row["slug"] == "checkin" and row.get("submitted") is False:
        message = event.get("message")
        for prefix, reason in (("连接 APP 活动认证服务失败", "活动认证连接失败"),
                               ("连接签到服务失败", "签到服务连接失败"), ("官方要求验证", "需完成官方验证")):
            if isinstance(message, str) and message.startswith(prefix):
                row["detail"] = reason
                break


class Projection:
    instant = staticmethod(instant)

    def __init__(self, scope, phones, active, manual, logs=None):
        self.logs = logs
        self.scope = scope.encode()
        self.accounts = {aid: {"phoneMasked": phone[:3] + "****" + phone[-4:],
                               "digest": hmac.digest(self.scope, phone.encode(), "sha256").hex()}
                         for aid, phone in phones.items() if re.fullmatch(r"1[0-9]{10}", phone or "")}
        self.active = self.accounts.keys() & active
        self.manual = manual
        self.automatic = self.active - manual
        self.plans, self.records = {}, {}
        self.unavailable = []

    def row(self, aid, kind, *key):
        # Keep archived account IDs distinct even when the current pool no longer has a number.
        identity = json.dumps([self.slug, aid, kind, *key], separators=(",", ":")).encode()
        return dict(id=hmac.digest(self.scope, identity, "sha256").hex()[:32], slug=self.slug,
                    title=TITLES[self.slug], taskKind=kind, **self.accounts.get(aid, {}))

    def plan(self, aid, kind, clock, enabled, key="", *, date=None, days=None, state=None):
        if self.logs is not None:
            return
        if aid in self.manual and not ((self.slug == "monthly-coupon" and enabled)
                                       or (self.slug == "recharge" and kind == "周三抢券")):
            return
        if not isinstance(clock, str) or not CLOCK.fullmatch(clock):
            return
        row = self.row(aid, kind, "plan", key)
        if date and instant(date):
            row["date"] = instant(date).date().isoformat()
        elif days:
            row["days"] = days
        if state in ("running", "preparing", "armed", "queued"):
            summary = LABELS["running"]
        elif not enabled:
            summary = "计划已关闭"
        elif not self.background:
            summary = "后台未启动或活动已停用"
        elif aid not in self.active:
            summary = "账号待核验"
        else:
            summary = "已启用"
        row.update(time=clock, enabled=bool(enabled and self.background), summary=summary)
        self.plans[row["id"]] = row

    def record(self, aid, kind, item, key="", fallback=None):
        at = next((item.get(field) for field in ("time", "at", "finished_at", "finishedAt", "updated_at",
                                                "lastReceivedAt", "started_at") if item.get(field)), fallback)
        stamp = instant(at)
        # Older receipts (notably mobile rights) contain no timestamp. Never invent one.
        timestamp = stamp.isoformat() if stamp else ""
        if self.logs is not None and stamp and len(at) == 10:
            timestamp = stamp.date().isoformat()
        row = self.row(aid, kind, "record", key, timestamp)
        state, detail = receipt(item, self.slug)
        attempts = item.get("submissions", item.get("attempt_count"))
        if type(attempts) is int and 0 <= attempts < 100000:
            detail += f" · {attempts} 次" + ("提交" if "submissions" in item else "尝试")
        if kind == "周三抢券" and state == "done":
            detail = detail.replace("执行成功", "领券成功")
        row.update(at=timestamp, state=state, detail=detail)
        if self.logs is not None:
            log_fields(row, item)
        self.records[row["id"]] = row
        if self.logs is not None and self.slug in ("checkin", "star-day") and isinstance(item.get("attempts"), list):
            # The parent outcome may have been reconciled after an inconclusive attempt.
            for i, attempt in enumerate(item["attempts"]):
                if not isinstance(attempt, dict):
                    continue
                sent = instant(attempt.get("sent_at"))
                event = {field: attempt[field] for field in ("code", "state", "uncertain") if field in attempt}
                if "sent_at" in attempt:
                    event["submitted"] = bool(sent)
                part = self.record(aid, kind + "请求", event, (row["id"], i), sent.isoformat() if sent else at)
                if type(attempt.get("index")) is int and 1 <= attempt["index"] <= 100000:
                    part["sequence"] = attempt["index"]
                target = instant(item.get("scheduled_at"))
                if target:
                    part["batch"] = target.isoformat()
        return row

    def checkin(self, data):
        seen = set()
        for key, task in data.get("tasks", {}).items():
            aid, kind = task["login_id"], KINDS.get(task["kind"], "签到任务")
            self.plan(aid, kind, task["clock"], task["enabled"], key, state=task.get("state"))
            for i, event in enumerate(task.get("history", [])):
                self.record(aid, kind, event, (key, i) if self.logs is not None else key)
                seen.add((aid, task["kind"], event.get("time")))
        # The daily intent becomes visible before task.history is updated. Once a run
        # finishes the same receipt is stored in both places, so use history only once.
        for key, event in data.get("daily", {}).items():
            parts = key.rsplit(":", 2)
            if len(parts) != 3 or parts[1] not in ("signin", "flash"):
                continue
            aid, kind, _ = parts
            if (aid, kind, event.get("time")) not in seen:
                self.record(aid, KINDS[kind], event, key)

        if self.logs is not None:
            for aid, event in data.get("team_awards", {}).items():
                status = ("already_claimed" if event.get("status") in (4, 5) else
                          "login_required" if event.get("login_required") else
                          "submitted" if event.get("submitted") else "unknown")
                self.record(aid, "签到组队领奖", dict(state=status), fallback=event.get("checked_at"))
            for aid, event in data.get("team_joins", {}).items():
                month = str(event.get("month", ""))
                label = month[:4] + "-" + month[4:] + " " if re.fullmatch(r"[0-9]{6}", month) else ""
                state = {"joined": "success", "rejected": "failed"}.get(event.get("state"), "unknown")
                self.record(aid, label + "签到组队", dict(state=state))

    def legacy_commands(self, jobs):
        for identity, job in jobs.items():
            aid = job["login_id"]
            target = instant(job.get("next_run_at") or job["run_at"])
            if target:
                self.plan(aid, "定时发送", target.time().isoformat(), job["enabled"], identity,
                          date=None if job.get("weekly") else target.date().isoformat(),
                          days=[target.isoweekday()], state=job.get("state"))
            for run in [*job.get("history", []), job]:
                start = run.get("active_run_at") or run.get("run_at")
                for attempt in run.get("attempts", []):
                    index = attempt.get("index")
                    kind = f"第 {index} 次发送" if type(index) is int and 1 <= index <= 20 else "发送"
                    state = "pending" if attempt["status"] == "planned" else attempt["status"]
                    event = dict(state=state, submitted=bool(attempt.get("sent_at")),
                                 at=attempt.get("finished_at") or attempt.get("sent_at") or attempt.get("planned_at"))
                    self.record(aid, kind, event, (identity, start, index), start)

    def coupons(self, data):
        for key, operation in data.items():
            for event in [*operation.get("previous_attempts", []), operation]:
                at = event.get("created_at")
                if type(at) in (int, float):
                    at = datetime.fromtimestamp(at, BEIJING).isoformat()
                self.record(operation.get("login_id"), "用券", event, event.get("operation_id") or key, at)

    def accounts_history(self, data):
        star = self.slug == "star-day"
        if star:
            settings = data["settings"]
            for aid in self.automatic:
                self.plan(aid, "签到", settings["signin_time"], settings["signin_enabled"])
            for key, job in data.get("jobs", {}).items():
                at = instant(job.get("at"))
                if at and not job.get("immediate"):
                    for aid in job.get("login_ids", self.automatic):
                        self.plan(aid, "抢购", at.time().isoformat(), job["enabled"], key,
                                  date=None if job.get("daily") else at.date().isoformat(), state=job["state"])
        for aid, account in data.get("accounts", {}).items():
            if not star:
                self.plan(aid, "领券", account["clock"], account["auto_enabled"])
            for event in account.get("history", []):
                kind = KINDS.get(event.get("kind"), "活动执行") if star else "领券"
                if not star and not event.get("code"):
                    at = instant(event.get("time"))
                    if (at and at.strftime("%Y%m%d") == account.get("completed_date")
                            and event == account["history"][-1]):
                        event = dict(event, confirmed=True)
                self.record(aid, kind, event)

    def plugin(self, data):
        if self.slug == "mobile-rights":
            for aid, attempts in data.get("attempts", {}).items():
                for order, event in attempts.items():
                    self.record(aid, "权益领取", dict(event, state=event.get("status")), order)
            return
        settings = data.get("settings", {})
        if self.slug == "lingxi-welfare":
            # Explicit unselection is meaningful in the managed welfare scheduler.
            for aid in settings.get("login_ids", ()):
                self.plan(aid, "福利官打卡", settings["time"], settings["enabled"])
            for aid, event in data.get("records", {}).items():
                self.record(aid, "福利官打卡", event, fallback=event.get("date"))
            return
        if self.slug == "net-age":
            for aid in self.automatic:
                self.plan(aid, "每日惊喜", "00:00", True)
            for aid, dates in data.get("records", {}).items():
                for day, event in dates.items():
                    self.record(aid, "每日惊喜", event, day, day)
            return
        if self.slug == "seven-day":
            for aid in self.automatic:
                self.plan(aid, "签到", settings["signin_time"], settings["signin_enabled"])
            for aid, dates in data.get("records", {}).items():
                for day, events in dates.items():
                    for kind, event in events.items():
                        row = self.record(aid, KINDS.get(kind, "活动执行"), event, (day, kind), day)
                        if self.logs is not None and kind == "claim" and event.get("confirmed") and not event.get("uncertain"):
                            row.update(state="pending", detail="领奖已受理，到账待核实")
            return
        if self.slug != "native-group":
            for aid in self.automatic:
                self.plan(aid, "签到", settings.get("time") or settings.get("start_time"), settings["enabled"])
        for aid, events in data.get("records", {}).items():
            for event in events:
                kind = "组队" if self.slug == "native-group" else KINDS.get(event.get("kind"), "签到")
                self.record(aid, kind, event)

    def recharge_result(self, aid, run, item):
        mode = run.get("mode")
        kind = {"plan": "周三抢券", "legacy": "周三抢券", "warmup": "预热"}.get(mode, "抢券测试")
        if mode == "warmup" and item.get("state") == "completed":
            item = dict(item, state="success")
        if self.logs is None:
            at = item.get("last_received_at") or run.get("finished_at") or run.get("run_at")
            self.record(aid, kind, item, run["id"], at)
            return
        # The scheduled time is a batch label. Preheating can precede it by ten minutes.
        batch = instant(run.get("run_at") or run.get("start_at"))
        rounds = item.get("warmups") or {}
        for stage, name in (("initial", "首轮预热"), ("refresh", "二次预热"), ("test", "测试预热")):
            event = rounds.get(stage)
            if not event:
                continue
            passed = event.get("state") == "armed" and event.get("prepared_at") and event.get("exchange_ok") is True
            warmup = self.record(aid, name, {"state": "success" if passed else event.get("state"),
                                             "code": event.get("last_code")}, run["id"], event.get("checked_at"))
            warmup["submitted"] = False
            if passed:
                warmup["detail"] = "换票成功，已通过预热"
            elif warmup.get("code") == "420000" and event.get("exchange_ok") is None:
                warmup["detail"] = "未换票，" + warmup["detail"]
            else:
                exchange = {True: "换票成功", False: "换票失败", None: "未确认换票"}[event.get("exchange_ok")]
                warmup["detail"] = exchange + "，" + warmup["detail"]
            if batch:
                warmup["batch"] = batch.isoformat()
        prepared = instant(item.get("prepared_at"))
        at = (item.get("last_received_at") or item.get("last_sent_at") or item.get("checked_at")
              or item.get("prepared_at") or (item.get("preparation_result") or {}).get("checkedAt")
              or run.get("finished_at") or run.get("created_at"))
        if item.get("last_code") and not item.get("code"):
            item = dict(item, code=item["last_code"])
        row = self.record(aid, kind, item, run["id"], at)
        if batch:
            row["batch"] = batch.isoformat()
        if item.get("submissions") == 0 and item.get("state") in ("skipped", "failed"):
            row["submitted"] = False
            # Matches only fixed local decisions, never an upstream error or raw response.
            reason = item.get("message")
            if reason in ("账号中心登录无效，未参与", "活动登录或设备核验未通过，未参与",
                          "主登录已变化、失效或核验未完成，未提交", "预热会话已更换，未提交",
                          "开抢前复核超时，未提交", "活动资格未确认，未参与", "账号有其他任务，未参与",
                          "已有本场提交或结果待确认，未重复执行", "本场已有结果、发放中或已锁定，未重复领取",
                          "该号码为 08:00 场，不在本次窗口", "该号码为 10:00 场，不在本次窗口"):
                row["detail"] = reason
        if prepared and item.get("state") == "armed":
            row.update(detail="预热通过，等待抢券", submitted=False)
        elif prepared and not rounds and mode in ("plan", "test"):
            warmup = self.record(aid, "抢券预热", {"state": "success"}, run["id"], prepared.isoformat())
            warmup.update(detail="预热通过", submitted=False)
            if batch:
                warmup["batch"] = batch.isoformat()

    def recharge(self, scheduler, weekly, daily_enabled):
        # Plan IDs reference pool logins. Legacy jobs and test runs reference recharge accounts.
        with scheduler.manager.lock:
            pool_ids = {identity: row.pool_login_id or identity for identity, row in scheduler.manager.accounts.items()}
        controller = getattr(scheduler, "plan_controller", None)
        archived, legacy = {}, set()
        if controller:
            for plan in controller.plans():
                for aid in plan["account_ids"]:
                    self.plan(aid, "周三抢券", plan["start_time"], plan["enabled"], plan["id"],
                              date=plan.get("date"), days=[3])
            # Read the same two tables as detail(), without fetching sensitive request/response payloads.
            with controller.lock:
                runs = controller.db.execute("SELECT id, payload FROM runs").fetchall()
                rows = controller.db.execute("SELECT run_id, account_id, payload FROM accounts").fetchall()
            archived = {uid: dict(json.loads(raw), id=uid) for uid, raw in runs}
            for run_id, identity, payload in rows:
                run = archived.get(run_id)
                if not run:
                    continue
                aid = identity if run.get("plan_id") else pool_ids.get(identity, identity)
                if run.get("mode") == "legacy":
                    legacy.add((aid, str(run.get("run_at"))[:10]))
                self.recharge_result(aid, run, json.loads(payload))
            if self.logs is not None:
                collect_requests(self, controller, pool_ids, archived, self.logs,
                                 PAGE_SIZE * int(self.logs.get("page", 1)) + 1)
        with scheduler.lock:
            for run_id, run in getattr(scheduler, "diagnostic_runs", {}).items():
                if run_id not in archived:
                    for identity, item in run.get("results", {}).items():
                        self.recharge_result(pool_ids.get(identity, identity), run, item)
            for identity, job in scheduler.jobs.items():
                aid = pool_ids.get(identity, identity)
                at = instant(job.get("run_at"))
                if at and not job.get("immediate") and not (controller and controller.managed):
                    self.plan(aid, "周三抢券", at.time().isoformat(), job["enabled"], identity,
                              date=None if job.get("weekly") else at.date().isoformat(),
                              days=[at.isoweekday()], state=job.get("state"))
                if not controller and job.get("state") != "waiting":
                    self.record(aid, "周三抢券", job, identity, job.get("run_at"))
                for event in job.get("history", []):
                    self.record(aid, "抢券过程", event, identity)
        if weekly:
            with weekly.lock:
                for day, run in weekly.runs.items():
                    for aid, item in run.get("prepared", {}).items():
                        self.record(aid, "预热", dict(item, state="success" if item.get("ready") else "failed"),
                                    day, item.get("checkedAt") or day)
                    for aid, item in run.get("completed", {}).items():
                        if (aid, day) not in legacy:
                            self.record(aid, "周三抢券", item, day, day)
        daily = getattr(scheduler, "daily", None)
        if daily:
            self.background = daily_enabled and getattr(scheduler, "daily_enabled", True)
            with daily.lock:
                settings = daily.data["settings"]
                for aid in self.automatic:
                    self.plan(aid, "充值日打卡", settings["time"], settings["enabled"])
                for aid, item in daily.data["records"].items():
                    progress = item.get("progress", {})
                    if progress.get("today_signed") and progress.get("date") == item.get("attempt_date"):
                        item = dict(item, state="signed")
                    self.record(aid, "充值日打卡", item, fallback=item.get("attempted_at") or progress.get("queried_at"))


def project_ledger(ext, phones, active, args, scope, *, background=True, recharge_background=True, weekly=None, manual=frozenset()):
    logs = args if args.get("mode") == "logs" else None
    view = Projection(scope, phones, active, manual, logs)
    manager = ext.get("plugin_host") or ext.get("platform_manager")
    schedulers = {slug: ext.get(key) for slug, key in (
        ("checkin", "checkin_scheduler"), ("star-day", "star_day_scheduler"),
        ("coupons", "coupon_uses"), ("mobile-rights", "mobile_rights"),
        ("net-age", "net_age_surprise_scheduler"), ("monthly-coupon", "monthly_coupon_scheduler"))}
    if "plugin_host" in ext:
        schedulers["lingxi-tasks"] = ext.get("lingxi_scheduler")
    stopped = set()
    if manager:
        with manager.lock:
            for key, entry in manager.platforms.items():
                if key in TITLES and key not in schedulers:
                    schedulers[key] = getattr(entry.get("controller"), "scheduler", None)
                    if entry.get("stopped"):
                        stopped.add(key)
    if ext.get("recharge_app"):
        schedulers["recharge"] = ext["recharge_app"].extensions.get("scheduler")
    for slug, scheduler in schedulers.items():
        if args.get("slug") and args["slug"] != slug:
            continue
        if not scheduler:
            continue
        try:
            if getattr(scheduler, "load_error", False):
                raise ValueError("scheduler data unavailable")
            view.slug = slug
            feature = ext.get("feature_control")
            flag = "lingxi" if slug == "lingxi-tasks" else slug
            enabled = slug not in stopped and (not feature or feature.enabled(flag))
            view.background = enabled and (recharge_background if slug == "recharge" else background)
            if slug == "recharge":
                view.recharge(scheduler, weekly, enabled and background)
                continue
            if slug == "checkin" and ext.get("checkin_beans"):
                beans = ext["checkin_beans"]
                with scheduler.lock:
                    clock = scheduler.data.get("automation", {}).get("signin_time")
                with beans.lock:
                    for aid in view.automatic:
                        view.plan(aid, "签到豆", clock, True)
                    for aid, item in beans.data.items():
                        view.record(aid, "签到豆", item, fallback=item.get("checked_at") or item.get("date"))
            with scheduler.lock:
                if slug == "lingxi-tasks":
                    view.legacy_commands(scheduler.jobs)
                    continue
                if slug == "coupons":
                    view.coupons(scheduler.data)
                    continue
                data = scheduler.data
                campaign = data.get("campaign") or {}
                now = datetime.now(BEIJING)
                end = instant(campaign.get("end_at") or campaign.get("endTime"))
                start = instant(campaign.get("start_at") or campaign.get("startTime"))
                if (end and now > end) or (start and now < start):
                    view.background = False
                if slug == "checkin":
                    view.checkin(data)
                elif slug in ("monthly-coupon", "star-day"):
                    view.accounts_history(data)
                else:
                    view.plugin(data)
        except Exception as error:
            logging.warning("活动记录暂不可用 %s %s", slug, type(error).__name__)
            view.unavailable.append(TITLES[slug])
    if logs is not None and ext.get("manual_activity_logs"):
        for slug in ("information", "member-benefits", "net-age", "mobile-rights"):
            if not args.get("slug") or args["slug"] == slug:
                view.slug = slug
                try:
                    ext["manual_activity_logs"](view, slug)
                except Exception as error:
                    logging.warning("逐号操作记录暂不可用 %s %s", slug, type(error).__name__)
                    view.unavailable.append(TITLES[slug])
    rows = view.records.values()
    if logs is not None:
        phone, day = args.get("phone", ""), args.get("day", "")
        rows = (row for row in rows if (not phone or row.get("phoneMasked", "").endswith(phone))
                and (not day or row["at"][:10] == day))
    records = sorted(rows, key=lambda row: (row["at"], row["id"]), reverse=True)
    offset = (max(1, int(args.get("page", 1))) - 1) * PAGE_SIZE
    return {"plans": list(view.plans.values()), "records": records[offset:offset + PAGE_SIZE],
            "unavailable": view.unavailable, "hasMore": len(records) > offset + PAGE_SIZE}
