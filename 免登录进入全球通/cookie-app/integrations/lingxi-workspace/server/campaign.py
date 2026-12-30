"""按北京时间保存每日口令，派发有截止时间的批量发送并生成脱敏通知。"""
import hashlib
import re
import secrets
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta

from task_fields import BEIJING, at_day, clock_text, local_now, masked, preparation_failure
from credential_health import CredentialHealth, campaign_login_ready
from store import BURST_DISPATCH_SECONDS, CAMPAIGN_WARMUP_SECONDS, WorkspaceError, now_iso, optional

DEFAULTS = {"enabled": True, "accountIds": [], "weekdays": [2, 4], "startTime": "10:00:00.000", "endTime": "10:00:05.000", "burstCount": 5,
            "runDate": "", "intervalMs": 0}
CLOCK_PATTERN = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?")
TERMINAL = {"completed", "failed", "unknown", "missed", "stopped"}


def awaiting_rebuild(task):
    return task["state"] == "stopped" and (task.get("lastResult") in (
        "每周配置已更新，等待重建计划", "口令已修改，等待重建计划"
    ) or (task.get("lastResult") == "计划已关闭，停止后续发送" and
          not task.get("lastStartedAt") and not task.get("burstResults")))


def normalize_clock(value):
    if not isinstance(value, str) or not CLOCK_PATTERN.fullmatch(value):
        raise WorkspaceError("请填写精确到秒或毫秒的时间")
    base, _, fraction = value.partition(".")
    return f"{base}.{(fraction or '000').ljust(3, '0')}"


def occurs(plan, day):
    return day.isoformat() == plan["runDate"] if plan["runDate"] else day.isoweekday() in plan["weekdays"]


def window(plan, day):
    """日期始终指北京时间的开始日，结束时刻是开区间。"""
    start, end = (at_day(day, plan[field]) for field in ("startTime", "endTime"))
    if end < start:
        end += timedelta(days=1)
    return start, end


def overlaps(first, second):
    # 两个窗口均不超过 30 秒，只有同日或相邻日可能重叠。周日跨周也参与比较。
    if second["runDate"] and not first["runDate"]:
        first, second = second, first
    dates = ([datetime.fromisoformat(first["runDate"]).date()] if first["runDate"] else
             [datetime(2026, 1, 5).date() + timedelta(days=d - 1) for d in first["weekdays"]])
    for date in dates:
        start, end = window(first, date)
        for delta in (-1, 0, 1):
            other = date + timedelta(days=delta)
            if occurs(second, other):
                left, right = window(second, other)
                if left < end and start < right:
                    return True
    return False


def schedule_text(plan, day):
    start, end = window(plan, day)
    def fmt(moment):
        return moment.isoformat(" ", timespec="milliseconds")[:-6]
    pace = f"间隔 {plan['intervalMs']} 毫秒" if plan["intervalMs"] else "窗口内均分"
    return (f"北京时间\n预热 {fmt(start - timedelta(seconds=CAMPAIGN_WARMUP_SECONDS))}\n"
            f"执行 {fmt(start)} 至 {fmt(end)}\n每号 {plan['burstCount']} 次 · {pace}")


def send_target(due, end, index, count, interval_ms):
    if interval_ms:
        return due + timedelta(milliseconds=index * interval_ms)
    # 均分跨零点窗口时保留首发，将最靠近零点的一次后续请求对齐零点，不增加次数。
    due, end = due.astimezone(BEIJING), end.astimezone(BEIJING)
    midnight = end.replace(hour=0, minute=0, second=0, microsecond=0)
    if count > 1 and due < midnight < end:
        anchor = max(1, min(count - 1, round((midnight - due) / (end - due) * count)))
        if index == anchor:
            return midnight
    return due + (end - due) * (index / count)


def test_verdict(task):
    """仅使用明确的活动回执，普通对话、网络错误均不能证明口令有效。"""
    last = max(task.get("burstResults") or [{}], key=lambda item: item.get("number", 0))
    if task["state"] != "completed" or last.get("state") != "completed":
        return "待确认"
    reply = (last.get("output") or "").strip()
    if re.search(r"^(?:抱歉|很遗憾|对不起)?[，,！! ]*(?:[你您](?:输入)?的)?(?:该|本次)?口令(?:有误|错误|不正确|已失效|无效|已过期|不匹配)(?:$|[，。！,!. ])", reply):
        return "无效"
    elif re.search(r"^(?:恭喜[您你]?[，！! ]*)?(?:口令(?:正确|验证成功)(?:$|[，。！,!. ])|[您你]已锁定下期抢先资格|太准啦[，, ]*就是.{1,80}[您你]已获得)", reply):
        return "有效"
    return "待确认"


def report_tasks(task_ids, by_id):
    # 账号删除会清除对应的任务明细，不能因此丢掉同批其他账号的结果。
    return [by_id.get(tid) or {"id": tid, "accountId": "", "state": "unknown", "lastResult": "任务明细已移除，结果待确认"}
            for tid in task_ids]


def test_summary(tasks):
    results = [task.get("testVerdict") or test_verdict(task) for task in tasks]
    return " · ".join(f"{label} {results.count(label)}" for label in ("有效", "无效", "待确认"))


def source_exclusion(source, *, preheat=False):
    """只依据计划所选来源的授权判断，编辑、保存与预热共用。"""
    if source is None:
        return "计划所选来源不可用"
    if source.get("health") == "login_required":
        return "App 需重新登录"
    if source.get("health") != "valid":
        return "App 登录状态待确认"
    if source.get("lingxi") == "login_required":
        return "灵犀授权未通过"
    if source.get("state") != "ready":
        return "计划所选来源尚未就绪"
    # 灵犀验证时间可能自然过期，预热可重新验证，正式发送仍须本轮预热成功。
    if source.get("lingxi") != "valid" and not (preheat and source.get("lingxi") == "unconfirmed"):
        return "灵犀授权待确认"
    return None


class Campaigns:
    def __init__(self, engine):
        self.engine, self.store = engine, engine.store

    def plans(self, owner):
        # The original weekly record keeps its identity. New documents have globally unique keys.
        rows = self.store.list("campaign", owner, limit=None)
        result = {"weekly": {**DEFAULTS, "name": "默认计划", "revision": 0}}
        for row in rows:
            key = row.get("planId", row["id"])
            value = {**DEFAULTS, "name": "默认计划", **row}
            value["enabled"] = row.get("enabled", False)
            value.pop("reminderTime", None)
            for field in ("startTime", "endTime"):
                value[field] = normalize_clock(value[field])
            result[key] = value
        return result

    def settings(self, owner, plan_id="weekly"):
        plans = self.plans(owner)
        if not isinstance(plan_id, str) or plan_id not in plans:
            raise WorkspaceError("计划不存在或无访问权限", "NOT_FOUND", 404)
        return plans[plan_id]

    @staticmethod
    def day_key(owner, plan_id, day):
        return day + "-" + hashlib.sha256(f"{owner}:{plan_id}".encode()).hexdigest()[:32]

    def cancel_pending(self, owner, plan_id, day, reason, keep=None):
        for task in self.store.list("task", owner, limit=None):
            if (task.get("campaignDate") and day in (None, task["campaignDate"]) and task.get("planId", "weekly") == plan_id
                    and task["state"] == "scheduled" and task["accountId"] not in (keep or ())):
                self.engine.stop_task(owner, task["id"], reason)

    def stop_plan(self, owner, plan_id):
        for run in self.store.list("prize_query", owner, limit=None):
            if run.get("planId", "weekly") == plan_id and run["state"] not in TERMINAL:
                self.store.put("prize_query", run["id"], owner, run, state="stopped", revision=run["revision"])
        for task in self.store.list("task", owner, limit=None):
            if (task.get("kind") == "burst" and task.get("planId", "weekly") == plan_id
                    and task["state"] in ("scheduled", "running")):
                self.engine.stop_task(owner, task["id"], "计划已关闭，停止后续发送")

    def set_enabled(self, owner, body):
        enabled = body.get("enabled")
        if type(enabled) is not bool:
            raise WorkspaceError("请填写计划开关状态")
        plan_id = body.get("planId", "weekly")
        with self.store.lock("campaign:" + owner):
            previous = self.settings(owner, plan_id)
            if "revision" in body and body["revision"] != previous["revision"]:
                raise WorkspaceError("计划已被修改，请刷新后重试", "REVISION_CONFLICT", 409)
            if not enabled:
                if previous["enabled"]:
                    value = {key: previous[key] for key in DEFAULTS}
                    value.update(enabled=False, name=previous["name"], planId=plan_id)
                    self.store.put("campaign", previous.get("id", secrets.token_hex(16)) if plan_id == "weekly" else plan_id,
                                   owner, value, state="disabled", revision=previous["revision"] or None)
                self.stop_plan(owner, plan_id)
        if enabled and not previous["enabled"]:
            allowed = set(body.get("accountIds", previous["accountIds"]))
            return self.save(owner, {**previous, "planId": plan_id, "enabled": True,
                                     "accountIds": [a for a in previous["accountIds"] if a in allowed]})
        return self.view(owner)

    def save(self, owner, body):
        plan_id = body.get("planId", "weekly")
        creating = plan_id == "new"
        if creating:
            plan_id = secrets.token_hex(16)
        settings = {key: body.get(key, default) for key, default in DEFAULTS.items()}
        for key in ("startTime", "endTime"):
            settings[key] = normalize_clock(settings[key])
        ids, days = settings["accountIds"], settings["weekdays"]
        if not isinstance(settings["enabled"], bool) or not isinstance(ids, list) or not all(isinstance(aid, str) for aid in ids) or len(set(ids)) != len(ids):
            raise WorkspaceError("请选择不同的执行账号")
        if settings["enabled"] and not ids:
            raise WorkspaceError("启用前请选择账号")
        date = settings["runDate"]
        if date != "":
            try:
                if datetime.strptime(date, "%Y-%m-%d").date().isoformat() != date:
                    raise ValueError()
            except (ValueError, TypeError):
                raise WorkspaceError("请选择有效的执行日期")
            settings["weekdays"] = []
        elif not isinstance(days, list) or not days or not all(type(day) is int and 1 <= day <= 7 for day in days) or len(set(days)) != len(days):
            raise WorkspaceError("请选择有效的每周执行日")
        if type(settings["burstCount"]) is not int or not 1 <= settings["burstCount"] <= 10:
            raise WorkspaceError("每号发送次数为 1–10 次")
        start, end = window(settings, "2026-01-01")
        if not 1 <= (end - start).total_seconds() <= 30:
            raise WorkspaceError("发送窗口须为 1–30 秒")
        interval = settings["intervalMs"]
        if type(interval) is not int or interval < 0 or interval > 30000:
            raise WorkspaceError("发送间隔须为非负整数毫秒")
        if settings["burstCount"] == 1:
            settings["intervalMs"] = 0
        elif (settings["burstCount"] - 1) * interval >= round((end - start).total_seconds() * 1000):
            raise WorkspaceError("最后一次发送须早于结束时间，请缩短间隔或减少次数")
        with self.store.lock("campaign:" + owner):
            bindings, _, numbers = self._resolve_accounts(owner, ids)
            selected = list(bindings.values())
            removed = len(ids) - len(selected)
            if settings["enabled"] and not selected:
                self.store.get("account", ids[0], owner)  # 区分删除竞态和已有但无效的授权
                raise WorkspaceError("没有 App 与灵犀均有效的账号，请先核对账号中心", "NO_ACCOUNTS", 409)
            ids = settings["accountIds"] = selected
            plans = self.plans(owner)
            if not isinstance(plan_id, str) or not creating and plan_id not in plans:
                raise WorkspaceError("计划不存在或无访问权限", "NOT_FOUND", 404)
            previous = plans.get(plan_id, {})
            now = local_now()
            today = now.date().isoformat()
            if date and settings["enabled"] and window(settings, date)[1] <= now:
                raise WorkspaceError("指定日期的发送窗口已结束，请选择未来时间")
            name = body.get("name", previous.get("name", ""))
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > 40 or not name.isprintable():
                raise WorkspaceError("请填写 1–40 字的计划名称")
            settings.update(name=name.strip(), planId=plan_id)
            if "revision" in body and body["revision"] != previous.get("revision", 0):
                raise WorkspaceError("计划已被修改，请重新打开后再保存", "REVISION_CONFLICT", 409)
            selected_numbers = {numbers[aid] for aid in ids}
            for key, other in plans.items():
                if key == plan_id:
                    continue
                if other["name"] == settings["name"]:
                    raise WorkspaceError("已有同名计划，请更换名称")
                if (settings["enabled"] and other["enabled"] and any(numbers.get(aid) in selected_numbers for aid in other["accountIds"])
                        and overlaps(settings, other)):
                    raise WorkspaceError(f"与「{other['name']}」的执行号码和时间重叠，请调整", "PLAN_OVERLAP", 409)
            writes = [dict(kind="campaign", identity=previous.get("id", secrets.token_hex(16)) if plan_id == "weekly" else plan_id,
                           owner=owner, value=settings, state="enabled" if settings["enabled"] else "disabled",
                           revision=previous.get("revision") or None)]
            if "phrase" in body:
                phrase = body["phrase"]
                if not isinstance(phrase, dict) or phrase.get("date") != (date or today):
                    raise WorkspaceError("口令日期与计划不一致，请重新选择日期")
                change = self.phrase_change(owner, plan_id, phrase)
                if change:
                    writes.append(change)
            elif not self.phrase(owner, date or today, plan_id)["message"].strip():
                raise WorkspaceError("请填写执行口令", "PHRASE_REQUIRED")
            unchanged = len(writes) == 1 and all(previous.get(k) == settings[k] for k in
                                                   ("startTime", "endTime", "burstCount", "intervalMs", "runDate", "weekdays"))
            if settings["enabled"] and (not unchanged or any(previous.get(k) != v for k, v in settings.items())):
                target = date or next(d for i in range(8) if occurs(settings, d := now.date() + timedelta(days=i))
                                      and window(settings, d)[1] > now)
                content = schedule_text(settings, target) + f"\n参与 {len(ids)} 个账号 · 剔除 {removed} 个无效或重复账号"
                if not date:
                    content += "\n每周" + "、".join("一二三四五六日"[d - 1] for d in sorted(days)) + "，按开始日填写口令"
                writes.append(dict(kind="notification", owner=owner, state="pending",
                    identity=f"plan-{self.day_key(owner, plan_id, str(target))}-{previous.get('revision', 0) + 1}",
                    value={"title": "灵犀口令预热与执行计划 · " + masked(settings["name"]), "content": content}))
            self.store.put_many(writes)
            keep = ids if unchanged and settings["enabled"] else []
            self.cancel_pending(owner, plan_id, None, "每周配置已更新，等待重建计划", keep)
            if not settings["enabled"]:
                self.stop_plan(owner, plan_id)
        return {**self.view(owner), "savedPlanId": plan_id, "removedAccounts": removed}

    def _resolve_accounts(self, owner, ids, *, preheat=False):
        """一次目录读取，按真实号码选择完整会话。删除、停用的原来源不能借别的来源复活。"""
        directory = CredentialHealth(self.engine, self).directory(owner, internal=True)
        sources, numbers, preferred = {}, {}, {}
        for number in directory["numbers"]:
            for source in number["sources"]:
                aid = source["id"]
                sources[aid], numbers[aid] = source, number["id"]
                # 只让明确更新且两个核验都通过的来源替换已有绑定。
                # 旧库没有登录时间时保留原选择，不能用后台保活时间推断先后。
                if source.get("sourceUpdatedAt") and not source_exclusion(source):
                    preferred.setdefault(number["id"], source)
        chosen, rejected, seen = {}, {}, set()
        for aid in ids:
            number, original = numbers.get(aid), sources.get(aid)
            source = preferred.get(number, original)
            reason = source_exclusion(source, preheat=preheat)
            if not reason and number in seen:
                reason = "同一号码已选其他来源"
            if reason:
                rejected[aid] = reason
            else:
                seen.add(number)
                chosen[aid] = source["id"]
        return chosen, rejected, numbers

    def valid_accounts(self, owner, ids, *, preheat=False, exclusions=None):
        chosen, rejected, _ = self._resolve_accounts(owner, ids, preheat=preheat)
        if exclusions is not None:
            exclusions.update(rejected)
        return list(chosen.values())

    def _current_ids(self, owner, ids):
        # 手动测试允许复核未确认状态。已有新授权时，使用与预热相同的首选来源。
        chosen, _, numbers = self._resolve_accounts(owner, ids)
        result = {}
        for aid in ids:
            result.setdefault(numbers.get(aid, aid), chosen.get(aid, aid))
        return list(result.values())

    def phrase(self, owner, day, plan_id="weekly"):
        current = optional(self.store, "phrase", self.day_key(owner, plan_id, day), owner)
        if not current and plan_id == "weekly":
            current = optional(self.store, "phrase", day, owner)
        return current or {"date": day, "message": "", "revision": 0}

    def phrase_for_date(self, owner, body):
        plan_id = body.get("planId", "weekly")
        self.settings(owner, plan_id)
        day = body.get("date")
        try:
            parsed = datetime.strptime(day, "%Y-%m-%d").date()
        except (ValueError, TypeError):
            raise WorkspaceError("请选择有效的执行日期")
        if day != parsed.isoformat() or parsed < local_now().date():
            raise WorkspaceError("请选择今天或未来的执行日期")
        saved = self.phrase(owner, day, plan_id)
        return {key: saved[key] for key in ("date", "message", "revision")}

    def phrase_change(self, owner, plan_id, body):
        day, message = body.get("date"), body.get("message")
        if not isinstance(message, str) or not message.strip():
            raise WorkspaceError("请填写执行口令", "PHRASE_REQUIRED")
        if len(message) > 2000:
            raise WorkspaceError("口令不能超过 2000 字")
        previous = self.phrase(owner, day, plan_id)
        if "revision" in body and body["revision"] != previous["revision"]:
            raise WorkspaceError("当日口令已被修改，请重新打开后再保存", "REVISION_CONFLICT", 409)
        if previous["message"] == message.strip():
            return None
        return dict(kind="phrase", identity=previous.get("id", self.day_key(owner, plan_id, day)), owner=owner,
                    value={"date": day, "message": message.strip(), "planId": plan_id},
                    revision=previous["revision"] or None)

    def save_phrase(self, owner, body):
        day = body.get("date")
        try:
            parsed = datetime.strptime(day, "%Y-%m-%d").date()
        except (ValueError, TypeError):
            raise WorkspaceError("口令日期无效")
        with self.store.lock("campaign:" + owner):
            plan_id = body.get("planId", "weekly")
            date = self.settings(owner, plan_id)["runDate"]
            today = local_now().date()
            if date and (day != date or parsed < today):
                raise WorkspaceError("请为计划指定的执行日期填写口令")
            if not date and (parsed.isoformat() != day or not today <= parsed <= today + timedelta(days=31)):
                raise WorkspaceError("口令日期须在今天至未来 31 天内")
            change = self.phrase_change(owner, plan_id, body)
            if not change:
                return {"phrase": self.phrase(owner, day, plan_id)}
            self.store.put(**change)
            self.cancel_pending(owner, plan_id, day, "口令已修改，等待重建计划")
        return {"phrase": self.phrase(owner, day, plan_id)}

    def view(self, owner):
        now = local_now()
        today = now.date().isoformat()
        plans = [{"planId": key, "settings": settings, "phrase": self.phrase(owner, settings["runDate"] or today, key)}
                 for key, settings in self.plans(owner).items()]
        plans.sort(key=lambda row: (row["planId"] != "weekly", row["settings"]["startTime"], row["planId"]))
        tasks = [task for task in self.store.list("task", owner) if task.get("kind") == "burst"][:128]

        def public_task(task, reply_limit=50):
            value = dict(task)
            if task.get("testRunId") and task["state"] in TERMINAL:
                value["testVerdict"] = test_verdict(task)
            value["message"] = masked(value.get("message", ""))[:2000]
            value["burstResults"] = [{**reply, "output": masked(reply.get("output", ""))[:reply_limit], "error": masked(reply.get("error") or "")[:reply_limit]} for reply in task.get("burstResults", [])]
            return value

        tasks = [public_task(task) for task in tasks]
        by_id = {task["id"]: task for task in tasks}
        test_runs = self.store.list("test_run", owner, limit=32)
        campaign_runs = self.store.list("campaign_run", owner, limit=64)
        query_runs = self.store.list("prize_query", owner, limit=32)
        missing_ids = {tid for run in test_runs + campaign_runs + query_runs for tid in run["taskIds"] if tid not in by_id}
        by_id.update((task["id"], public_task(task)) for task in self.store.get_many("task", missing_ids, owner))

        def run_view(identity, kind, title, task_ids, scheduled_at=None):
            run_tasks = [by_id[task_id] for task_id in task_ids if task_id in by_id]
            states = {task.get("state") for task in run_tasks}
            state = "completed" if run_tasks and states <= TERMINAL and states == {"completed"} else "running" if "running" in states else "scheduled" if states & {"scheduled"} else "unknown"
            if run_tasks and states <= TERMINAL and state != "completed":
                state = "stopped" if states == {"stopped"} else "failed" if "failed" in states else "unknown"
            return {"id": identity, "kind": kind, "title": title, "state": state,
                    "scheduledAt": scheduled_at or next((task.get("dueAt") for task in run_tasks if task.get("dueAt")), None),
                    "completedAt": max((task.get("lastFinishedAt") for task in run_tasks if task.get("lastFinishedAt")), default=None),
                    "taskIds": task_ids, "tasks": run_tasks}

        runs = []
        for run in test_runs:
            entry = run_view(run["id"], "test", "灵犀口令一键测试", run.get("taskIds", []), run.get("scheduledAt"))
            entry.update(phraseDate=run.get("phraseDate"), phraseRevision=run.get("phraseRevision"),
                         planRevision=run.get("planRevision"))
            batch = report_tasks(run["taskIds"], by_id)
            if batch and all(task["state"] in TERMINAL for task in batch):
                entry["testSummary"] = test_summary(batch)
                if len(batch) != len(entry["tasks"]):
                    entry["state"] = "unknown"
            runs.append(entry)
        for run in campaign_runs:
            runs.append(run_view(run["id"], "campaign", "灵犀口令定时发送", run.get("taskIds", []), run.get("scheduledAt")))
        for run in query_runs:
            value = run_view(run["id"], "prize-query", "灵犀口令奖品查询", run["taskIds"], run["scheduledAt"])
            value.update(state=run["state"], accountCount=len(run["accountIds"]),
                         completedCount=sum(task["state"] in TERMINAL for task in value["tasks"]))
            runs.append(value)
        for task in tasks:
            if task.get("isTest") and not task.get("testRunId"):
                runs.append(run_view(task["id"], "single-test", "灵犀口令单号码测试", [task["id"]]))
        for entry, run in zip(runs, test_runs + campaign_runs + query_runs):
            entry["planId"] = run.get("planId", "weekly")
            entry["planName"] = run.get("planName", "默认计划")
        runs.sort(key=lambda run: run.get("scheduledAt") or "", reverse=True)
        return {**plans[0], "plans": plans, "serverTime": now.isoformat(),
                "tasks": tasks,
                "runs": runs[:64],
                "notifications": [{key: notice.get(key) for key in ("id", "title", "state", "updatedAt", "deliveryMessage")} for notice in self.store.list("notification", owner, limit=20)]}

    def enqueue(self, owner, identity, title, content, manual=False):
        if optional(self.store, "notification", identity, owner):
            return
        self.store.put("notification", identity, owner, {"title": title, "content": masked(content), **({"manual": True} if manual else {})}, state="pending")

    def make_task(self, owner, aid, message, start, end, count, identity, day=None, due=None, plan_id="weekly", interval_ms=0,
                  *, excluded=False, exclusion_reason=None):
        prior = optional(self.store, "task", identity, owner)
        if prior and not prior.get("excludedAtWarmup") and not awaiting_rebuild(prior):
            return prior
        trigger = due or start
        # 保留明细供预热和结果汇总，禁止失效账号出现在派发队列中。
        extra = {}
        if excluded:
            reason = exclusion_reason or "账号授权无效、未确认或重复"
            finished = now_iso()
            extra = {"preparationState": "failed", "lastResult": f"{reason}，本轮未发送",
                     "warmupFailure": {"code": "NOT_ELIGIBLE", "stage": "资格核验", "reason": reason, "at": finished},
                     "excludedAtWarmup": True, "remaining": 0, "lastScheduledAt": trigger.isoformat(),
                     "lastFinishedAt": finished}
        return self.store.put("task", identity, owner, {"kind": "burst", "accountId": aid, "message": message,
            "campaignDate": day, "planId": plan_id, "burstCount": count, "intervalMs": interval_ms, "warmupSeconds": CAMPAIGN_WARMUP_SECONDS, "endAt": end.isoformat(), "remaining": count,
            "completedCount": 0, "createdAt": now_iso(), "lastResult": None, "sendWindowSeconds": (end - trigger).total_seconds(), **extra},
            account_id=aid, state="stopped" if excluded else "scheduled",
            due_at=None if excluded else trigger, revision=prior["revision"] if prior else None)

    def test_send(self, owner, body):
        aid, message = body.get("accountId"), body.get("message")
        self.engine.account(owner, aid)
        if not isinstance(message, str) or not message.strip() or len(message) > 2000:
            raise WorkspaceError("请填写测试口令")
        start = local_now() + timedelta(seconds=5)
        with self.store.lock("campaign-test:" + owner):
            if any(task.get("isTest") and task["state"] in ("scheduled", "running") for task in self.store.list("task", owner)):
                raise WorkspaceError("已有测试正在执行，请等待结果", "BUSY", 409)
            identity = secrets.token_hex(16)
            task = self.make_task(owner, aid, message.strip(), start, start + timedelta(seconds=3), 1, identity)
            task["isTest"] = True
            return {"task": self.store.put("task", identity, owner, task, account_id=aid, state="scheduled", due_at=start, revision=task["revision"])}

    def test_send_all(self, owner, body=None):
        plan_id = (body or {}).get("planId", "weekly")
        with self.store.lock("campaign:" + owner):
            plan = self.settings(owner, plan_id)
            if not plan["enabled"]:
                raise WorkspaceError("计划已关闭，请先开启计划", "PLAN_DISABLED", 409)
            day = plan["runDate"] or local_now().date().isoformat()
            saved = self.phrase(owner, day, plan_id)
            saved_phrase_revision = saved["revision"]
            message = saved["message"].strip()
            if not message:
                raise WorkspaceError("请先保存该计划的执行口令", "PHRASE_REQUIRED", 409)
            for key, actual in (("phraseDate", day), ("phraseRevision", saved["revision"]), ("revision", plan["revision"])):
                if key in (body or {}) and body[key] != actual:
                    raise WorkspaceError("计划或口令已更新，请刷新后重新测试", "REVISION_CONFLICT", 409)
            now = local_now()
            start = now.replace(second=0, microsecond=0) + timedelta(minutes=1)
            return self.queue_test(owner, plan_id, plan, saved_phrase_revision, message, day, start, secrets.token_hex(16))

    def queue_test(self, owner, plan_id, plan, phrase_revision, message, day, start, run_id, automatic=False):
        account_ids = list(plan.get("accountIds") or [])
        if account_ids and not automatic:
            account_ids = self._current_ids(owner, account_ids)
        trigger, end = start, start + timedelta(seconds=10)
        with self.store.lock("campaign-test:" + owner):
            if optional(self.store, "test_run", run_id, owner):
                return
            if any(task.get("isTest") and task["state"] in ("scheduled", "running") and
                   (not automatic or task["accountId"] in account_ids) for task in self.store.list("task", owner, limit=None)):
                raise WorkspaceError("已有测试正在执行，请等待结果", "BUSY", 409)
            if not account_ids:
                raise WorkspaceError("请先在计划配置中选择账号", "NO_ACCOUNTS", 409)
            for aid in account_ids:
                self.engine.account(owner, aid)
            task_ids = []
            writes = []
            for aid in account_ids:
                identity = secrets.token_hex(16)
                task = {"kind": "burst", "accountId": aid, "message": message, "campaignDate": None,
                        "planId": plan_id, "burstCount": 1, "intervalMs": 0, "warmupSeconds": CAMPAIGN_WARMUP_SECONDS,
                        "endAt": end.isoformat(), "remaining": 1, "completedCount": 0, "createdAt": now_iso(),
                        "lastResult": None, "sendWindowSeconds": 10, "isTest": True, "testRunId": run_id}
                writes.append(dict(kind="task", identity=identity, owner=owner, value=task,
                                   account_id=aid, state="scheduled", due_at=trigger))
                task_ids.append(identity)
            writes.append(dict(kind="test_run", identity=run_id, owner=owner, value={
                "planId": plan_id, "planName": plan["name"], "taskIds": task_ids, "accountIds": account_ids, "phraseDate": day,
                "phraseRevision": phrase_revision, "planRevision": plan["revision"], "automatic": automatic,
                "scheduledAt": start.isoformat(), "triggerAt": trigger.isoformat(), "testEndAt": end.isoformat()},
                state="warmup_test" if automatic else "awaiting_report"))
            self.store.put_many(writes)
        return {"runId": run_id, "taskIds": task_ids, "accountIds": account_ids, "phraseDate": day,
                "phraseRevision": phrase_revision, "planRevision": plan["revision"], "scheduledAt": start.isoformat(), "triggerAt": trigger.isoformat(), "testStartAt": start.isoformat(), "testEndAt": end.isoformat()}

    def automatic_test(self, owner, plan_id, settings, now):
        if not settings["enabled"] or not settings["accountIds"]:
            return
        for date in (now.date(), now.date() + timedelta(days=1)):
            if not occurs(settings, date):
                continue
            day = date.isoformat()
            start = at_day(day, settings["startTime"]) - timedelta(seconds=CAMPAIGN_WARMUP_SECONDS)
            # 与现有发送器的提前派发窗口一致，留出验证时间，实际发送仍等待 start。
            if not start - timedelta(seconds=BURST_DISPATCH_SECONDS) <= now < start + timedelta(seconds=10):
                continue
            run_id = "auto-" + self.day_key(owner, plan_id, day)
            if optional(self.store, "test_run", run_id, owner):
                continue
            saved = self.phrase(owner, day, plan_id)
            try:
                if not saved["message"].strip():
                    raise WorkspaceError("请先保存该计划的执行口令", "PHRASE_REQUIRED", 409)
                selected = self.valid_accounts(owner, settings["accountIds"], preheat=True)
                if selected:
                    self.queue_test(owner, plan_id, dict(settings, accountIds=selected), saved["revision"],
                                    saved["message"].strip(), day, start, run_id, automatic=True)
            except WorkspaceError as exc:
                if exc.code not in {"BUSY", "PHRASE_REQUIRED", "NO_ACCOUNTS", "ACCOUNT_DISABLED", "NOT_FOUND"}:
                    raise
                if exc.code == "PHRASE_REQUIRED":
                    self.enqueue(owner, run_id + "-unavailable", "灵犀口令自动测试未执行 · " + settings["name"], str(exc))

    def query_prizes(self, owner, body=None):
        with self.store.lock("campaign:" + owner):
            if any(run["state"] not in TERMINAL for run in self.store.list("prize_query", owner, limit=32)):
                raise WorkspaceError("已有奖品查询正在执行，请等待结果", "BUSY", 409)
            now = local_now()
            day = now.date().isoformat()
            plan_id = (body or {}).get("planId", "weekly")
            plan = self.settings(owner, plan_id)
            if plan["runDate"] and plan["runDate"] != day:
                raise WorkspaceError("该计划的执行日期不是今天")
            message = self.phrase(owner, day, plan_id).get("message", "").strip()
            if not message:
                raise WorkspaceError("请先保存今天的灵犀口令", "PHRASE_REQUIRED", 409)
            account_ids = self._current_ids(owner, plan.get("accountIds") or [])
            if not account_ids:
                raise WorkspaceError("请先在计划配置中选择账号", "NO_ACCOUNTS", 409)
            for aid in account_ids:
                self.engine.account(owner, aid)
            identity = secrets.token_hex(16)
            self.store.put("prize_query", identity, owner, {
                "planId": plan_id, "planName": plan["name"], "accountIds": account_ids, "taskIds": [secrets.token_hex(16) for _ in account_ids],
                "message": message, "phraseDate": day, "scheduledAt": now.isoformat()}, state="scheduled")
            return {"runId": identity, "accountIds": account_ids, "phraseDate": day}

    def advance_prize_queries(self, owner, now):
        runs = self.store.list("prize_query", owner, limit=32)
        for run in runs:
            if run["state"] in TERMINAL:
                continue
            finished = []
            tasks = {task["id"]: task for task in self.store.get_many("task", run["taskIds"], owner)}
            for aid, task_id in zip(run["accountIds"], run["taskIds"]):
                task = tasks.get(task_id)
                if task is None:
                    # 只派发当前号码；下一号的发送窗口从上一号结束后重新计算。
                    self.make_task(owner, aid, run["message"], now, now + timedelta(seconds=60), 1, task_id, plan_id=run.get("planId", "weekly"))
                    if run["state"] == "scheduled":
                        self.store.put("prize_query", run["id"], owner, run, state="running", revision=run["revision"])
                    break
                if task["state"] not in TERMINAL:
                    break
                finished.append(task)
            else:
                state = "completed" if all(task["state"] == "completed" for task in finished) else "failed"
                self.store.put("prize_query", run["id"], owner, {**run, "finishedAt": now_iso()}, state=state, revision=run["revision"])
        return runs

    def prepare_occurrence(self, owner, plan_id, settings, date, now):
        day = date.isoformat()
        start, end = window(settings, day)
        if not start - timedelta(seconds=CAMPAIGN_WARMUP_SECONDS) <= now < end:
            return
        key = self.day_key(owner, plan_id, day)
        auto_id = "auto-" + key
        if plan_id == "weekly" and settings.get("id") == "weekly":
            key = day  # 兼容旧版批次和推送编号
        saved = self.phrase(owner, day, plan_id)
        phrase = saved["message"]
        if not phrase.strip():
            return
        run = optional(self.store, "campaign_run", key, owner)
        if run:
            if (run.get("planRevision") == settings["revision"] and
                    run.get("phraseRevision") == saved["revision"]):
                return
            existing = self.store.get_many("task", run["taskIds"], owner)
            if any(t["state"] not in ("stopped", "scheduled") or t.get("lastStartedAt") for t in existing):
                return
        # 同一账号的自动测试优先，等测试窗口结束再占用账号进行正式任务预热。
        auto = optional(self.store, "test_run", auto_id, owner)
        if auto and now < datetime.fromisoformat(auto["testEndAt"]):
            if any(t["state"] not in TERMINAL for t in self.store.get_many("task", auto["taskIds"], owner)):
                return
        selected, exclusions, _ = self._resolve_accounts(owner, settings["accountIds"], preheat=True)
        task_ids = []
        for aid in settings["accountIds"]:
            signature = f"{owner}:{day}:{aid}:{phrase}:{start.isoformat()}:{end.isoformat()}:{settings['burstCount']}"
            if plan_id != "weekly":
                signature += ":" + plan_id
            if settings["intervalMs"]:
                signature += f":interval={settings['intervalMs']}"
            identity = hashlib.sha256(signature.encode()).hexdigest()[:32]
            self.make_task(owner, selected.get(aid, aid), phrase, start, end, settings["burstCount"], identity, day, start,
                           plan_id, settings["intervalMs"], excluded=aid not in selected,
                           exclusion_reason=exclusions.get(aid))
            task_ids.append(identity)
        self.store.put("campaign_run", key, owner, {"taskIds": task_ids, "planId": plan_id,
            "planName": settings["name"], "scheduledAt": start.isoformat(), "planRevision": settings["revision"],
            "phraseRevision": saved["revision"], "autoId": auto_id, "schedule": schedule_text(settings, day)},
            state="awaiting_report", revision=run["revision"] if run else None)

    def report_warmup(self, owner, run, group, now):
        if not run.get("schedule") or not group:
            return
        identity = f"warmup-{run['id']}-{run['revision']}"
        if optional(self.store, "notification", identity, owner):
            return
        cutoff = datetime.fromisoformat(run["scheduledAt"]) - timedelta(seconds=BURST_DISPATCH_SECONDS)
        waiting = any(t["state"] == "scheduled" and t.get("preparationState") not in ("ready", "failed") for t in group)
        if waiting and now < cutoff:
            return
        accounts = {a["id"]: a for a in self.store.get_many("account", [t["accountId"] for t in group], owner)}
        passed, rejected = [], []
        for task in group:
            account = accounts.get(task["accountId"], {})
            phone = account.get("phoneMasked", "已移除账号")
            if warmup_ready(task) and campaign_login_ready(account) and task["state"] != "stopped":
                passed.append(phone)
            else:
                reason = (task.get("warmupFailure") or {}).get("reason") or "授权无效或预热未通过"
                rejected.append(f"{phone} · {reason}")
        lines = [run["schedule"], f"预热通过 {len(passed)}/{len(group)} · 跳过 {len(rejected)}"]
        auto = optional(self.store, "test_run", run["autoId"], owner)
        if auto and auto["phraseRevision"] == run["phraseRevision"] and auto["planRevision"] == run["planRevision"]:
            tests = {t["id"]: t for t in self.store.get_many("task", auto["taskIds"], owner)}
            lines.append("口令测试 · " + test_summary(report_tasks(auto["taskIds"], tests)))
        if passed:
            lines.append("执行账号 " + "、".join(passed))
        self.enqueue(owner, identity, "灵犀口令预热结果 · " + masked(run["planName"]), "\n".join(lines + rejected))

    def tick(self, owner, now=None):
        now = (now or local_now()).astimezone(BEIJING)
        with self.store.lock("campaign:" + owner):
            for plan_id, settings in self.plans(owner).items():
                if not settings["enabled"] or not settings["accountIds"]:
                    continue
                self.automatic_test(owner, plan_id, settings, now)
                # 昨天的跨日尾窗、今天的计划和明天凌晨的预热都按开始日定位。
                for offset in (-1, 0, 1):
                    date = now.date() + timedelta(days=offset)
                    if occurs(settings, date):
                        self.prepare_occurrence(owner, plan_id, settings, date, now)
            query_runs = self.advance_prize_queries(owner, now)
            tasks = self.store.list("task", owner)
            groups = []
            for run in query_runs:
                identity = "prize-query-" + run["id"]
                if optional(self.store, "notification", identity, owner):
                    continue
                tasks_by_id = {task["id"]: task for task in self.store.get_many("task", run["taskIds"], owner)}
                group = [tasks_by_id.get(tid) for tid in run["taskIds"]]
                if group and all(group):
                    groups.append((identity, group, "灵犀口令奖品查询结果", True))
            # 结果推送不依赖界面的历史分页。停用、改期后撤回的批次不消耗通知编号。
            for kind, prefix, label in (("campaign_run", "weekly-", "灵犀口令发送结果"),
                                        ("test_run", "test-run-", "灵犀口令一键测试结果")):
                for run in self.store.awaiting_reports(kind, owner, prefix):
                    if run["state"] == "warmup_test":
                        continue
                    task_ids = run.get("taskIds", [])
                    by_id = {t["id"]: t for t in self.store.get_many("task", task_ids, owner)}
                    if not task_ids or (run["state"] != "awaiting_report" and len(task_ids) != len(by_id)):
                        continue
                    group = report_tasks(task_ids, by_id)
                    eligible = [t for t in group if not t.get("excludedAtWarmup")]
                    if eligible and all(awaiting_rebuild(t) for t in eligible):
                        continue
                    if kind == "campaign_run":
                        self.report_warmup(owner, run, group, now)
                        # 全部跳过时，开始前仍可修正配置，保留最终通知编号。
                        if not eligible and now < datetime.fromisoformat(run["scheduledAt"]):
                            continue
                    title = label + " · " + masked(run.get("planName") or "默认计划")
                    if kind == "test_run" and all(t["state"] in TERMINAL for t in group):
                        title += " · " + test_summary(group)
                    groups.append((prefix + run["id"], group, title, kind == "test_run" and not run.get("automatic")))
            groups.extend(("test-" + task["id"], [task], "灵犀口令发送结果", True) for task in tasks if task.get("isTest") and not task.get("testRunId"))
            for identity, group, title, manual in groups:
                if group and all(task["state"] in TERMINAL for task in group):
                    lines = []
                    ids = {t["accountId"] for t in group if t["accountId"]}
                    accounts = {a["id"]: a for a in self.store.get_many("account", ids, owner)}
                    for task in group:
                        account = accounts.get(task["accountId"], {})
                        phone = masked(account.get("phoneMasked", "已移除账号"))
                        attempts = task.get("burstResults") or [{"output": task.get("lastResult", "未发送")}]
                        attempt = max(attempts, key=lambda attempt: attempt.get("number", 0))
                        reply = " ".join(masked(attempt.get("output") or attempt.get("error") or "未收到回复").split())[:30]
                        lines.append(f"{phone} | {clock_text(attempt.get('sentAt'))} | {clock_text(attempt.get('finishedAt') if attempt.get('state') == 'completed' else attempt.get('firstReplyAt'))} | {reply}")
                    plan_id = group[0].get("planId", "weekly")
                    if plan_id != "weekly" and identity.startswith("prize-query-"):
                        title += " · " + masked(self.settings(owner, plan_id)["name"])
                    self.enqueue(owner, identity, title, "\n".join(lines), manual=manual)


def warmup_ready(task):
    due = task.get("dueAt") or task.get("lastScheduledAt")
    return (task.get("preparationState") == "ready" and bool(task.get("preparedAt"))
            and bool(due) and task.get("preparedFor") == due
            and len(task.get("burstConversations") or []) == task.get("burstCount"))


def run_burst(engine, owner, identity):
    store = engine.store
    with store.lock("task:" + identity) as task_connection:
        task = store.get("task", identity, owner)
        if task["state"] != "scheduled" or datetime.fromisoformat(task["dueAt"]) > local_now() + timedelta(seconds=BURST_DISPATCH_SECONDS):
            return {"skipped": True}
        due, end = datetime.fromisoformat(task["dueAt"]), datetime.fromisoformat(task["endAt"])
        if local_now() >= end:
            task.update(lastResult="已超过发送窗口，未补发。", remaining=0, lastScheduledAt=due.isoformat(), lastFinishedAt=now_iso(),
                        burstResults=[{"number": 1, "state": "missed", "error": "已超过发送窗口，未补发。"}])
            store.put("task", identity, owner, task, account_id=task["accountId"], state="missed", revision=task["revision"])
            return {"state": "missed"}
        if task.get("campaignDate") and not warmup_ready(task):
            task.update(lastResult=task.get("lastResult") or "未在发送前完成预热，本轮未发送",
                        remaining=0, lastScheduledAt=due.isoformat(), lastFinishedAt=now_iso())
            store.put("task", identity, owner, task, account_id=task["accountId"], state="failed", revision=task["revision"])
            return {"state": "failed"}
        stage = "账号锁"
        try:
            # 两把锁共用连接，为并发消息的短查询保留容量。
            with store.lock("account:" + task["accountId"], connection=task_connection):
                stage = "验证"
                if task.get("campaignDate") and not campaign_login_ready(engine.account(owner, task["accountId"])):
                    raise WorkspaceError("授权已发生变化", "ACCOUNT_DISABLED", 403)
                account = engine.ensure_token(owner, task["accountId"], verified_at=task.get("preparedAt"))
                stage = "会话"
                cids = task.get("burstConversations") or [engine.create_conversation(owner, task["accountId"])["id"] for _ in range(task["burstCount"])]
                stage = "任务保存"
                task.update(preparationState="ready", burstConversations=cids, lastStartedAt=now_iso(), lastScheduledAt=task["dueAt"], preparedAt=account["verifiedAt"], burstResults=[])
                task = store.put("task", identity, owner, task, account_id=task["accountId"], state="running", revision=task["revision"])
                def send(number):
                    target = send_target(due, end, number, len(cids), task.get("intervalMs", 0))
                    deadline = end
                    if local_now() >= deadline:
                        return {"number": number + 1, "state": "missed", "error": "已错过本次发送时刻，未补发"}
                    final = {}
                    try:
                        def before_send():
                            delay = (target - local_now()).total_seconds()
                            if delay > 0:
                                time.sleep(delay)
                            if store.get("task", identity, owner)["state"] != "running":
                                raise WorkspaceError("计划已停止", "STOPPED", 409)
                            current_account = engine.account(owner, task["accountId"])
                            if task.get("campaignDate") and not campaign_login_ready(current_account):
                                raise WorkspaceError("账号已失效", "ACCOUNT_DISABLED", 403)
                            if local_now() >= deadline:
                                raise WorkspaceError("已超过本次发送窗口，未发送", "SEND_DEADLINE", 409)
                        for event in engine.stream(owner, cids[number], task["message"], hashlib.sha256(f"{identity}:{number}".encode()).hexdigest()[:32], before_send=before_send, verified_at=account["verifiedAt"], account_locked=True):
                            if event["type"] == "done":
                                final = event
                        message = store.get("message", final["messageId"], owner) if final.get("messageId") else {}
                        return {"number": number + 1, "conversationId": cids[number], "state": final.get("state", "unknown"), "sentAt": message.get("sentAt"), "finishedAt": message.get("finishedAt"), "firstReplyAt": message.get("firstReplyAt"), "output": message.get("output", "")[:20000], "error": (message.get("error") or {}).get("message")}
                    except Exception:
                        return {"number": number + 1, "state": "unknown", "error": "请求结果待核对，未自动重发"}
                with ThreadPoolExecutor(max_workers=len(cids), thread_name_prefix="lingxi-burst") as workers:
                    replies = []
                    for future in as_completed([workers.submit(send, number) for number in range(len(cids))]):
                        replies.append(future.result())
                        for attempt in range(3):
                            current = store.get("task", identity, owner)
                            current.update(burstResults=sorted(replies, key=lambda reply: reply["number"]), completedCount=sum(reply["state"] == "completed" for reply in replies), remaining=len(cids) - len(replies))
                            try:
                                store.put("task", identity, owner, current, account_id=task["accountId"], state=current["state"], revision=current["revision"])
                                break
                            except WorkspaceError as exc:
                                if exc.code != "REVISION_CONFLICT" or attempt == 2:
                                    raise
                replies.sort(key=lambda reply: reply["number"])
                current = store.get("task", identity, owner)
                state = "completed" if all(reply["state"] == "completed" for reply in replies) else "unknown" if any(reply["state"] == "unknown" or reply.get("sentAt") and reply["state"] != "completed" for reply in replies) else "failed"
                if current["state"] == "stopped":
                    state = "stopped"
                current.update(burstResults=replies, remaining=0, completedCount=sum(reply["state"] == "completed" for reply in replies), lastFinishedAt=now_iso(), lastResult="发送结束，请核对每次回复")
                store.put("task", identity, owner, current, account_id=task["accountId"], state=state, revision=current["revision"])
                return {"state": state}
        except Exception as exc:
            current = store.get("task", identity, owner)
            if current["state"] == "scheduled":
                failure = preparation_failure(exc, stage)
                current.update(preparationState="failed", preparationFailure=failure,
                               lastScheduledAt=due.isoformat(), lastFinishedAt=failure["at"],
                               lastResult=f"{stage}失败，{failure['reason']}，未发送", remaining=0)
                store.put("task", identity, owner, current, account_id=task["accountId"], state="failed", revision=current["revision"])
                return {"state": "failed"}
            if current["state"] == "running":
                # 发送线程均已退出；持久化异常也须收尾，不能等待五分钟才汇总。
                current.update(lastResult="执行异常，已结束本轮，请核对消息记录；未自动重发。", remaining=0, lastFinishedAt=now_iso())
                store.put("task", identity, owner, current, account_id=task["accountId"], state="unknown", revision=current["revision"])
                return {"state": "unknown"}
            raise
