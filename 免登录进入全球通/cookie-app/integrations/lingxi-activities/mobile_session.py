"""Retain the captured device envelope when an imported App session renews."""
import copy
import time

import app_login
from app_login import AppLoginSession, md5
from http_transport import requests
from mobile_capture import _body, _call, require_mobile_success, restore_mobile_session


OriginalSession = AppLoginSession


class CapturedTransport:
    def __init__(self, user_agent, transport=None):
        self.user_agent, self.transport = user_agent, transport

    def post(self, url, **kwargs):
        kwargs["headers"] = {**kwargs.get("headers", {}), "User-Agent": self.user_agent}
        if self.transport is not None:
            return self.transport.post(url, **kwargs)
        with requests.Session() as client:
            return client.post(url, **kwargs)


class CapturedAppSession(OriginalSession):
    @classmethod
    def from_credentials(cls, credentials):
        capture = (credentials.get("app_context") or {}).get("mobile_capture")
        if not capture:
            return OriginalSession.from_credentials(credentials)
        flow = cls(cookie=credentials["cookie"], phone=credentials["phone"],
                   user_info=copy.deepcopy(credentials.get("profile") or {}), app_authenticated=True,
                   request_version=capture["version"], xk=capture["envelope"].get("xk") or "null",
                   transport=CapturedTransport(capture["user_agent"]))
        flow.capture = copy.deepcopy(capture)
        flow.refreshed_at = (credentials.get("app_context") or {}).get("refreshed_at", 0)
        return flow

    def envelope(self, body, *, login_component=False):
        envelope = copy.deepcopy(self.capture["envelope"])
        envelope.update(reqBody=body, xk=self.xk, t=md5(self.cookie) if self.cookie else "")
        if self.gateway_host == app_login.APP_IT_HOST:
            envelope.update(tel=self.phone, prov=str(self.user_info.get("provinceCode") or ""),
                            city=str(self.user_info.get("cityCode") or ""))
        return envelope

    def initialization_body(self):
        return copy.deepcopy(_body(self.capture["init_envelope"]["reqBody"]))

    def call(self, path, body):
        transport = self.transport
        if not isinstance(transport, CapturedTransport):
            self.transport = CapturedTransport(self.capture["user_agent"], transport)
        try:
            return super().call(path, body)
        finally:
            self.transport = transport

    def initialize(self):
        initial, _ = _call(app_login.INIT_PATH, self.capture["init_envelope"],
                           self.capture["init_version"], self.capture["user_agent"],
                           CapturedTransport(self.capture["user_agent"], self.transport))
        self.xk = _body(initial["rspBody"])["ssv"]
        self.capture["envelope"]["xk"] = self.xk
        self.initialized_at = time.monotonic()
        return initial

    def refresh(self, *, force_identity=False):
        _, response, _ = self.call(app_login.REFRESH_PATH, {"cellNum": self.phone})
        code = str(response.get("retCode", "unknown"))
        if code == "410000" or force_identity and code == "000000":
            restored = restore_mobile_session(self.capture, self.phone)
            self.cookie, self.capture = restored["cookie"], restored["mobile_context"]
            self.user_info.update(restored["profile"])
            self.xk = self.capture["envelope"]["xk"]
        else:
            require_mobile_success(code)
            self.capture_profile(response)
        self.refreshed_at = time.time()
        return self.cookie

    def export_context(self):
        return {"mobile_capture": copy.deepcopy(self.capture), "refreshed_at": self.refreshed_at}


def install():
    app_login.AppLoginSession = CapturedAppSession
