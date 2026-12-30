"""Select the web TLS profile before sending; never replay a failed operation."""
import os

from http_transport import requests

OriginalSession = requests.Session


class ActivitySession(OriginalSession):
    def __init__(self, *args, **kwargs):
        profile = os.environ.get("LINGXI_ACTIVITIES_BROWSER_PROFILE", "safari184")
        if (str(kwargs.get("impersonate", "")).startswith("chrome") and profile
                and not kwargs.get("ja3") and not kwargs.get("akamai")):
            kwargs["impersonate"] = profile
        super().__init__(*args, **kwargs)


def install():
    requests.Session = ActivitySession
