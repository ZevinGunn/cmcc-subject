"""Contract with project-manager. No real bridge, credentials or HTTP allowed."""
import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch


class NotificationContract(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.bridge = root / "project-manager/runtime/notifications"

        env = patch.dict(os.environ, {"PUSHPLUS_TOKEN": "test-only"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.client = Mock(spec=["post"])
        source = Path(__file__).parent / "backend/pushplus.py"
        spec = importlib.util.spec_from_file_location("pushplus", source)
        module = importlib.util.module_from_spec(spec)
        with patch.dict("sys.modules", {"requests": self.client}):
            spec.loader.exec_module(module)
        module.__file__ = str(root / "qqtlocal-rights/backend/pushplus.py")
        self.send = module.send_pushplus

    def configure(self, enabled):
        self.bridge.mkdir(parents=True)
        (self.bridge / "bridge.json").write_text("{}")
        services = {key: {"enabled": enabled} for key in ("qqt-sync", "qqt-rush")}
        (self.bridge / "config.json").write_text(json.dumps({"services": services}))

    def test_bridge_routes_once_without_forwarding_credentials(self):
        self.configure(True)
        for title in ("同步完成", "任务完成"):
            self.send(title, "sample")
        inbox = self.bridge / "inbox"
        entries = list(inbox.iterdir())
        self.assertEqual(len(entries), 2)
        routes = {}
        for entry in entries:
            self.assertEqual(entry.suffix, ".json")
            self.assertEqual(entry.stat().st_mode & 0o777, 0o600)
            raw = entry.read_text()
            self.assertNotIn("test-only", raw)
            item = json.loads(raw)
            self.assertEqual(item["event"]["id"], entry.stem)
            self.assertEqual(item["event"]["content"], "sample")
            self.assertIsInstance(item["queuedAt"], int)
            routes[item["event"]["title"]] = item["serviceId"]
        self.assertEqual(routes, {"同步完成": "qqt-sync", "任务完成": "qqt-rush"})
        self.client.post.assert_not_called()

    def test_disabled_or_unavailable_bridge_never_falls_back(self):
        self.configure(False)
        self.send("同步", "sample")
        (self.bridge / "config.json").unlink()
        with patch("builtins.print") as warning:
            self.send("任务", "sample")
        warning.assert_called_once()
        self.assertFalse((self.bridge / "inbox").exists())
        self.client.post.assert_not_called()

    def test_legacy_path_requires_token_and_honors_disable_switch(self):
        for flag in ("off", "False", "0", "NO"):
            os.environ["PUSHPLUS_ENABLED"] = flag
            self.send("任务", "sample")
        del os.environ["PUSHPLUS_ENABLED"]
        os.environ["PUSHPLUS_TOKEN"] = " "
        self.send("任务", "sample")
        self.client.post.assert_not_called()

    def test_legacy_channel_and_template_only_when_bridge_absent(self):
        os.environ["PUSHPLUS_CHANNEL"] = "  local "
        self.send("任务", "sample", template="txt")
        self.client.post.assert_called_once()
        payload = self.client.post.call_args.kwargs
        self.assertEqual(payload["timeout"], 10)
        self.assertEqual(payload["json"], {
            "token": "test-only", "title": "任务", "content": "sample",
            "template": "txt", "channel": "local",
        })
