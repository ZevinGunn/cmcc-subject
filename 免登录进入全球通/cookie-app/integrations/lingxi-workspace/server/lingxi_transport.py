"""工作台灵犀连接使用标准 TLS，保留客户端原有鉴权、超时和流式处理。"""
import lingxi_client
from http_transport import requests


class LingxiSession(requests.Session):
    def __init__(self, *args, **kwargs):
        if (kwargs.get("impersonate") == "chrome" and not kwargs.get("ja3")
                and not kwargs.get("akamai") and not kwargs.get("perk")):
            kwargs.pop("impersonate")
        super().__init__(*args, **kwargs)


class _LingxiRequests:
    Session = LingxiSession

    def __getattr__(self, name):
        return getattr(requests, name)


def install():
    # 只修改灵犀客户端的引用，App 登录和活动客户端继续使用各自的传输设置。
    lingxi_client.requests = _LingxiRequests()
