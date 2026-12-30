"""只读共享活动当日业务回执。不触发登录、刷新、签到或领奖。"""
from datetime import datetime, timedelta, timezone
import re

from activity_availability import is_available

BEIJING = timezone(timedelta(hours=8))
WORKING = {"running", "preparing", "stopping", "queued", "receiving"}
FAILED = {"failed", "error", "interrupted"}


def outcome(record):
    state = record.get("state")
    if record.get("uncertain"):
        return "unknown"
    if state in ("signed", "already_signed", "completed", "already_done"):
        return "done"
    if state in WORKING:
        return "running"
    if state in ("skipped", "stopped", "cancelled"):
        return "skipped"
    if state in ("login_required", "auth_failed") or record.get("failure_kind") == "authentication":
        return "auth"
    if state == "ineligible" or record.get("failure_kind") == "ineligible":
        return "ineligible"
    return "failed" if state in FAILED else "unknown"


def due(clock, now):
    return bool(isinstance(clock, str) and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", clock)
                and now.strftime("%H:%M") >= clock)


def activity_snapshot(ext, rows, now=None, *, details=True):
    now = (now or datetime.now(BEIJING)).astimezone(BEIJING)
    day, compact = now.date().isoformat(), now.strftime("%Y%m%d")
    valid = {r["id"] for r in rows if is_available(r)}
    phones = {r["id"]: r["phone_masked"] for r in rows if re.fullmatch(r"1\d{2}\*{4}\d{4}", r.get("phone_masked") or "")}
    features = ext.get("feature_control")
    host = ext["plugin_host"]
    with host.lock:
        plugins = {k: getattr(v.get("controller"), "scheduler", None) for k, v in host.platforms.items()}
    activities, finished, unavailable = {}, {}, []
    result = dict(day=day, phones=phones, valid=sorted(valid), activities=activities,
                  finished=finished, unavailable=unavailable)

    def enabled(key):
        return not features or features.enabled(key)

    sign = ext.get("checkin_scheduler")
    if enabled("checkin"):
        if not sign or sign.load_error:
            unavailable.append("checkin")
        else:
            with sign.lock:
                data = sign.data
                tasks = {t["login_id"]: t for t in data["tasks"].values()
                         if t["kind"] == "signin" and t["enabled"] and t["login_id"] in phones}
                states = {}
                settled = bool(tasks)
                for aid in phones:
                    task = tasks.get(aid)
                    obs = data["observations"].get(aid, {})
                    signed = obs.get("date") == compact and obs.get("today_state") == "signed" and not obs.get("uncertain")
                    record = data["daily"].get(f"{aid}:signin:{compact}", {})
                    busy = (task or {}).get("state") in WORKING or record.get("state") in WORKING
                    if task:
                        settled &= (due(task.get("clock"), now) and not busy and
                                    (signed or aid not in valid or bool(record)))
                    if task or signed or record:
                        states[aid] = ("done" if signed else "running" if busy else "auth" if aid not in valid
                                       else outcome(record) if record else "pending")
                if states:
                    activities["checkin"] = states
                if settled:
                    finished["checkin"] = {aid: states[aid] for aid in tasks}
                if details:
                    flash = {t["login_id"] for t in data["tasks"].values()
                             if t["kind"] == "flash" and t["enabled"]}
                    rounds = {}
                    for key, rec in data["daily"].items():
                        aid, sep, stamp = key.rpartition(":flash:")
                        if sep and aid in valid and stamp.startswith(compact + "T"):
                            rounds.setdefault(aid, []).append((stamp, rec))
                    for aid in valid.intersection(flash.union(rounds)):
                        records = rounds.get(aid, [])
                        if any(r.get("state") == "success" and not r.get("uncertain") for _, r in records):
                            state = "done"
                        else:
                            state = outcome(max(records, key=lambda item: item[0])[1]) if records else "pending"
                        activities.setdefault("flash", {})[aid] = state

    welfare = plugins.get("lingxi-welfare")
    if enabled("lingxi-welfare"):
        if not welfare:
            unavailable.append("welfare")
        else:
            with welfare.lock:
                settings = welfare.data["settings"]
                selected = set(settings.get("login_ids", ())).intersection(phones)
                states = {}
                for aid in phones:
                    record = welfare.data["records"].get(aid) or {}
                    current = record.get("date") == day
                    if current or (aid in selected and settings["enabled"]):
                        states[aid] = ("running" if aid in welfare.running else outcome(record) if current
                                       else "pending" if aid in valid else "auth")
                if states:
                    activities["welfare"] = states
                if (settings["enabled"] and selected and due(settings.get("time"), now)
                        and not welfare.running and all(states[a] not in ("pending", "running") for a in selected)):
                    finished["welfare"] = {a: states[a] for a in selected}

    if not details:
        return result
    star = ext.get("star_day_scheduler")
    if star and enabled("star-day") and not getattr(star, "load_error", False):
        with star.lock:
            for aid in valid:
                entry = star.data["accounts"].get(aid, {})
                obs = entry.get("observation", {})
                today = obs.get("date") == compact
                if today or star.data["settings"].get("signin_enabled"):
                    status = obs.get("today_state") if today else None
                    activities.setdefault("star-day", {})[aid] = (
                        "done" if status == "signed" else "ineligible" if status == "ineligible"
                        else "pending" if status == "unsigned" else "unknown")
    for key in ("wechat-checkin", "seven-day"):
        plugin = plugins.get(key)
        if not plugin or not enabled(key):
            continue
        with plugin.lock:
            settings = plugin.data["settings"]
            for aid in valid:
                obs = plugin.data["observations"].get(aid, {})
                rec = plugin.data["attempts"].get(aid, {}).get(day, {})
                today = obs.get("sign_date" if key == "wechat-checkin" else "date") == day
                if not (today or rec or settings.get("enabled" if key == "wechat-checkin" else "signin_enabled")):
                    continue
                status = outcome(rec)
                if today and (obs.get("today_signed") if key == "wechat-checkin" else
                              obs.get("checked_today") or obs.get("completed") or obs.get("claimed")):
                    status = "done"
                elif today and obs.get("eligible") is False:
                    status = "ineligible"
                activities.setdefault(key, {})[aid] = status
    for key, scheduler in (("beans", ext.get("checkin_beans")), ("net-age", ext.get("net_age_surprise_scheduler"))):
        if not scheduler or not enabled("checkin" if key == "beans" else key):
            continue
        with scheduler.lock:
            for aid in valid:
                rec = (scheduler.data.get(aid, {}) if key == "beans"
                       else scheduler.data["records"].get(aid, {}).get(day, {}))
                if rec.get("date") == day:
                    activities.setdefault(key, {})[aid] = outcome(rec)
    group = plugins.get("native-group")
    if group and enabled("native-group"):
        with group.lock:
            for aid in valid:
                obs = group.data["observations"].get(aid, {})
                if not str(obs.get("checked_at", "")).startswith(day + "T"):
                    continue
                members = (obs.get("campaign", {}).get("userGroupInfo") or {}).get("groupMembers") or []
                phone = obs.get("identity", {}).get("phone")
                member = next((m for m in members if phone and m.get("phone") == phone), {})
                activities.setdefault("native-group", {})[aid] = (
                    "done" if str(member.get("callTaskStatus")) == "1" else "unknown")
    return result
