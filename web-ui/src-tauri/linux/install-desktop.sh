#!/usr/bin/env bash
# install-desktop.sh — 免 root 向当前用户注册（或卸载）RikkaHub Linux 桌面应用启动器（XDG Desktop Entry）。
#
# 用法:
#   ./install-desktop.sh             注册 ~/.local/share/applications/rikkahub.desktop 与高清图标
#   ./install-desktop.sh --uninstall 卸载已注册的启动器与图标
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_BIN="${APP_DIR}/rikkahub"
APP_ICON="${APP_DIR}/icons/rikkahub.png"
DESKTOP_ICONS_DIR="${APP_DIR}/icons/desktop"

DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
APPS_DIR="${DATA_HOME}/applications"
ICON_ROOT="${DATA_HOME}/icons/hicolor"
DESKTOP_FILE="${APPS_DIR}/rikkahub.desktop"
ICON_SIZES=(512x512 256x256 128x128 64x64 48x48 32x32)

refresh_desktop_caches() {
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "${APPS_DIR}" >/dev/null 2>&1 || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t "${ICON_ROOT}" >/dev/null 2>&1 || true
  fi
}

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "-u" ]]; then
  rm -f "${DESKTOP_FILE}" "${ICON_ROOT}/scalable/apps/rikkahub.svg"
  for sz in "${ICON_SIZES[@]}"; do
    rm -f "${ICON_ROOT}/${sz}/apps/rikkahub.png"
  done
  refresh_desktop_caches
  echo "[rikkahub] 已移除桌面应用启动器 (${DESKTOP_FILE})"
  exit 0
fi

if [[ ! -x "${APP_BIN}" ]]; then
  echo "错误：未找到可执行文件 ${APP_BIN}（请保持本脚本位于 rikkahub-app 目录内运行）" >&2
  exit 1
fi

mkdir -p "${APPS_DIR}"
ICON_ENTRY="${APP_ICON}"

if [[ -f "${DESKTOP_ICONS_DIR}/rikkahub.svg" ]]; then
  mkdir -p "${ICON_ROOT}/scalable/apps"
  cp -f "${DESKTOP_ICONS_DIR}/rikkahub.svg" "${ICON_ROOT}/scalable/apps/rikkahub.svg"
  ICON_ENTRY="rikkahub"
fi

for sz in "${ICON_SIZES[@]}"; do
  if [[ -f "${DESKTOP_ICONS_DIR}/${sz}.png" ]]; then
    mkdir -p "${ICON_ROOT}/${sz}/apps"
    cp -f "${DESKTOP_ICONS_DIR}/${sz}.png" "${ICON_ROOT}/${sz}/apps/rikkahub.png"
    ICON_ENTRY="rikkahub"
  fi
done

if [[ ! -f "${ICON_ROOT}/256x256/apps/rikkahub.png" && -f "${APP_ICON}" ]]; then
  mkdir -p "${ICON_ROOT}/256x256/apps"
  cp -f "${APP_ICON}" "${ICON_ROOT}/256x256/apps/rikkahub.png"
  ICON_ENTRY="rikkahub"
fi

# Desktop Entry Exec 字段转义路径中的反斜杠与双引号
ESCAPED_BIN="${APP_BIN//\\/\\\\}"
ESCAPED_BIN="${ESCAPED_BIN//\"/\\\"}"

cat > "${DESKTOP_FILE}" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=RikkaHub
GenericName=AI Assistant & Coding Agent
Comment=Native desktop LLM chat & coding-agent client
Comment[zh_CN]=原生桌面大模型对话与编程智能体客户端
Exec="${ESCAPED_BIN}" %U
Path=${APP_DIR}
Icon=${ICON_ENTRY}
Terminal=false
Categories=Utility;Development;Chat;
StartupNotify=true
StartupWMClass=rikkahub
EOF

chmod 0755 "${DESKTOP_FILE}"
refresh_desktop_caches

echo "[rikkahub] 桌面应用启动器已注册：${DESKTOP_FILE}"
echo "           现在可以从系统应用菜单搜索并启动 RikkaHub（卸载请运行 ./install-desktop.sh --uninstall）。"
