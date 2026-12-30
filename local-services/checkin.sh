#!/usr/bin/env bash
set -euo pipefail
runtime="${HOME}/.local/share/cmcc-local-services"
source_dir="${HOME}/.local/share/cmcc-activity-reference/externals/mli84_cmcc_auto_checkin"
if [[ ! -x "$runtime/checkin-venv/bin/python" ]]; then
  echo '缺少独立运行环境，请先安装 README 中的依赖。' >&2
  exit 1
fi
cd "$source_dir"
exec "$runtime/checkin-venv/bin/python" cmcc_sign.py "$@"
