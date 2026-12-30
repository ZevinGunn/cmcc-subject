"""从当日业务证据生成完成通知及北京时间午报，复用工作台通知队列。"""
from collections import Counter
from datetime import datetime
import hashlib
import logging
import re

from activity_directory import activity_directory, read_local
from campaign import occurs, test_verdict, window
from task_fields import BEIJING, local_now, masked
from store import optional

NAMES = {"checkin": "签到有礼", "flash": "签到秒杀", "welfare": "灵犀福利官", "star-day": "星动日签到",
         "wechat-checkin": "微信渠道签到", "seven-day": "7 日打卡", "beans": "签到豆任务",
         "net-age": "网龄惊喜礼", "native-group": "组队通话任务", "daily-gold": "天天转金喜",
         "monthly-coupon": "每月话费券", "recharge": "周三充值日", "command": "灵犀口令",
         "chat": "灵犀定时发送", "qqt": "全球通签到", "cloud": "云盘激活", "app": "App 自动签到"}
LABELS = {"done": "完成", "replied": "有回复待确认", "failed": "失败", "auth": "需授权",
          "pending": "未完成", "running": "进行中", "unknown": "待确认", "skipped": "已跳过"}
PHONE = re.compile(r"1[0-9]{2}\*{4}[0-9]{4}")


def bj_day(value):
    try:
        return datetime.fromisoformat(value).astimezone(BEIJING).date().isoformat()
    except (ValueError, TypeError):
        return None


def summarize(name, states):
    counts = Counter(states.values())
    counts_text = " · ".join(f"{label} {counts[key]}" for key, label in LABELS.items()
                             if key != "done" and counts[key])
    return f"{name}  完成 {counts['done']}/{len(states)}" + (" · " + counts_text if counts_text else "")


def completion(key, states, phones, day):
    lines = [f"{day} 北京时间", summarize(NAMES[key], states)]
    for aid, state in states.items():
        phone = phones.get(aid, "")
        lines.append(f"{phone if PHONE.fullmatch(phone) else '已移除账号'}  {LABELS.get(state, '待确认')}")
    return "\n".join(lines)


def task_state(task, command):
    state = task["state"]
    if state == "completed":
        if not command:
            return "done"
        # 收到普通对话回复不能当作活动成功。任一次得到明确的有效回执才标完成。
        verdicts = [test_verdict({"state": state, "burstResults": [reply]})
                    for reply in task.get("burstResults", [])]
        if "有效" in verdicts:
            return "done"
        return "failed" if verdicts and set(verdicts) == {"无效"} else "replied"
    return {"scheduled": "pending", "running": "running", "missed": "skipped", "stopped": "skipped",
            "failed": "failed"}.get(state, "unknown")


def noon_text(now, directory, snapshot, evidence, extra, tasks, plans, legacy=()):
    day = now.date().isoformat()
    valid = set(snapshot.get("valid", []))
    phones, sources, modules, business = {}, {}, {}, {}
    for n in directory["numbers"]:
        mids = {s.get("moduleAccountId") for s in n["sources"] if s.get("moduleAccountId")}
        if n["health"] != "valid" and not valid.intersection(mids):
            continue
        nid = n["id"]
        phones[nid] = n["phoneMasked"]
        for s in n["sources"]:
            if s.get("moduleAccountId"):
                modules[s["moduleAccountId"]] = nid
            else:
                sources[s["id"]] = nid
                if s.get("sourceId"):
                    business[s["sourceId"]] = nid
    activities = {}
    def add(key, nid, state):
        if nid in phones and key in NAMES and state in LABELS:
            records = activities.setdefault(key, {})
            records.setdefault(nid, state)

    for key, rows in snapshot.get("activities", {}).items():
        for aid, state in rows.items():
            add(key, modules.get(aid), state)
    for row in extra:
        add(row["slug"], sources.get(row["accountId"]), row["state"])
    for row in legacy:
        if row.get("slug") in ("cloud", "app", "qqt"):
            add(row["slug"], business.get(row["id"]), row.get("state"))
    for row in evidence.get("recharge", []):
        if bj_day(row.get("at")) == day:
            state = {"success": "done", "failed": "failed", "missed": "skipped", "running": "running",
                     "scheduled": "pending", "exhausted": "failed"}.get(row.get("state"), "unknown")
            add("recharge", sources.get(row["accountId"]), state)

    # 跨天任务仍按开始日计一场。自动测试、手动测试和奖品查询均不计入正式任务。
    by_plan = {}
    for t in tasks:
        if t.get("isTest"):
            continue
        nid = sources.get(t.get("accountId"))
        if not nid:
            continue
        if t.get("kind") == "burst":
            if t.get("campaignDate") == day:
                by_plan.setdefault(t.get("planId", "weekly"), {}).setdefault(nid, task_state(t, True))
        elif bj_day(t.get("lastScheduledAt") or t.get("dueAt")) == day:
            add("chat", nid, task_state(t, False))
    for pid, plan in plans.items():
        if plan["enabled"] and occurs(plan, now.date()):
            for aid in plan["accountIds"]:
                nid = sources.get(aid)
                if nid:
                    by_plan.setdefault(pid, {}).setdefault(nid, "pending" if window(plan, day)[1] > now else "unknown")
    lines = [f"{day} · 北京时间 {now:%H:%M} · 有效账号 {len(phones)}"]
    summaries = [(NAMES[key], rows) for key, rows in activities.items() if rows]
    summaries.extend(("口令 · " + masked(plans.get(pid, {}).get("name", "历史计划")), rows)
                     for pid, rows in by_plan.items() if rows)
    lines.extend(summarize(name, rows) for name, rows in summaries)
    if not summaries:
        lines.append("暂无适用的活动计划或今日记录")
    if phones:
        lines.append("逐号进度 · 仅统计适用活动")
    for nid, phone in sorted(phones.items(), key=lambda pair: pair[1]):
        entries = [(name, rows[nid]) for name, rows in summaries if nid in rows]
        done = sum(state == "done" for _, state in entries)
        missing = "、".join(name + LABELS[state] for name, state in entries if state != "done")
        progress = f"{done}/{len(entries)}" if entries else "暂无适用活动"
        lines.append(f"{phone}  {progress}" + ("  " + missing if missing else ""))
    unavailable = [*evidence.get("unavailable", []), *(NAMES[k] for k in snapshot.get("unavailable", []) if k in NAMES)]
    if unavailable:
        lines.append("暂未取得记录 · " + "、".join(unavailable))
    return "\n".join(lines)


class ActivityReports:
    def __init__(self, campaigns, health, config, root):
        self.campaigns, self.health = campaigns, health
        self.store, self.config, self.root = campaigns.store, config, root

    def tick(self, owner, now=None, legacy=()):
        now = (now or local_now()).astimezone(BEIJING)
        day = now.date().isoformat()
        prefix = "daily-" + hashlib.sha256(f"{owner}:{day}".encode()).hexdigest()[:32] + "-"
        with self.store.lock("activity-reports:" + owner):
            pending = {k for k in ("welfare", "checkin", "noon") if (k != "noon" or now.hour >= 12)
                       and not optional(self.store, "notification", prefix + k, owner)}
            if not pending:
                return
            try:
                token = (self.root / ".workspace/cmcc-modules/gateway.key").read_text().strip()
                path = "/internal/activity-reports" + ("?details=1" if "noon" in pending else "")
                snapshot = read_local(5586, path, {"X-Module-Key": token})
                if snapshot["day"] != day:
                    return
            except Exception as exc:
                logging.warning("活动日报读取失败 %s", type(exc).__name__)
                if "noon" not in pending or now.hour == 12 and now.minute < 5:
                    return
                snapshot = {"finished": {}, "phones": {}, "unavailable": ["checkin", "welfare"]}
            for key in ("welfare", "checkin"):
                states = snapshot["finished"].get(key)
                if key in pending and states:
                    self.campaigns.enqueue(owner, prefix + key, NAMES[key] + " · 定时任务完成情况",
                                           completion(key, states, snapshot["phones"], day))
            if "noon" not in pending:
                return
            evidence = activity_directory(self.campaigns.engine, owner, self.config, self.root)
            extra = []
            try:
                payload = read_local(self.config["port"] + 1, "/integration/daily-activities",
                                     {"X-Workspace-Service": self.config["serviceKey"], "X-Workspace-Owner": owner})
                if payload["day"] == day:
                    extra = payload["rows"]
            except Exception:
                evidence["unavailable"].append("扩展活动")
            if evidence["unavailable"] and now.hour == 12 and now.minute < 5:
                return
            directory = self.health.directory(owner, evidence)
            # 只按账号中心的真实来源编号关联业务任务，不用脱敏号码猜测归属。
            if legacy:
                links = {a["id"]: a.get("sourceId") for a in self.store.list("account", owner, limit=None)}
                for number in directory["numbers"]:
                    for source in number["sources"]:
                        source["sourceId"] = links.get(source["id"])
            content = noon_text(now, directory, snapshot, evidence, extra, self.store.report_tasks(owner, now),
                                self.campaigns.plans(owner), legacy)
            self.campaigns.enqueue(owner, prefix + "noon", f"每日活动午报 · {day}", content)
