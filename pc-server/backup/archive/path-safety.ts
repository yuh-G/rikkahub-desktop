// backup/archive/path-safety.ts — 归档路径安全闸门、RFC-3986 ASCII 附件编码与 Android 目录拓扑守卫
//
// 防御矩阵（第四章 §4.1 & 第六章 §6.3）：
//   1. 路径穿越与逃逸防御：拒绝空段、"."、".."、驱动器冒号 ":"、控制字符、末尾空格/点（Win32 别名漏洞）、
//      ZIP 符号链接条目（S_IFLNK）以及目标目录内既有符号链接目录跳板；
//   2. Windows 保留设备名防护：拦截 CON/PRN/AUX/NUL/COM1-9/LPT1-9（防 Win32 DOS 设备阻塞或死文件），
//      支持显式安全加 "_" 前缀落盘；
//   3. Android 附件目录拓扑守卫：严格镜像 BackupManager.kt `isAttachment()` —— `upload/` 与 `fonts/`
//      强制单层平铺（禁止子目录），`skills/` 与 `media_creation/` 允许嵌套；
//   4. RFC-3986 纯 ASCII 物理附件名编码：消除含中文、`%`、`#`、空格的附件名在 Android `Uri.parse`
//      二次解码时产生的裂图，并为跨会话多持有域分配无冲突副本名 `<stem>_c<k>.<ext>`。

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { isWindowsReservedName } from "../../foundation/windows-names";

export class ArchivePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchivePathError";
  }
}

/** Android `BackupManager.ATTACHMENT_FOLDERS` 完整集合（单源对齐 BackupManager.kt:200）。 */
export const ANDROID_ATTACHMENT_FOLDERS = [
  "upload",
  "skills",
  "fonts",
  "media_creation",
] as const;

/** Android 允许包含子目录的附件目录（其余 `upload` / `fonts` 必须单层平铺）。 */
export const ANDROID_NESTED_ATTACHMENT_FOLDERS: ReadonlySet<string> = new Set([
  "skills",
  "media_creation",
]);

/** 备份包内属于 `FILES` 可选资产域的全部顶层目录前缀。 */
export const BACKUP_FILES_DOMAIN_PREFIXES = [
  "upload/",
  "skills/",
  "fonts/",
  "media_creation/",
  "wallpapers/",
  "pc-extracted/",
  "pc-engine-uploads/",
] as const;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_ASCII_UPLOAD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SAFE_ASCII_EXT_RE = /^\.[A-Za-z0-9]{1,12}$/;

const MIME_FALLBACK_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/mp4": ".m4a",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

/**
 * 判定 ZIP 中央目录记录的 Unix 外部属性是否为符号链接（`S_IFLNK = 0o120000`）。
 */
export function isZipEntrySymlink(unixMode: number): boolean {
  return (unixMode & 0o170000) === 0o120000;
}

/**
 * 校验并归一化 ZIP 条目相对路径（强制正斜杠、禁止前导/尾随斜杠及危险段）。
 * - 写入端传 `{ allowBackslash: false }`：从源头杜绝写入反斜杠；
 * - 读取端默认 `{ allowBackslash: true }`：兼容历史/资源管理器重打包的反斜杠条目，归一化后再逐段严检。
 */
export function normalizeArchiveEntryPath(
  rawName: string,
  options?: { allowBackslash?: boolean },
): string {
  if (typeof rawName !== "string" || rawName.length === 0) {
    throw new ArchivePathError("Archive entry path must be non-empty");
  }
  if (CONTROL_CHAR_RE.test(rawName)) {
    throw new ArchivePathError(`Archive entry path contains control characters: ${JSON.stringify(rawName)}`);
  }
  const allowBackslash = options?.allowBackslash ?? true;
  if (!allowBackslash && rawName.includes("\\")) {
    throw new ArchivePathError(`Archive entry path must use forward slashes: ${rawName}`);
  }
  const normalized = allowBackslash ? rawName.replace(/\\/g, "/") : rawName;
  if (normalized.startsWith("/") || normalized.endsWith("/")) {
    throw new ArchivePathError(`Archive entry path must not start or end with '/': ${rawName}`);
  }
  if (normalized.includes(":")) {
    throw new ArchivePathError(`Archive entry path must not contain drive or stream separator ':': ${rawName}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new ArchivePathError(`Unsafe path segment in archive entry: ${rawName}`);
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      throw new ArchivePathError(`Archive path segment ends with trailing space or dot: ${rawName}`);
    }
  }
  return normalized;
}

/**
 * 将 ZIP 条目安全解析至 `targetRoot` 内部，确保不越界、不踩符号链接跳板、不触发 Windows DOS 设备名。
 */
export function resolveSafeExtractPath(
  targetRoot: string,
  rawEntryName: string,
  options?: { allowBackslash?: boolean; sanitizeWindowsReserved?: boolean },
): { fullPath: string; relativePath: string } {
  const normalized = normalizeArchiveEntryPath(rawEntryName, {
    allowBackslash: options?.allowBackslash ?? true,
  });
  const sanitizeReserved = options?.sanitizeWindowsReserved === true;
  const safeSegments = normalized.split("/").map((seg) => {
    if (isWindowsReservedName(seg)) {
      if (sanitizeReserved) return `_${seg}`;
      throw new ArchivePathError(`Windows reserved device name in archive path: ${normalized}`);
    }
    return seg;
  });

  if (!existsSync(targetRoot)) {
    throw new ArchivePathError(`Extraction target root does not exist: ${targetRoot}`);
  }
  const canonicalRoot = realpathSync(targetRoot);
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;

  // 逐级检查目标目录内已存在的祖先节点，拦截任何指向外部的符号链接目录跳板
  let cursor = canonicalRoot;
  for (let i = 0; i < safeSegments.length; i += 1) {
    cursor = join(cursor, safeSegments[i]);
    if (existsSync(cursor)) {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new ArchivePathError(`Symlink escape detected while extracting: ${normalized}`);
      }
      if (i < safeSegments.length - 1 && !stat.isDirectory()) {
        throw new ArchivePathError(`Parent path collides with existing non-directory: ${normalized}`);
      }
    }
  }

  const fullPath = resolve(canonicalRoot, ...safeSegments);
  if (!fullPath.startsWith(rootPrefix)) {
    throw new ArchivePathError(`Archive entry escapes target root: ${normalized}`);
  }
  return {
    fullPath,
    relativePath: safeSegments.join("/"),
  };
}

/**
 * 严格校验导出条目是否满足 Android `BackupManager.isAttachment()` 的目录层级约束：
 * - `upload/<file>` 与 `fonts/<file>` 严禁含二级子目录（否则手机端恢复直接 `IllegalArgumentException` 崩溃）；
 * - `skills/<dir>/<file>` 与 `media_creation/...` 允许子目录，但子路径不得为空。
 */
export function assertAndroidAttachmentTopology(entryPath: string): void {
  const normalized = normalizeArchiveEntryPath(entryPath, { allowBackslash: false });
  const slashIdx = normalized.indexOf("/");
  if (slashIdx < 0) return;

  const folder = normalized.slice(0, slashIdx);
  const relative = normalized.slice(slashIdx + 1);
  if (!(ANDROID_ATTACHMENT_FOLDERS as readonly string[]).includes(folder)) {
    return;
  }
  if (!relative.trim()) {
    throw new ArchivePathError(`Invalid empty Android attachment path: ${entryPath}`);
  }
  if (!ANDROID_NESTED_ATTACHMENT_FOLDERS.has(folder) && relative.includes("/")) {
    throw new ArchivePathError(
      `Android flat attachment folder '${folder}/' must not contain subdirectories: ${entryPath}`,
    );
  }
}

export function isFilesDomainEntry(entryPath: string): boolean {
  return BACKUP_FILES_DOMAIN_PREFIXES.some((prefix) => entryPath.startsWith(prefix));
}

function resolveSafeAsciiExtension(originalName: string, mime?: string): string {
  const rawExt = extname(originalName.trim());
  if (rawExt && SAFE_ASCII_EXT_RE.test(rawExt)) {
    return rawExt.toLowerCase();
  }
  const normalizedMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_FALLBACK_EXT[normalizedMime] ?? ".bin";
}

/**
 * 将任意附件原始文件名编码为 100% RFC-3986 安全纯 ASCII 文件名（`/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/`）：
 * - 已是安全纯 ASCII 且非 Windows 保留设备名、非隐藏点文件 → 原名保留；
 * - 含中文、`%`、`#`、空格、特殊符号或命中保留设备名 → 转为 `att_<fileId>[_<asciiSlug>]<ext>`，
 *   根除 Android `Uri.parse("file:///.../a%25b.png")` 二次解码失配裂图（修复 P1-8）。
 */
export function encodeSafeUploadFileName(
  fileId: number,
  originalName: string,
  mime?: string,
): string {
  const trimmed = originalName.trim();
  const ext = resolveSafeAsciiExtension(trimmed, mime);
  if (
    trimmed.length > 0 &&
    SAFE_ASCII_UPLOAD_NAME_RE.test(trimmed) &&
    !trimmed.endsWith(".") &&
    !isWindowsReservedName(trimmed)
  ) {
    return trimmed;
  }

  const baseWithoutExt = rawStemWithoutExt(trimmed);
  const slugParts = baseWithoutExt.match(/[A-Za-z0-9]+/g);
  const slug = slugParts ? slugParts.join("_").slice(0, 48) : "";
  const idPart = Number.isFinite(fileId) && fileId >= 0 ? String(Math.trunc(fileId)) : "0";
  return slug ? `att_${idPart}_${slug}${ext}` : `att_${idPart}${ext}`;
}

function rawStemWithoutExt(fileName: string): string {
  const lastDot = fileName.lastIndexOf(".");
  return lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
}

/**
 * 在大小写不敏感的已用名集合 `usedNamesLower` 中分配唯一的 `upload/<name>` 文件名。
 */
export function allocateUniqueUploadName(
  fileId: number,
  originalName: string,
  mime: string | undefined,
  usedNamesLower: Set<string>,
): string {
  const candidate = encodeSafeUploadFileName(fileId, originalName, mime);
  if (!usedNamesLower.has(candidate.toLowerCase())) {
    usedNamesLower.add(candidate.toLowerCase());
    return candidate;
  }
  const ext = resolveSafeAsciiExtension(candidate, mime);
  const stem = rawStemWithoutExt(candidate).slice(0, 96);
  let suffix = 1;
  while (true) {
    const disambiguated = suffix === 1 && !stem.startsWith(`att_${fileId}`)
      ? `${stem}_${fileId}${ext}`
      : `${stem}_${fileId}_${suffix}${ext}`;
    if (!usedNamesLower.has(disambiguated.toLowerCase())) {
      usedNamesLower.add(disambiguated.toLowerCase());
      return disambiguated;
    }
    suffix += 1;
  }
}

/**
 * 为跨会话/设置多持有域共享的附件生成独立物理副本名 `<stem>_c<copyIndex><ext>`（第六章 §6.3.3），
 * 确保 Android 删除单个会话时不会物理误删其他会话或头像正在引用的附件。
 */
export function deriveDomainCopyUploadName(
  primaryUploadName: string,
  copyIndex: number,
  usedNamesLower: Set<string>,
): string {
  const ext = resolveSafeAsciiExtension(primaryUploadName);
  const stem = rawStemWithoutExt(primaryUploadName).slice(0, 96);
  let idx = Math.max(1, Math.trunc(copyIndex));
  while (true) {
    const candidate = `${stem}_c${idx}${ext}`;
    if (!usedNamesLower.has(candidate.toLowerCase())) {
      usedNamesLower.add(candidate.toLowerCase());
      return candidate;
    }
    idx += 1;
  }
}
