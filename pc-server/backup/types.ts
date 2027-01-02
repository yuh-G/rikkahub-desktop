// backup/types.ts — 四层备份子系统的核心共享类型与 4×2 选择性作用域纯函数

import { ALL_BACKUP_ITEMS, normalizeBackupItems } from "../app-config/backup-config";
import type { BackupItem } from "../foundation/types";

export { ALL_BACKUP_ITEMS };
export type { BackupItem };

/**
 * 备份/恢复请求的作用域（基础 settings 恒包含，DATABASE 与 FILES 按需独立开关）。
 */
export interface BackupScope {
  includeDatabase: boolean;
  includeFiles: boolean;
  items: BackupItem[];
}

/**
 * 将可选的 `items` 转换为结构化 `BackupScope`。
 * - `items` 为 undefined / null → 默认全量 `["DATABASE", "FILES"]`
 * - `items` 为显式数组（含 `[]` 纯基础设置）→ 严格尊从用户勾选
 */
export function scopeFromItems(items?: readonly BackupItem[] | readonly string[] | null): BackupScope {
  const normalized = items == null ? [...ALL_BACKUP_ITEMS] : normalizeBackupItems(items);
  return {
    includeDatabase: normalized.includes("DATABASE"),
    includeFiles: normalized.includes("FILES"),
    items: normalized,
  };
}

export type BackupArchiveFormat = "pc-zip" | "android-zip";

/**
 * 毫秒级中央目录预检结果（无需解压媒体与数据库即可获知包结构）。
 */
export interface ArchiveInspection {
  format: BackupArchiveFormat;
  /** `format === "pc-zip"` 时为 `pc-backup.json` 的版本号（2 或 3）；`android-zip` 恒为 null。 */
  pcManifestVersion: number | null;
  /** 包内实际携带的可选数据域（来自 v3 `includedItems` 或按包内实存条目自动推导）。 */
  includedItems: BackupItem[];
  hasSettings: boolean;
  hasDatabase: boolean;
  hasFiles: boolean;
  entryCount: number;
  totalUncompressedBytes: number;
  totalCompressedBytes: number;
  exportedAt: string | null;
}

export interface EffectiveRestoreScope {
  requested: BackupScope;
  effectiveDb: boolean;
  effectiveFiles: boolean;
  appliedItems: BackupItem[];
}

/**
 * 第四章 §4.3 选择性恢复 4×2 精确作用域交集公式：
 *   effectiveDb = requested.includeDatabase && archive.hasDatabase
 *   effectiveFiles = requested.includeFiles && archive.hasFiles
 */
export function computeEffectiveRestoreScope(
  requestedItems: readonly BackupItem[] | readonly string[] | undefined | null,
  inspection: Pick<ArchiveInspection, "hasDatabase" | "hasFiles">,
): EffectiveRestoreScope {
  const requested = scopeFromItems(requestedItems);
  const effectiveDb = requested.includeDatabase && inspection.hasDatabase;
  const effectiveFiles = requested.includeFiles && inspection.hasFiles;
  const appliedItems: BackupItem[] = [];
  if (effectiveDb) appliedItems.push("DATABASE");
  if (effectiveFiles) appliedItems.push("FILES");
  return {
    requested,
    effectiveDb,
    effectiveFiles,
    appliedItems,
  };
}

export type BackupProgressCallback = (message: string, percent?: number) => void;

export interface RemoteBackupObject {
  /** WebDAV href 或 S3 完整 object key */
  href: string;
  /** 备份文件名（如 `backup_2027-01-02_17-30-00.zip`） */
  displayName: string;
  size: number;
  lastModified: string;
}

export interface ExportResult {
  size: number;
  entryCount: number;
  includedItems: BackupItem[];
  warnings: string[];
}

export interface RestoreDegradationCounters {
  filesDeduped: number;
  placeholdersCreated: number;
  placeholdersHealed: number;
  dbReadError: string | null;
  messageNodesUnreadable: number;
}

export interface RestoreSummary extends RestoreDegradationCounters {
  source: string;
  format: BackupArchiveFormat;
  appliedItems: BackupItem[];
  warnings: string[];
  customJsWarning: string | null;
  finishedAt: string;
}
