"""签到页的本地只读投影。上游 status() 会初始化计划和提交刷新任务。"""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import re

from activity_availability import is_available


BEIJING = timezone(timedelta(hours=8))
HISTORY_LIMIT = 30
RUNNING = {"preparing", "running", "receiving", "stopping"}
# 上游消息可能含账号或响应原文。按已知结果生成展示文案，未知状态不透传。
MESSAGES = {
    "signed": "签到成功", "already_signed": "当天已签到",
    "success": "任务执行成功", "completed": "任务已完成",
    "unsigned": "当天未签到", "not_signed": "当天未签到",
    "submitted": "已提交，待确认", "pending": "结果待确认",
    "failed": "签到失败", "error": "执行异常", "skipped": "本次未参与",
    "login_required": "需要重新登录", "ineligible": "不符合参与条件",
    "retry": "等待重试", "interrupted": "执行中断", "stopped": "已停止",
    "cancelled": "已取消", "unknown": "结果待确认",
}


def _time(value):
    if not isinstance(value, str) or not 16 <= len(value) <= 40:
        return None
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=BEIJING)
        return stamp.astimezone(BEIJING).isoformat(timespec="milliseconds")
    except (ValueError, OverflowError):
        return None


def _reason(row):
    status = row.get("status")
    if status == "risk_blocked" or (row.get("breaker") or {}).get("state") not in (None, "closed"):
        return "工作台触发保护，请先完成官方核验"
    if status == "login_required":
        return "工作台需要重新登录"
    if status == "degraded":
        return "工作台会话维护失败，需核对授权"
    return "工作台授权待核对"


def _message(record, state):
    # 只识别模块自产的固定错误。绝不转发异常、上游响应或账户原始消息。
    submitted = record.get("submitted")
    if state in ("failed", "error", "login_required", "interrupted"):
        if submitted is True and record.get("uncertain") is True:
            return "已尝试提交，结果待核对，请勿重复签到"
        if submitted is False:
            source = record.get("message")
            if isinstance(source, str):
                if source.startswith("连接 APP 活动认证服务失败"):
                    return "活动认证连接失败，未提交签到"
                if source.startswith("连接签到服务失败"):
                    return "签到服务连接失败，未提交签到"
                if source.startswith("官方要求验证"):
                    return "请在 App 完成官方验证，未提交签到"
            if state == "login_required":
                return "活动登录需核验，未提交签到"
            return "签到准备未完成，未提交签到"
    return MESSAGES[state]


def _history(records, latest_only=False):
    history = []
    count = 0
    for record in records:
        at = _time(record.get("time"))
        if not at:
            continue
        state = record.get("state")
        if not isinstance(state, str) or state not in MESSAGES:
            state = "submitted" if record.get("submitted") is True else "unknown"
        count += 1
        item = {"time": at, "state": state, "message": _message(record, state)}
        if record.get("submitted") is True and record.get("uncertain") is True:
            item["uncertain"] = True
        if not latest_only:
            history.append(item)
        elif not history or at > history[0]["time"]:
            history = [item]
    if not latest_only:
        history.sort(key=lambda item: item["time"], reverse=True)
    return history[:HISTORY_LIMIT], count


def checkin_summary(rows, scheduler, *, latest_only=False):
    ids = {row["id"] for row in rows}
    enabled, running = set(), set()
    records = defaultdict(list)
    # 锁内只复制用于页面的标量字段，避免复制秒杀详情和原始响应。
    with scheduler.lock:
        now = scheduler.now().astimezone(BEIJING)
        observations = scheduler.data["observations"]
        observed = {aid: {key: item.get(key) for key in
                          ("date", "today_state", "month_count", "last_signin_at")}
                    for aid, item in observations.items() if aid in ids and isinstance(item, dict)}
        for task in scheduler.data["tasks"].values():
            if task.get("kind") != "signin" or task.get("login_id") not in ids:
                continue
            aid = task["login_id"]
            if task.get("enabled") is True:
                enabled.add(aid)
            if task.get("state") in RUNNING:
                running.add(aid)
            for record in task.get("history") or ():
                if isinstance(record, dict):
                    records[aid].append({key: record.get(key) for key in ("time", "state", "submitted", "uncertain", "message")})

    today = now.strftime("%Y%m%d")
    accounts = []
    for row in rows:
        aid = row["id"]
        rec = observed.get(aid, {})
        day = rec.get("date")
        state = rec.get("today_state") if day == today else None
        month = rec.get("month_count") if isinstance(day, str) and day[:6] == today[:6] else None
        phone = str(row.get("phone_masked") or "")
        history, count = _history(records[aid], latest_only)
        # 旧的“未签到”快照不能覆盖随后发生的未确认写入。
        if (state == "unsigned" and history and history[0].get("uncertain")
                and history[0]["time"][:10] == now.date().isoformat()):
            state = "unknown"
        eligible = is_available(row)
        accounts.append({
            "id": aid,
            "phone_masked": phone if re.fullmatch(r"1[0-9]{2}\*{4}[0-9]{4}", phone) else "号码未记录",
            "eligible": eligible,
            "authorization_note": "" if eligible else _reason(row),
            "today_state": state if state in ("signed", "unsigned") else "unknown",
            "month_count": month if type(month) is int and month >= 0 else None,
            "last_signin_at": _time(rec.get("last_signin_at")),
            "signin_enabled": aid in enabled,
            "running": aid in running,
            "history": history,
            "more_history": latest_only and count > 1,
        })
    return {"day": now.date().isoformat(), "server_time": now.isoformat(), "accounts": accounts}
