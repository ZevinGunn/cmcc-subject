"""口令管理页的只读投影。计划同步、逐号历史与通知独立读取。"""
import base64
from contextlib import closing
from datetime import date, datetime
import json

from campaign import TERMINAL, test_summary, test_verdict
from task_fields import BEIJING, local_now, masked
from store import WorkspaceError

RUN_TYPES = {
    "campaign_run": ("campaign", "灵犀口令定时发送"),
    "test_run": ("test", "灵犀口令一键测试"),
    "prize_query": ("prize-query", "灵犀口令奖品查询"),
}
ACTIVE = {"running", "scheduled"}


def cursor_for(kind, doc):
    return base64.urlsafe_b64encode(json.dumps([doc["updatedAt"], kind, doc["id"]]).encode()).decode()


def parse_cursor(value, kinds):
    if not value:
        return None
    try:
        stamp, kind, identity = json.loads(base64.b64decode(value, altchars=b"-_", validate=True))
        parsed = datetime.fromisoformat(stamp)
        if not parsed.tzinfo or kind not in kinds or not isinstance(identity, str) or not identity:
            raise ValueError()
        return parsed, kind, identity
    except (ValueError, TypeError):
        raise WorkspaceError("翻页位置无效，请重新查询") from None


def public_task(task):
    value = {key: task[key] for key in ("id", "state", "accountId", "planId", "updatedAt", "dueAt",
             "isTest", "testRunId", "excludedAtWarmup", "lastFinishedAt", "lastScheduledAt", "burstCount", "completedCount")
             if key in task}
    value["lastResult"] = masked(task.get("lastResult") or "")[:500]
    if task.get("isTest") and task["state"] in TERMINAL:
        value["testVerdict"] = test_verdict(task)
    value["burstResults"] = [{
        **{key: reply[key] for key in ("number", "state", "conversationId", "sentAt", "finishedAt", "firstReplyAt") if key in reply},
        "output": masked(reply.get("output") or "")[:50], "error": masked(reply.get("error") or "")[:50],
    } for reply in task.get("burstResults", [])]
    return value


def run_summary(kind, run, states):
    slug, title = RUN_TYPES[kind]
    ids = run.get("taskIds", [])
    values = [states.get(tid, "unknown") for tid in ids]
    if kind == "prize_query":
        state = run["state"]
    elif "running" in values:
        state = "running"
    elif "scheduled" in values:
        state = "scheduled"
    elif values and set(values) == {"completed"}:
        state = "completed"
    elif "failed" in values:
        state = "failed"
    elif values and set(values) == {"stopped"}:
        state = "stopped"
    else:
        state = "unknown"
    return {"id": run["id"], "kind": slug, "title": title, "state": state,
            "scheduledAt": run.get("scheduledAt"), "planId": run.get("planId", "weekly"),
            "planName": masked(run.get("planName", "默认计划")), "accountCount": len(ids),
            "completedCount": sum(states.get(tid) in TERMINAL for tid in ids),
            "successCount": values.count("completed"), "stoppedCount": values.count("stopped"),
            "missingCount": sum(tid not in states for tid in ids),
            **{key: run[key] for key in ("phraseDate", "phraseRevision", "planRevision") if key in run}}


class CampaignRecords:
    def __init__(self, campaigns, owner):
        self.campaigns = campaigns
        self.store = campaigns.store
        self.owner = owner

    def read(self, args):
        if any(not isinstance(v, str) or len(v) > (800 if k == "cursor" else 160) for k, v in args.items()):
            raise WorkspaceError("查询参数无效")
        view = args.get("view")
        if view == "summary":
            return self.summary()
        if view == "run":
            return self.detail(args)
        try:
            limit = int(args.get("limit", "10"))
            if not 1 <= limit <= 50:
                raise ValueError()
            if args.get("day"):
                date.fromisoformat(args["day"])
        except ValueError:
            raise WorkspaceError("请核对日期和每页条数") from None
        if view == "runs":
            return self.runs(args, limit)
        if view == "notifications":
            return self.notifications(args, limit)
        if view in ("latest", "history"):
            return self.tasks(args, limit)
        raise WorkspaceError("未知查询类型")

    def summary(self):
        now = local_now()
        today = now.date().isoformat()
        settings = self.campaigns.plans(self.owner)
        keys = {key: self.campaigns.day_key(self.owner, key, item["runDate"] or today)
                for key, item in settings.items()}
        legacy = settings["weekly"]["runDate"] or today
        phrases = {p["id"]: p for p in self.store.get_many("phrase", [legacy, *keys.values()], self.owner)}
        plans = []
        for key, item in settings.items():
            phrase = phrases.get(keys[key]) or (phrases.get(legacy) if key == "weekly" else None)
            plans.append({"planId": key, "settings": item, "phrase": phrase or {
                "date": item["runDate"] or today, "message": "", "revision": 0}})
        plans.sort(key=lambda row: (row["planId"] != "weekly", row["settings"]["startTime"], row["planId"]))
        # 只选当前版本的最近一次测试。摘要不向浏览器发送逐号回复或批次内的任务清单。
        current = {(p["planId"], p["phrase"]["date"], p["phrase"]["revision"], p["settings"]["revision"])
                   for p in plans if p["phrase"].get("message")}
        tests = []
        if current:
            with closing(self.store.document_stream(self.owner, ["test_run"])) as stream:
                for _, run in stream:
                    signature = (run.get("planId", "weekly"), run.get("phraseDate"),
                                 run.get("phraseRevision"), run.get("planRevision"))
                    if signature in current:
                        tests.append(run)
                        current.remove(signature)
                        if not current:
                            break
        by_id = {task["id"]: task for task in self.store.get_many(
            "task", {tid for run in tests for tid in run["taskIds"]}, self.owner)}
        states = {key: task["state"] for key, task in by_id.items()}
        runs = []
        for run in tests:
            summary = run_summary("test_run", run, states)
            tasks = [by_id.get(tid, {"state": "unknown"}) for tid in run["taskIds"]]
            if tasks and all(t["state"] in TERMINAL for t in tasks):
                summary["testSummary"] = test_summary(tasks)
            runs.append(summary)
        with closing(self.store.document_stream(self.owner, ["prize_query"], states=ACTIVE)) as stream:
            query = next(stream, None)
        if query:
            run = query[1]
            runs.append(run_summary("prize_query", run, self.store.task_states(self.owner, run["taskIds"])))
        with closing(self.store.document_stream(self.owner, ["task"], states=ACTIVE)) as stream:
            testing = any(task.get("isTest") for _, task in stream)
        return {**plans[0], "plans": plans, "serverTime": now.isoformat(), "testing": testing, "runs": runs,
                "tasks": [], "notifications": [], "pagedHistory": True}

    def documents(self, args, kinds, account_id="", states=None, seen=None):
        before = parse_cursor(args.get("cursor"), kinds)
        return self.store.document_stream(self.owner, kinds, before=before, account_id=account_id, states=states, seen=seen)

    @staticmethod
    def matches(args, row, timestamp):
        if args.get("planId") and row.get("planId", "weekly") != args["planId"]:
            return False
        if args.get("day"):
            stamp = row.get(timestamp) or row["updatedAt"]
            if datetime.fromisoformat(stamp).astimezone(BEIJING).date().isoformat() != args["day"]:
                return False
        return True

    def notifications(self, args, limit):
        result = []
        with closing(self.documents(args, ["notification"], states=[args["state"]] if args.get("state") else None)) as stream:
            for kind, doc in stream:
                if not self.matches(args, doc, "updatedAt"):
                    continue
                if len(result) == limit:
                    return {"notifications": result, "nextCursor": cursor}
                cursor = cursor_for(kind, doc)
                result.append({"id": doc["id"], "updatedAt": doc["updatedAt"], "state": doc["state"],
                               "title": masked(doc.get("title", "")), "deliveryMessage": masked(doc.get("deliveryMessage") or "")[:300]})
        return {"notifications": result, "nextCursor": None}

    def tasks(self, args, limit):
        history = args["view"] == "history"
        aid = args.get("accountId", "")
        if history and not aid:
            raise WorkspaceError("请选择账号")
        rows = []
        seen = set()
        with closing(self.documents(args, ["task"], account_id=aid, seen=None if history else seen, states=[args["state"]] if args.get("state") else None)) as stream:
            for kind, task in stream:
                if task.get("kind") != "burst" or not self.matches(args, task, "dueAt"):
                    continue
                if history and len(rows) == limit:
                    return {"tasks": rows, "nextCursor": cursor}
                if not history and task["accountId"] in seen:
                    continue
                seen.add(task["accountId"])
                row = public_task(task)
                if not history:
                    row.pop("burstResults", None)
                rows.append(row)
                cursor = cursor_for(kind, task)
        return {"tasks": rows, "nextCursor": None}

    def runs(self, args, limit):
        kinds = [kind for kind, (slug, _) in RUN_TYPES.items() if not args.get("kind") or slug == args["kind"]]
        if not kinds:
            raise WorkspaceError("批次类型无效")
        selected = []
        with closing(self.documents(args, kinds)) as stream:
            for kind, run in stream:
                if self.matches(args, run, "scheduledAt"):
                    selected.append((kind, run))
                    if len(selected) > limit:
                        break
        page = selected[:limit]
        states = self.store.task_states(self.owner, {tid for _, r in page for tid in r["taskIds"]})
        return {"runs": [run_summary(kind, run, states) for kind, run in page],
                "nextCursor": cursor_for(*page[-1]) if len(selected) > limit else None}

    def detail(self, args):
        kind = next((k for k, (slug, _) in RUN_TYPES.items() if args.get("kind") == slug), None)
        if not kind or not args.get("runId"):
            raise WorkspaceError("请指定批次")
        run = self.store.get(kind, args["runId"], self.owner)
        ids = run["taskIds"]
        tasks = {task["id"]: task for task in self.store.get_many("task", ids, self.owner) if task.get("kind") == "burst"}
        result = run_summary(kind, run, {tid: t["state"] for tid, t in tasks.items()})
        result["tasks"] = [public_task(tasks[tid]) for tid in ids if tid in tasks]
        if kind == "test_run" and result["state"] in TERMINAL:
            result["testSummary"] = test_summary([tasks.get(tid, {"state": "unknown"}) for tid in ids])
        return {"run": result}
