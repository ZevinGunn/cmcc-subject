"""Join scheduler views under one authenticated directory owner. No login or write paths."""
from collections import defaultdict
from datetime import date, time
from pathlib import Path
import logging
import re
from urllib.parse import urlencode

from activity_directory import read_local
from command_activity_logs import command_activity_logs

COMMON = {"id", "slug", "title", "taskKind", "phoneMasked"}
FIELDS = {"plans": COMMON | {"time", "enabled", "summary", "date", "days", "digest"},
          "records": COMMON | {"at", "state", "detail"}}
LOG_FIELDS = {"code", "durationMs", "sequence", "submitted", "batch", "sentAt", "receivedAt"}


def overlaps(left, right):
    a, b = left.get("date"), right.get("date")
    if a and b:
        return a == b
    if a or b:
        recurring = right if a else left
        return date.fromisoformat(a or b).isoweekday() in recurring.get("days", range(1, 8))
    return not set(left.get("days", range(1, 8))).isdisjoint(right.get("days", range(1, 8)))


def merge_ledger(sources, page, unavailable, *, logs=False):
    plans, records, groups = {}, {}, defaultdict(list)
    more = False
    for channel, payload in sources.items():
        more |= payload.get("hasMore") is True
        unavailable.extend(payload.get("unavailable", []))
        for name, rows in (("plans", plans), ("records", records)):
            for item in payload[name]:
                # Different services may assign the same local ID. Repeated snapshots of one
                # business row within a service keep a single row. Never deduplicate on mask.
                uid = channel + "-" + item["id"]
                row = {key: item[key] for key in FIELDS[name] if key in item}
                if logs and name == "records":
                    row.update({key: item[key] for key in LOG_FIELDS if key in item})
                if not re.fullmatch(r"1[0-9]{2}\*{4}[0-9]{4}", row.get("phoneMasked") or ""):
                    row.pop("phoneMasked", None)
                rows[uid] = {**row, "channel": channel, "id": uid}
    for plan in plans.values():
        digest = plan.pop("digest", None)
        plan["conflict"] = False
        if plan["enabled"] and digest and re.fullmatch(r"[a-f0-9]{64}", digest):
            key = (digest, plan["slug"], plan["taskKind"], time.fromisoformat(plan["time"]))
            for other in groups[key]:
                if overlaps(plan, other):
                    plan["conflict"] = other["conflict"] = True
            groups[key].append(plan)
    return dict(plans=sorted(plans.values(), key=lambda row: (not row["conflict"], not row["enabled"], row["time"], row["id"])),
                records=sorted(records.values(), key=lambda row: (row["at"], row["id"]), reverse=True),
                page=page, hasMore=more, truncated=more, unavailable=sorted(set(unavailable)))


def read_ledger(engine, owner, config, root, slug, page, *, logs=None):
    # Each source pages independently so a noisy scheduler cannot hide the other's history.
    query = urlencode({"page": page, **({"slug": slug} if slug != "all" else {}), **(logs or {})})
    scope = engine.account_id(owner, "directory-v1")
    sources, unavailable = {}, []
    if logs is not None and slug in ("commands", "lingxi-tasks"):
        try:
            rows = command_activity_logs(engine, owner, scope, {**logs, "slug": slug})
            rows.sort(key=lambda row: (row["at"], row["id"]), reverse=True)
            end = page * 200
            sources["workspace"] = dict(plans=[], records=rows[end-200:end], hasMore=len(rows) > end)
        except Exception as exc:
            logging.warning("灵犀任务日志暂不可用 %s", type(exc).__name__)
            unavailable.append("灵犀工作台")
        if slug == "commands":
            return merge_ledger(sources, page, unavailable, logs=True)
    for channel, name in (("modules", "共享活动服务"), ("activities", "工作台活动服务")):
        if logs is not None and (
                (channel == "activities" and slug in {"lingxi-welfare", "native-group", "lingxi-tasks"})
                or (channel == "modules" and slug in {"mobile-rights", "daily-gold", "monthly-coupon"})):
            continue
        try:
            if channel == "modules":
                token = (Path(root) / ".workspace/cmcc-modules/gateway.key").read_text().strip()
                port, path = 5586, "/internal/activity-ledger"
                headers = {"X-Module-Key": token}
            else:
                port, path = config["port"] + 1, "/integration/activity-ledger"
                headers = {"X-Workspace-Service": config["serviceKey"], "X-Workspace-Owner": owner}
            data = read_local(port, path + "?" + query, {**headers, "X-Directory-Scope": scope})
            if not isinstance(data.get("plans"), list) or not isinstance(data.get("records"), list):
                raise ValueError("missing ledger")
            sources[channel] = data
        except Exception as exc:
            logging.warning("活动台账来源不可用 %s %s", channel, type(exc).__name__)
            unavailable.append(name)
    return merge_ledger(sources, page, unavailable, logs=logs is not None)
