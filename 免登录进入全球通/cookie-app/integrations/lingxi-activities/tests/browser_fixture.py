"""Synthetic owner and account; all outbound operator requests are disabled."""
import base64
import os
from pathlib import Path
import re
import secrets
import tempfile
from unittest.mock import patch

from test_integration import WorkspaceFixture
import service
from store import now_iso
from http_transport import RequestException
from waitress import serve


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory, patch.object(service, "ROOT", Path(directory)), patch(
        "http_transport.requests.Session.request", side_effect=RequestException("合成账号，不连接运营商")
    ):
        config = {"serviceKey": secrets.token_hex(32), "encryptionKey": base64.b64encode(secrets.token_bytes(32)).decode()}
        workspace = WorkspaceFixture()
        workspace.put("account", "a" * 32, "browser-owner", {
            "phone": "19900004812", "phoneMasked": "199****4812", "cookie": "JSESSIONID=synthetic-browser",
            "source": "sms", "profile": {}, "app_context": {"device_id": "synthetic-device"},
        }, state="ready")
        host = service.ActivityService(config, workspace)
        host.runtime("browser-owner").bridge.attach(["a" * 32])
        workspace.put("account", "b" * 32, "browser-owner", {
            "phone": "19911113800", "phoneMasked": "199****3800", "cookie": "JSESSIONID=synthetic-candidate",
            "source": "sms", "profile": {}, "appVerifiedAt": now_iso(),
        }, state="app_ready")

        def fixture(environ, start_response):
            path = environ["PATH_INFO"]
            prefix = re.match(re.escape(service.PREFIX) + r"(?:/public/[a-f0-9]{12})?", path)
            if prefix:
                environ["PATH_INFO"] = path[len(prefix[0]):] or "/"
                environ["HTTP_X_ACTIVITIES_PREFIX"] = prefix[0]
            environ["HTTP_X_WORKSPACE_SERVICE"] = config["serviceKey"]
            environ["HTTP_X_WORKSPACE_OWNER"] = "browser-owner"
            environ.pop("HTTP_ORIGIN", None)
            return host(environ, start_response)

        serve(fixture, host="127.0.0.1", port=int(os.environ.get("ACTIVITIES_FIXTURE_PORT", "4190")), threads=8)
