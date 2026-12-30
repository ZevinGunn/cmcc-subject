#!/usr/bin/env bash
# 仅配置当前用户的 PM2 登录自启，不改动 nginx、数据库或主隧道。
set -euo pipefail
exec node "$(dirname "$0")/setup-autostart.mjs"
