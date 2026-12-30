#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd "$(dirname "$0")/.." && pwd)"
pm2_bin="${PM2_BIN:-${HOME}/.nvm/versions/node/v18.20.8/bin/pm2}"
"$pm2_bin" start "$project_root/local-services/ecosystem.config.cjs" --only reference-lingxi-workspace
# 使用已有配置和数据，禁止启动时拉取镜像或重建其他业务服务。
docker compose -f "$project_root/cmcc_workspace/compose.yaml" up -d --no-build --pull never lingxi
docker compose --project-directory "$project_root/caiyun" up -d --no-build --pull never backend-api backend-worker frontend
"$pm2_bin" save
