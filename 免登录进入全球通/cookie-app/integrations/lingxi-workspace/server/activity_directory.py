"""Read-only, administrator-scoped activity evidence. Never export session data."""
from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
from pathlib import Path
import hashlib
import hmac
import json
import logging
import re


def read_local(port, path, headers):
    connection = HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError("directory unavailable")
        return json.loads(response.read(4 * 1024 * 1024))
    finally:
        connection.close()


def activity_directory(engine, owner, config, root):
    # Match across services with an owner-specific digest, never with the masked phone.
    key = engine.account_id(owner, "directory-v1")
    index = {}
    for row in engine.store.list("account", owner, limit=None):
        phone = row.get("phone", "")
        if row["state"] != "disabled" and re.fullmatch(r"1[0-9]{10}", phone or ""):
            index[hmac.digest(key.encode(), phone.encode(), hashlib.sha256).hex()] = engine.account_id(owner, "pool:" + phone)
    result = {"modules": [], "recharge": [], "unavailable": []}
    try:
        token = (Path(root) / ".workspace/cmcc-modules/gateway.key").read_text().strip()
        rows = read_local(5586, "/internal/directory", {"X-Module-Key": token, "X-Directory-Scope": key})
        for row in rows:
            digest = row["digest"]
            if not re.fullmatch("[a-f0-9]{64}", digest) or not re.fullmatch(r"1[0-9]{2}\*{4}[0-9]{4}", row["phoneMasked"]):
                raise ValueError("invalid account reference")
            checked = row.get("checked")
            result["modules"].append({
                "id": index.get(digest) or engine.account_id(owner, "module:" + digest),
                "phoneMasked": row["phoneMasked"], "state": row["state"],
                "removalVersion": row.get("removalVersion"),
                "moduleAccountId": row.get("moduleAccountId"),
                "checkedAt": datetime.fromtimestamp(checked, timezone.utc).isoformat() if checked else None,
                "record": row.get("record"), "selected": row.get("selected", False),
                "checkin": row.get("checkin"), "welfareDay": row.get("welfareDay"),
            })
    except Exception as exc:
        result["modules"] = []
        result["unavailable"].append("账号中心")
        logging.warning("模块目录读取失败 %s", type(exc).__name__)
    try:
        result["recharge"] = read_local(config["port"] + 1, "/integration/recharge-directory", {
            "X-Workspace-Service": config["serviceKey"], "X-Workspace-Owner": owner})["rows"]
    except Exception as exc:
        result["unavailable"].append("周三充值日")
        logging.warning("充值目录读取失败 %s", type(exc).__name__)
    return result


def merge_directory(data, evidence, now, stamp, number_state):
    day = datetime.fromtimestamp(now, timezone(timedelta(hours=8))).date().isoformat()
    data["day"] = day
    numbers = data["numbers"]
    by_id = {n["id"]: n for n in numbers}
    by_source = {s["id"]: n for n in numbers for s in n["sources"]}
    for row in evidence["modules"]:
        n = by_id.get(row["id"])
        if n is None:
            n = {"id": row["id"], "phoneMasked": row["phoneMasked"], "sources": [], "activities": [],
                 "lingxi": "unconfirmed"}
            numbers.append(n)
            by_id[row["id"]] = n
        fresh = 0 <= now - stamp(row["checkedAt"]) <= 26 * 3600
        health = "login_required" if row["state"] == "login_required" else "valid" if fresh and row["state"] == "active" else "unconfirmed"
        n["sources"].append({"id": "module-" + row["id"], "kind": "module", "state": row["state"],
                             "moduleAccountId": row.get("moduleAccountId"),
                             "health": health, "checkedAt": row["checkedAt"]})
        n["health"] = number_state([s["health"] for s in n["sources"]])
        record = row["record"] or {}
        # 当天业务结果与 26 小时的授权证据分别投影，跨日不沿用昨天的完成状态。
        checkin = row.get("checkin") or {}
        signed = checkin.get("state") if checkin.get("day") == day else None
        n["checkinToday"] = signed if signed in ("signed", "unsigned") else "unknown"
        welfare = record.get("state") if row.get("welfareDay") == day else None
        n["welfareToday"] = ("completed" if welfare in ("completed", "already_done")
                            else "failed" if welfare == "failed" else "unknown")
        n["welfareSelected"] = row["selected"]
        n["welfare"] = ("login_required" if health == "login_required" else
                        "valid" if health == "valid" and record.get("state") in ("completed", "already_done")
                        and 0 <= now - stamp(record.get("at")) <= 26 * 3600 else "unconfirmed")
        if record.get("at"):
            n["activities"].append({"name": "灵犀福利官", **record})
    for row in evidence["recharge"]:
        n = by_source.get(row["accountId"])
        if not n:
            continue
        n["recharge"] = number_state([state for state in (n.get("recharge"),
            "login_required" if row["session"] == "login_required" else
            "valid" if row["authenticated"] and row["session"] == "active" else "unconfirmed") if state])
        if n["recharge"] == "unconfirmed" and row["session"] in ("pending", "preparing", "retry"):
            n["rechargeSession"] = row["session"]
        if row["state"] and row["at"]:
            n["activities"].append({"name": "周三充值日", "state": row["state"], "at": row["at"]})
    data["unavailable"] = evidence["unavailable"]
    return data
