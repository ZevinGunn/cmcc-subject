"""显式创建工作台专用库和低权限角色，不迁移旧业务库。配置通过 stdin 传入。"""
import base64
import json
import os
from pathlib import Path
import secrets
import sys
from urllib.parse import urlsplit, urlunsplit, quote, parse_qsl, urlencode

import psycopg
from psycopg import sql


def clean_url(value):
    parsed = urlsplit(value)
    params = urlencode([(k, v) for k, v in parse_qsl(parsed.query) if k not in ("schema", "connection_limit", "pool_timeout", "pgbouncer")])
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, params, ""))


def check_legacy_isolation(urls, role):
    for url in set(urls):
        with psycopg.connect(clean_url(url), connect_timeout=5) as db:
            role_flags = db.execute("SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname=%s", (role,)).fetchone()
            membership = db.execute("SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=%s)", (role,)).fetchone()
            unsafe = db.execute("""SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%%'
              AND ((c.relkind IN ('r','p','v','m','f') AND has_table_privilege(%s,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
              OR (c.relkind='S' AND has_sequence_privilege(%s,c.oid,'USAGE,SELECT,UPDATE')))""", (role, role)).fetchone()[0]
            if not role_flags or role_flags[0] or membership or unsafe:
                raise RuntimeError("专用角色对旧业务库或凭据库存在额外权限，停止初始化")


def initialize(admin_url, config_path, recover_empty=False, credentials_url=None):
    path = Path(config_path)
    role, database = "cmcc_workspace_service", "cmcc_lingxi_workspace"
    legacy_urls = [admin_url, credentials_url or admin_url]
    if path.exists():
        check_legacy_isolation(legacy_urls, role)
        config = json.loads(path.read_text())
        from store import Store
        Store(config).initialize()
        print("工作台专用数据库已检查；沿用现有密钥")
        return
    original = urlsplit(admin_url)
    # Prisma 参数不传给 libpq。
    clean = clean_url(admin_url)
    params = urlsplit(clean).query
    password = secrets.token_urlsafe(36)
    with psycopg.connect(clean, autocommit=True, connect_timeout=5) as db:
        exists_role = db.execute("SELECT NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole FROM pg_roles WHERE rolname=%s", (role,)).fetchone()
        exists_database = db.execute("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=%s", (database,)).fetchone()
        recovering = bool(exists_role or exists_database)
        if recovering:
            if not recover_empty or not exists_role or not exists_role[0] or not exists_database or exists_database[0] != role:
                raise RuntimeError("专用角色或数据库已存在但配置缺失；为防止覆盖，停止初始化")
            empty_url = urlunsplit((original.scheme, original.netloc, '/' + database, params, ''))
            with psycopg.connect(empty_url) as check:
                if check.execute("SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')").fetchone()[0]:
                    raise RuntimeError("专用数据库已有数据，禁止重置密钥")
            if db.execute("SELECT 1 FROM pg_auth_members WHERE roleid=(SELECT oid FROM pg_roles WHERE rolname=%s) OR member=(SELECT oid FROM pg_roles WHERE rolname=%s)", (role,role)).fetchone():
                raise RuntimeError("专用角色已有成员关系，禁止恢复")
        # 若旧库通过 PUBLIC 授权了写权限，则不能声称新角色与旧库隔离。
        command = "ALTER ROLE {} LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT" if recovering else "CREATE ROLE {} LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT"
        db.execute(sql.SQL(command).format(sql.Identifier(role), sql.Literal(password)))
        try:
            check_legacy_isolation(legacy_urls, role)
        except Exception:
            if not recovering:
                db.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
            raise
        if not recovering:
            db.execute(sql.SQL("CREATE DATABASE {} OWNER {}").format(sql.Identifier(database), sql.Identifier(role)))
        db.execute(sql.SQL("REVOKE CONNECT ON DATABASE {} FROM PUBLIC").format(sql.Identifier(database)))
    host = original.hostname
    if ":" in host:
        host = "[" + host + "]"
    netloc = quote(role) + ":" + quote(password) + "@" + host + (":" + str(original.port) if original.port else "")
    config = {"enabled": True, "port": 3117, "serviceKey": secrets.token_urlsafe(48),
              "encryptionKey": base64.b64encode(secrets.token_bytes(32)).decode(),
              "databaseUrl": urlunsplit((original.scheme, netloc, "/" + database, params, ""))}
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # 在写入时就限制权限，避免先写明文再 chmod 的短暂窗口。
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as target:
        json.dump(config, target)
    from store import Store
    Store(config).initialize()
    print("已创建独立工作台数据库和专用角色；配置权限 0600")


if __name__ == "__main__":
    try:
        value = json.load(sys.stdin)
        initialize(value["adminUrl"], value["configPath"], value.get('recoverEmpty', False), value.get('credentialsUrl'))
    except Exception as exc:
        detail = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__ + '/' + (getattr(exc, 'sqlstate', None) or 'no-sqlstate')
        print(f"工作台初始化失败：{detail}；未改动旧业务表。", file=sys.stderr)
        sys.exit(1)
