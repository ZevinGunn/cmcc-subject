"""Bounded local receipts for pages without a scheduler. Never save request or response content."""
from datetime import datetime, timezone
from hashlib import sha256
import re
import secrets
from threading import Lock
from time import monotonic

from flask import g, request

LIMIT = 500
INFORMATION = "information"
MEMBERS = "member-benefits"
NET_AGE = "net-age"
NET_AGE_CLAIM = "/api/net-age/claim"
NET_AGE_SUBMIT = "/api/net-age/verification/submit"
NET_AGE_GROUPS = {"flow": "流量", "member": "会员", "ai": "AI 权益", "birthday": "生日礼"}
QUERIES = {
    "/api/bills/query": (INFORMATION, "账单查询", "month", str),
    "/api/usage/query": (INFORMATION, "余量查询", "groups", list),
    "/api/services/query": (INFORMATION, "已订业务查询", "groups", list),
    "/api/member-benefits/status": (MEMBERS, "会员权益查询", "members", list),
    "/api/member-benefits/offers": (MEMBERS, "可选商品查询", "offers", list),
    "/api/member-benefits/suixin": (MEMBERS, "随心系查询", "options", list),
}
PRODUCTS = {"starbucks": "星巴克礼包", "campus": "会员福袋", "discount": "五折购", "suixin": "随心系"}
ACTIONS = {
    "/api/mobile-rights/claim": ("mobile-rights", "权益领取"),
    "/api/mobile-rights/youth-claim": ("mobile-rights", "新青年领取"),
    "/api/mobile-rights/points-claim": ("mobile-rights", "AI 豆领取"),
    "/api/services/cancel/prepare": (INFORMATION, "退订准备"),
    "/api/services/cancel/sms": (INFORMATION, "退订验证码"),
    "/api/services/cancel/confirm": (INFORMATION, "退订确认"),
    NET_AGE_CLAIM: (NET_AGE, "网龄权益领取"),
    NET_AGE_SUBMIT: (NET_AGE, "网龄权益验证领取"),
}
for product, operations in {
    "starbucks": ("sms", "claim"),
    "campus": ("prepare", "sms", "claim", "resume"),
    "discount": ("prepare", "sms", "claim", "resume"),
    "suixin": ("prepare", "sms", "claim", "resume", "verification-sms", "verification-claim"),
}.items():
    for operation in operations:
        label = {"prepare": "准备", "sms": "验证码", "verification-sms": "验证短信", "resume": "继续核对",
                 "claim": "订购" if product == "discount" else "领取", "verification-claim": "核验领取"}[operation]
        ACTIONS[f"/api/member-benefits/{product}/{operation}"] = (MEMBERS, PRODUCTS[product] + label)

RESULTS = {
    "query": ("done", "查询已返回数据"),
    "prepared": ("done", "准备完成，尚未提交"),
    "sms": ("pending", "验证码请求已返回，等待核验"),
    "claimed": ("done", "已确认领取"),
    "ordered": ("done", "已确认订购"),
    "cancelled": ("done", "退订返回成功，生效以官方通知为准"),
    "accepted": ("pending", "已受理，结果待核对"),
    "submitted": ("unknown", "已提交，结果待核对"),
    "unknown": ("unknown", "未确认业务结果"),
    "auth": ("auth", "需重新核对授权"),
    "failed": ("failed", "请求失败"),
    "ineligible": ("ineligible", "不符合活动条件"),
    "limited": ("failed", "请求受限"),
    "verification": ("pending", "等待人工验证"),
    "diagnostic": ("skipped", "仅核验，未领取"),
}
ERRORS = {
    "WAP_LOGIN_REQUIRED": "auth", "WAP_NETWORK": "unknown", "POINTS_FAILED": "unknown",
    "YOUTH_FAILED": "unknown", "RIGHTS_RESULT_UNKNOWN": "unknown", "RIGHTS_REJECTED": "failed",
    **{key: "auth" for key in ("BILLS_LOGIN_REQUIRED", "USAGE_LOGIN_REQUIRED", "SERVICES_LOGIN_REQUIRED",
                                "MEMBER_LOGIN_REQUIRED", "MEMBER_SESSION_EXPIRED", "MEMBER_STARBUCKS_SESSION_EXPIRED")},
    "MEMBER_NOT_ELIGIBLE": "ineligible", "MEMBER_VERIFICATION": "verification",
    "MEMBER_RATE_LIMIT": "limited", "RATE_LIMITED": "limited",
    "MEMBER_CLAIM_PENDING": "unknown", "SERVICES_SMS_UNCERTAIN": "unknown",
    "SERVICES_CANCEL_SUBMITTED": "submitted", "MEMBER_CLAIM_REJECTED": "failed",
    "MEMBER_NETWORK": "unknown", "BILLS_NETWORK": "failed", "USAGE_NETWORK": "failed", "SERVICES_NETWORK": "failed",
    "NOT_AVAILABLE": "ineligible", "APP_LOGIN_REQUIRED": "auth", "APP_CREDENTIALS_CHANGED": "auth",
    "SUBMISSION_PENDING": "unknown", "SLIDER_REQUIRED": "verification", "SMS_REQUIRED": "verification",
    "VERIFICATION_EXPIRED": "failed", "VERIFICATION_MISSING": "failed",
}


def outcome(path, status, data):
    if path in (NET_AGE_CLAIM, NET_AGE_SUBMIT):
        if data.get("probe") is True or data.get("diagnostic_only") is True:
            return "diagnostic"
        if status == 200 and not data.get("error"):
            if data.get("operation"):
                return "verification"
            if data.get("confirmed") is True and not data.get("code"):
                return "claimed"
            if data.get("confirmed") is False:
                return "unknown"
    if data.get("code") in ERRORS:
        return ERRORS[data["code"]]
    if status == 401:
        return "auth"
    if status == 429:
        return "limited"
    if status != 200 or data.get("error") or data.get("code"):
        return "failed" if path in QUERIES or 400 <= status < 500 else "unknown"
    if path == "/api/mobile-rights/points-claim":
        return "claimed" if re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", str(data.get("claimed_amount"))) else "unknown"
    if path in ("/api/mobile-rights/claim", "/api/mobile-rights/youth-claim"):
        return "claimed" if data.get("status") == "success" else "unknown"
    if path in QUERIES:
        _, _, field, expected = QUERIES[path]
        return "query" if isinstance(data.get(field), expected) else "unknown"
    if path.endswith("/prepare") and any(data.get(key) for key in ("preparation_id", "operation_id", "cancel_id")):
        return "prepared"
    if path.endswith(("/sms", "/verification-sms")) and (data.get("operation_id") or data.get("retry_after")):
        return "sms"
    if path.endswith("/confirm"):
        return {"success": "cancelled", "accepted": "accepted"}.get(data.get("status"), "unknown")
    if path.endswith(("/claim", "/resume", "/verification-claim")):
        if data.get("state") == "claimed" and data.get("claimed") is True:
            return "ordered" if "/discount/" in path else "claimed"
        if data.get("state") == "submitted":
            return "submitted"
    return "unknown"


def account_ref(aid):
    return sha256(aid.encode()).hexdigest()


def monthly_snapshots(view, service):
    # Retained member state is a current-period snapshot, not a timestamped request.
    with service.claim_lock:
        groups = {"starbucks": service.claim_results.copy(), "campus": service.campus_results.copy(),
                  "discount": service.discount_results.copy(), "suixin": service.suixin_results.copy()}
    for product, results in groups.items():
        for key, result in results.items():
            aid = key.split("|", 1)[0]
            period = result.get("period")
            if aid not in view.accounts or not re.fullmatch(r"[0-9]{4}-(?:0[1-9]|1[0-2])", str(period)):
                continue
            state = result.get("state")
            if state == "claimed":
                status = "ordered" if product == "discount" else "claimed"
            else:
                status = "submitted" if state == "submitted" else "unknown"
            outcome_state, detail = RESULTS[status]
            row = view.record(aid, PRODUCTS[product] + "月度记录", {}, ("snapshot", product, period, key))
            row.update(state=outcome_state, detail=f"{period} · {detail}")


def net_age_snapshots(view, service):
    # Confirmed orders are removed from this ledger. Retained entries are not proof of delivery.
    with service.lock:
        pending = [(aid, group, record.get("submitted_at"), record.get("accepted"))
                   for aid, groups in service.submissions.items() if aid in view.accounts
                   for group, record in groups.items() if group in NET_AGE_GROUPS]
    for aid, group, at, accepted in pending:
        row = view.record(aid, NET_AGE_GROUPS[group] + "待核对记录", dict(at=at), ("unresolved", group))
        state, detail = RESULTS["accepted" if accepted is True else "submitted"]
        row.update(state=state, detail=detail)


def register_manual_activity_logs(app, storage, find_account):
    lock, memory = Lock(), {}

    def records(slug):
        return (storage.load_activity_data("manual-log-" + slug) if storage else memory.get(slug)) or []

    @app.before_request
    def start_manual_request():
        if ((request.method == "GET" and request.path in QUERIES)
                or (request.method == "POST" and request.path in ACTIONS)):
            g.manual_started = monotonic()

    @app.after_request
    def capture_manual_receipt(response):
        if "manual_started" not in g:
            return response
        try:
            path = request.path
            slug = (QUERIES.get(path) or ACTIONS[path])[0]
            args = request.args if request.method == "GET" else request.get_json(silent=True)
            aid = args.get("id" if slug == NET_AGE else "login_id") if hasattr(args, "get") else None
            if not isinstance(aid, str) or not find_account(aid):
                return response
            data = response.get_json(silent=True)
            if not isinstance(data, dict):
                data = {}
            event = dict(ref=account_ref(aid), id=secrets.token_hex(12), path=path,
                         at=datetime.now(timezone.utc).isoformat(), result=outcome(path, response.status_code, data),
                         durationMs=round((monotonic() - g.manual_started) * 1000))
            if data.get("code") in ERRORS:
                event["code"] = data["code"]
            if path == NET_AGE_CLAIM and args.get("group") in NET_AGE_GROUPS:
                event["group"] = args["group"]
            with lock:
                rows = [event, *records(slug)[:LIMIT-1]]
                if storage:
                    storage.save_activity_data("manual-log-" + slug, rows)
                else:
                    memory[slug] = rows
        except Exception as error:
            # A logging failure must never cause an operation to be retried.
            app.logger.warning("手动活动回执记录失败 %s", type(error).__name__)
        return response

    def read_logs(view, slug):
        if slug == MEMBERS and app.extensions.get("member_benefits"):
            monthly_snapshots(view, app.extensions["member_benefits"])
        if slug == NET_AGE and app.extensions.get("net_age"):
            net_age_snapshots(view, app.extensions["net_age"])
        accounts = {account_ref(aid): aid for aid in view.accounts}
        with lock:
            rows = records(slug)
        for event in rows:
            path, status = event["path"], event["result"]
            action = QUERIES.get(path) or ACTIONS.get(path)
            aid = accounts.get(event["ref"])
            if aid is None or not action or action[0] != slug or status not in RESULTS:
                continue
            state, detail = RESULTS[status]
            kind = action[1]
            if path == NET_AGE_CLAIM and event.get("group") in NET_AGE_GROUPS:
                kind = NET_AGE_GROUPS[event["group"]] + "领取"
            row = view.record(aid, kind, dict(at=event["at"]), ("manual", event["id"]))
            row.update(state=state, detail=detail, durationMs=event["durationMs"])
            if event.get("code") in ERRORS:
                row["code"] = event["code"]

    app.extensions["manual_activity_logs"] = read_logs
