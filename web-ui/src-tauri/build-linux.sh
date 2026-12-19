#!/usr/bin/env bash
# build-linux.sh — Linux x64 完整桌面+无头双形态便携包构建与组装脚本（本地与 GitHub Actions CI 共用）。
#
# 产物:
#   1. dist/rikkahub-app/
#        ├── rikkahub                (Tauri v2 原生桌面 GUI 壳)
#        ├── rikkahub-server         (Bun --splitting 独立后端 / sidecar，支持无头模式 ./rikkahub-server --no-open)
#        ├── install-desktop.sh      (免 root 注册 XDG .desktop 应用菜单图标)
#        ├── web-ui/build/client/    (前端静态资源，仅经 beforeBuildCommand 构建唯一一次)
#        ├── icons/                  (供应商/搜索图标 + rikkahub.png 应用图标)
#        └── fonts/                  (内置字体)
#   2. dist/Rikkahub_<VERSION>_linux_x64.tar.gz (保持应用内更新匹配约定的 Release 资产名)
#
# 参数:
#   --skip-install   跳过 web-ui 的 bun install（供 CI 在冻结锁文件预装依赖后复用）
# 环境变量:
#   RIKKAHUB_RELEASE_VERSION   覆盖输出 tar.gz 文件名中的版本号（未传时读取 tauri.conf.json）
set -euo pipefail

SKIP_INSTALL=0
for arg in "$@"; do
  case "$arg" in
    --skip-install) SKIP_INSTALL=1 ;;
    *)
      echo "未知参数: $arg (仅支持 --skip-install)" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_UI_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_ROOT="$(cd "${WEB_UI_DIR}/.." && pwd)"

for cmd in bun cargo tar; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "错误：缺少构建工具 '$cmd'，请先安装后再运行。" >&2
    exit 1
  fi
done

echo "==> [1/3] 编译 Linux sidecar、前端 SPA 与 Tauri 原生桌面壳..."
cd "${WEB_UI_DIR}"
if [[ "${SKIP_INSTALL}" -eq 0 ]]; then
  bun install
fi
bun run tauri:build:linux

TARGET_ROOT="${CARGO_TARGET_DIR:-${SCRIPT_DIR}/target}"
SHELL_BIN="${TARGET_ROOT}/release/rikkahub"
SIDECAR_BIN="${SCRIPT_DIR}/binaries/rikkahub-server-x86_64-unknown-linux-gnu"
DESKTOP_INSTALLER="${SCRIPT_DIR}/linux/install-desktop.sh"
APP_ICON_512="${SCRIPT_DIR}/icons/icon.png"
APP_ICON_SVG="${SCRIPT_DIR}/icons/app-icon.svg"

for required in "${SHELL_BIN}" "${SIDECAR_BIN}" "${DESKTOP_INSTALLER}" "${WEB_UI_DIR}/build/client/index.html"; do
  if [[ ! -s "${required}" ]]; then
    echo "错误：关键构建产物缺失或为空：${required}" >&2
    exit 1
  fi
done

echo "==> [2/3] 组装自包含双形态目录 dist/rikkahub-app/..."
APP_DIR="${PROJECT_ROOT}/dist/rikkahub-app"
rm -rf "${APP_DIR}"
mkdir -p "${APP_DIR}/web-ui/build" "${APP_DIR}/icons" "${APP_DIR}/fonts"

cp "${SHELL_BIN}" "${APP_DIR}/rikkahub"
cp "${SIDECAR_BIN}" "${APP_DIR}/rikkahub-server"
cp "${DESKTOP_INSTALLER}" "${APP_DIR}/install-desktop.sh"
chmod 0755 "${APP_DIR}/rikkahub" "${APP_DIR}/rikkahub-server" "${APP_DIR}/install-desktop.sh"

cp -r "${WEB_UI_DIR}/build/client" "${APP_DIR}/web-ui/build/client"
if [[ -d "${PROJECT_ROOT}/fonts" ]]; then
  cp -r "${PROJECT_ROOT}/fonts/." "${APP_DIR}/fonts/"
fi
if [[ -d "${PROJECT_ROOT}/icons" ]]; then
  cp -r "${PROJECT_ROOT}/icons/." "${APP_DIR}/icons/"
fi
mkdir -p "${APP_DIR}/icons/desktop"
if [[ -s "${APP_ICON_512}" ]]; then
  cp "${APP_ICON_512}" "${APP_DIR}/icons/rikkahub.png"
  cp "${APP_ICON_512}" "${APP_DIR}/icons/desktop/512x512.png"
fi
if [[ -s "${APP_ICON_SVG}" ]]; then
  cp "${APP_ICON_SVG}" "${APP_DIR}/icons/desktop/rikkahub.svg"
fi
for pair in \
  "128x128@2x.png:256x256.png" \
  "128x128.png:128x128.png" \
  "64x64.png:64x64.png" \
  "48x48.png:48x48.png" \
  "32x32.png:32x32.png"; do
  src_name="${pair%%:*}"
  dst_name="${pair##*:}"
  if [[ -s "${SCRIPT_DIR}/icons/${src_name}" ]]; then
    cp "${SCRIPT_DIR}/icons/${src_name}" "${APP_DIR}/icons/desktop/${dst_name}"
  fi
done
if [[ -s "${PROJECT_ROOT}/LICENSE" ]]; then
  cp "${PROJECT_ROOT}/LICENSE" "${APP_DIR}/LICENSE"
fi

# 完整性门禁：逐项断言随包运行关键文件全部就位且非空
for packaged in \
  "${APP_DIR}/rikkahub" \
  "${APP_DIR}/rikkahub-server" \
  "${APP_DIR}/install-desktop.sh" \
  "${APP_DIR}/icons/rikkahub.png" \
  "${APP_DIR}/icons/desktop/rikkahub.svg" \
  "${APP_DIR}/icons/desktop/512x512.png" \
  "${APP_DIR}/icons/desktop/256x256.png" \
  "${APP_DIR}/web-ui/build/client/index.html"; do
  test -s "${packaged}"
done
test -x "${APP_DIR}/rikkahub"
test -x "${APP_DIR}/rikkahub-server"
test -x "${APP_DIR}/install-desktop.sh"

VERSION="${RIKKAHUB_RELEASE_VERSION:-}"
if [[ -z "${VERSION}" ]]; then
  VERSION="$(TAURI_CONF="${SCRIPT_DIR}/tauri.conf.json" bun -e 'console.log(JSON.parse(await Bun.file(process.env.TAURI_CONF!).text()).version)')"
fi

TAR_NAME="Rikkahub_${VERSION}_linux_x64.tar.gz"
TAR_PATH="${PROJECT_ROOT}/dist/${TAR_NAME}"
rm -f "${TAR_PATH}"

echo "==> [3/3] 打包 ${TAR_PATH}..."
cd "${PROJECT_ROOT}/dist"
tar czf "${TAR_NAME}" rikkahub-app/
ls -lh "${TAR_PATH}"
echo "==> 完成！原生桌面运行: ./rikkahub-app/rikkahub | 无头服务运行: ./rikkahub-app/rikkahub-server --no-open"
