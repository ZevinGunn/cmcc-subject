#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="$HOME/.volta/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
bash scripts/stop.sh
