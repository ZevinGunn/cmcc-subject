"""北京时间每日八点检查主 App 缓存；逐号保存结果，重启后继续未完成项。"""
import hashlib
import logging
import secrets
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone

from activity_directory import merge_directory
from app_login import AppCredentialError, AppLoginError
from task_fields import at_day, clock_text, local_now, masked
from store import WorkspaceError, now_iso, optional, stamp

DAILY_TIME = "08:00:00"
CHECK_WINDOW = timedelta(hours=26)
LABELS = {"valid": "有效，票据已刷新保存", "login_required": "失效，需要重新登录",
          "unconfirmed": "暂未确认，请稍后重试", "busy": "账号忙，暂未确认", "disabled": "账号已停用"}


def app_rejected_at(source, failed_at=0):
    """A primary-login refusal lasts until a newer login or successful App verification."""
    failure = max(stamp(source.get("appRejectedAt")), failed_at or 0)
    verified = max(stamp(source.get("sourceUpdatedAt")), stamp(source.get("appVerifiedAt")))
    return failure if failure and failure >= verified else 0


def campaign_login_ready(account):
    # 口令准备和发送之间，其他活动也可能已经收到主会话拒绝。
    return account.get("state") == "ready" and not app_rejected_at(account)


def health_rejections(runs, *, previous=None):
    """Older checks predate per-session markers. Timeouts cannot clear a refusal."""
    failed, passed = dict(previous or {}), {}
    for run in runs:
        for row in run.get("results", []):
            aid = row.get("accountId")
            when = stamp(row.get("startedAt")) or stamp(row.get("finishedAt"))
            if aid and when and row.get("state") in ("valid", "login_required"):
                target = passed if row["state"] == "valid" else failed
                target[aid] = max(target.get(aid, 0), when)
    return {aid: when for aid, when in failed.items() if when >= passed.get(aid, 0)}


def number_state(states):
    if "valid" in states:
        return "valid"
    if states and all(state == "login_required" for state in states):
        return "login_required"
    return "unconfirmed"


def check_until(value):
    # 本地要求重新核验的时间。官方 validityTerm 未约定单位，不将其猜作到期日。
    return (datetime.fromisoformat(value) + CHECK_WINDOW).isoformat()


class CredentialHealth:
    def __init__(self, engine, campaigns):
        self.engine, self.store, self.campaigns = engine, engine.store, campaigns

    @staticmethod
    def daily_id(owner, day):
        return hashlib.sha256(f"app-health:{owner}:{day}".encode()).hexdigest()[:32]

    def due(self, owner, now=None):
        now = now or local_now()
        if any(run["state"] != "completed" or not optional(self.store, "notification", "app-health-" + run["id"], owner)
               for run in self.store.list("credential_health", owner, limit=14)):
            return True
        if now < at_day(now.date().isoformat(), DAILY_TIME):
            return False
        run = optional(self.store, "credential_health", self.daily_id(owner, now.date().isoformat()), owner)
        return not run or not optional(self.store, "notification", "app-health-" + run["id"], owner)

    def view(self, owner):
        now = local_now()
        next_at = at_day(now.date().isoformat(), DAILY_TIME)
        if next_at <= now:
            next_at += timedelta(days=1)
        return {"enabled": True, "timezone": "Asia/Shanghai", "time": DAILY_TIME,
                "nextAt": next_at.isoformat(), "runs": self.store.list("credential_health", owner, limit=14)}

    def directory(self, owner, evidence=None, *, internal=False):
        numbers = self.engine.number_pool(owner)
        latest = {}
        now = local_now()
        runs = self.store.list("credential_health", owner, limit=14)
        rejections = health_rejections(runs)
        for run in runs:
            for row in run.get("results", []):
                aid = row["accountId"]
                if stamp(row.get("finishedAt")) > stamp(latest.get(aid, {}).get("finishedAt")):
                    latest[aid] = row
        activities = {}
        failures = {}
        for task in self.store.list("task", owner, limit=1000):
            aid = task.get("accountId")
            failure = task.get("preparationFailure") or {}
            if stamp(failure.get("at")) > stamp(failures.get(aid, {}).get("at")):
                failures[aid] = failure
            name = ("口令测试" if task.get("isTest") else "灵犀口令") if task.get("kind") == "burst" else "灵犀定时发送"
            entry = {"name": name, "state": task.get("state"), "at": task.get("updatedAt")}
            summary = activities.setdefault(aid, {})
            if stamp(entry["at"]) > stamp(summary.get(name, {}).get("at")):
                summary[name] = entry
        for number in numbers:
            history = {}
            for source in number["sources"]:
                aid = source["id"]
                row = latest.get(aid, {})
                started = stamp(source.get("sourceUpdatedAt"))
                # 没有登录代次也没有核验时间的旧数据，不能把历史拒绝套到替换后的凭据上。
                failed = rejections.get(aid, 0)
                if not started and not source.get("appVerifiedAt") and stamp(source.get("updatedAt")) > failed:
                    failed = 0
                rejected = app_rejected_at(source, failed)
                source.pop("appRejectedAt", None)
                if not internal:
                    source.pop("sourceUpdatedAt", None)
                # 保活或预热开始后若发生换号登录，旧会话的迟到结果不能宣告新凭据失效。
                check_started = stamp(row.get("startedAt")) or stamp(row.get("finishedAt"))
                if started > check_started or (row.get("state") == "login_required"
                                                and stamp(source.get("appVerifiedAt")) > check_started):
                    row = {}
                checked = row.get("finishedAt")
                state = row.get("state")
                if stamp(source.get("appVerifiedAt")) >= started and stamp(source.get("appVerifiedAt")) > stamp(checked):
                    checked, state = source["appVerifiedAt"], "valid"
                verified = stamp(source.get("verifiedAt"))
                failure = failures.get(aid, {})
                source["lingxi"] = "unconfirmed"
                # App 核验成功并不代表已换票。短信、HAR 都只接受本轮会话的灵犀结果。
                session_start = max(verified, started)
                if source["state"] == "app_ready":
                    session_start = max(session_start, stamp(source.get("appVerifiedAt")))
                if source["state"] == "login_required" or (stamp(failure.get("at")) > session_start and failure.get("code") == "LINGXI_AUTH"):
                    source["lingxi"] = "login_required"
                elif (source["state"] == "ready" and verified >= started
                      and 0 <= now.timestamp() - verified <= CHECK_WINDOW.total_seconds()
                      and stamp(failure.get("at")) <= verified):
                    source["lingxi"] = "valid"
                # Ordinary Lingxi validation updates the document but not the App identity.
                # A primary-credential replacement clears this explicit App verification marker.
                if not stamp(source.get("appVerifiedAt")) and stamp(source.get("updatedAt")) > stamp(checked):
                    checked, state = None, "unconfirmed"
                if not 0 <= now.timestamp() - stamp(checked) <= CHECK_WINDOW.total_seconds() or state not in ("valid", "login_required"):
                    state = "unconfirmed"
                if rejected:
                    state = "login_required"
                    checked = datetime.fromtimestamp(rejected, timezone.utc).isoformat()
                source.update(health=state, checkedAt=checked,
                              appCheckUntil=check_until(checked) if state == "valid" else None,
                              lingxiCheckUntil=check_until(source["verifiedAt"]) if source["lingxi"] == "valid" else None)
                for name, item in activities.get(aid, {}).items():
                    if stamp(item["at"]) > stamp(history.get(name, {}).get("at")):
                        history[name] = item
            number["health"] = number_state([s["health"] for s in number["sources"]])
            number["lingxi"] = number_state([s["lingxi"] for s in number["sources"]])
            number["activities"] = list(history.values())
        data = {"numbers": numbers, "time": DAILY_TIME, "timezone": "Asia/Shanghai"}
        if evidence is not None:
            merge_directory(data, evidence, now.timestamp(), stamp, number_state)
        return data

    def run(self, owner, manual=False, collect=None):
        now = local_now()
        with self.store.lock("app-health:" + owner):
            unfinished = next((run for run in self.store.list("credential_health", owner, limit=14)
                               if run["state"] != "completed" or not optional(self.store, "notification", "app-health-" + run["id"], owner)), None)
            identity = secrets.token_hex(16) if manual else unfinished["id"] if unfinished else self.daily_id(owner, now.date().isoformat())
            run = optional(self.store, "credential_health", identity, owner)
            if run and run["state"] == "completed":
                self.notify(owner, run)
                return run
            if not run:
                accounts = [a for a in self.store.list("account", owner, limit=None) if a["state"] != "disabled"]
                run = self.store.put("credential_health", identity, owner, {
                    "date": now.date().isoformat(), "manual": manual, "startedAt": now_iso(),
                    "accountIds": [a["id"] for a in accounts], "results": []}, state="running")
            results = {row["accountId"]: row for row in run["results"]}

            def check(aid):
                previous = results.get(aid, {})
                checked_at = now_iso()
                phone = previous.get("phoneMasked", "已移除账号")
                try:
                    account = self.engine.account(owner, aid)
                    phone = masked(account["phoneMasked"])
                    self.engine.refresh_app(owner, aid)
                    state, code = "valid", ""
                except AppCredentialError as error:
                    state, code = ("login_required" if error.login_required else "unconfirmed"), str(error.code or "APP_ERROR")[:32]
                except AppLoginError:
                    state, code = "unconfirmed", "APP_UNAVAILABLE"
                except WorkspaceError as error:
                    state = "busy" if error.code == "BUSY" else "disabled" if error.code in ("ACCOUNT_DISABLED", "NOT_FOUND") else "unconfirmed"
                    code = error.code
                except Exception as error:
                    logging.warning("主 App 缓存检查未完成：%s（%s）", phone, type(error).__name__)
                    state, code = "unconfirmed", "CHECK_INTERRUPTED"
                return {"accountId": aid, "phoneMasked": phone,
                        "state": state, "code": code, "startedAt": checked_at, "finishedAt": now_iso(),
                        "attempts": previous.get("attempts", 0) + 1,
                        "retryAt": (local_now() + timedelta(seconds=30)).isoformat()}

            pending = [aid for aid in run["accountIds"] if aid not in results or
                       results[aid]["state"] in ("busy", "unconfirmed") and results[aid]["attempts"] < 3
                       and results[aid]["retryAt"] <= now.isoformat()]
            with ThreadPoolExecutor(max_workers=4, thread_name_prefix="app-health") as pool:
                for future in as_completed([pool.submit(check, aid) for aid in pending]):
                    row = future.result()
                    results[row["accountId"]] = row
                    run["results"] = [results[aid] for aid in run["accountIds"] if aid in results]
                    run = self.store.put("credential_health", identity, owner, run, state="running", revision=run["revision"])
            waiting = any(row["state"] in ("busy", "unconfirmed") and row["attempts"] < 3 for row in results.values())
            if not waiting:
                run["finishedAt"] = now_iso()
                if collect:
                    run["evidence"] = collect()
            run = self.store.put("credential_health", identity, owner, run, state="waiting" if waiting else "completed", revision=run["revision"])
            if not waiting:
                self.notify(owner, run)
            return run

    def notify(self, owner, run):
        # The original notification ID is the final marker, including for legacy runs.
        base = "app-health-" + run["id"]
        if optional(self.store, "notification", base, owner):
            return
        groups = {}
        for number in self.engine.number_pool(owner):
            for source in number["sources"]:
                groups[source["id"]] = number["id"]
        rows = {}
        for row in run["results"]:
            if row["state"] != "disabled" and row["accountId"] in groups:
                rows.setdefault(groups[row["accountId"]], []).append(row)
        evidence = run.get("evidence")
        grants = {}
        if evidence:
            directory = self.directory(owner, evidence)
            for n in directory["numbers"]:
                labels = {"valid": "有效", "login_required": "失效", "unconfirmed": "待确认"}
                grants[n["id"]] = " ".join(title + labels[n[key]] for key, title in (
                    ("lingxi", "灵犀"), ("welfare", "福利官"), ("recharge", "充值日")) if key in n)
                for src in n["sources"]:
                    if src["kind"] == "module":
                        rows.setdefault(n["id"], []).append({"state": src["health"], "phoneMasked": n["phoneMasked"],
                            "finishedAt": src["checkedAt"], "module": True})
        buckets = {"login_required": [], "valid": [], "unconfirmed": []}
        for number_id, items in rows.items():
            state = number_state([row["state"] for row in items])
            latest = max(items, key=lambda item: stamp(item["finishedAt"]))
            detail = "有效" if state == "valid" else LABELS[state]
            if state == "valid" and any(item["state"] != "valid" for item in items):
                detail = "有效，其他来源需核对"
            if grants.get(number_id):
                detail = "App " + detail + " | " + grants[number_id]
            buckets[state].append(f"{latest['phoneMasked']} | {clock_text(latest['finishedAt'])} | {detail}")
        titles = {"valid": "有效", "login_required": "失效", "unconfirmed": "待确认"}
        batches = [(key, values) for key, values in buckets.items() if values] or [("unconfirmed", ["本次无可报告号码"])]
        for index, (key, values) in enumerate(batches):
            identity = base if index == len(batches) - 1 else base + "-" + key.replace("_", "-")
            heading = f"{run['date']} 号码池 · {titles[key]} {len(buckets[key])}/{len(rows)}"
            if evidence and evidence["unavailable"]:
                heading += "（未读取：" + "、".join(evidence["unavailable"]) + "）"
            self.campaigns.enqueue(owner, identity, "号码池 · " + titles[key], "\n".join([heading, *values]),
                                   manual=run.get("manual") is True)
