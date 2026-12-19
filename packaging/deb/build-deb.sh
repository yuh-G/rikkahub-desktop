#!/usr/bin/env bash
# packaging/deb/build-deb.sh — 从已构建的 dist/rikkahub-app/ 组装 Debian/Ubuntu 官方 .deb 安装包。
#
# 布局遵循 FHS 与本项目的系统包管理器约定（RIKKAHUB_PACKAGE_MANAGED=1，用户数据自动落入
# ~/.local/share/rikkahub-desktop/，不触发应用内原地覆盖更新）：
#   /opt/rikkahub-desktop/                      主体程序、sidecar、web-ui、图标与内置字体
#   /usr/bin/rikkahub                           原生桌面 GUI 启动器（标记 RIKKAHUB_PACKAGE_MANAGED=1）
#   /usr/bin/rikkahub-desktop -> rikkahub       命令别名
#   /usr/bin/rikkahub-server                    无头服务端 CLI 启动器
#   /usr/share/applications/rikkahub.desktop    XDG 桌面菜单入口
#   /usr/share/icons/hicolor/*/apps/rikkahub.png 多尺寸应用图标
#   /usr/share/doc/rikkahub-desktop/copyright   许可证文件
#
# 关键纪律：
#   - 严禁对 /opt/rikkahub-desktop/rikkahub-server 执行 strip（Bun --compile 负载附于 ELF 尾部）；
#   - 显式使用 -Zxz 压缩以同时兼容 Debian 12+、Ubuntu 22.04/24.04 与 Mint（Ubuntu 默认 zstd 会被旧 dpkg 拒绝）。
#
# 用法:
#   bash packaging/deb/build-deb.sh --app-dir dist/rikkahub-app --version 2.0.0-preview-v7 --out dist/Rikkahub_2.0.0-preview-v7_amd64.deb
set -euo pipefail

APP_DIR=""
VERSION=""
OUT_DEB=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir) APP_DIR="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --out) OUT_DEB="$2"; shift 2 ;;
    *)
      echo "未知参数: $1" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
AUR_ASSETS_DIR="${PROJECT_ROOT}/packaging/aur"
TAURI_ICONS_DIR="${PROJECT_ROOT}/web-ui/src-tauri/icons"

APP_DIR="${APP_DIR:-${PROJECT_ROOT}/dist/rikkahub-app}"
if [[ -z "${VERSION}" ]]; then
  VERSION="$(TAURI_CONF="${PROJECT_ROOT}/web-ui/src-tauri/tauri.conf.json" bun -e 'console.log(JSON.parse(await Bun.file(process.env.TAURI_CONF!).text()).version)')"
fi
OUT_DEB="${OUT_DEB:-${PROJECT_ROOT}/dist/Rikkahub_${VERSION}_amd64.deb}"

for cmd in bun dpkg-deb du; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "错误：缺少打包工具 '$cmd'。" >&2
    exit 1
  fi
done

for required in \
  "${APP_DIR}/rikkahub" \
  "${APP_DIR}/rikkahub-server" \
  "${APP_DIR}/icons/rikkahub.png" \
  "${APP_DIR}/web-ui/build/client/index.html" \
  "${AUR_ASSETS_DIR}/rikkahub.sh" \
  "${AUR_ASSETS_DIR}/rikkahub-server.sh" \
  "${AUR_ASSETS_DIR}/rikkahub.desktop"; do
  if [[ ! -s "${required}" ]]; then
    echo "错误：缺少构建产物或打包资产：${required}" >&2
    exit 1
  fi
done

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rikkahub-deb.XXXXXX")"
trap 'rm -rf "${STAGE_DIR}"' EXIT

ROOTFS="${STAGE_DIR}/pkg"
install -d \
  "${ROOTFS}/opt/rikkahub-desktop" \
  "${ROOTFS}/usr/bin" \
  "${ROOTFS}/usr/share/applications" \
  "${ROOTFS}/usr/share/icons/hicolor/256x256/apps" \
  "${ROOTFS}/usr/share/doc/rikkahub-desktop"

cp -a "${APP_DIR}/." "${ROOTFS}/opt/rikkahub-desktop/"
rm -f "${ROOTFS}/opt/rikkahub-desktop/install-desktop.sh"
chmod 0755 "${ROOTFS}/opt/rikkahub-desktop/rikkahub" "${ROOTFS}/opt/rikkahub-desktop/rikkahub-server"

install -Dm755 "${AUR_ASSETS_DIR}/rikkahub.sh" "${ROOTFS}/usr/bin/rikkahub"
install -Dm755 "${AUR_ASSETS_DIR}/rikkahub-server.sh" "${ROOTFS}/usr/bin/rikkahub-server"
ln -s rikkahub "${ROOTFS}/usr/bin/rikkahub-desktop"

install -Dm644 "${AUR_ASSETS_DIR}/rikkahub.desktop" "${ROOTFS}/usr/share/applications/rikkahub.desktop"

if [[ -s "${APP_DIR}/icons/desktop/rikkahub.svg" ]]; then
  install -Dm644 "${APP_DIR}/icons/desktop/rikkahub.svg" "${ROOTFS}/usr/share/icons/hicolor/scalable/apps/rikkahub.svg"
elif [[ -s "${TAURI_ICONS_DIR}/app-icon.svg" ]]; then
  install -Dm644 "${TAURI_ICONS_DIR}/app-icon.svg" "${ROOTFS}/usr/share/icons/hicolor/scalable/apps/rikkahub.svg"
fi

for pair in \
  "512x512:icon.png" \
  "256x256:128x128@2x.png" \
  "128x128:128x128.png" \
  "64x64:64x64.png" \
  "48x48:48x48.png" \
  "32x32:32x32.png"; do
  sz="${pair%%:*}"
  tauri_file="${pair##*:}"
  if [[ -s "${APP_DIR}/icons/desktop/${sz}.png" ]]; then
    install -Dm644 "${APP_DIR}/icons/desktop/${sz}.png" "${ROOTFS}/usr/share/icons/hicolor/${sz}/apps/rikkahub.png"
  elif [[ -s "${TAURI_ICONS_DIR}/${tauri_file}" ]]; then
    install -Dm644 "${TAURI_ICONS_DIR}/${tauri_file}" "${ROOTFS}/usr/share/icons/hicolor/${sz}/apps/rikkahub.png"
  fi
done
if [[ ! -s "${ROOTFS}/usr/share/icons/hicolor/256x256/apps/rikkahub.png" ]]; then
  install -Dm644 "${APP_DIR}/icons/rikkahub.png" "${ROOTFS}/usr/share/icons/hicolor/256x256/apps/rikkahub.png"
fi
if [[ -s "${APP_DIR}/LICENSE" ]]; then
  install -Dm644 "${APP_DIR}/LICENSE" "${ROOTFS}/usr/share/doc/rikkahub-desktop/copyright"
elif [[ -s "${PROJECT_ROOT}/LICENSE" ]]; then
  install -Dm644 "${PROJECT_ROOT}/LICENSE" "${ROOTFS}/usr/share/doc/rikkahub-desktop/copyright"
fi

INSTALLED_SIZE_KB="$(du -sk "${ROOTFS}" | awk '{print $1}')"
bun run "${SCRIPT_DIR}/render-control.ts" \
  --version "${VERSION}" \
  --installed-size "${INSTALLED_SIZE_KB}" \
  --out "${ROOTFS}/DEBIAN"

mkdir -p "$(dirname "${OUT_DEB}")"
rm -f "${OUT_DEB}"

echo "==> 打包 Debian 安装包 ${OUT_DEB}..."
dpkg-deb --root-owner-group -Zxz --build "${ROOTFS}" "${OUT_DEB}"

# 完整性门禁：验证 .deb 头部元数据与核心运行文件完整就位
dpkg-deb --info "${OUT_DEB}"
CONTENTS_FILE="${STAGE_DIR}/contents.txt"
dpkg-deb --contents "${OUT_DEB}" > "${CONTENTS_FILE}"
for expected in \
  "./opt/rikkahub-desktop/rikkahub" \
  "./opt/rikkahub-desktop/rikkahub-server" \
  "./opt/rikkahub-desktop/web-ui/build/client/index.html" \
  "./usr/bin/rikkahub" \
  "./usr/bin/rikkahub-server" \
  "./usr/share/applications/rikkahub.desktop" \
  "./usr/share/icons/hicolor/scalable/apps/rikkahub.svg" \
  "./usr/share/icons/hicolor/512x512/apps/rikkahub.png" \
  "./usr/share/icons/hicolor/256x256/apps/rikkahub.png"; do
  if ! grep -Fq "${expected}" "${CONTENTS_FILE}"; then
    echo "错误：.deb 包缺少关键文件 ${expected}" >&2
    exit 1
  fi
done

ls -lh "${OUT_DEB}"
echo "==> .deb 构建完成：${OUT_DEB}"
