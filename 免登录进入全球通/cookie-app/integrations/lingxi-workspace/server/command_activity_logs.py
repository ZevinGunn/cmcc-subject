"""从口令任务快照读取逐号回执，绝不重新发起预热、会话或发送。"""
from collections import Counter
from datetime import datetime
import hmac
import re

from campaign import test_verdict
from task_fields import BEIJING

# 仅使用已知分类。历史 reason、error、lastResult 和会话原文可能含凭据或口令。
_FAILURES = {
    "APP_LOGIN_REQUIRED": "App 需重新登录", "APP_UNCONFIRMED": "App 状态未确认",
    "APP_UNAVAILABLE": "App 验证未完成", "LINGXI_AUTH": "灵犀授权未通过",
    "LINGXI_SERVICE": "灵犀服务未确认", "TIMEOUT": "请求超时", "ACCOUNT_DISABLED": "账号已停用",
    "NOT_FOUND": "记录不存在", "REVISION_CONFLICT": "记录已变更", "BUSY": "资源占用",
    "PREPARATION_ERROR": "准备异常", "NOT_ELIGIBLE": "未通过资格核验",
}
_EXCLUSIONS = {"计划所选来源不可用", "App 需重新登录", "App 登录状态待确认", "灵犀授权未通过",
               "计划所选来源尚未就绪", "灵犀授权待确认", "同一号码已选其他来源"}


def _time(value):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        return stamp.astimezone(BEIJING) if stamp.tzinfo else stamp.replace(tzinfo=BEIJING)
    except (ValueError, OverflowError):
        return None


def _failure(failure, excluded=False):
    code = failure.get("code")
    reason = _FAILURES.get(code, "准备未通过")
    if excluded and failure.get("reason") in _EXCLUSIONS:
        reason = failure["reason"]
    state = "auth" if code in ("APP_LOGIN_REQUIRED", "LINGXI_AUTH", "ACCOUNT_DISABLED") else "failed"
    if excluded:
        state = "skipped"
    return dict(state=state, detail=reason, submitted=False, **({"code": code} if code in _FAILURES else {}))


def _receipt(reply):
    state = reply.get("state")
    if state == "completed":
        verdict = test_verdict({"state": state, "burstResults": [reply]})
        if verdict == "有效":
            return dict(state="done", detail="回复确认口令有效，未核对奖励", submitted=True)
        if verdict == "无效":
            return dict(state="failed", detail="回复确认口令无效", submitted=True)
        return dict(state="unknown", detail="已收到完整回复，口令及奖励待核实", submitted=True)
    if _time(reply.get("firstReplyAt")):
        return dict(state="unknown", detail="收到部分回复，结果待核实", submitted=True)
    if _time(reply.get("sentAt")):
        return dict(state="unknown", detail="已发起请求，未收到完整回复", submitted=True)
    if state == "missed":
        return dict(state="skipped", detail="已错过发送窗口", submitted=False)
    if reply.get("error") in ("登录态需要重新验证", "账号已失效"):
        return dict(state="auth", detail="需重新验证授权", submitted=False)
    if state == "stopped":
        return dict(state="skipped", detail="已停止发送")
    if state == "failed":
        return dict(state="failed", detail="请求失败，未记录发送时间")
    return dict(state="unknown", detail="未取得完整回执，结果待核实")


def _events(task, kind):
    # preparedAt 在实际发送时也会更新。只有 preparedFor 才能证明做过预热。
    warmup = task.get("warmupFailure")
    if warmup or task.get("excludedAtWarmup"):
        yield "预热", _time((warmup or {}).get("at")), _failure(warmup or {}, task.get("excludedAtWarmup"))
        if task.get("excludedAtWarmup"):
            return
    prepared = _time(task.get("warmupCompletedAt"))
    verified = _time(task.get("preparedAt"))
    if task.get("preparedFor"):
        if prepared or (verified and not task.get("lastStartedAt")):
            yield "预热核验", prepared or verified, dict(state="done", detail="预热通过，已准备会话")
        elif verified:
            yield "发送前核验", verified, dict(state="done", detail="核验通过，未单独记录预热完成时间")
    failure = task.get("preparationFailure")
    if failure:
        yield "发送前核验", _time(failure.get("at")), _failure(failure)
    replies = task.get("burstResults") or []
    for reply in replies:
        sent, finished = _time(reply.get("sentAt")), _time(reply.get("finishedAt"))
        event = _receipt(reply)
        number = reply.get("number")
        if type(number) is int and 1 <= number <= 10:
            event["sequence"] = number
        if sent and finished and finished >= sent:
            event["sentAt"] = sent.isoformat()
            event["durationMs"] = round((finished - sent).total_seconds() * 1000)
        yield kind, finished or _time(reply.get("firstReplyAt")) or sent, event
    if replies or failure or task["state"] == "scheduled":
        return
    # 只看真实记录，不把 burstCount 计划次数补成已发送次数。
    state = task["state"]
    if state == "running":
        event = dict(state="running", detail="执行中，等待逐次回执")
    elif state == "missed":
        event = dict(state="skipped", detail="已错过发送窗口", submitted=False)
    elif state == "stopped":
        event = dict(state="skipped", detail="已停止，无逐次回执")
    elif state == "failed":
        if task.get("campaignDate") and not task.get("lastStartedAt") and (warmup or task.get("preparationState") == "failed"):
            event = dict(state="failed", detail="发送前未完成预热", submitted=False)
        else:
            event = dict(state="failed", detail="执行失败，无逐次回执")
    else:
        event = dict(state="unknown", detail="无逐次回执，结果待核实")
    yield kind, _time(task.get("lastFinishedAt")), event


def _scheduled_events(task):
    # 普通灵犀定时发送只记录会话结果，不参与口令命中判断。
    attempts = task.get("attempts") or []
    for attempt in attempts:
        sent, finished = _time(attempt.get("sentAt")), _time(attempt.get("finishedAt"))
        if attempt.get("state") == "completed":
            event = dict(state="done", detail="收到完整回复，未核对奖励", submitted=True)
        elif sent:
            event = dict(state="unknown", detail="未收到完整回复，结果待核实", submitted=True)
        else:
            event = dict(state="failed", detail="未记录发送时间，未收到完整回复")
        if sent and finished and finished >= sent:
            event["sentAt"] = sent.isoformat()
            event["durationMs"] = round((finished - sent).total_seconds() * 1000)
        if type(attempt.get("number")) is int and 1 <= attempt["number"] <= 1000:
            event["sequence"] = attempt["number"]
        yield "定时发送", finished or sent or _time(attempt.get("startedAt")), event
    if task["state"] == "missed":
        yield "定时发送", _time(task.get("lastFinishedAt")), dict(state="skipped", detail="已错过发送窗口", submitted=False)
    elif task.get("preparationState") == "failed" and task["state"] == "failed" and not attempts:
        yield "发送前核验", _time(task.get("lastFinishedAt")), dict(state="failed", detail="会话准备未通过", submitted=False)


def command_activity_logs(engine, owner, scope, args):
    """逐条保留同号多次尝试及相同掩码的不同号码，由聚合端统一筛选、翻页。"""
    store = engine.store
    phones = {}
    for account in store.list("account", owner, limit=None):
        phone = account.get("phone") or ""
        mask = account.get("phoneMasked") or ""
        if re.fullmatch(r"1[0-9]{10}", phone):
            mask = phone[:3] + "****" + phone[-4:]
        if re.fullmatch(r"1[0-9]{2}\*{4}[0-9]{4}", mask):
            phones[account["id"]] = mask
    regular = args.get("slug") == "lingxi-tasks"
    queries = set() if regular else {tid for _, query in store.document_stream(owner, ["prize_query"])
                                     for tid in query.get("taskIds", [])}
    rows = []
    for _, task in store.document_stream(owner, ["task"]):
        if (task.get("kind") == "burst") == regular:
            continue
        phone = phones.get(task.get("accountId"))
        if args.get("phone") and not (phone or "").endswith(args["phone"]):
            continue
        kind = "口令发送"
        if task["id"] in queries:
            kind = "奖品查询"
        elif task.get("isTest"):
            kind = "预热测试" if (task.get("testRunId") or "").startswith("auto-") else "口令测试"
        batch = _time(task.get("lastScheduledAt") or task.get("dueAt"))
        fallback = _time(task.get("lastFinishedAt")) or _time(task.get("updatedAt"))
        # 旧版明细可能无序号。按同类事件的出现次序补足身份，切勿伪造发送次数。
        occurrences = Counter()
        for action, stamp, event in (_scheduled_events(task) if regular else _events(task, kind)):
            key = f"commands:{task['id']}:{action}:{event.get('sequence', '')}"
            occurrences[key] += 1
            at = stamp or fallback
            if args.get("day") and (not at or at.date().isoformat() != args["day"]):
                continue
            uid = hmac.digest(scope.encode(), f"{key}:{occurrences[key]}".encode(), "sha256").hex()[:32]
            rows.append(dict(id=uid, slug="lingxi-tasks" if regular else "commands",
                             title="灵犀定时发送" if regular else "灵犀口令", taskKind=action,
                             at=at.isoformat() if at else "", **event,
                             **({"phoneMasked": phone} if phone else {}),
                             **({"batch": batch.isoformat(timespec="milliseconds")} if batch else {})))
    return rows
