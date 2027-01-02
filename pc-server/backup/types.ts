// backup/types.ts — 四层备份子系统的核心共享类型、纯数据不可变 RestorePlan 与 4×2 选择性作用域纯函数

import { ALL_BACKUP_ITEMS, normalizeBackupItems } from "../app-config/backup-config";
import type {
  AssistantMemory,
  AssistantMemoryFile,
  BackupItem,
  GeneratedImage,
  GlobalMemoryFile,
  ImageCreationSession,
  PcWorkspaceRow,
  PendingMemoryFile,
  StoredFile,
} from "../foundation/types";
import type {
  ArchiveInspection,
  BackupArchiveFormat,
} from "../foundation/types/dto";
import type { Settings } from "../foundation/types/settings";
import type { AndroidSidecarData } from "./android-codec/sidecar-store";

export { ALL_BACKUP_ITEMS };
export type { ArchiveInspection, BackupArchiveFormat, BackupItem };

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
  settingsImported: boolean;
  filesImported: number;
  skillsImported: number;
  conversationsImported: number;
  warnings: string[];
  customJsWarning: string | null;
  finishedAt: string;
  /** 与 `/api/events` `backup_restored` 广播严格同源的毫秒时间戳，供前端确定性单次幂等去重。 */
  restoredAtTimestamp?: number;
}

// ── 桌面原生快照契约 (pc-backup.json version 3) ──────────────────────────────

export interface PcMemoryThreeFileSnapshot {
  global: GlobalMemoryFile;
  assistants: AssistantMemoryFile;
  pending: PendingMemoryFile;
}

export interface PcBackupManifestV3 {
  version: 3;
  app: "RikkaHub PC";
  exportedAt: string;
  includedItems: BackupItem[];
  state: {
    settings: Settings;
    appliedMigrations: string[];
    files: StoredFile[];
    generatedImages?: GeneratedImage[];
    imageSessions?: ImageCreationSession[];
  };
  pcMemory?: PcMemoryThreeFileSnapshot;
  androidSidecar?: AndroidSidecarData | null;
}

// ── 纯数据不可变 RestorePlan（彻底根除全局 state 暂存草稿纸污染）────────────

export type RestoreMemoryPlan =
  | {
      mode: "replace-three-files";
      snapshot: PcMemoryThreeFileSnapshot;
    }
  | {
      mode: "replace-flat";
      entries: AssistantMemory[];
    }
  | {
      mode: "merge-flat";
      entries: AssistantMemory[];
    };

export interface RestoreConversationsPlan {
  /**
   * - `"replace"`：`PC → PC` 全量替换（清空本机会话与 FTS5，按标志决定是否替换 `pc_workspace` 与引擎表）；
   * - `"merge"`：`APP → PC` 增量定点合并（未在 `stagedDbPath` 中出现的本机会话、节点、FTS5 与引擎表原地零触碰）。
   */
  mode: "replace" | "merge";
  /** 磁盘暂存 SQLite 数据库绝对路径（位于 `stagingDir` 内，提交后随 `staged.cleanup()` 自动销毁）。 */
  stagedDbPath: string;
  /** 本次从备份包导入/覆盖的会话总数（用于 `RestoreSummary.conversationsImported`）。 */
  conversationCount: number;
  /**
   * `true` = 用 `staged.pc_workspace` 全量替换 `main.pc_workspace`（`PC → PC` format 2/3）；
   * `false` = 保留本机现有 `pc_workspace` 不动（`PC → PC` format 1 老包或 `APP → PC` 合并）。
   */
  replaceWorkspaces: boolean;
  /**
   * 当 `replaceWorkspaces === true` 时提供工作区元数据，供 Stage 4.3 落库后补建 `managed` 工作区空目录；
   * `undefined` 时由提交器从活库读取。
   */
  workspacesForDirEnsure?: PcWorkspaceRow[];
  /**
   * 仅 `mode === "replace"` 时生效：
   * - `true` = 源备份含引擎表（format 3），清空旧表后整表拷入 `staged.pc_engine_session` & `staged.pc_engine_entry`；
   * - `false` = 源备份不含引擎表（format 1/2 老包 / 过渡期 `rikka_hub.db` / 内联 JSON），保留活库中仍能锚定在新会话消息上的既有引擎行。
   */
  replaceEngineTables: boolean;
}

export interface RestoreStudioPlan {
  generatedImages: GeneratedImage[];
  imageSessions: ImageCreationSession[];
  nextGeneratedImageId: number;
}

export type RestoreSkillsAction =
  | { kind: "keep" }
  | { kind: "replace-from-dir"; srcDir: string | null }
  | { kind: "merge-from-dir"; srcDir: string }
  | { kind: "legacy-json-only"; skills: unknown[]; clearExisting: boolean };

export type RestoreFlatDirAction =
  | { kind: "keep" }
  | { kind: "replace-flat"; srcDir: string | null }
  | { kind: "merge-flat"; srcDir: string };

export type RestoreWallpapersAction =
  | { kind: "keep" }
  | { kind: "replace"; srcDir: string | null };

export type RestoreMediaCreationAction =
  | { kind: "keep" }
  | { kind: "replace"; srcDir: string | null }
  | { kind: "merge"; srcDir: string };

export type RestoreEngineUploadsAction =
  | { kind: "keep" }
  | {
      kind: "replace";
      entries: Array<{ engine: string; spec: string; srcPath: string }>;
    };

export type RestoreGlobalAgentsAction =
  | { kind: "keep" }
  | { kind: "replace"; fileName: string | null; srcPath: string | null };

export interface RestoreFilesDomainPlan {
  nextFiles: StoredFile[];
  nextFileId: number;
  stagedFileCopies: Array<{ srcPath: string; destPath: string }>;
  extractedTextWrites: Array<
    | { kind: "inline"; fileId: number; text: string }
    | { kind: "copy"; fileId: number; srcPath: string }
  >;
  skillsAction: RestoreSkillsAction;
  fontsAction: RestoreFlatDirAction;
  wallpapersAction: RestoreWallpapersAction;
  mediaCreationAction: RestoreMediaCreationAction;
  engineUploadsAction: RestoreEngineUploadsAction;
  globalAgentsAction: RestoreGlobalAgentsAction;
  /**
   * 仅在 `format === "pc-zip" && scope.effectiveDb && scope.effectiveFiles && conversationsPlan !== null`
   * 全量替换成功时为 `true`，允许对比 `priorFiles` 与 `nextFiles` 精确回收旧物理文件（修复 D-13 & D-12）。
   */
  allowOrphanFileGc: boolean;
}

export interface RestorePlan {
  source: string;
  format: BackupArchiveFormat;
  scope: EffectiveRestoreScope;
  settingsImported: boolean;
  nextSettings: Settings;
  appliedMigrations: string[];
  /** `true` = Android 合并路径（仅守卫双默认助手防翻倍，不合并用户助手）。 */
  androidAssistantGuardOnly?: boolean;
  conversationsPlan: RestoreConversationsPlan | null;
  memoryPlan: RestoreMemoryPlan | null;
  studioPlan: RestoreStudioPlan | null;
  androidSidecarAction:
    | { kind: "keep" }
    | { kind: "write"; data: AndroidSidecarData | null };
  filesDomain: RestoreFilesDomainPlan;
  counters: RestoreDegradationCounters;
  stats: {
    filesImported: number;
    skillsImported: number;
    conversationsImported: number;
  };
  warnings: string[];
}
