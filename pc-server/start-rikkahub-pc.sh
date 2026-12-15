#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_EXE="$SCRIPT_DIR/../dist/rikkahub-app/rikkahub"
LEGACY_EXE="$SCRIPT_DIR/../dist/rikkahub-pc"
if [ -f "$APP_EXE" ]; then
  exec "$APP_EXE" "$@"
elif [ -f "$LEGACY_EXE" ]; then
  exec "$LEGACY_EXE" "$@"
else
  echo "错误：未找到构建产物，请先运行 web-ui/src-tauri/build-linux.sh 或 pc-server 的 compile:linux"
  exit 1
fi
