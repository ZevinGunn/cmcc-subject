"""Shared schedule times, display values and allowlisted failure fields."""
import re
from datetime import datetime, timedelta, timezone

from app_login import AppCredentialError, AppLoginError
from lingxi_client import LingxiError
from store import WorkspaceError, now_iso

BEIJING = timezone(timedelta(hours=8))


def local_now():
    return datetime.now(BEIJING)


def at_day(day, clock):
    return datetime.fromisoformat(f"{day}T{clock}+08:00")


def masked(content):
    return re.sub(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)", r"\1****\2", str(content))


def clock_text(stamp):
    return datetime.fromisoformat(stamp).astimezone(BEIJING).strftime("%Y-%m-%d %H:%M:%S") if stamp else "未记录"


def preparation_failure(exc, stage):
    # Only store allowlisted categories. Exception text can contain credentials.
    if isinstance(exc, AppCredentialError):
        code, reason = ("APP_LOGIN_REQUIRED", "App 需重新登录") if exc.login_required else ("APP_UNCONFIRMED", "App 状态未确认")
        if str(exc.code) in {"214100", "420000"}:
            reason += f"（{exc.code}）"
    elif isinstance(exc, AppLoginError):
        code, reason = "APP_UNAVAILABLE", "App 验证未完成"
    elif isinstance(exc, LingxiError):
        code, reason = ("LINGXI_AUTH", "灵犀授权未通过") if exc.authentication else ("LINGXI_SERVICE", "灵犀服务未确认")
    elif isinstance(exc, TimeoutError):
        code, reason = "TIMEOUT", "请求超时"
    elif isinstance(exc, WorkspaceError) and exc.code in {"ACCOUNT_DISABLED", "NOT_FOUND", "REVISION_CONFLICT", "BUSY"}:
        code = exc.code
        reason = {"ACCOUNT_DISABLED": "账号已停用", "NOT_FOUND": "记录不存在",
                  "REVISION_CONFLICT": "记录已变更", "BUSY": "资源占用"}[code]
    else:
        code, reason = "PREPARATION_ERROR", "内部异常"
    return {"code": code, "stage": stage, "reason": reason, "at": now_iso()}
