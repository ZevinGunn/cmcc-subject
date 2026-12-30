"""独立 PostgreSQL 文档存储；敏感字段全部使用带上下文的 AES-GCM 加密。"""
import base64
import hashlib
import json
import secrets
import threading
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone

import psycopg
from psycopg.rows import dict_row
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

TASK_WARMUP_SECONDS = 120
CAMPAIGN_WARMUP_SECONDS = 600
BURST_DISPATCH_SECONDS = 10


class WorkspaceError(Exception):
    def __init__(self, message, code="INVALID_INPUT", status=400):
        super().__init__(message)
        self.code, self.status = code, status


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def stamp(value):
    try:
        return datetime.fromisoformat(value).timestamp()
    except (ValueError, TypeError, OverflowError, OSError):
        return 0


def optional(store, kind, identity, owner):
    try:
        return store.get(kind, identity, owner)
    except WorkspaceError as exc:
        if exc.status != 404:
            raise
        return None


class Store:
    def __init__(self, config, *, on_app_rejected=None):
        self.on_app_rejected = on_app_rejected
        self.url = config["databaseUrl"]
        self.connections = threading.BoundedSemaphore(64)
        self.cipher = AESGCM(base64.b64decode(config["encryptionKey"], validate=True))

    @contextmanager
    def connect(self):
        # 跨账号批次持有任务/账号锁，短查询另占连接；为主应用保留数据库容量。
        if not self.connections.acquire(timeout=5):
            raise WorkspaceError("数据库查询繁忙，请稍后重试", "BUSY", 409)
        try:
            with psycopg.connect(self.url, connect_timeout=5, row_factory=dict_row) as db:
                yield db
        finally:
            self.connections.release()

    def initialize(self):
        # 仅部署初始化命令调用；应用启动不创建/迁移任何数据库。
        with self.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS ws_documents (
              kind text NOT NULL, id text NOT NULL, owner text NOT NULL,
              account_id text NOT NULL DEFAULT '', payload text NOT NULL,
              revision integer NOT NULL DEFAULT 1, state text NOT NULL DEFAULT '',
              due_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
              PRIMARY KEY (kind,id), UNIQUE(kind,id,owner))""")
            db.execute("CREATE INDEX IF NOT EXISTS ws_owner_idx ON ws_documents(owner,kind,updated_at DESC)")
            db.execute("CREATE INDEX IF NOT EXISTS ws_due_idx ON ws_documents(due_at) WHERE kind='task' AND state='scheduled'")

    @staticmethod
    def aad(kind, identity, owner):
        return f"workspace-v1:{kind}:{identity}:{owner}".encode()

    def encrypt(self, kind, identity, owner, value):
        nonce = secrets.token_bytes(12)
        body = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        return base64.b64encode(nonce + self.cipher.encrypt(nonce, body, self.aad(kind, identity, owner))).decode()

    def decode(self, row):
        raw = base64.b64decode(row["payload"])
        value = json.loads(self.cipher.decrypt(raw[:12], raw[12:], self.aad(row["kind"], row["id"], row["owner"])))
        return {**value, "id": row["id"], "revision": row["revision"], "state": row["state"],
                "updatedAt": row["updated_at"].isoformat(), "dueAt": row["due_at"].isoformat() if row["due_at"] else None}

    def get(self, kind, identity, owner):
        with self.connect() as db:
            row = db.execute("SELECT * FROM ws_documents WHERE kind=%s AND id=%s AND owner=%s", (kind, identity, owner)).fetchone()
        if not row:
            raise WorkspaceError("记录不存在或无访问权限", "NOT_FOUND", 404)
        return self.decode(row)

    def list(self, kind, owner, account_id=None, limit=200):
        with self.connect() as db:
            rows = db.execute("""SELECT * FROM ws_documents WHERE kind=%s AND owner=%s
              AND (%s::text IS NULL OR account_id=%s) ORDER BY updated_at DESC LIMIT %s""",
                              (kind, owner, account_id, account_id, limit)).fetchall()
        return [self.decode(row) for row in rows]

    def document_stream(self, owner, kinds, *, before=None, account_id="", states=None, seen=None):
        """按更新时间和复合主键稳定翻页，文档内筛选通过后再计入页大小。"""
        conditions = ["owner=%s", "kind=ANY(%s)"]
        args = [owner, list(kinds)]
        if before:
            conditions.append("(updated_at,kind,id)<(%s,%s,%s)")
            args.extend(before)
        if account_id:
            conditions.append("account_id=%s")
            args.append(account_id)
        if states:
            conditions.append("state=ANY(%s)")
            args.append(list(states))
        with self.connect() as db, db.cursor(name="campaign_read") as cursor:
            cursor.execute("SELECT * FROM ws_documents WHERE " + " AND ".join(conditions) +
                           " ORDER BY updated_at DESC,kind DESC,id DESC", args)
            cursor.itersize = 64
            # 逐号摘要只解码尚未命中的账号，后续同号历史保留给展开操作。
            for row in cursor:
                if seen is not None and row["account_id"] in seen:
                    continue
                yield row["kind"], self.decode(row)

    def task_states(self, owner, identities):
        if not identities:
            return {}
        with self.connect() as db:
            rows = db.execute("SELECT id, state FROM ws_documents WHERE owner=%s AND kind='task' AND id=ANY(%s)",
                              (owner, list(identities))).fetchall()
        return {row["id"]: row["state"] for row in rows}

    def get_many(self, kind, identities, owner):
        if not identities:
            return []
        with self.connect() as db:
            rows = db.execute("SELECT * FROM ws_documents WHERE kind=%s AND owner=%s AND id=ANY(%s)",
                              (kind, owner, list(identities))).fetchall()
        return [self.decode(row) for row in rows]

    def put_many(self, writes):
        """Commit related documents together, rolling back all on a revision conflict."""
        with self.connect() as db:
            for write in writes:
                self.put(**write, connection=db)

    def put(self, kind, identity, owner, value, *, account_id="", state="", due_at=None, revision=None, connection=None):
        payload = self.encrypt(kind, identity, owner, value)
        with (self.connect() if connection is None else nullcontext(connection)) as db:
            if revision is None:
                row = db.execute("""INSERT INTO ws_documents(kind,id,owner,account_id,payload,state,due_at)
                  VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING revision""",
                                 (kind, identity, owner, account_id, payload, state, due_at)).fetchone()
            else:
                row = db.execute("""UPDATE ws_documents SET payload=%s,state=%s,due_at=%s,
                  revision=revision+1,updated_at=now() WHERE kind=%s AND id=%s AND owner=%s AND revision=%s RETURNING revision""",
                                 (payload, state, due_at, kind, identity, owner, revision)).fetchone()
        if not row:
            raise WorkspaceError("记录已更新，请刷新后重试", "REVISION_CONFLICT", 409)
        if connection is None:
            return self.get(kind, identity, owner)

    def delete_account(self, identity, owner):
        with self.connect() as db:
            db.execute("""DELETE FROM ws_documents WHERE owner=%s AND (account_id=%s OR
              (kind='account' AND id=%s) OR (kind='message' AND account_id IN
              (SELECT id FROM ws_documents WHERE owner=%s AND kind='conversation' AND account_id=%s)))""", (owner, identity, identity, owner, identity))

    @contextmanager
    def lock(self, scope, *, connection=None):
        key = int.from_bytes(hashlib.sha256(scope.encode()).digest()[:8], "big", signed=True)
        with (self.connect() if connection is None else nullcontext(connection)) as db:
            if not db.execute("SELECT pg_try_advisory_lock(%s) AS locked", (key,)).fetchone()["locked"]:
                raise WorkspaceError("此账号或会话正在处理其他请求，请稍后重试", "BUSY", 409)
            try:
                yield db
            finally:
                db.execute("SELECT pg_advisory_unlock(%s)", (key,))

    def campaign_owners(self):
        with self.connect() as db:
            return [row["owner"] for row in db.execute("SELECT DISTINCT owner FROM ws_documents WHERE kind IN ('campaign','notification') OR (kind='task' AND updated_at>now()-interval '2 days')").fetchall()]

    def account_owners(self):
        with self.connect() as db:
            return [row["owner"] for row in db.execute("SELECT DISTINCT owner FROM ws_documents WHERE kind='account' AND state!='disabled'").fetchall()]

    def report_tasks(self, owner, now):
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        with self.connect() as db:
            rows = db.execute("""SELECT * FROM ws_documents WHERE kind='task' AND owner=%s
                AND (updated_at>=%s OR (due_at>=%s AND due_at<%s))
                ORDER BY updated_at DESC""", (owner, start, start, start + timedelta(days=1))).fetchall()
        return [self.decode(row) for row in rows]

    def awaiting_reports(self, kind, owner, prefix):
        # 兼容升级前两天仍在执行的批次，避免补推更早的历史记录。
        with self.connect() as db:
            rows = db.execute("""SELECT r.* FROM ws_documents r WHERE r.kind=%s AND r.owner=%s
              AND r.state!='warmup_test' AND (r.state='awaiting_report' OR r.updated_at > now()-interval '2 days')
              AND NOT EXISTS (SELECT 1 FROM ws_documents n WHERE n.owner=r.owner
                AND n.kind='notification' AND n.id=%s::text || r.id)
              ORDER BY r.updated_at""", (kind, owner, prefix)).fetchall()
        return [self.decode(row) for row in rows]

    def pending_notifications(self):
        with self.connect() as db:
            rows = db.execute("SELECT * FROM ws_documents WHERE kind='notification' AND state='pending' ORDER BY updated_at LIMIT 32").fetchall()
        return [{**self.decode(row), "owner": row["owner"]} for row in rows]

    def due(self):
        with self.connect() as db:
            rows = db.execute("""SELECT * FROM ws_documents WHERE kind='task'
              AND state='scheduled' AND due_at<=now()+%s*interval '1 second' ORDER BY due_at,id LIMIT 256""",
                              (CAMPAIGN_WARMUP_SECONDS,)).fetchall()
        tasks = []
        for row in rows:
            task = self.decode(row)
            if (row["due_at"] - datetime.now(timezone.utc)).total_seconds() > task.get("warmupSeconds", TASK_WARMUP_SECONDS):
                continue
            tasks.append({"id": row["id"], "owner": row["owner"], "account_id": row["account_id"], "dueAt": row["due_at"].isoformat(),
                          "dispatchAt": (row["due_at"] - timedelta(seconds=BURST_DISPATCH_SECONDS)).isoformat() if task.get("kind") == "burst" else row["due_at"].isoformat(),
                          "needsPreparation": task.get("preparationState") not in ("ready", "failed")})
        return tasks

    def recover(self):
        # 请求可能已到达上游，重启后不能自动重放不确定的发送。
        with self.connect() as db:
            db.execute("UPDATE ws_documents SET state='unknown',revision=revision+1,updated_at=now() WHERE kind IN ('task','message') AND state='running' AND updated_at < now()-interval '5 minutes'")
