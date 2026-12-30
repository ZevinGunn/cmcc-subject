"""本机运维入口；owner 由 Node 从有效管理员解析，不输出任何原始凭据。"""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "integrations/lingxi-workspace/server"), str(ROOT / "integrations/lingxi-workspace/vendor")]
if __name__ == "__main__":
    sys.path.insert(0, str(ROOT / "deploy"))
    from direct_network import install
    install(service="workspace")

from app_login import AppLoginError
from capture_sync import save_capture, sync_activities, sync_verified
from engine import Engine
from lingxi_client import LingxiError
from mobile_capture import read_mobile_capture
from store import Store, WorkspaceError


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("capture")
    parser.add_argument("--owner", required=True)
    parser.add_argument("--renew", action="store_true", help="导入时执行一次缓存登录；默认先复用当前会话")
    parser.add_argument("--sync-modules", action="store_true", help="由管理入口根据账号归属启用")
    args = parser.parse_args()
    config = json.loads((ROOT / ".workspace/config.json").read_text())
    if not config.get("enabled"):
        raise WorkspaceError("移动工作台未启用")
    credentials = read_mobile_capture(args.capture, include_entries=args.sync_modules)
    engine = Engine(Store(config), config["serviceKey"])
    account, shared = save_capture(ROOT, engine, args.owner, credentials, sync=args.sync_modules, renew=args.renew)
    # 置换后的 Cookie 先加密落库，后续换票失败也不会丢失。
    try:
        result = engine.refresh(args.owner, account["id"])
    finally:
        activity = sync_activities(config, args.owner)
    if shared and shared.get("ok"):
        shared = sync_verified(ROOT, engine, args.owner, result) or shared
    print(json.dumps({"ok": True, "account": result["account"], "moduleSync": shared,
                      "activitySync": activity, "recovery": "cached-autoLogin-on-demand"}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (AppLoginError, LingxiError, WorkspaceError) as error:
        # LingxiError 仅包含受限状态码；不输出 HAR、响应正文、配置或异常参数。
        print(json.dumps({"ok": False, "message": str(error)}, ensure_ascii=False))
        sys.exit(1)
    except Exception:
        print(json.dumps({"ok": False, "message": "导入未完成，请核对本机配置及抓包格式。"}, ensure_ascii=False))
        sys.exit(1)
