// backup/archive/inspect.ts — 毫秒级备份归档预检器与零内存尾块 (Tail Slice) 中央目录探针
//
// 职责：
//   1. 不解压任何媒体或 SQLite 库，仅通过 ZIP 中央目录（及桌面端极小的 `pc-backup.json` 头部清单）
//      识别 `pc-zip`（v1.5.0~v9 v2 与 v10+ v3）与 `android-zip`、`includedItems`、`hasDatabase`、`hasFiles`；
//   2. 明确拦截 `v1.5.0` 之前已退役的裸 `.json` 备份文件并给出清晰指引（产品决策 5）；
//   3. 提供纯内存切片探针 `probeCentralDirectoryTail()`，供本地 `File.slice` 与 WebDAV/S3 HTTP `Range`
//      仅读取首 4 字节 + 尾 128 KiB 即可零内存探测多 GB 备份包内容（第八章 §8.4）。

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { normalizeBackupItems } from "../../app-config/backup-config";
import { isRecord } from "../../foundation/utils";
import type { ArchiveInspection, BackupItem } from "../types";
import { isFilesDomainEntry } from "./path-safety";
import {
  locateEocdInTail,
  parseCentralDirectoryEntries,
  withZipReader,
  type ZipArchiveEntry,
} from "./zip-reader";

export class InvalidBackupArchiveError extends Error {
  readonly code: "legacy_json_unsupported" | "not_a_zip" | "not_a_rikkahub_backup";

  constructor(
    code: "legacy_json_unsupported" | "not_a_zip" | "not_a_rikkahub_backup",
    message: string,
  ) {
    super(message);
    this.name = "InvalidBackupArchiveError";
    this.code = code;
  }
}

export const DEFAULT_TAIL_PROBE_BYTES = 128 * 1024;

function assertValidZipMagicHeader(headBytes: Uint8Array): void {
  if (headBytes.byteLength < 4) {
    throw new InvalidBackupArchiveError("not_a_zip", "文件体积过小，不是有效的 ZIP 备份包");
  }
  // 标准非空 ZIP: PK\x03\x04；空 ZIP: PK\x05\x06；分卷标记: PK\x07\x08
  const isZipMagic =
    headBytes[0] === 0x50 &&
    headBytes[1] === 0x4b &&
    ((headBytes[2] === 0x03 && headBytes[3] === 0x04) ||
      (headBytes[2] === 0x05 && headBytes[3] === 0x06));
  if (isZipMagic) return;

  // 检测已退役的 pre-v1.5.0 单文件 JSON（含可选 UTF-8 BOM 与前导空白）
  const preview = Buffer.from(headBytes.buffer, headBytes.byteOffset, Math.min(headBytes.byteLength, 32))
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (preview.startsWith("{") || preview.startsWith("[")) {
    throw new InvalidBackupArchiveError(
      "legacy_json_unsupported",
      "不再支持 v1.5.0 之前的单文件 JSON 旧备份，请导入 v1.5.0 及以上桌面端或 APP 端导出的 .zip 备份包",
    );
  }
  throw new InvalidBackupArchiveError("not_a_zip", "所选文件不是有效的 .zip 备份归档");
}

/**
 * 纯函数：根据已解析的中央目录条目列表推导备份包类型与可用数据域。
 */
export function classifyArchiveEntries(
  entries: readonly Pick<ZipArchiveEntry, "name" | "compressedSize" | "uncompressedSize">[],
): ArchiveInspection {
  const names = new Set<string>();
  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  let hasFilesEntries = false;

  for (const entry of entries) {
    names.add(entry.name);
    totalUncompressedBytes += entry.uncompressedSize;
    totalCompressedBytes += entry.compressedSize;
    if (!hasFilesEntries && isFilesDomainEntry(entry.name)) {
      hasFilesEntries = true;
    }
  }

  const hasPcManifest = names.has("pc-backup.json");
  const hasSettingsJson = names.has("settings.json");
  const hasPcDb = names.has("pc_conversations.db");
  const hasAndroidDb = names.has("rikka_hub.db");

  if (!hasPcManifest && !hasSettingsJson && !hasPcDb && !hasAndroidDb) {
    throw new InvalidBackupArchiveError(
      "not_a_rikkahub_backup",
      "该 ZIP 归档不包含 RikkaHub 备份元数据（缺少 settings.json / pc-backup.json / 数据库文件）",
    );
  }

  const format = hasPcManifest ? "pc-zip" : "android-zip";
  const hasSettings = hasSettingsJson || hasPcManifest;
  const hasDatabase = hasPcDb || hasAndroidDb;
  const hasFiles = hasFilesEntries;
  const includedItems: BackupItem[] = [];
  if (hasDatabase) includedItems.push("DATABASE");
  if (hasFiles) includedItems.push("FILES");

  return {
    format,
    pcManifestVersion: null,
    includedItems,
    hasSettings,
    hasDatabase,
    hasFiles,
    entryCount: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes,
    exportedAt: null,
  };
}

/**
 * 结合 `pc-backup.json` 内容细化桌面端备份包预检信息（精确支持 v3 `includedItems` 与 v2 旧包）。
 */
function refineInspectionWithPcManifest(
  base: ArchiveInspection,
  manifestRawText: string,
): ArchiveInspection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRawText);
  } catch {
    return base;
  }
  if (!isRecord(parsed)) return base;

  const versionNum = Number(parsed.version);
  const pcManifestVersion = Number.isFinite(versionNum) && versionNum >= 1 ? Math.trunc(versionNum) : 2;
  const exportedAt = typeof parsed.exportedAt === "string" && parsed.exportedAt.trim()
    ? parsed.exportedAt.trim()
    : null;

  if (Array.isArray(parsed.includedItems)) {
    const declared = normalizeBackupItems(parsed.includedItems);
    const hasDatabase = declared.includes("DATABASE") || base.hasDatabase;
    const hasFiles = declared.includes("FILES") || base.hasFiles;
    const includedItems: BackupItem[] = [];
    if (hasDatabase) includedItems.push("DATABASE");
    if (hasFiles) includedItems.push("FILES");
    return {
      ...base,
      pcManifestVersion,
      exportedAt,
      includedItems,
      hasDatabase,
      hasFiles,
    };
  }

  // v2 兼容：若极少数老包内含非空 state.memories / state.conversations（无独立 .db）也识别为含 DATABASE；
  // 若老包无 upload/ 或 skills/ 目录但 pc-backup.json 顶层携带非空内联 skills 数组，也识别为含 FILES
  const rawState = isRecord(parsed.state) ? parsed.state : null;
  const hasLegacyInlineDb =
    Boolean(rawState && Array.isArray(rawState.memories) && rawState.memories.length > 0) ||
    Boolean(rawState && Array.isArray(rawState.conversations) && rawState.conversations.length > 0) ||
    Boolean(rawState && Array.isArray(rawState.generatedImages) && rawState.generatedImages.length > 0);
  const hasLegacyInlineFiles = Array.isArray(parsed.skills) && parsed.skills.length > 0;
  const hasDatabase = base.hasDatabase || hasLegacyInlineDb;
  const hasFiles = base.hasFiles || hasLegacyInlineFiles;
  const includedItems: BackupItem[] = [];
  if (hasDatabase) includedItems.push("DATABASE");
  if (hasFiles) includedItems.push("FILES");

  return {
    ...base,
    pcManifestVersion,
    exportedAt,
    includedItems,
    hasDatabase,
    hasFiles,
  };
}

/**
 * 预检本地磁盘上的 `.zip` 备份包（毫秒级：仅读中央目录与 `pc-backup.json`，不触碰媒体与 `.db`）。
 */
export async function inspectBackupArchive(zipPath: string): Promise<ArchiveInspection> {
  const fd = openSync(zipPath, "r");
  let head: Buffer;
  try {
    const size = fstatSync(fd).size;
    const headLen = Math.min(size, 32);
    head = Buffer.alloc(headLen);
    if (headLen > 0) {
      readSync(fd, head, 0, headLen, 0);
    }
  } finally {
    closeSync(fd);
  }
  assertValidZipMagicHeader(head);

  return withZipReader(zipPath, (reader) => {
    const base = classifyArchiveEntries(reader.entries());
    if (base.format === "pc-zip" && reader.hasEntry("pc-backup.json")) {
      const manifestEntry = reader.getEntry("pc-backup.json");
      // 仅在 pc-backup.json <= 64 MiB 时解析头部细化元数据
      if (manifestEntry && manifestEntry.uncompressedSize <= 64 * 1024 * 1024) {
        const text = reader.readEntryText(manifestEntry);
        return refineInspectionWithPcManifest(base, text);
      }
    }
    return base;
  });
}

export type TailProbeOutcome =
  | { complete: true; inspection: ArchiveInspection }
  | {
      complete: false;
      centralDirOffset: number;
      centralDirSize: number;
      entryCount: number;
    };

/**
 * 零内存尾块探测：仅凭文件首部字节（>= 4 字节）与末尾切片（如最后 128 KiB）探测归档结构。
 * - 若整个 Central Directory 落在 `tailBytes` 窗口内，直接返回 `{ complete: true, inspection }`；
 * - 若包内含数万文件导致 Central Directory 超过 `tailBytes`，返回 `{ complete: false, centralDirOffset, centralDirSize }`
 *   供调用方（如 HTTP Range 探针）按精确区间补读一段 Central Directory，全程无需下载多 GB 包体。
 */
export function probeCentralDirectoryTail(
  headBytes: Uint8Array,
  tailBytes: Uint8Array,
  totalFileSize: number,
): TailProbeOutcome {
  assertValidZipMagicHeader(headBytes);
  const tailStartOffset = Math.max(0, totalFileSize - tailBytes.byteLength);
  const located = locateEocdInTail(tailBytes, tailStartOffset);

  if (
    located.centralDirOffset < 0 ||
    located.centralDirSize < 0 ||
    located.centralDirOffset + located.centralDirSize > totalFileSize
  ) {
    throw new InvalidBackupArchiveError("not_a_zip", "ZIP 中央目录偏移越界，归档可能已截断损坏");
  }

  if (located.centralDirOffset >= tailStartOffset) {
    const relStart = located.centralDirOffset - tailStartOffset;
    const relEnd = relStart + located.centralDirSize;
    if (relEnd <= tailBytes.byteLength) {
      const cdSlice = tailBytes.subarray(relStart, relEnd);
      const entries = parseCentralDirectoryEntries(cdSlice, located.entryCount);
      return {
        complete: true,
        inspection: classifyArchiveEntries(entries),
      };
    }
  }

  return {
    complete: false,
    centralDirOffset: located.centralDirOffset,
    centralDirSize: located.centralDirSize,
    entryCount: located.entryCount,
  };
}

/**
 * 便捷包装：当 `tailBytes` 完整覆盖中央目录时返回 `ArchiveInspection`，否则返回 `null`。
 */
export function inspectCentralDirectorySlice(
  headBytes: Uint8Array,
  tailBytes: Uint8Array,
  totalFileSize: number,
): ArchiveInspection | null {
  const result = probeCentralDirectoryTail(headBytes, tailBytes, totalFileSize);
  return result.complete ? result.inspection : null;
}
