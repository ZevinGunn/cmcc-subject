#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
export PATH="${HOME}/.volta/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"

if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js 20 或更新版本。" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "正在安装依赖..."
  npm ci --no-audit --no-fund
fi
if [ ! -f dist/index.html ]; then
  echo "正在构建晋速办..."
  npm run build
fi

node scripts/start.mjs --no-open
echo "本机地址：http://127.0.0.1:${PORT:-4318}"
