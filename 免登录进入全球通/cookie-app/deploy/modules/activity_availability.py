"""Summarize local activity evidence only. Never start a job or refresh a session."""
from collections import Counter
import logging
from threading import Lock
from time import monotonic


def is_available(row):
    return (row.get('status') == 'active' and row.get('logged_in') is True
            and (row.get('breaker') or {}).get('state') == 'closed')


class RecentQueries:
    """Only keep outcome + revision for this process. Never retain response bodies."""
    routes = {
        "/api/member-benefits/status": ("member-benefits", "login_id", "members", list),
        "/api/coupons": ("coupons", "login_id", "items", list),
        "/api/bills/query": ("bills", "login_id", "month", str),
        "/api/net-age/status": ("net-age", "id", "rows", dict),
    }

    def __init__(self):
        self.lock = Lock()
        self.records = {}

    def record(self, path, args, status, payload, rows):
        slug, param, field, expected = self.routes[path]
        aid = args.get(param)
        row = next((r for r in rows if r["id"] == aid), None)
        if not row:
            return
        reason = "unknown"
        if status == 401:
            reason = "login"
        elif (status == 200 and isinstance(payload, dict) and not payload.get("error")
              and isinstance(payload.get(field), expected)):
            reason = "confirmed"
        with self.lock:
            self.records[slug, aid] = (monotonic(), row.get("credential_revision"), reason)

    def snapshot(self, rows):
        result = {}
        revisions = {r["id"]: r.get("credential_revision") for r in rows}
        with self.lock:
            for key, (at, revision, reason) in list(self.records.items()):
                slug, aid = key
                if aid not in revisions or revisions[aid] != revision or monotonic() - at >= 900:
                    del self.records[key]
                else:
                    result.setdefault(slug, {})[aid] = reason
        return result


def star_reason(row, day):
    if row.get("today_state") == "signed":
        return "confirmed"
    if row.get("today_state") == "ineligible" or row.get("retry_reason") == "ineligible":
        return "ineligible"
    if row.get("state") == "waiting_session":
        last = max((h for h in row.get("history", []) if h.get("kind") == "prepare"
                    and str(h.get("time", "")).startswith(day + "T")),
                   key=lambda h: h["time"], default={})
        if last.get("state") == "login_required":
            return "prepareLogin"
        return "waiting"
    if row.get("state") in ("login_required", "auth_failed"):
        return "login"
    if row.get("eligible") is True and row.get("today_state") == "unsigned":
        return "confirmed"
    return "unknown"


def wechat_reason(row):
    state = row.get("activity_state")
    if row.get("activity_login_required") or state == "login_required":
        return "wechatLogin"
    if state == "ineligible":
        return "ineligible"
    return "confirmed" if state in ("ready", "signed", "unsigned") else "unknown"


def recharge_reasons(scheduler):
    rows = scheduler.manager.snapshots()
    with scheduler.lock:
        states = {key: job.get("state") for key, job in scheduler.jobs.items()}
    result = {}
    for row in rows:
        reason = "pending"
        if row.get("session_status") == "login_required":
            reason = "login"
        elif row.get("authenticated") and row.get("session_status") == "active":
            reason = "confirmed"
        elif states.get(row["id"]) == "preparing":
            reason = "preparing"
        elif row.get("error") or row.get("session_status") == "retry":
            reason = "retry"
        result[row["login_id"]] = reason
    return result


def aggregate(ext, rows, active):
    valid = {row["id"] for row in active}
    total = len(rows)
    host = ext["plugin_host"]
    recent = ext["recent_queries"].snapshot(active)

    def plugin(slug):
        with host.lock:
            return host.platforms[slug]["controller"].scheduler

    def reasons(slug):
        if slug == "recharge":
            return recharge_reasons(ext["recharge_app"].extensions["scheduler"])
        if slug == "star-day":
            status = ext["star_day_scheduler"].status()
            return {r["id"]: star_reason(r, status["server_time"][:10]) for r in status["accounts"]}
        if slug == "wechat-checkin":
            return {r["id"]: wechat_reason(r) for r in plugin(slug).status()["accounts"]}
        if slug == "lingxi-welfare":
            return {r["id"]: "confirmed" if r["done_today"] else "unknown"
                    for r in plugin(slug).status()["accounts"]}
        if slug == "checkin":
            scheduler = ext["checkin_scheduler"]
            today = scheduler.now().strftime("%Y%m%d")
            with scheduler.lock:
                return {aid: "confirmed" for aid, rec in scheduler.data["observations"].items()
                        if rec.get("date") == today and rec.get("today_state") in ("signed", "unsigned")}
        if slug == "seven-day":
            scheduler = plugin(slug)
            day = scheduler.now().date().isoformat()
            with scheduler.lock:
                result = {}
                for aid in valid:
                    check = scheduler.data["records"].get(aid, {}).get(day, {}).get("check", {})
                    attempt = scheduler.data["attempts"].get(aid, {}).get(day, {})
                    observation = scheduler.data["observations"].get(aid, {})
                    today = observation.get("date") == day
                    if check.get("code") == "INELIGIBLE" or attempt.get("state") == "ineligible":
                        result[aid] = "ineligible"
                    elif today and (observation.get("completed") or observation.get("claimed")):
                        result[aid] = "cycleDone"
                    elif check.get("code") == "ACTIVITY_LOGIN_REQUIRED":
                        result[aid] = "login"
                    elif today and observation.get("eligible") is False:
                        result[aid] = "ineligible"
                    elif today and observation.get("checked_today"):
                        result[aid] = "checkedToday"
                    elif today and observation.get("eligible") is True:
                        result[aid] = "eligible"
                return result
        if slug == "native-group":
            scheduler = plugin(slug)
            day = scheduler.now().date().isoformat()
            with scheduler.lock:
                return {aid: "confirmed" for aid, observation in scheduler.data["observations"].items()
                        if str(observation.get("checked_at", "")).startswith(day + "T")}
        if slug == "lingxi":
            return {r["id"]: "confirmed" for r in active if r.get("lingxi_ready") is True}
        return recent.get(slug, {})

    activities = {}
    for slug in ("wechat-checkin", "star-day", "recharge", "lingxi-welfare", "checkin",
                 "seven-day", "lingxi", "net-age", "native-group", "coupons", "bills", "member-benefits"):
        if not ext["feature_control"].enabled(slug):
            activities[slug] = {"disabled": True}
            continue
        try:
            evidence = reasons(slug)
            counts = Counter(evidence.get(aid, "unlinked" if slug == "recharge" else "unknown")
                             for aid in valid)
            activities[slug] = dict(counts)
        except Exception as error:
            logging.warning("活动状态读取异常 %s %s", slug, type(error).__name__)
            activities[slug] = {"unavailable": True}
    return {"total": total, "available": len(valid), "activities": activities}
