"""手机缓存的受限导入与恢复；不提供短信、滑块或任意 URL 重放。"""
import base64
import copy
import hashlib
from datetime import datetime
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from app_login import (
    APP_HOST, INIT_PATH, AppCredentialError, AppLoginError,
    REQUEST_KEY, REQUEST_KEY_14, RESPONSE_KEY, RESPONSE_KEY_14, IV, IV_14,
    aes_decrypt, wire_request,
)
from http_transport import requests, CurlHttpVersion, RequestException

AUTO_LOGIN_PATH = "/biz-orange/LN/uamrandcodelogin/autoLogin"
ONE_KEY_AUTO_LOGIN_PATH = "/biz-orange/LN/uamonekeylogin/autoLogin"
AUTO_LOGIN_PATHS = (AUTO_LOGIN_PATH, ONE_KEY_AUTO_LOGIN_PATH)
PROTOCOL = "ios-autoLogin-v1"
MAX_CAPTURE_BYTES = 32 * 1024 * 1024


def _capture_path(url):
    if not isinstance(url, str):
        return None
    try:
        parsed = urlsplit(url)
        origin = urlsplit(APP_HOST)
        if parsed.scheme.lower() != origin.scheme.lower() or parsed.netloc.lower() != origin.netloc.lower():
            return None
        path = parsed.path.rstrip('/') or '/'
        aliases = {
            INIT_PATH.lower(): INIT_PATH,
            AUTO_LOGIN_PATH.lower(): AUTO_LOGIN_PATH,
            "/biz-orange/ln/uamrandcodelogin/autologon": AUTO_LOGIN_PATH,
            ONE_KEY_AUTO_LOGIN_PATH.lower(): ONE_KEY_AUTO_LOGIN_PATH,
            "/biz-orange/ln/uamonekeylogin/autologon": ONE_KEY_AUTO_LOGIN_PATH,
        }
        return aliases.get(path.lower())
    except ValueError:
        return None


def _body(value):
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError("object required")
    return value


def _headers(message):
    return {h["name"].lower(): h["value"] for h in message.get("headers", [])}


def _decoded(text, version, response=False):
    if version not in (2, 14):
        raise ValueError("unsupported encryption version")
    key = (RESPONSE_KEY_14 if version == 14 else RESPONSE_KEY) if response else (REQUEST_KEY_14 if version == 14 else REQUEST_KEY)
    return _body(json.loads(aes_decrypt(text, key, IV_14 if version == 14 else IV)))


def _response(entry):
    response = entry["response"]
    content = response["content"]
    text = content["text"]
    if content.get("encoding") == "base64":
        text = base64.b64decode(text, validate=True).decode()
    return _decoded(text, int(_headers(response)["x-pen"]), response=True)


def _cookie(headers):
    # SSO JSON 接口会校验完整 App 会话字符串中的属性，不能仅抽取三个 Cookie。
    values = [h["value"] for h in headers if h["name"].lower() == "set-cookie" and "JSESSIONID=" in h["value"]]
    return values[-1] if values else ""


def read_mobile_capture(path, *, include_entries=False):
    """仅读取固定官方初始化/缓存登录记录；原始 HAR 不复制到工作区。"""
    try:
        with Path(path).open("rb") as capture:
            raw = capture.read(MAX_CAPTURE_BYTES + 1)
    except OSError as exc:
        raise AppLoginError("无法读取私有 HAR 文件。") from exc
    return extract_mobile_captures(raw, include_entries=include_entries)[0]


def extract_mobile_captures(raw, *, include_entries=False):
    """在内存中解析；每个号码取最近的成功记录，不接受跨设备拼接。"""
    try:
        if len(raw) > MAX_CAPTURE_BYTES:
            raise ValueError("capture too large")
        entries = json.loads(raw)["log"]["entries"]
        if not isinstance(entries, list):
            raise ValueError("entries required")
        # Some HAR exports group entries by endpoint. Pair by request time when
        # every relevant entry has a timestamp, retaining strict device matching.
        entries = [entry for entry in entries if isinstance(entry, dict) and
                   _capture_path((entry.get("request") or {}).get("url"))]
        try:
            times = [datetime.fromisoformat(entry["startedDateTime"].replace("Z", "+00:00")).timestamp() for entry in entries]
        except (KeyError, ValueError, TypeError, AttributeError):
            pass
        else:
            entries = [entry for _, _, entry in sorted((at, index, entry) for index, (at, entry) in enumerate(zip(times, entries)))]
        found = {}
        for index in range(len(entries) - 1, -1, -1):
            entry = entries[index]
            try:
                request = entry["request"]
                login_path = _capture_path(request.get("url"))
                if login_path not in AUTO_LOGIN_PATHS:
                    login_path = None
                if login_path is None or request.get("method") != "POST":
                    continue
                headers = _headers(request)
                version = int(headers["x-qen"])
                envelope = _decoded(request["postData"]["text"], version)
                response = _response(entry)
                profile = _body(response["rspBody"])
                phone = profile["userName"]
                cookie = _cookie(entry["response"]["headers"])
                if entry["response"]["status"] != 200 or response["retCode"] != "000000" or not isinstance(phone, str) or not re.fullmatch(r"1[3-9]\d{9}", phone) or not cookie or phone in found:
                    continue
                if envelope.get("st") not in (2, "2") or str(_body(envelope["reqBody"]).get("sendSmsFlag")) != "0":
                    continue
                # 允许导出器的亚秒级时间偏差，仍要求完整身份与会话标识一致。
                candidates = entries[:index]
                for later in entries[index + 1:]:
                    try:
                        delta = (datetime.fromisoformat(later['startedDateTime'].replace('Z', '+00:00')) -
                                 datetime.fromisoformat(entry['startedDateTime'].replace('Z', '+00:00'))).total_seconds()
                        if 0 <= delta <= 0.5:
                            candidates.append(later)
                    except (KeyError, TypeError, ValueError, AttributeError):
                        pass
                for initial in reversed(candidates):
                    try:
                        init_request = initial["request"]
                        if _capture_path(init_request.get("url")) != INIT_PATH or init_request.get("method") != "POST":
                            continue
                        init_headers = _headers(init_request)
                        init_version = int(init_headers["x-qen"])
                        init_envelope = _decoded(init_request["postData"]["text"], init_version)
                        init_response = _response(initial)
                        xk = _body(init_response["rspBody"]).get("ssv")
                        if initial["response"]["status"] != 200 or str(init_response.get("retCode")) != "000000" or not isinstance(xk, str) or not xk or xk != envelope.get("xk"):
                            continue
                        init_body = _body(init_envelope["reqBody"])
                        # 部分 iOS 初始化只在正文携带 pkgName；仅外层缺失时采用它，不改写原参数。
                        init_package = init_envelope["packageName"] if "packageName" in init_envelope else init_body.get("pkgName")
                        if init_body.get("cellNum") != phone or not init_package or init_package != envelope.get("packageName") or any(not init_envelope.get(k) or init_envelope.get(k) != envelope.get(k) for k in ("cid", "ctid", "imei")):
                            continue
                    except (KeyError, ValueError, TypeError, AttributeError):
                        continue
                    context = {"protocol": PROTOCOL, "version": version, "envelope": envelope, "login_path": login_path,
                               "init_version": init_version, "init_envelope": init_envelope,
                               "user_agent": headers["user-agent"]}
                    # 指纹基于当前号码的凭据，切分文件或改变 HAR 排版不能覆盖已轮换的新会话。
                    fingerprint = {**context, 'cookie': cookie, 'profile': _profile(profile)}
                    context['captureSha256'] = hashlib.sha256(json.dumps(fingerprint, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
                    found[phone] = {"phone": phone, "cookie": cookie, "profile": _profile(profile), "mobile_context": context}
                    if include_entries:
                        found[phone]["_capture"] = {"log": {"version": "1.2", "entries": [initial, entry]}}
                    break
            except (KeyError, ValueError, TypeError, AttributeError):
                continue
        if not found:
            raise ValueError("no matching cache login")
        return list(found.values())
    except (KeyError, ValueError, TypeError, AttributeError) as exc:
        raise AppLoginError("抓包缺少可匹配的 iOS 初始化、缓存登录成功响应或完整会话；仅支持已验证的 2/14 协议。") from exc


def _profile(value):
    return {k: value[k] for k in ("provinceCode", "cityCode", "carrierOperator", "validityTerm") if k in value}


def is_mobile_capture(account):
    return account.get("source") == "snapshot" and (account.get("mobile_context") or {}).get("protocol") == PROTOCOL


def require_mobile_success(code):
    """Apply the same App credential verdict to captured sessions in both services."""
    if code == "000000":
        return
    safe_code = code if re.fullmatch(r"[A-Za-z0-9_-]{1,32}", code) else "unknown"
    required = code in {"410000", "420000", "400007", "220230", "214265", "214100", "214101", "214102"}
    advice = "请在官方 App 核对后更新抓包" if required else "请稍后重试"
    raise AppCredentialError(f"手机缓存恢复未通过（{safe_code}），{advice}。", code=safe_code, login_required=required)


def _call(path, envelope, version, user_agent, transport):
    # 目的地址固定，不读取或执行 HAR 中的指令，也不重放任何业务操作。
    url = APP_HOST + path
    data, headers = wire_request(url, envelope, xk=envelope.get("xk") or "null", cookie="", version=version)
    if not isinstance(user_agent, str) or not user_agent or "\r" in user_agent or "\n" in user_agent:
        raise AppLoginError("手机缓存缺少有效客户端标识。")
    headers["User-Agent"] = user_agent
    try:
        response = transport.post(url, data=data, headers=headers, timeout=(10, 25), allow_redirects=False, http_version=CurlHttpVersion.V2_0)
    except RequestException as exc:
        raise AppLoginError("手机缓存恢复请求未确认，请稍后手动重试。") from exc
    if response.status_code != 200:
        raise AppLoginError(f"手机缓存恢复服务返回 HTTP {response.status_code}。")
    try:
        pen = response.headers.get("x-pen")
        value = _decoded(response.text, int(pen), response=True) if pen else _body(response.json())
        code = str(value.get("retCode", "unknown"))
    except (ValueError, TypeError) as exc:
        raise AppLoginError("手机缓存恢复响应无法解析。") from exc
    require_mobile_success(code)
    return value, response


def restore_mobile_session(context, expected_phone, transport=None):
    if not isinstance(context, dict) or context.get("protocol") != PROTOCOL:
        raise AppLoginError("手机缓存格式不受支持。")
    login_path = context.get("login_path", AUTO_LOGIN_PATH)
    if login_path not in AUTO_LOGIN_PATHS:
        raise AppLoginError("手机缓存登录路径不受支持。")
    updated = copy.deepcopy(context)
    envelope = updated["envelope"]
    if str(_body(envelope["reqBody"]).get("sendSmsFlag")) != "0":
        raise AppLoginError("手机缓存不满足免短信恢复要求。")

    def restore(client):
        initial, _ = _call(INIT_PATH, updated["init_envelope"], updated["init_version"], updated["user_agent"], client)
        xk = _body(initial["rspBody"]).get("ssv")
        if not isinstance(xk, str) or not xk:
            raise AppLoginError("手机缓存初始化缺少会话参数。")
        envelope["xk"] = xk
        result, response = _call(login_path, envelope, updated["version"], updated["user_agent"], client)
        profile = _body(result["rspBody"])
        if profile.get("userName") != expected_phone:
            raise AppLoginError("手机缓存恢复的账号与导入账号不一致。")
        cookie = _cookie([{"name": "set-cookie", "value": v} for v in response.headers.get_list("set-cookie")])
        if not cookie:
            raise AppLoginError("手机缓存恢复未返回完整主会话。")
        return {"cookie": cookie, "profile": _profile(profile), "mobile_context": updated}

    if transport is not None:
        return restore(transport)
    with requests.Session() as client:
        return restore(client)
