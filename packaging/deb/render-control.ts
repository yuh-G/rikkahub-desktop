// packaging/deb/render-control.ts — 确定性渲染 Debian/Ubuntu `.deb` 包的 DEBIAN 元数据文件。
//
// 设计要点:
//   1. 版本号遵循 Debian Policy §5.6.12：预发布连字符转为波浪号 `~`（例如 `2.0.0-preview-v7` →
//      `2.0.0~preview.v7`），确保 `dpkg` 判定 `2.0.0~preview.v7 < 2.0.0`，正式版升级永不被误判为降级；
//   2. 依赖兼容 Ubuntu 22.04（t32）与 Ubuntu 24.04 / Debian 13（t64 迁移），使用 `libgtk-3-0t64 | libgtk-3-0`
//      与 `libglib2.0-0t64 | libglib2.0-0`，托盘库放入 Recommends 避免最小化桌面环境装包失败；
//   3. 声明 Provides/Conflicts/Replaces 覆盖旧社区包 `rikkahub-pc`，老用户可直接无缝升级接管。
//
// CLI 用法:
//   bun run packaging/deb/render-control.ts --version <2.0.0-preview-v7> --installed-size <KiB> --out <DEBIAN目录>

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEB_PACKAGE = "rikkahub-desktop";
export const DEB_ARCH = "amd64";
export const DEB_HOMEPAGE = "https://github.com/yuh-G/rikkahub-desktop";
export const DEB_MAINTAINER = "yuh-G <https://github.com/yuh-G/rikkahub-desktop>";

export const DEB_DEPENDS = [
  "libwebkit2gtk-4.1-0",
  "libgtk-3-0t64 | libgtk-3-0",
  "libglib2.0-0t64 | libglib2.0-0",
  "hicolor-icon-theme",
] as const;

export const DEB_RECOMMENDS = [
  "libayatana-appindicator3-1 | libappindicator3-1",
] as const;

export const DEB_SUGGESTS = [
  "espeak-ng",
  "xclip | wl-clipboard",
  "unzip",
  "zip",
] as const;

/**
 * 将上游语义化版本号转换为符合 Debian Policy §5.6.12 的版本号：
 * - 剥离前导 `v`
 * - 若含预发布后缀（首个 `-` 之后部分），将首个 `-` 转为 `~`，后续 `-` 转为 `.`
 *   例：`2.0.0-preview-v7` → `2.0.0~preview.v7`（严格小于 `2.0.0`）
 */
export function toDebianVersion(upstreamVersion: string): string {
  const cleaned = upstreamVersion.trim().replace(/^v/i, "");
  if (!cleaned || /[:/\s]/.test(cleaned)) {
    throw new Error(`Invalid upstream version for Debian control: "${upstreamVersion}"`);
  }
  const dashIdx = cleaned.indexOf("-");
  const debVersion =
    dashIdx === -1
      ? cleaned
      : `${cleaned.slice(0, dashIdx)}~${cleaned.slice(dashIdx + 1).replaceAll("-", ".")}`;
  if (!/^[0-9][A-Za-z0-9.+~]*$/.test(debVersion)) {
    throw new Error(`Converted Debian version is invalid: "${debVersion}" (from "${upstreamVersion}")`);
  }
  return debVersion;
}

export function renderDebControl(params: {
  upstreamVersion: string;
  installedSizeKb: number;
  arch?: string;
}): string {
  const version = toDebianVersion(params.upstreamVersion);
  const installedSize = Math.max(1, Math.round(params.installedSizeKb));
  if (!Number.isFinite(params.installedSizeKb) || params.installedSizeKb < 0) {
    throw new Error(`Invalid installedSizeKb: "${params.installedSizeKb}"`);
  }
  const arch = params.arch ?? DEB_ARCH;

  return [
    `Package: ${DEB_PACKAGE}`,
    `Version: ${version}`,
    "Section: utils",
    "Priority: optional",
    `Architecture: ${arch}`,
    `Installed-Size: ${installedSize}`,
    `Maintainer: ${DEB_MAINTAINER}`,
    `Homepage: ${DEB_HOMEPAGE}`,
    `Depends: ${DEB_DEPENDS.join(", ")}`,
    `Recommends: ${DEB_RECOMMENDS.join(", ")}`,
    `Suggests: ${DEB_SUGGESTS.join(", ")}`,
    "Provides: rikkahub-pc",
    "Conflicts: rikkahub-pc",
    "Replaces: rikkahub-pc",
    "Description: Native desktop LLM chat and coding-agent client",
    " Rikkahub Desktop is a native LLM client with Pi and other agent",
    " implementations built in. Supports multi-provider chat, OAuth",
    " subscriptions, workspace coding agent sessions, MCP, skills,",
    " image generation, and two-way backup with RikkaHub Android.",
    "",
  ].join("\n");
}

export function renderDebPostinst(): string {
  return [
    "#!/bin/sh",
    "set -e",
    "if command -v update-desktop-database >/dev/null 2>&1; then",
    "  update-desktop-database -q /usr/share/applications || true",
    "fi",
    "if command -v gtk-update-icon-cache >/dev/null 2>&1; then",
    "  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true",
    "fi",
    "",
  ].join("\n");
}

export function renderDebPostrm(): string {
  return [
    "#!/bin/sh",
    "set -e",
    "if command -v update-desktop-database >/dev/null 2>&1; then",
    "  update-desktop-database -q /usr/share/applications || true",
    "fi",
    "if command -v gtk-update-icon-cache >/dev/null 2>&1; then",
    "  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true",
    "fi",
    "",
  ].join("\n");
}

export function writeDebMetadataToDir(params: {
  upstreamVersion: string;
  installedSizeKb: number;
  outDir: string;
  arch?: string;
}): { version: string; control: string; postinst: string; postrm: string } {
  const version = toDebianVersion(params.upstreamVersion);
  const control = renderDebControl(params);
  const postinst = renderDebPostinst();
  const postrm = renderDebPostrm();

  const outDir = resolve(params.outDir);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "control"), control, "utf8");
  writeFileSync(join(outDir, "postinst"), postinst, "utf8");
  writeFileSync(join(outDir, "postrm"), postrm, "utf8");
  if (process.platform !== "win32") {
    chmodSync(join(outDir, "control"), 0o644);
    chmodSync(join(outDir, "postinst"), 0o755);
    chmodSync(join(outDir, "postrm"), 0o755);
  }
  return { version, control, postinst, postrm };
}

function parseCliArgs(argv: string[]): { version: string; installedSizeKb: number; outDir: string; arch?: string } {
  let version = "";
  let installedSizeKb = NaN;
  let outDir = "";
  let arch: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version") version = argv[++i] ?? "";
    else if (arg === "--installed-size") installedSizeKb = Number(argv[++i] ?? "");
    else if (arg === "--out") outDir = argv[++i] ?? "";
    else if (arg === "--arch") arch = argv[++i] ?? undefined;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!version || !Number.isFinite(installedSizeKb) || !outDir) {
    throw new Error(
      "Usage: bun run packaging/deb/render-control.ts --version <ver> --installed-size <KiB> --out <DEBIAN-dir>",
    );
  }
  return { version, installedSizeKb, outDir, arch };
}

if (import.meta.main) {
  const opts = parseCliArgs(process.argv.slice(2));
  const res = writeDebMetadataToDir({
    upstreamVersion: opts.version,
    installedSizeKb: opts.installedSizeKb,
    outDir: opts.outDir,
    arch: opts.arch,
  });
  console.log(`[deb] Rendered DEBIAN metadata for ${DEB_PACKAGE} ${res.version} -> ${resolve(opts.outDir)}`);
}
