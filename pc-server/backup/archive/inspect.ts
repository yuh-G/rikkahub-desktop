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
import { isRecognizedAndroidSettingsObject } from "../../foundation/types/android-contract";
import { isRecord } from "../../foundation/utils";
import type { ArchiveInspection, BackupItem } from "../types";
import { isFilesDomainEntry } from "./path-safety";
import {
  locateEocdInTail,
  parseCentralDirectoryEntries,
  tryExtractEntryTextFromRawSlice,
  withZipReader,
  Zip64EocdOutOfTailError,
  type ZipArchiveEntry,
} from "./zip-reader";

export type InvalidBackupArchiveErrorCode =
  | "legacy_json_unsupported"
  | "not_a_zip"
  | "not_a_rikkahub_backup"
  | "invalid_backup_settings"
  | "invalid_backup_database";

export class InvalidBackupArchiveError extends Error {
  readonly code: InvalidBackupArchiveErrorCode;

  constructor(
    code: InvalidBackupArchiveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "InvalidBackupArchiveError";
    this.code = code;
  }
}

export const DEFAULT_TAIL_PROBE_BYTES = 128 * 1024;
export const DEFAULT_HEAD_PROBE_BYTES = 64 * 1024;
export const MAX_PROBE_MANIFEST_COMPRESSED_BYTES = 4 * 1024 * 1024;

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
 * 权威校验并解析桌面端 `pc-backup.json` 清单文本：
 * - JSON 语法损坏、根节点非对象、缺失有效 `settings` 对象时立即抛 `InvalidBackupArchiveError("invalid_backup_settings")`，
 *   绝不在预检期静默吞错或回退为 Android 备份。
 */
export function parseValidPcBackupManifestText(
  manifestRawText: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRawText);
  } catch {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "桌面端备份清单 (pc-backup.json) JSON 格式已损坏，无法恢复",
    );
  }
  if (!isRecord(parsed)) {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "桌面端备份清单 (pc-backup.json) 结构无效，根节点必须为 JSON 对象",
    );
  }
  const incoming = isRecord(parsed.state) ? parsed.state : parsed;
  if (!isRecord(incoming.settings)) {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "桌面端备份清单 (pc-backup.json) 缺少有效的 settings 设置数据",
    );
  }
  return parsed;
}

/**
 * 权威校验并解析 APP 端 `settings.json` 清单文本：
 * - JSON 语法损坏或非对象（如 `[]`）→ `invalid_backup_settings`；
 * - 未完成初始化（`init === true`，对齐 Android `BackupManager.kt:150`）→ `invalid_backup_settings`；
 * - 不含任何已知 RikkaHub Android 设置属性（如第三方软件同名 `settings.json`）→ `not_a_rikkahub_backup`。
 */
export function parseValidAndroidSettingsJsonText(
  settingsRawText: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(settingsRawText);
  } catch {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "APP 备份设置文件 (settings.json) JSON 格式已损坏，无法恢复",
    );
  }
  if (!isRecord(parsed)) {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "APP 备份设置文件 (settings.json) 结构无效，根节点必须为 JSON 对象",
    );
  }
  if (parsed.init === true) {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "该备份包含尚未完成初始化的 APP 设置，无法用于恢复",
    );
  }
  if (!isRecognizedAndroidSettingsObject(parsed)) {
    throw new InvalidBackupArchiveError(
      "not_a_rikkahub_backup",
      "该 ZIP 内的 settings.json 不属于 RikkaHub 备份归档，请检查所选文件",
    );
  }
  return parsed;
}

/**
 * 结合 `pc-backup.json` 内容严格校验并细化桌面端备份包预检信息（精确支持 v3 `includedItems` 与 v2 旧包）。
 */
function refineInspectionWithPcManifest(
  base: ArchiveInspection,
  manifestRawText: string,
): ArchiveInspection {
  const parsed = parseValidPcBackupManifestText(manifestRawText);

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
 * 预检本地磁盘上的 `.zip` 备份包（毫秒级：仅读中央目录与清单 JSON，不触碰媒体与 `.db`）。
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
      if (!manifestEntry || manifestEntry.uncompressedSize > 64 * 1024 * 1024) {
        throw new InvalidBackupArchiveError(
          "invalid_backup_settings",
          "桌面端备份清单 (pc-backup.json) 体积异常超限，无法恢复",
        );
      }
      const text = reader.readEntryText(manifestEntry);
      return refineInspectionWithPcManifest(base, text);
    }
    if (base.format === "android-zip" && reader.hasEntry("settings.json")) {
      const settingsEntry = reader.getEntry("settings.json");
      if (!settingsEntry || settingsEntry.uncompressedSize > 64 * 1024 * 1024) {
        throw new InvalidBackupArchiveError(
          "invalid_backup_settings",
          "APP 备份设置文件 (settings.json) 体积异常超限，无法恢复",
        );
      }
      const text = reader.readEntryText(settingsEntry);
      parseValidAndroidSettingsJsonText(text);
    }
    return base;
  });
}

export interface ArchiveProbeSlice {
  offset: number;
  bytes: Uint8Array;
}

export type TailProbeOutcome =
  | { complete: true; inspection: ArchiveInspection }
  | {
      complete: false;
      centralDirOffset: number;
      centralDirSize: number;
      entryCount: number;
      eocd64Slice?: { offset: number; length: number };
      manifestSlice?: { offset: number; length: number };
      preliminaryInspection?: ArchiveInspection;
    };

function findSliceCoveringRange(
  slices: readonly ArchiveProbeSlice[],
  offset: number,
  length: number,
): ArchiveProbeSlice | null {
  for (const s of slices) {
    if (offset >= s.offset && offset + length <= s.offset + s.bytes.byteLength) {
      return s;
    }
  }
  return null;
}

/**
 * 结合中央目录条目列表与可用切片，尽量从 `pc-backup.json` 细化 `includedItems / hasDatabase / hasFiles`。
 * - 对桌面端 `pc-zip`（如 0 附件全量备份或 `v1.5.0` `v2` 内联 `skills` 老包），若当前切片未覆盖 `pc-backup.json`
 *   且其压缩大小 <= 4 MiB，则返回 `manifestSlice` 坐标供调用方补切一次，保证预检与落盘恢复 100% 同源一致。
 */
export function classifyAndRefineFromSlices(
  entries: readonly ZipArchiveEntry[],
  slices: readonly ArchiveProbeSlice[],
  totalFileSize: number,
):
  | { complete: true; inspection: ArchiveInspection }
  | {
      complete: false;
      manifestSlice: { offset: number; length: number };
      preliminaryInspection: ArchiveInspection;
    } {
  const base = classifyArchiveEntries(entries);
  const targetManifestName = base.format === "pc-zip" ? "pc-backup.json" : "settings.json";
  const manifestEntry = entries.find((e) => e.name === targetManifestName);
  if (!manifestEntry) {
    return { complete: true, inspection: base };
  }
  if (manifestEntry.uncompressedSize > 64 * 1024 * 1024) {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      `备份清单 (${targetManifestName}) 体积异常超限，无法恢复`,
    );
  }
  if (manifestEntry.compressedSize > MAX_PROBE_MANIFEST_COMPRESSED_BYTES) {
    return { complete: true, inspection: base };
  }

  let requiredRange: { offset: number; length: number } | null = null;
  for (const slice of slices) {
    if (
      manifestEntry.localHeaderOffset >= slice.offset &&
      manifestEntry.localHeaderOffset < slice.offset + slice.bytes.byteLength
    ) {
      const attempt = tryExtractEntryTextFromRawSlice(manifestEntry, slice.bytes, slice.offset);
      if (attempt.status === "ok") {
        if (base.format === "pc-zip") {
          return {
            complete: true,
            inspection: refineInspectionWithPcManifest(base, attempt.text),
          };
        }
        parseValidAndroidSettingsJsonText(attempt.text);
        return { complete: true, inspection: base };
      }
      if (attempt.status === "invalid") {
        throw new InvalidBackupArchiveError(
          "invalid_backup_settings",
          `备份清单 (${targetManifestName}) 数据块已损坏，无法解压读取`,
        );
      }
      const clampedLen = Math.min(
        attempt.requiredLength,
        Math.max(0, totalFileSize - attempt.requiredOffset),
      );
      if (clampedLen > 0) {
        requiredRange = { offset: attempt.requiredOffset, length: clampedLen };
      }
    }
  }

  if (!requiredRange) {
    const guessLen = Math.min(
      30 + Buffer.byteLength(manifestEntry.name, "utf8") + 128 + manifestEntry.compressedSize,
      Math.max(0, totalFileSize - manifestEntry.localHeaderOffset),
    );
    if (guessLen <= 0) {
      return { complete: true, inspection: base };
    }
    requiredRange = { offset: manifestEntry.localHeaderOffset, length: guessLen };
  }

  return {
    complete: false,
    manifestSlice: requiredRange,
    preliminaryInspection: base,
  };
}

/**
 * 零内存尾块探测：仅凭文件首部字节（>= 4 字节，推荐 64 KiB 以单次覆盖 `pc-backup.json`）与末尾切片（如最后 128 KiB）探测归档结构。
 * - 若整个 Central Directory（及 `pc-zip` 的小型 `pc-backup.json`）均落在已知切片内，直接返回 `{ complete: true, inspection }`；
 * - 若需补读 Zip64 EOCD、超大 Central Directory 或 `pc-backup.json` 头部切片，返回 `{ complete: false, ... }` 精确区间坐标。
 */
export function probeCentralDirectoryTail(
  headBytes: Uint8Array,
  tailBytes: Uint8Array,
  totalFileSize: number,
  extraSlices: readonly ArchiveProbeSlice[] = [],
): TailProbeOutcome {
  if (!Number.isFinite(totalFileSize) || totalFileSize < tailBytes.byteLength || totalFileSize < 22) {
    assertValidZipMagicHeader(headBytes);
    throw new InvalidBackupArchiveError("not_a_zip", "文件体积过小或参数非法，不是有效的 ZIP 备份包");
  }
  assertValidZipMagicHeader(headBytes);
  const tailStartOffset = Math.max(0, totalFileSize - tailBytes.byteLength);
  const allSlices: ArchiveProbeSlice[] = [
    { offset: 0, bytes: headBytes },
    { offset: tailStartOffset, bytes: tailBytes },
    ...extraSlices,
  ];

  let located;
  try {
    located = locateEocdInTail(tailBytes, tailStartOffset, (off, len) => {
      const hit = findSliceCoveringRange(allSlices, off, len);
      if (hit) {
        const rel = off - hit.offset;
        return hit.bytes.subarray(rel, rel + len);
      }
      throw new Zip64EocdOutOfTailError(off, len);
    });
  } catch (err) {
    if (err instanceof Zip64EocdOutOfTailError) {
      return {
        complete: false,
        centralDirOffset: -1,
        centralDirSize: 0,
        entryCount: 0,
        eocd64Slice: { offset: err.offset, length: err.length },
      };
    }
    throw err;
  }

  if (
    located.centralDirOffset < 0 ||
    located.centralDirSize < 0 ||
    located.centralDirOffset + located.centralDirSize > totalFileSize
  ) {
    throw new InvalidBackupArchiveError("not_a_zip", "ZIP 中央目录偏移越界，归档可能已截断损坏");
  }

  const cdCover = findSliceCoveringRange(allSlices, located.centralDirOffset, located.centralDirSize);
  if (cdCover) {
    const relStart = located.centralDirOffset - cdCover.offset;
    const cdSlice = cdCover.bytes.subarray(relStart, relStart + located.centralDirSize);
    const entries = parseCentralDirectoryEntries(cdSlice, located.entryCount);
    const refined = classifyAndRefineFromSlices(entries, allSlices, totalFileSize);
    if (refined.complete) {
      return {
        complete: true,
        inspection: refined.inspection,
      };
    }
    return {
      complete: false,
      centralDirOffset: located.centralDirOffset,
      centralDirSize: located.centralDirSize,
      entryCount: located.entryCount,
      manifestSlice: refined.manifestSlice,
      preliminaryInspection: refined.preliminaryInspection,
    };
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
