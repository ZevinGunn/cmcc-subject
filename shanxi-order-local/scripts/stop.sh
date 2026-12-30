#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="$ROOT_DIR/.local/server.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "晋速办当前没有本机启动记录。"
  exit 0
fi

pid="$(tr -dc '0-9' < "$PID_FILE")"
if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
  rm -f "$PID_FILE"
  echo "启动记录已失效，已清理。"
  exit 0
fi

command_line="$(ps -p "$pid" -o command= 2>/dev/null || true)"
case "$command_line" in
  *"$ROOT_DIR/server/index.js"*) ;;
  *)
    echo "拒绝停止非晋速办进程：PID $pid" >&2
    exit 1
    ;;
esac

kill -TERM "$pid"
for _ in {1..50}; do
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$PID_FILE"
    echo "晋速办已停止。"
    exit 0
  fi
  sleep 0.2
done

echo "进程未在 10 秒内退出，正在强制停止 PID $pid。" >&2
kill -KILL "$pid" 2>/dev/null || true
rm -f "$PID_FILE"
echo "晋速办已停止。"
