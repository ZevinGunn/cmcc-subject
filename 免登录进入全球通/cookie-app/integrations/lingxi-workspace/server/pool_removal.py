"""账号中心删除。只接受当前管理员目录中的单个号码及其已确认来源版本。"""
from contextlib import ExitStack
from http.client import HTTPConnection
from pathlib import Path
import hmac
import json
import re

from activity_directory import activity_directory
from store import WorkspaceError


def admin_directory(engine, health, owner, evidence):
    data = health.directory(owner, evidence)
    if "账号中心" in evidence["unavailable"]:
        return data
    versions = {m["id"]: m.get("removalVersion") for m in evidence["modules"]}
    for number in data["numbers"]:
        key = number["id"]
        version = versions.get(key, "")
        if key in versions and (not isinstance(version, str) or not re.fullmatch("[a-f0-9]{64}", version)):
            continue  # 新旧版本交替时不提供不完整的删除能力。
        sources = sorted((s["id"], s.get("updatedAt")) for s in number["sources"])
        snapshot = json.dumps([key, version, sources], separators=(",", ":"))
        number["removalVersion"] = engine.account_id(owner, "remove:" + snapshot)
    return data


def remove_module(root, scope, version):
    connection = HTTPConnection("127.0.0.1", 5586, timeout=6)
    try:
        key = (Path(root) / ".workspace/cmcc-modules/gateway.key").read_text().strip()
        connection.request("DELETE", "/internal/directory", json.dumps({"version": version}), {
            "Content-Type": "application/json", "X-Directory-Scope": scope, "X-Module-Key": key})
        response = connection.getresponse()
        if response.status == 409:
            raise WorkspaceError("工作台账号正在使用或已更新，请刷新后重试。", "BUSY", 409)
        result = json.loads(response.read(2048))
        if response.status != 200 or result.get("ok") is not True or result.get("removed") is not True:
            raise ValueError("unconfirmed")
    finally:
        connection.close()


def changed():
    return WorkspaceError("账号或登录来源已更新，请刷新目录后重新确认。", "REVISION_CONFLICT", 409)


def stage_removal(store, db, owner, sources):
    # 按完整的来源 ID 和版本匹配，保留历史会话、已执行的任务及推送记录。
    ids = [s["id"] for s in sources]
    for source in sources:
        result = db.execute("""DELETE FROM ws_documents WHERE kind='account' AND owner=%s
                            AND id=%s AND updated_at=%s AND state!='disabled'""",
                            (owner, source["id"], source["updatedAt"]))
        if result.rowcount != 1:
            raise changed()
    rows = db.execute("""SELECT * FROM ws_documents WHERE owner=%s AND
                       (kind='campaign' OR (kind='prize_query' AND state IN ('running','scheduled'))
                        OR (kind='task' AND account_id=ANY(%s) AND state IN ('running','scheduled'))) FOR UPDATE""",
                      (owner, ids)).fetchall()
    for row in rows:
        value = store.decode(row)
        kind, state = row["kind"], row["state"]
        if kind == "task":
            if state == "running":
                raise WorkspaceError("该账号正在执行任务，请稍后再删除。", "BUSY", 409)
            state = "stopped"
            value["lastResult"] = "账号已从共享目录删除"
        else:
            if not set(ids).intersection(value.get("accountIds", [])):
                continue
            if kind == "prize_query":
                raise WorkspaceError("该账号正在参与奖品查询，请稍后再删除。", "BUSY", 409)
            value["accountIds"] = [aid for aid in value["accountIds"] if aid not in ids]
            if not value["accountIds"]:
                value["enabled"], state = False, "disabled"
        store.put(kind, row["id"], owner, value, state=state, account_id=row["account_id"],
                  revision=row["revision"], connection=db)


def remove_number(engine, health, owner, identity, body, config, root):
    version = body.get("version")
    if (not re.fullmatch("[a-f0-9]{32}", identity) or not isinstance(version, str)
            or not re.fullmatch("[a-f0-9]{32}", version)):
        raise WorkspaceError("请从共享目录确认删除单个账号。")
    evidence = activity_directory(engine, owner, config, root)
    if "账号中心" in evidence["unavailable"]:
        raise WorkspaceError("工作台不可用，暂时无法核对全部来源，未删除账号。", "MODULE_UNAVAILABLE", 503)
    data = admin_directory(engine, health, owner, evidence)
    number = next((n for n in data["numbers"] if n["id"] == identity), None)
    if not number or not hmac.compare_digest(version, number.get("removalVersion", "")):
        raise changed()
    sources = [s for s in number["sources"] if s["kind"] != "module"]
    module = next((m for m in evidence["modules"] if m["id"] == identity), None)
    store = engine.store
    module_removed = False
    try:
        with ExitStack() as stack:
            if sources:
                lock_db = stack.enter_context(store.lock("campaign:" + owner))
                for source in sorted(sources, key=lambda s: s["id"]):
                    stack.enter_context(store.lock("account:" + source["id"], connection=lock_db))
                db = stack.enter_context(store.connect())
                stage_removal(store, db, owner, sources)
            # 先暂存灵犀侧变更。模块不确认时回滚本地事务，避免跨服务误报成功。
            if module:
                try:
                    remove_module(root, engine.account_id(owner, "directory-v1"), module["removalVersion"])
                    module_removed = True
                except WorkspaceError:
                    raise
                except Exception:
                    raise WorkspaceError("工作台删除结果待核对，灵犀来源未删除。请刷新目录查看。", "MODULE_UNCONFIRMED", 503)
    except Exception:
        if module_removed:
            raise WorkspaceError("工作台来源已删除，灵犀来源需刷新核对。", "REMOVAL_PARTIAL", 503)
        raise
    return {"removed": True, "id": identity}
