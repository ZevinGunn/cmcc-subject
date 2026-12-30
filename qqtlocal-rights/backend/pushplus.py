import os
import json
import uuid
from pathlib import Path
from typing import Optional

import requests


def _is_enabled() -> bool:
    token = (os.getenv("PUSHPLUS_TOKEN") or "").strip()
    if not token:
        return False
    raw = (os.getenv("PUSHPLUS_ENABLED") or "1").strip().lower()
    return raw not in {"0", "false", "off", "no"}


def send_pushplus(title: str, content: str, template: str = "markdown") -> None:
    bridge_file = Path(__file__).resolve().parents[2] / 'project-manager/runtime/notifications/bridge.json'
    if bridge_file.exists():
        try:
            service = 'qqt-sync' if '同步' in title else 'qqt-rush'
            config = json.loads(bridge_file.with_name('config.json').read_text())
            if not config['services'][service]['enabled']:
                return
            inbox = bridge_file.parent / 'inbox'
            inbox.mkdir(mode=0o700, exist_ok=True)
            if len(list(inbox.glob('*.json'))) >= 1000:
                raise ValueError('queue full')
            event_id = str(uuid.uuid4())
            temp = inbox / (event_id + '.tmp')
            with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
                import time
                json.dump({'serviceId': service, 'queuedAt': int(time.time() * 1000), 'event': {'id': event_id, 'title': title, 'content': content}}, stream)
            temp.rename(inbox / (event_id + '.json'))
        except Exception:
            print('统一推送服务连接失败，本条未自动重试')
        return
    if not _is_enabled():
        return
    token = (os.getenv("PUSHPLUS_TOKEN") or "").strip()
    if not token:
        return
    payload = {
        "token": token,
        "title": title,
        "content": content,
        "template": template,
    }
    channel = (os.getenv("PUSHPLUS_CHANNEL") or "").strip()
    if channel:
      payload["channel"] = channel
    try:
        requests.post("http://www.pushplus.plus/send", json=payload, timeout=10)
    except Exception as e:
        print(f"PushPlus send failed: {e}")
