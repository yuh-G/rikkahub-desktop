// backup/pc-snapshot/snapshot-import.ts — 桌面原生快照导入规划器 (兼容 v1.5.0~v10: JSON v2/v3 + SQLite format 1/2/3)
//
// 核心职责（第五章 §5.1~§5.3 & 第四章 §4.3）：
//   1. 两阶段零竞态设计：
//      - 阶段 A `stagePcSnapshotFromZip`：在进入恢复写闸门之前，按 `EffectiveRestoreScope` 选择性流式提取所需条目至临时目录
//        （`effectiveFiles === false` 时 0 磁盘 IO 直接跳过数 GB 媒体块；任何 CRC32 损坏或 JSON 非法直接失败，丝毫不扰在跑对话）；
//      - 阶段 B `buildPcSnapshotRestorePlan`：纯确定性规划函数，严禁触碰全局运行时 `state`，接收冻结快照 `liveContext`
//        产出不可变 `RestorePlan`，由 `restore-committer` 在单事务临界区内原子提交；
//   2. 完整实现 `4×2` 选择性恢复不变式（`[true,true]` / `[true,false]` / `[false,true]` / `[false,false]`）：
//      - `[true, false]` & `[false, false]`：绝对冻结本机 `FILES` 域（`state.files`、`skills/`、`fonts/`、`wallpapers/`、`uploads/`），
//        按 `sha256` 认领本机同内容文件，未命中者一律分配 `>= nextFileIdSafeFloor()` 的待补齐虚条目（`path: ""`）防劫持本机同号私有文件；
//        若新设置引用的壁纸本机不存在，自动保留本机原有效壁纸；
//      - `[false, true]`：绝对冻结本机 `DATABASE` 域，保留本机 `state.files` 并优先按 `sha256` 原地回填治愈此前留下的 `path: ""` 虚条目；
//      - `[true, true]`：全量替换 + 三文件无损记忆（含 `source` 与 `pending`）+ 目录级 `skills/` 原子恢复 + `AGENTS.md` 去遮蔽
//        + `pc-extracted/` + `pc-engine-uploads/` + 全栈 7 处 `fileId` 重映射与 `pc_engine_entry` 双门禁条件重封存。

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { Database } from "bun:sqlite";
import { GLOBAL_AGENTS_CANDIDATES } from "../../agents/global-agents";
import { readSelectionPatch } from "../../assistants/extension-selection";
import {
  DEFAULT_ASSISTANT_ID,
  parseExtensionSelection,
  safeParseJsonArray,
} from "../../conversations";
import { pruneDuplicatedChatImagesFromStudioLedger } from "../../conversations/image-projection";
import { isSafeUploadSpec, UNSAFE_FILE_NAME } from "../../engines/plugins";
import { resolveWallpapersDir, WALLPAPER_FILE_RE, WALLPAPERS_SUBDIR } from "../../files/wallpapers";
import { filesDir } from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import type {
  AssistantMemory,
  Conversation,
  GeneratedImage,
  ImageCreationSession,
  Message,
  MessageNode,
  PcConversationRow,
  PcMessageNodeRow,
  PcWorkspaceRow,
  State,
  StoredFile,
} from "../../foundation/types";
import type { Settings } from "../../foundation/types/settings";
import { guessMimeFromExt, isRecord, uniqueStrings } from "../../foundation/utils";
import { GLOBAL_MEMORY_ID } from "../../memory";
import { reportError } from "../../observability/app-errors";
import { CONVERSATIONS_SQLITE_MIGRATION, MEMORY_FILE_SPLIT_MIGRATION } from "../../persistence/json-store";
import {
  applySingleDefaultAssistantMigration,
  FILE_DEDUP_MIGRATION,
  normalizeState,
  PROVIDER_REORDER_MIGRATION,
  PROVIDER_REORDER_MIGRATION_V2,
} from "../../persistence/state-load";
import { splitSqliteMergedSurrogates } from "../android-codec/json-migrator";
import {
  decodeAndroidMessageToPc,
  tryFoldLegacyAndroidToolNode,
} from "../android-codec/message-codec";
import { normalizeAndroidSidecar } from "../android-codec/sidecar-store";
import {
  inspectBackupArchive,
  InvalidBackupArchiveError,
  parseValidPcBackupManifestText,
} from "../archive/inspect";
import { isFilesDomainEntry } from "../archive/path-safety";
import { withZipReader, type ZipArchiveEntry } from "../archive/zip-reader";
import { StagedConversationsDbWriter } from "../commit/staged-conversations-db";
import { hashFileSha256 } from "../file-refs";
import {
  computeEffectiveRestoreScope,
  type ArchiveInspection,
  type BackupItem,
  type BackupProgressCallback,
  type EffectiveRestoreScope,
  type PcMemoryThreeFileSnapshot,
  type RestoreConversationsPlan,
  type RestoreDegradationCounters,
  type RestoreEngineUploadsAction,
  type RestoreFilesDomainPlan,
  type RestoreGlobalAgentsAction,
  type RestoreMemoryPlan,
  type RestorePlan,
  type RestoreSkillsAction,
  type RestoreStudioPlan,
} from "../types";
import {
  buildLocalFilesContentIndex,
  collectAllPcFileRefs,
  collectGeneratedImagesFileRefs,
  collectPcFileRefsFromRawJsonColumn,
  nextFileIdSafeFloor,
  remapGeneratedImagesLedger,
  remapPcFileRefsInJson,
  resolveStoredFilePhysicalPath,
} from "./file-id-remap";

export const RESTORE_GUARANTEED_MIGRATIONS = [
  CONVERSATIONS_SQLITE_MIGRATION,
  MEMORY_FILE_SPLIT_MIGRATION,
  FILE_DEDUP_MIGRATION,
  PROVIDER_REORDER_MIGRATION,
  PROVIDER_REORDER_MIGRATION_V2,
] as const;

export interface StagedPcSnapshot {
  readonly source: string;
  readonly stagingDir: string;
  readonly inspection: ArchiveInspection;
  readonly scope: EffectiveRestoreScope;
  readonly rawManifest: Record<string, unknown>;
  /** Stage A（写闸门外）全表 B-tree 游标校验预采集的会话域文件引用集合（写闸门内零重复 Pass 1 扫描）。 */
  readonly preScannedDbFileRefs?: ReadonlySet<number>;
  /** Stage A（写闸门外）探测到会话库损坏并自动收敛为 `effectiveDb = false` 时的错误原因。 */
  readonly stagedDbReadError?: string | null;
  cleanup(): void;
}

export interface PcRestoreLiveContext {
  readonly liveState: Pick<
    State,
    | "settings"
    | "files"
    | "nextFileId"
    | "generatedImages"
    | "imageSessions"
    | "nextGeneratedImageId"
    | "appliedMigrations"
  >;
  readonly filesDirPath?: string;
  readonly wallpapersDirPath?: string;
  readonly onProgress?: BackupProgressCallback;
  /** 可选注入：当极早期 v1.5.0 PC 备份包仅携带 `rikka_hub.db`（无 `pc_conversations.db`）时的自定义 Room 读取器。 */
  readonly fallbackAndroidDbReader?: (
    dbPath: string,
    stagingDir: string,
    counters: RestoreDegradationCounters,
  ) => RestoreConversationsPlan | Promise<RestoreConversationsPlan>;
}

export function newRestoreDegradationCounters(): RestoreDegradationCounters {
  return {
    filesDeduped: 0,
    placeholdersCreated: 0,
    placeholdersHealed: 0,
    dbReadError: null,
    messageNodesUnreadable: 0,
  };
}

export function buildRestoreWarnings(counters: RestoreDegradationCounters): string[] {
  const warnings: string[] = [];
  if (counters.dbReadError) {
    warnings.push(`对话历史导入失败：${counters.dbReadError} —— 已降级为仅恢复设置`);
  }
  if (counters.messageNodesUnreadable > 0) {
    warnings.push(`${counters.messageNodesUnreadable} 条消息节点因备份内 JSON 损坏被跳过`);
  }
  if (counters.filesDeduped > 0) {
    warnings.push(`${counters.filesDeduped} 个附件与本机已有内容一致，已直接复用（未重复占用磁盘空间）`);
  }
  if (counters.placeholdersHealed > 0) {
    warnings.push(`已按内容指纹自动修复 ${counters.placeholdersHealed} 个此前待补齐的历史附件`);
  }
  if (counters.placeholdersCreated > 0) {
    warnings.push(
      `${counters.placeholdersCreated} 个附件本次未随包导入（可稍后补充导入「文件与附件」自动修复）`,
    );
  }
  return warnings;
}

function isPcDatabaseArchiveEntry(name: string): boolean {
  return (
    name === "pc_conversations.db" ||
    name === "rikka_hub.db" ||
    name === "rikka_hub-wal" ||
    name === "rikka_hub.db-wal"
  );
}

function validateInlineConversationsStructure(
  rawConversations: readonly unknown[],
  referencedOldIds?: Set<number>,
): void {
  for (const item of rawConversations) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) {
      throw new InvalidBackupArchiveError(
        "invalid_backup_database",
        "Invalid inline conversation in pc-backup.json: conversation.id must be a non-empty string",
      );
    }
    if (item.title !== undefined && item.title !== null && typeof item.title !== "string") {
      throw new InvalidBackupArchiveError(
        "invalid_backup_database",
        "Invalid inline conversation in pc-backup.json: conversation.title must be a string",
      );
    }
    if (
      item.assistantId !== undefined &&
      item.assistantId !== null &&
      typeof item.assistantId !== "string"
    ) {
      throw new InvalidBackupArchiveError(
        "invalid_backup_database",
        "Invalid inline conversation in pc-backup.json: conversation.assistantId must be a string",
      );
    }
    if (referencedOldIds) {
      collectAllPcFileRefs(item, referencedOldIds);
    }
  }
}

function shouldExtractPcNonDbEntry(
  entry: ZipArchiveEntry,
  scope: EffectiveRestoreScope,
  selectedGlobalAgentEntry: string | null,
  dbFallbackAllowedUploads: {
    readonly uploadNames: ReadonlySet<string>;
    readonly referencedIds: ReadonlySet<number>;
  } | null,
): boolean {
  const name = entry.name;
  if (name === "pc-backup.json" || name === "settings.json" || isPcDatabaseArchiveEntry(name)) {
    return false;
  }
  if ((GLOBAL_AGENTS_CANDIDATES as readonly string[]).includes(name)) {
    return selectedGlobalAgentEntry !== null && name === selectedGlobalAgentEntry;
  }

  if (isFilesDomainEntry(name)) {
    if (!scope.effectiveFiles) return false;
    // 坏库降级保护：当会话库在 Stage A 判定损坏而降级为仅恢复设置时，
    // 跳过解压归属于损坏会话的孤儿聊天附件与提取旁车，仅提取设置实际引用的附件。
    if (dbFallbackAllowedUploads) {
      if (name.startsWith("upload/")) {
        const subName = name.slice("upload/".length);
        return dbFallbackAllowedUploads.uploadNames.has(subName);
      }
      if (name.startsWith("pc-extracted/")) {
        const m = /^pc-extracted\/(\d+)\.extracted\.txt$/.exec(name);
        return Boolean(m && dbFallbackAllowedUploads.referencedIds.has(Number(m[1])));
      }
    }
    return true;
  }

  return false;
}

function buildSettingsOnlyAllowedUploads(
  incoming: Record<string, unknown>,
): {
  uploadNames: Set<string>;
  referencedIds: Set<number>;
} {
  const referencedIds = collectAllPcFileRefs(incoming.settings);
  const uploadNames = new Set<string>();
  const incomingFiles = Array.isArray(incoming.files) ? incoming.files : [];
  for (const meta of incomingFiles) {
    if (!isRecord(meta) || typeof meta.id !== "number" || !referencedIds.has(meta.id)) continue;
    if (isSafeSingleFileName(meta.backupName)) uploadNames.add(meta.backupName);
    if (isSafeSingleFileName(meta.fileName)) uploadNames.add(meta.fileName);
  }
  return { uploadNames, referencedIds };
}

/**
 * 阶段 A：预检并按有效恢复作用域流式提取 `pc-zip` 所需文件至独立临时目录。
 * - 全程在写闸门外执行，绝不触碰 `pc-data/` 与任何运行时内存状态；
 * - 若请求包含 `DATABASE`，先单抽 `.db` 并执行全表 B-tree 游标校验与文件引用预采集：
 *   1) 正常库：写闸门内直接复用 `preScannedDbFileRefs`，省去整遍 Pass 1 扫描；
 *   2) 损坏库：在进入写闸门前即干净降级为 `effectiveDb = false`（零在途流式对话误杀），且后续解压自动跳过孤儿聊天附件。
 */
export async function stagePcSnapshotFromZip(
  zipPath: string,
  options?: {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    stagingRootDir?: string;
    hasCustomFallbackDbReader?: boolean;
    onProgress?: BackupProgressCallback;
  },
): Promise<StagedPcSnapshot> {
  const inspection = await inspectBackupArchive(zipPath);
  if (inspection.format !== "pc-zip") {
    throw new Error(`Expected pc-zip backup archive, got ${inspection.format}`);
  }
  let scope = computeEffectiveRestoreScope(options?.requestedItems, inspection);
  const stagingDir =
    options?.stagingRootDir ??
    join(tempDir(), `rikkahub-pc-stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(stagingDir, { recursive: true });

  let rawManifest: Record<string, unknown> | null = null;
  let preScannedDbFileRefs: Set<number> | undefined;
  let stagedDbReadError: string | null = null;

  try {
    await withZipReader(zipPath, async (reader) => {
      if (!reader.hasEntry("pc-backup.json")) {
        throw new InvalidBackupArchiveError(
          "invalid_backup_settings",
          "桌面端备份归档缺少 pc-backup.json 清单文件",
        );
      }
      const parsed = parseValidPcBackupManifestText(reader.readEntryText("pc-backup.json"));
      const incoming = (isRecord(parsed.state) ? parsed.state : parsed) as Record<string, unknown>;
      rawManifest = parsed;

      let dbFallbackAllowedUploads: {
        uploadNames: Set<string>;
        referencedIds: Set<number>;
      } | null = null;

      if (scope.effectiveDb) {
        if (Array.isArray(incoming.conversations)) {
          const refs = new Set<number>();
          validateInlineConversationsStructure(incoming.conversations, refs);
          preScannedDbFileRefs = refs;
        } else {
          options?.onProgress?.("正在校验备份会话数据库完整性...", 12);
          await reader.extractMatchingToDirectory(stagingDir, {
            filter: (entry) => isPcDatabaseArchiveEntry(entry.name),
            sanitizeWindowsReserved: true,
          });

          const pcDumpPath = join(stagingDir, "pc_conversations.db");
          const rikkaDbPath = join(stagingDir, "rikka_hub.db");
          if (existsSync(pcDumpPath)) {
            try {
              const refs = new Set<number>();
              await scanPcConversationsDumpFileRefs(pcDumpPath, refs);
              preScannedDbFileRefs = refs;
            } catch (dumpErr) {
              stagedDbReadError = dumpErr instanceof Error ? dumpErr.message : String(dumpErr);
              reportError(
                "backup",
                "error",
                "备份内桌面端会话库读取失败，仅恢复了设置与其余可用数据",
                dumpErr,
                "pc_db_unreadable",
              );
            }
          } else if (existsSync(rikkaDbPath) && !options?.hasCustomFallbackDbReader) {
            try {
              const backupNameToOldId = new Map<string, number>();
              const rawFiles = Array.isArray(incoming.files) ? incoming.files : [];
              for (const meta of rawFiles) {
                if (!isRecord(meta) || typeof meta.id !== "number" || meta.id <= 0) continue;
                const bName = isSafeSingleFileName(meta.backupName)
                  ? meta.backupName
                  : isSafeSingleFileName(meta.fileName)
                    ? meta.fileName
                    : null;
                if (bName && !backupNameToOldId.has(bName)) {
                  backupNameToOldId.set(bName, meta.id);
                }
              }
              const refs = new Set<number>();
              await scanTransitionalRikkaHubDbRefs(stagingDir, rikkaDbPath, backupNameToOldId, refs);
              preScannedDbFileRefs = refs;
            } catch (dbErr) {
              stagedDbReadError = dbErr instanceof Error ? dbErr.message : String(dbErr);
              reportError(
                "backup",
                "error",
                "备份内会话数据库读取失败，仅恢复了设置与其余可用数据",
                dbErr,
                "android_db_unreadable",
              );
            }
          }

          if (stagedDbReadError !== null) {
            for (const f of ["pc_conversations.db", "rikka_hub.db", "rikka_hub-wal", "rikka_hub.db-wal"]) {
              try {
                rmSync(join(stagingDir, f), { force: true });
              } catch {
                /* ignore */
              }
            }
            scope = {
              requested: scope.requested,
              effectiveDb: false,
              effectiveFiles: scope.effectiveFiles,
              appliedItems: scope.effectiveFiles ? ["FILES"] : [],
            };
            dbFallbackAllowedUploads = buildSettingsOnlyAllowedUploads(incoming);
          }
        }
      }

      const selectedGlobalAgentEntry =
        GLOBAL_AGENTS_CANDIDATES.find((candidate) => reader.hasEntry(candidate)) ?? null;

      options?.onProgress?.("正在校验并提取备份归档...", 18);
      await reader.extractMatchingToDirectory(stagingDir, {
        filter: (entry) =>
          shouldExtractPcNonDbEntry(
            entry,
            scope,
            selectedGlobalAgentEntry,
            dbFallbackAllowedUploads,
          ),
        sanitizeWindowsReserved: true,
        onProgress: (extracted, total) => {
          if (total > 0) {
            const pct = 18 + Math.round((extracted / total) * 52);
            options?.onProgress?.(`正在解压数据 (${Math.round((extracted / total) * 100)}%)...`, pct);
          }
        },
      });
    });
  } catch (err) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }

  return {
    source: options?.source ?? "local-restore",
    stagingDir,
    inspection,
    scope,
    rawManifest: rawManifest!,
    ...(preScannedDbFileRefs !== undefined ? { preScannedDbFileRefs } : {}),
    ...(stagedDbReadError !== null ? { stagedDbReadError } : {}),
    cleanup() {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

// ── SQLite 会话转储两遍 O(1) 游标流式管道（全面兼容 v1.5.0~v10 format 1/2/3 + 过渡期 rikka_hub.db）──

function safeParseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function closeSqliteQuietly(db: Database | null): void {
  if (!db) return;
  try {
    db.close(true);
  } catch {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function hasTableInSqlite(db: Database, tableName: string): boolean {
  const stmt = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  try {
    return Boolean(stmt.get(tableName));
  } finally {
    stmt.finalize();
  }
}

/**
 * 全表 B-tree 游标校验与文件引用预扫描：
 * 以只读游标完整遍历 `pc_workspace`、`pc_conversation`、`pc_message_node`、`pc_engine_session`、`pc_engine_entry`
 * 触达 Pass 2 将读取的全部数据页与索引页，并在 O(1) 内存（单行几十 KB）下收集全部 `oldFileId` 引用。
 */
async function scanPcConversationsDumpFileRefs(
  dumpPath: string,
  referencedOldIds: Set<number>,
): Promise<void> {
  const db = new Database(dumpPath, { readonly: true });
  try {
    if (!hasTableInSqlite(db, "pc_conversation") || !hasTableInSqlite(db, "pc_message_node")) {
      throw new Error("Missing core pc_conversation or pc_message_node table in pc_conversations.db");
    }

    let step = 0;
    if (hasTableInSqlite(db, "pc_workspace")) {
      const wsStmt = db.prepare("SELECT * FROM pc_workspace");
      try {
        for (const _ws of wsStmt.iterate()) {
          step += 1;
          if (step % 800 === 0) await Bun.sleep(0);
        }
      } finally {
        wsStmt.finalize();
      }
    }

    const convStmt = db.prepare("SELECT * FROM pc_conversation ORDER BY create_at DESC, id DESC");
    try {
      for (const row of convStmt.iterate() as Iterable<{
        system_prompt?: string | null;
        suggestions?: string | null;
      }>) {
        if (row.system_prompt) collectPcFileRefsFromRawJsonColumn(row.system_prompt, referencedOldIds);
        if (row.suggestions) collectPcFileRefsFromRawJsonColumn(row.suggestions, referencedOldIds);
        step += 1;
        if (step % 800 === 0) await Bun.sleep(0);
      }
    } finally {
      convStmt.finalize();
    }

    const nodeStmt = db.prepare(
      "SELECT id, conversation_id, node_index, messages, select_index FROM pc_message_node",
    );
    try {
      for (const row of nodeStmt.iterate() as Iterable<{ messages: string }>) {
        collectPcFileRefsFromRawJsonColumn(row.messages, referencedOldIds);
        step += 1;
        if (step % 800 === 0) await Bun.sleep(0);
      }
    } finally {
      nodeStmt.finalize();
    }

    if (hasTableInSqlite(db, "pc_engine_session") && hasTableInSqlite(db, "pc_engine_entry")) {
      const sessStmt = db.prepare(
        "SELECT conversation_id, engine, format, header FROM pc_engine_session",
      );
      try {
        for (const row of sessStmt.iterate() as Iterable<{
          conversation_id: string;
          header: string;
        }>) {
          collectPcFileRefsFromRawJsonColumn(row.header, referencedOldIds);
          step += 1;
          if (step % 800 === 0) await Bun.sleep(0);
        }
      } finally {
        sessStmt.finalize();
      }

      // 遍历全部行以校验 B-tree 数据页完整性，但仅从已封存（digest IS NOT NULL）且所属会话存活的条目收集文件引用
      const entryStmt = db.prepare(
        "SELECT e.payload, e.digest, (c.id IS NOT NULL) AS has_conv FROM pc_engine_entry e LEFT JOIN pc_conversation c ON c.id = e.conversation_id",
      );
      try {
        for (const row of entryStmt.iterate() as Iterable<{
          payload: string;
          digest: string | null;
          has_conv: number;
        }>) {
          if (row.digest !== null && row.has_conv) {
            collectPcFileRefsFromRawJsonColumn(row.payload, referencedOldIds);
          }
          step += 1;
          if (step % 800 === 0) await Bun.sleep(0);
        }
      } finally {
        entryStmt.finalize();
      }
    }
  } finally {
    closeSqliteQuietly(db);
  }
}

/**
 * Pass 2：使用 `stmt.iterate()` 逐会话逐节点流式重映射 `pc_conversations.db` 并写入磁盘暂存库 `pc-staged-restore.db`。
 */
async function streamPcConversationsDumpToStagedDb(
  dumpPath: string,
  stagedDbPath: string,
  oldIdToNewId: ReadonlyMap<number, number>,
  counters: RestoreDegradationCounters,
  rawStudioImages: readonly GeneratedImage[] | null,
  onProgress?: BackupProgressCallback,
): Promise<{
  plan: RestoreConversationsPlan;
  dedupedStudioImages: GeneratedImage[] | null;
}> {
  const srcDb = new Database(dumpPath, { readonly: true });
  const writer = new StagedConversationsDbWriter(stagedDbPath);
  try {
    let workspaces: PcWorkspaceRow[] | undefined;
    if (hasTableInSqlite(srcDb, "pc_workspace")) {
      const wsStmt = srcDb.prepare("SELECT * FROM pc_workspace");
      try {
        workspaces = wsStmt.all() as PcWorkspaceRow[];
      } finally {
        wsStmt.finalize();
      }
      writer.writeWorkspaces(workspaces);
    }

    const convStmt = srcDb.prepare(
      "SELECT * FROM pc_conversation ORDER BY create_at DESC, id DESC",
    );
    const nodeStmt = srcDb.prepare(
      "SELECT id, node_index, messages, select_index FROM pc_message_node WHERE conversation_id = ? ORDER BY node_index ASC",
    );
    try {
      for (const row of convStmt.iterate() as Iterable<
        PcConversationRow & { pi_compactions?: string | null }
      >) {
        if (!row.id) continue;
        const rawPrompt = row.system_prompt || null;
        const systemPrompt =
          rawPrompt && oldIdToNewId.size > 0
            ? remapPcFileRefsInJson(rawPrompt, oldIdToNewId)
            : rawPrompt;
        const rawSuggestions = safeParseStringArrayJson(row.suggestions);
        const chatSuggestions =
          rawSuggestions.length > 0 && oldIdToNewId.size > 0
            ? remapPcFileRefsInJson(rawSuggestions, oldIdToNewId)
            : rawSuggestions;
        const engineCompactions =
          safeParseJsonArray(row.engine_compactions) ??
          safeParseJsonArray(row.pi_compactions ?? null);

        writer.writeConversationHeader({
          id: row.id,
          assistantId: row.assistant_id || DEFAULT_ASSISTANT_ID,
          title: row.title ?? "",
          systemPrompt,
          chatSuggestions,
          isPinned: row.is_pinned === 1,
          createAt: row.create_at,
          updateAt: row.update_at,
          modeInjectionIds: safeParseStringArrayJson(row.mode_injection_ids ?? "[]"),
          lorebookIds: safeParseStringArrayJson(row.lorebook_ids ?? "[]"),
          workspaceId: row.workspace_id ?? null,
          workspaceCwd: row.workspace_cwd ?? null,
          engineCompactions,
          extensionSelection: parseExtensionSelection(row.extension_selection),
        });

        let nodeIdx = 0;
        for (const nr of nodeStmt.iterate(row.id) as Iterable<PcMessageNodeRow>) {
          writer.writeRemappedRawNode(row.id, nodeIdx++, nr, oldIdToNewId, counters);
          await writer.yieldIfBatchFull();
        }
        await writer.yieldIfBatchFull();
      }
    } finally {
      nodeStmt.finalize();
      convStmt.finalize();
    }

    onProgress?.("正在校验并重封存工作区原生引擎快照...", 78);
    const engineRes = await writer.streamEngineTablesFromSourceDb(srcDb, oldIdToNewId);
    const dedupedStudioImages = rawStudioImages
      ? writer.filterDeduplicatedStudioImages(rawStudioImages)
      : null;
    const finalized = writer.finalizeAndClose();

    return {
      plan: {
        mode: "replace",
        stagedDbPath: finalized.stagedDbPath,
        conversationCount: finalized.conversationCount,
        replaceWorkspaces: workspaces !== undefined,
        ...(workspaces !== undefined ? { workspacesForDirEnsure: workspaces } : {}),
        replaceEngineTables: engineRes.hasEngineTables,
      },
      dedupedStudioImages,
    };
  } catch (err) {
    writer.close();
    throw err;
  } finally {
    closeSqliteQuietly(srcDb);
  }
}

const ANDROID_UPLOAD_NAME_IN_JSON_RE = /(?:^|[/\\])upload[/\\]([^/\\?#"'\s\\)]+)/g;

function collectTransitionalAndroidRawRefs(
  rawText: string | null | undefined,
  backupNameToOldId: ReadonlyMap<string, number>,
  into: Set<number>,
): void {
  if (!rawText) return;
  collectPcFileRefsFromRawJsonColumn(rawText, into);
  if (backupNameToOldId.size === 0 || !rawText.includes("upload")) return;
  for (const m of rawText.matchAll(ANDROID_UPLOAD_NAME_IN_JSON_RE)) {
    const rawName = m[1]!;
    let oid = backupNameToOldId.get(rawName);
    if (oid === undefined && rawName.includes("%")) {
      try {
        oid = backupNameToOldId.get(decodeURIComponent(rawName));
      } catch {
        /* ignore */
      }
    }
    if (oid !== undefined) into.add(oid);
  }
}

function normalizeTransitionalRikkaHubWal(stagingDir: string, dbPath: string): Database {
  for (const shm of ["rikka_hub-shm", "rikka_hub.db-shm"]) {
    const p = join(stagingDir, shm);
    if (existsSync(p)) {
      try {
        rmSync(p, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  const walLegacy = join(stagingDir, "rikka_hub-wal");
  const walTarget = join(stagingDir, "rikka_hub.db-wal");
  if (existsSync(walLegacy) && !existsSync(walTarget)) {
    try {
      renameSync(walLegacy, walTarget);
    } catch {
      /* ignore */
    }
  }
  const db = new Database(dbPath, { readwrite: true });
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    /* 单文件库无 WAL 时忽略 */
  }
  return db;
}

function parseTransitionalNodeArray(
  rawJson: string,
  counters: RestoreDegradationCounters,
): unknown[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed)) return parsed;
    counters.messageNodesUnreadable += 1;
    return [];
  } catch {
    const repaired = splitSqliteMergedSurrogates(rawJson);
    if (repaired !== rawJson) {
      try {
        const parsed = JSON.parse(repaired);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        /* fall through */
      }
    }
    counters.messageNodesUnreadable += 1;
    return [];
  }
}

/**
 * Pass 1（极早期 `v1.5.0` 仅含 `rikka_hub.db` 的过渡期 `pc-zip`）：归并 WAL、校验可读性并收集 `upload/<name> → oldId` 引用。
 */
async function scanTransitionalRikkaHubDbRefs(
  stagingDir: string,
  dbPath: string,
  backupNameToOldId: ReadonlyMap<string, number>,
  referencedOldIds: Set<number>,
): Promise<void> {
  const db = normalizeTransitionalRikkaHubWal(stagingDir, dbPath);
  try {
    if (!hasTableInSqlite(db, "ConversationEntity")) {
      throw new Error("Missing ConversationEntity table in transitional rikka_hub.db");
    }
    let step = 0;
    const convStmt = db.prepare("SELECT * FROM ConversationEntity");
    try {
      for (const row of convStmt.iterate() as Iterable<{
        custom_system_prompt?: unknown;
        nodes?: unknown;
      }>) {
        if (typeof row.custom_system_prompt === "string") {
          collectTransitionalAndroidRawRefs(row.custom_system_prompt, backupNameToOldId, referencedOldIds);
        }
        if (typeof row.nodes === "string" && row.nodes !== "[]") {
          collectTransitionalAndroidRawRefs(row.nodes, backupNameToOldId, referencedOldIds);
        }
        step += 1;
        if (step % 800 === 0) await Bun.sleep(0);
      }
    } finally {
      convStmt.finalize();
    }

    if (hasTableInSqlite(db, "message_node")) {
      const nodeStmt = db.prepare("SELECT * FROM message_node");
      try {
        for (const row of nodeStmt.iterate() as Iterable<{ messages?: unknown }>) {
          if (typeof row.messages === "string") {
            collectTransitionalAndroidRawRefs(row.messages, backupNameToOldId, referencedOldIds);
          }
          step += 1;
          if (step % 800 === 0) await Bun.sleep(0);
        }
      } finally {
        nodeStmt.finalize();
      }
    }
  } finally {
    closeSqliteQuietly(db);
  }
}

/**
 * Pass 2（过渡期 `pc-zip` 内 `rikka_hub.db`）：游标逐节点流式解码 + 单槽前瞻工具合并 + `upload/<name> → newFileId` 一步到位写入暂存库。
 */
async function streamTransitionalRikkaHubDbToStagedDb(
  dbPath: string,
  stagedDbPath: string,
  backupNameToOldId: ReadonlyMap<string, number>,
  oldIdToNewId: ReadonlyMap<number, number>,
  counters: RestoreDegradationCounters,
  rawStudioImages: readonly GeneratedImage[] | null,
): Promise<{
  plan: RestoreConversationsPlan;
  dedupedStudioImages: GeneratedImage[] | null;
}> {
  const uploadNameToNewId = new Map<string, number>();
  for (const [bName, oldId] of backupNameToOldId) {
    const newId = oldIdToNewId.get(oldId) ?? oldId;
    uploadNameToNewId.set(bName, newId);
  }

  const srcDb = new Database(dbPath, { readonly: true });
  const writer = new StagedConversationsDbWriter(stagedDbPath);
  try {
    const hasNodeTable = hasTableInSqlite(srcDb, "message_node");
    const convStmt = srcDb.prepare("SELECT * FROM ConversationEntity ORDER BY update_at DESC");
    const nodeStmt = hasNodeTable
      ? srcDb.prepare("SELECT * FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC")
      : null;

    try {
      for (const row of convStmt.iterate() as Iterable<Record<string, unknown>>) {
        const convId = String(row.id ?? "").trim();
        if (!convId) continue;

        let extensionSelection: Conversation["extensionSelection"] = null;
        if (typeof row.config === "string" && row.config.trim()) {
          try {
            const cfg = JSON.parse(row.config);
            if (isRecord(cfg)) {
              const { mcpServers, enabledSkills } = readSelectionPatch(cfg);
              extensionSelection = { mcpServers: mcpServers ?? [], enabledSkills: enabledSkills ?? [] };
            }
          } catch {
            extensionSelection = null;
          }
        }

        const rawPrompt = row.custom_system_prompt ? String(row.custom_system_prompt) : null;
        writer.writeConversationHeader({
          id: convId,
          assistantId: String(row.assistant_id ?? DEFAULT_ASSISTANT_ID) || DEFAULT_ASSISTANT_ID,
          systemPrompt:
            rawPrompt && oldIdToNewId.size > 0
              ? remapPcFileRefsInJson(rawPrompt, oldIdToNewId)
              : rawPrompt,
          title: String(row.title ?? ""),
          chatSuggestions: safeParseStringArrayJson(row.suggestions),
          isPinned: row.is_pinned === 1 || row.is_pinned === true,
          createAt: Number(row.create_at ?? Date.now()),
          updateAt: Number(row.update_at ?? Date.now()),
          modeInjectionIds: safeParseStringArrayJson(row.mode_injection_ids),
          lorebookIds: safeParseStringArrayJson(row.lorebook_ids),
          extensionSelection,
        });

        let pendingNode: MessageNode | null = null;
        let nodeIdx = 0;
        let sawTableNodes = false;

        const feedNode = async (candidate: MessageNode) => {
          if (candidate.messages.length === 0) return;
          const remappedCandidate =
            oldIdToNewId.size > 0
              ? (remapPcFileRefsInJson(candidate, oldIdToNewId) as MessageNode)
              : candidate;
          if (pendingNode === null) {
            pendingNode = remappedCandidate;
            return;
          }
          const folded = tryFoldLegacyAndroidToolNode(pendingNode, remappedCandidate);
          if (folded) {
            pendingNode = folded;
            return;
          }
          writer.writeDecodedNode(convId, nodeIdx++, pendingNode, true);
          await writer.yieldIfBatchFull();
          pendingNode = remappedCandidate;
        };

        if (nodeStmt) {
          for (const nr of nodeStmt.iterate(convId) as Iterable<Record<string, unknown>>) {
            const rawJson = typeof nr.messages === "string" ? nr.messages : "[]";
            const rawList = parseTransitionalNodeArray(rawJson, counters);
            const messages = rawList
              .map((m) => decodeAndroidMessageToPc(m, uploadNameToNewId))
              .filter((m): m is Message => m !== null);
            if (messages.length > 0) sawTableNodes = true;
            const rawSelect = typeof nr.select_index === "number" ? Math.trunc(nr.select_index) : 0;
            await feedNode({
              id: String(nr.id ?? Bun.randomUUIDv7()),
              messages,
              selectIndex: rawSelect >= 0 && rawSelect < messages.length ? rawSelect : 0,
            });
          }
        }

        if (
          !sawTableNodes &&
          typeof row.nodes === "string" &&
          row.nodes.trim() &&
          row.nodes.trim() !== "[]"
        ) {
          const inlineNodes = parseTransitionalNodeArray(row.nodes, counters);
          for (const nr of inlineNodes) {
            if (!isRecord(nr)) continue;
            const rawMsgs = Array.isArray(nr.messages) ? nr.messages : [];
            const messages = rawMsgs
              .map((m) => decodeAndroidMessageToPc(m, uploadNameToNewId))
              .filter((m): m is Message => m !== null);
            const rawSelect = typeof nr.selectIndex === "number" ? Math.trunc(nr.selectIndex) : 0;
            await feedNode({
              id: typeof nr.id === "string" && nr.id ? nr.id : Bun.randomUUIDv7(),
              messages,
              selectIndex: rawSelect >= 0 && rawSelect < messages.length ? rawSelect : 0,
            });
          }
        }

        if (pendingNode !== null) {
          writer.writeDecodedNode(convId, nodeIdx++, pendingNode, true);
          await writer.yieldIfBatchFull();
          pendingNode = null;
        }
      }
    } finally {
      nodeStmt?.finalize();
      convStmt.finalize();
    }

    const dedupedStudioImages = rawStudioImages
      ? writer.filterDeduplicatedStudioImages(rawStudioImages)
      : null;
    const finalized = writer.finalizeAndClose();
    return {
      plan: {
        mode: "replace",
        stagedDbPath: finalized.stagedDbPath,
        conversationCount: finalized.conversationCount,
        replaceWorkspaces: false,
        replaceEngineTables: false,
      },
      dedupedStudioImages,
    };
  } catch (err) {
    writer.close();
    throw err;
  } finally {
    closeSqliteQuietly(srcDb);
  }
}

async function streamInlineJsonConversationsToStagedDb(
  rawConversations: readonly unknown[],
  stagedDbPath: string,
  oldIdToNewId: ReadonlyMap<number, number>,
  rawStudioImages: readonly GeneratedImage[] | null,
): Promise<{
  plan: RestoreConversationsPlan;
  dedupedStudioImages: GeneratedImage[] | null;
}> {
  const writer = new StagedConversationsDbWriter(stagedDbPath);
  try {
    for (const item of rawConversations) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) {
        throw new Error("Invalid inline conversation in pc-backup.json: conversation.id must be a non-empty string");
      }
      if (item.title !== undefined && item.title !== null && typeof item.title !== "string") {
        throw new Error("Invalid inline conversation in pc-backup.json: conversation.title must be a string");
      }
      if (
        item.assistantId !== undefined &&
        item.assistantId !== null &&
        typeof item.assistantId !== "string"
      ) {
        throw new Error("Invalid inline conversation in pc-backup.json: conversation.assistantId must be a string");
      }
      const conv = item as unknown as Conversation;
      const rawPrompt = typeof conv.systemPrompt === "string" ? conv.systemPrompt : null;
      const rawSuggestions = Array.isArray(conv.chatSuggestions) ? conv.chatSuggestions : [];
      writer.writeConversationHeader({
        id: conv.id,
        assistantId: conv.assistantId || DEFAULT_ASSISTANT_ID,
        title: conv.title ?? "",
        systemPrompt:
          rawPrompt && oldIdToNewId.size > 0
            ? remapPcFileRefsInJson(rawPrompt, oldIdToNewId)
            : rawPrompt,
        chatSuggestions:
          rawSuggestions.length > 0 && oldIdToNewId.size > 0
            ? remapPcFileRefsInJson(rawSuggestions, oldIdToNewId)
            : rawSuggestions,
        isPinned: Boolean(conv.isPinned),
        createAt: Number(conv.createAt || Date.now()),
        updateAt: Number(conv.updateAt || Date.now()),
        modeInjectionIds: Array.isArray(conv.modeInjectionIds) ? conv.modeInjectionIds : [],
        lorebookIds: Array.isArray(conv.lorebookIds) ? conv.lorebookIds : [],
        workspaceId: conv.workspaceId ?? null,
        workspaceCwd: conv.workspaceCwd ?? null,
        engineCompactions: Array.isArray(conv.engineCompactions) ? conv.engineCompactions : null,
        extensionSelection: conv.extensionSelection ?? null,
      });

      const nodes = Array.isArray(conv.messages) ? conv.messages : [];
      let nodeIdx = 0;
      for (const node of nodes) {
        if (!isRecord(node) || typeof node.id !== "string" || !node.id) continue;
        writer.writeRemappedMessageNode(conv.id, nodeIdx++, node as unknown as MessageNode, oldIdToNewId);
        await writer.yieldIfBatchFull();
      }
      await writer.yieldIfBatchFull();
    }

    const dedupedStudioImages = rawStudioImages
      ? writer.filterDeduplicatedStudioImages(rawStudioImages)
      : null;
    const finalized = writer.finalizeAndClose();
    return {
      plan: {
        mode: "replace",
        stagedDbPath: finalized.stagedDbPath,
        conversationCount: finalized.conversationCount,
        replaceWorkspaces: false,
        replaceEngineTables: false,
      },
      dedupedStudioImages,
    };
  } catch (err) {
    writer.close();
    throw err;
  }
}

// ── 辅助资产扫描与壁纸保护 ──────────────────────────────────────────────────

function isWallpaperLocallyPresent(wallpaper: unknown, wallpapersDirPath: string): boolean {
  if (!isRecord(wallpaper)) return false;
  const sharpFile = typeof wallpaper.sharpFile === "string" ? wallpaper.sharpFile.trim() : "";
  if (!sharpFile || !WALLPAPER_FILE_RE.test(sharpFile)) return false;
  if (!existsSync(join(wallpapersDirPath, sharpFile))) return false;
  const blurFile = typeof wallpaper.blurFile === "string" ? wallpaper.blurFile.trim() : "";
  if (blurFile && (!WALLPAPER_FILE_RE.test(blurFile) || !existsSync(join(wallpapersDirPath, blurFile)))) {
    return false;
  }
  return true;
}

function scanStagedGlobalAgentsAction(stagingDir: string): RestoreGlobalAgentsAction {
  for (const name of GLOBAL_AGENTS_CANDIDATES) {
    const candidatePath = join(stagingDir, name);
    try {
      if (existsSync(candidatePath) && statSync(candidatePath).isFile()) {
        return { kind: "replace", fileName: name, srcPath: candidatePath };
      }
    } catch {
      /* ignore */
    }
  }
  return { kind: "replace", fileName: null, srcPath: null };
}

function scanStagedSkillsAction(
  stagingDir: string,
  legacyJsonSkills: unknown,
): { action: RestoreSkillsAction; count: number } {
  const stagedSkillsDir = join(stagingDir, "skills");
  if (existsSync(stagedSkillsDir)) {
    let count = 0;
    try {
      for (const entry of readdirSync(stagedSkillsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          count += 1;
        }
      }
    } catch {
      /* ignore */
    }
    return {
      action: { kind: "replace-from-dir", srcDir: stagedSkillsDir },
      count,
    };
  }
  if (Array.isArray(legacyJsonSkills) && legacyJsonSkills.length > 0) {
    return {
      action: { kind: "legacy-json-only", skills: legacyJsonSkills, clearExisting: true },
      count: legacyJsonSkills.length,
    };
  }
  return {
    action: { kind: "replace-from-dir", srcDir: null },
    count: 0,
  };
}

function scanStagedEngineUploadsAction(stagingDir: string): RestoreEngineUploadsAction {
  const root = join(stagingDir, "pc-engine-uploads");
  if (!existsSync(root)) return { kind: "replace", entries: [] };
  const entries: Array<{ engine: string; spec: string; srcPath: string }> = [];
  let engineDirs;
  try {
    engineDirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return { kind: "replace", entries: [] };
  }
  for (const engineEntry of engineDirs) {
    if (!engineEntry.isDirectory() || engineEntry.isSymbolicLink()) continue;
    const engine = engineEntry.name;
    if (!engine || engine.startsWith(".") || UNSAFE_FILE_NAME.test(engine)) continue;
    const engineDir = join(root, engine);
    for (const item of readdirSync(engineDir, { withFileTypes: true })) {
      if (item.isSymbolicLink()) continue;
      if (item.isFile()) {
        if (!isSafeUploadSpec(item.name)) continue;
        entries.push({ engine, spec: item.name, srcPath: join(engineDir, item.name) });
      } else if (item.isDirectory() && item.name === "scripts") {
        const scriptsDir = join(engineDir, "scripts");
        for (const script of readdirSync(scriptsDir, { withFileTypes: true })) {
          if (!script.isFile() || script.isSymbolicLink()) continue;
          const spec = `scripts/${script.name}`;
          if (!isSafeUploadSpec(spec)) continue;
          entries.push({ engine, spec, srcPath: join(scriptsDir, script.name) });
        }
      }
    }
  }
  return { kind: "replace", entries };
}

function parseThreeFileMemorySnapshot(raw: Record<string, unknown>): PcMemoryThreeFileSnapshot {
  const globalRaw = isRecord(raw.global) ? raw.global : {};
  const assistantsRaw = isRecord(raw.assistants) ? raw.assistants : {};
  const pendingRaw = isRecord(raw.pending) ? raw.pending : {};
  return {
    global: {
      version: 1,
      nextMemoryId: typeof globalRaw.nextMemoryId === "number" ? globalRaw.nextMemoryId : 1,
      memories: Array.isArray(globalRaw.memories)
        ? (globalRaw.memories as unknown as PcMemoryThreeFileSnapshot["global"]["memories"])
        : [],
    },
    assistants: {
      version: 1,
      assistants: Array.isArray(assistantsRaw.assistants)
        ? (assistantsRaw.assistants as unknown as PcMemoryThreeFileSnapshot["assistants"]["assistants"])
        : [],
    },
    pending: {
      version: 1,
      pending: Array.isArray(pendingRaw.pending)
        ? (pendingRaw.pending as unknown as PcMemoryThreeFileSnapshot["pending"]["pending"])
        : [],
    },
  };
}

function parseLegacyFlatMemories(rawMemories: unknown): AssistantMemory[] {
  if (!Array.isArray(rawMemories)) return [];
  const now = Date.now();
  const out: AssistantMemory[] = [];
  for (let i = 0; i < rawMemories.length; i += 1) {
    const item = rawMemories[i];
    if (!isRecord(item)) continue;
    const content = String(item.content ?? "").trim();
    if (!content) continue;
    const rawAid = String(item.assistantId ?? item.assistant_id ?? GLOBAL_MEMORY_ID);
    out.push({
      id: Number(item.id ?? i + 1) || i + 1,
      assistantId: rawAid === "global" ? GLOBAL_MEMORY_ID : rawAid,
      content,
      createdAt: Number(item.createdAt ?? item.created_at) || now,
      updatedAt: Number(item.updatedAt ?? item.updated_at) || now,
    });
  }
  return out;
}

function isSafeSingleFileName(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    !raw.includes("/") &&
    !raw.includes("\\") &&
    !raw.includes("..")
  );
}

/**
 * 阶段 B：基于已提取的 `StagedPcSnapshot` 与当前冻结的 `PcRestoreLiveContext` 构造纯数据不可变 `RestorePlan`。
 * - 全程零全局副作用，可直接单测或交由 `restore-committer` 原子执行；
 * - 坏库降级代数收敛不变式：无论 Stage A、Pass 1 还是 Pass 2 发生会话库读取失败，统一严格收敛到
 *   纯粹的 `effectiveDb = false` 状态机分支（本机会话、`state.files`、画室与记忆 100% 同步冻结一致，
 *   仅映射并落盘 `settings` 实际引用的附件），从结构上彻底根除文件账本与会话库脑裂。
 */
export async function buildPcSnapshotRestorePlan(
  staged: StagedPcSnapshot,
  liveContext: PcRestoreLiveContext,
): Promise<RestorePlan> {
  return buildPcSnapshotRestorePlanWithScope(
    staged,
    liveContext,
    staged.scope,
    staged.stagedDbReadError ?? null,
    false,
  );
}

async function buildPcSnapshotRestorePlanWithScope(
  staged: StagedPcSnapshot,
  liveContext: PcRestoreLiveContext,
  activeScope: EffectiveRestoreScope,
  initialDbReadError: string | null,
  ignoreStageAPreScan: boolean,
): Promise<RestorePlan> {
  const { stagingDir, rawManifest } = staged;
  const filesDirPath = liveContext.filesDirPath ?? filesDir;
  const wallpapersDirPath = liveContext.wallpapersDirPath ?? resolveWallpapersDir();
  const counters = newRestoreDegradationCounters();
  if (initialDbReadError) {
    counters.dbReadError = initialDbReadError;
  }

  const degradeToFrozenDbPlan = (dbErrMessage: string): Promise<RestorePlan> => {
    const degradedScope: EffectiveRestoreScope = {
      requested: activeScope.requested,
      effectiveDb: false,
      effectiveFiles: activeScope.effectiveFiles,
      appliedItems: activeScope.effectiveFiles ? ["FILES"] : [],
    };
    return buildPcSnapshotRestorePlanWithScope(
      staged,
      liveContext,
      degradedScope,
      dbErrMessage,
      true,
    );
  };

  const incoming = (isRecord(rawManifest.state) ? rawManifest.state : rawManifest) as Partial<State> &
    Record<string, unknown>;
  if (!isRecord(incoming.settings)) {
    throw new InvalidBackupArchiveError(
      "invalid_backup_settings",
      "桌面端备份清单 (pc-backup.json) 缺少有效的 settings 设置数据",
    );
  }

  // 1) 归一化设置与迁移标记（纯函数：不触碰全局 state，完整保留 Model 负向模态墓碑）
  const rawMigrations = Array.isArray(incoming.appliedMigrations)
    ? incoming.appliedMigrations.filter((x): x is string => typeof x === "string")
    : [];
  const seededMigrations = uniqueStrings([...rawMigrations, ...RESTORE_GUARANTEED_MIGRATIONS]);
  const normalizedTempState = normalizeState({
    settings: structuredClone(incoming.settings) as Settings,
    appliedMigrations: seededMigrations,
    generatedImages: activeScope.effectiveDb && Array.isArray(incoming.generatedImages)
      ? (structuredClone(incoming.generatedImages) as GeneratedImage[])
      : [],
    imageSessions: activeScope.effectiveDb && Array.isArray(incoming.imageSessions)
      ? (structuredClone(incoming.imageSessions) as ImageCreationSession[])
      : [],
  });
  // 移除瞬态上次恢复报告，由本次提交器按最新摘要决定是否写入
  delete normalizedTempState.settings.lastRestoreReport;
  applySingleDefaultAssistantMigration(normalizedTempState);

  const incomingFilesMeta: StoredFile[] = Array.isArray(incoming.files)
    ? (incoming.files.filter(isRecord) as unknown as StoredFile[])
    : [];
  const incomingMetaById = new Map<number, StoredFile>();
  const backupNameToOldId = new Map<string, number>();
  for (const meta of incomingFilesMeta) {
    if (typeof meta.id === "number" && Number.isInteger(meta.id) && meta.id > 0) {
      incomingMetaById.set(meta.id, meta);
      const bName = isSafeSingleFileName(meta.backupName)
        ? meta.backupName
        : isSafeSingleFileName(meta.fileName)
          ? meta.fileName
          : null;
      if (bName && !backupNameToOldId.has(bName)) {
        backupNameToOldId.set(bName, meta.id);
      }
    }
  }

  // 2) & 3) DATABASE 域引用汇总（优先直接复用 Stage A 写闸门外全表 B-tree 预扫描结果，零重复扫描）
  const referencedOldIds = collectAllPcFileRefs(normalizedTempState.settings);
  const canReuseStageAPreScan = !ignoreStageAPreScan && staged.preScannedDbFileRefs !== undefined;

  type PcConversationStreamSource =
    | { kind: "inline-json"; rawConversations: unknown[] }
    | { kind: "pc-dump"; dumpPath: string }
    | { kind: "transitional-rikka"; dbPath: string }
    | { kind: "custom-fallback"; plan: RestoreConversationsPlan };

  let convSource: PcConversationStreamSource | null = null;
  let memoryPlan: RestoreMemoryPlan | null = null;
  let rawGeneratedImages: GeneratedImage[] | null = null;
  let rawImageSessions: ImageCreationSession[] | null = null;
  let androidSidecarAction: RestorePlan["androidSidecarAction"] = { kind: "keep" };

  if (activeScope.effectiveDb) {
    if (Array.isArray(incoming.conversations)) {
      if (canReuseStageAPreScan) {
        validateInlineConversationsStructure(incoming.conversations);
        for (const id of staged.preScannedDbFileRefs!) referencedOldIds.add(id);
      } else {
        validateInlineConversationsStructure(incoming.conversations, referencedOldIds);
      }
      convSource = { kind: "inline-json", rawConversations: incoming.conversations };
    } else {
      const pcDumpPath = join(stagingDir, "pc_conversations.db");
      const rikkaDbPath = join(stagingDir, "rikka_hub.db");
      if (existsSync(pcDumpPath)) {
        if (canReuseStageAPreScan) {
          for (const id of staged.preScannedDbFileRefs!) referencedOldIds.add(id);
          convSource = { kind: "pc-dump", dumpPath: pcDumpPath };
        } else {
          liveContext.onProgress?.("正在扫描备份会话与文件引用...", 74);
          try {
            await scanPcConversationsDumpFileRefs(pcDumpPath, referencedOldIds);
            convSource = { kind: "pc-dump", dumpPath: pcDumpPath };
          } catch (dumpErr) {
            const errMsg = dumpErr instanceof Error ? dumpErr.message : String(dumpErr);
            reportError(
              "backup",
              "error",
              "备份内桌面端会话库读取失败，仅恢复了设置与其余可用数据",
              dumpErr,
              "pc_db_unreadable",
            );
            return degradeToFrozenDbPlan(errMsg);
          }
        }
      } else if (existsSync(rikkaDbPath)) {
        try {
          if (liveContext.fallbackAndroidDbReader) {
            const customPlan = await liveContext.fallbackAndroidDbReader(
              rikkaDbPath,
              stagingDir,
              counters,
            );
            convSource = { kind: "custom-fallback", plan: customPlan };
          } else if (canReuseStageAPreScan) {
            for (const id of staged.preScannedDbFileRefs!) referencedOldIds.add(id);
            convSource = { kind: "transitional-rikka", dbPath: rikkaDbPath };
          } else {
            liveContext.onProgress?.("正在扫描备份会话与文件引用...", 74);
            await scanTransitionalRikkaHubDbRefs(
              stagingDir,
              rikkaDbPath,
              backupNameToOldId,
              referencedOldIds,
            );
            convSource = { kind: "transitional-rikka", dbPath: rikkaDbPath };
          }
        } catch (dbErr) {
          const errMsg = dbErr instanceof Error ? dbErr.message : String(dbErr);
          reportError(
            "backup",
            "error",
            "备份内会话数据库读取失败，仅恢复了设置与其余可用数据",
            dbErr,
            "android_db_unreadable",
          );
          return degradeToFrozenDbPlan(errMsg);
        }
      }
    }

    if (isRecord(rawManifest.pcMemory)) {
      memoryPlan = {
        mode: "replace-three-files",
        snapshot: parseThreeFileMemorySnapshot(rawManifest.pcMemory),
      };
    } else {
      memoryPlan = {
        mode: "replace-flat",
        entries: parseLegacyFlatMemories(incoming.memories),
      };
    }

    rawGeneratedImages = normalizedTempState.generatedImages;
    rawImageSessions = normalizedTempState.imageSessions ?? [];

    if ("androidSidecar" in rawManifest) {
      androidSidecarAction = {
        kind: "write",
        data:
          rawManifest.androidSidecar === null
            ? null
            : normalizeAndroidSidecar(rawManifest.androidSidecar),
      };
    }
  }

  if (rawGeneratedImages) {
    collectGeneratedImagesFileRefs(rawGeneratedImages, referencedOldIds);
  }

  // 4) FILES 域 4×2 精确对账、sha256 去重、虚条目原地治愈与新 ID 单调分配
  let nextFileId = nextFileIdSafeFloor(filesDirPath, liveContext.liveState);
  const localIndex = buildLocalFilesContentIndex(liveContext.liveState.files, filesDirPath);
  const oldIdToNewId = new Map<number, number>();
  const stagedFileCopies: RestoreFilesDomainPlan["stagedFileCopies"] = [];
  const extractedTextWrites: RestoreFilesDomainPlan["extractedTextWrites"] = [];
  let nextFiles: StoredFile[];
  let filesImported = 0;

  const enqueueExtractedSidecarIfPresent = (oldId: number | undefined, targetFileId: number, meta?: StoredFile) => {
    if (oldId !== undefined) {
      const stagedExtracted = join(stagingDir, "pc-extracted", `${oldId}.extracted.txt`);
      if (existsSync(stagedExtracted)) {
        try {
          if (statSync(stagedExtracted).isFile()) {
            extractedTextWrites.push({ kind: "copy", fileId: targetFileId, srcPath: stagedExtracted });
            return;
          }
        } catch {
          /* fall through */
        }
      }
    }
    if (typeof meta?.extractedText === "string" && meta.extractedText.length > 0) {
      extractedTextWrites.push({ kind: "inline", fileId: targetFileId, text: meta.extractedText });
    }
  };

  const allocatePlaceholder = (oldId: number, meta?: StoredFile): number => {
    const placeholderId = nextFileId++;
    const normalizedSha = typeof meta?.sha256 === "string" && meta.sha256.trim()
      ? meta.sha256.trim().toLowerCase()
      : undefined;
    nextFiles.push({
      id: placeholderId,
      path: "",
      fileName: meta?.fileName || `attachment-${oldId}`,
      mime: meta?.mime || "application/octet-stream",
      size: typeof meta?.size === "number" && Number.isFinite(meta.size) ? meta.size : 0,
      ...(normalizedSha ? { sha256: normalizedSha } : {}),
    });
    oldIdToNewId.set(oldId, placeholderId);
    counters.placeholdersCreated += 1;
    return placeholderId;
  };

  if (!activeScope.effectiveFiles) {
    // ── 分支 A：[true, false] 与 [false, false]（本机 FILES 域 100% 冻结！）──
    nextFiles = liveContext.liveState.files.map((f) => ({ ...f }));

    // 壁纸保护：若新恢复设置引用的壁纸文件在本机不存在，保留本机原有效壁纸（修复 D-12）
    const incomingWp = normalizedTempState.settings.displaySetting?.wallpaper;
    if (incomingWp !== undefined && incomingWp !== null && !isWallpaperLocallyPresent(incomingWp, wallpapersDirPath)) {
      const currentWp = liveContext.liveState.settings.displaySetting?.wallpaper;
      if (isWallpaperLocallyPresent(currentWp, wallpapersDirPath)) {
        normalizedTempState.settings.displaySetting = {
          ...normalizedTempState.settings.displaySetting,
          wallpaper: structuredClone(currentWp),
        };
      } else {
        const nextDisplay = { ...normalizedTempState.settings.displaySetting };
        delete nextDisplay.wallpaper;
        normalizedTempState.settings.displaySetting = nextDisplay;
      }
    }

    const allocatedPlaceholderBySha = new Map<string, number>();
    for (const oldId of referencedOldIds) {
      const meta = incomingMetaById.get(oldId);
      const sha = typeof meta?.sha256 === "string" && meta.sha256.trim()
        ? meta.sha256.trim().toLowerCase()
        : undefined;
      if (sha) {
        const existingPhysical = localIndex.findPhysicalBySha256(sha);
        if (existingPhysical) {
          oldIdToNewId.set(oldId, existingPhysical.id);
          counters.filesDeduped += 1;
          continue;
        }
        const existingPlaceholder = localIndex.findPlaceholderBySha256(sha);
        if (existingPlaceholder) {
          oldIdToNewId.set(oldId, existingPlaceholder.id);
          continue;
        }
        const batchPlaceholder = allocatedPlaceholderBySha.get(sha);
        if (batchPlaceholder !== undefined) {
          oldIdToNewId.set(oldId, batchPlaceholder);
          continue;
        }
        const pid = allocatePlaceholder(oldId, meta);
        allocatedPlaceholderBySha.set(sha, pid);
        continue;
      }
      allocatePlaceholder(oldId, meta);
    }
  } else if (!activeScope.effectiveDb) {
    // ── 分支 B：[false, true]（设置 + 文件资产：保留本机账本，优先原地治愈虚条目 + 追加新文件）──
    // 若由坏库降级触发（isDbFailureFallback === true），严格仅登记与拷贝被新 `settings` 实际引用的附件，
    // 绝不把归属于损坏会话库的整包聊天附件复制进 `pc-data/files/` 变成孤儿！
    const isDbFailureFallback = counters.dbReadError !== null;
    nextFiles = liveContext.liveState.files.map((f) => ({ ...f }));
    const nextFileIndexById = new Map<number, number>(nextFiles.map((f, idx) => [f.id, idx] as const));
    const healedPlaceholderIds = new Set<number>();
    const healedIdBySha256 = new Map<string, number>();
    const uploadDir = join(stagingDir, "upload");
    const claimedUploadEntries = new Set<string>();
    const newIdByStagedName = new Map<string, number>();

    const processUploadItem = (stagedName: string, meta?: StoredFile): number | null => {
      const srcPath = join(uploadDir, stagedName);
      let st;
      try {
        st = statSync(srcPath);
      } catch {
        return null;
      }
      if (!st.isFile()) return null;
      claimedUploadEntries.add(stagedName);

      const priorBatchId = newIdByStagedName.get(stagedName);
      if (priorBatchId !== undefined) return priorBatchId;

      const diskSize = st.size;
      const sha256 =
        (typeof meta?.sha256 === "string" && meta.sha256.trim() ? meta.sha256.trim().toLowerCase() : null) ??
        hashFileSha256(srcPath)?.toLowerCase() ??
        undefined;
      const ext = extname(stagedName) || extname(meta?.fileName ?? "") || "";

      // 优先级 1：原地治愈本机同 sha256 的待补齐虚条目（历史裂图即刻复活！）
      if (sha256) {
        const alreadyHealedId = healedIdBySha256.get(sha256);
        if (alreadyHealedId !== undefined) {
          enqueueExtractedSidecarIfPresent(meta?.id, alreadyHealedId, meta);
          newIdByStagedName.set(stagedName, alreadyHealedId);
          counters.filesDeduped += 1;
          return alreadyHealedId;
        }
        const placeholder = localIndex.findPlaceholderBySha256(sha256, healedPlaceholderIds);
        if (placeholder) {
          healedPlaceholderIds.add(placeholder.id);
          healedIdBySha256.set(sha256, placeholder.id);
          const destPath = join(filesDirPath, `${placeholder.id}${ext}`);
          stagedFileCopies.push({ srcPath, destPath });
          const slotIdx = nextFileIndexById.get(placeholder.id);
          if (slotIdx !== undefined) {
            nextFiles[slotIdx] = {
              ...nextFiles[slotIdx]!,
              path: destPath,
              fileName: meta?.fileName || placeholder.fileName || stagedName,
              mime: meta?.mime || placeholder.mime || guessMimeFromExt(ext),
              size: diskSize,
              sha256,
            };
          }
          enqueueExtractedSidecarIfPresent(meta?.id, placeholder.id, meta);
          newIdByStagedName.set(stagedName, placeholder.id);
          counters.placeholdersHealed += 1;
          filesImported += 1;
          return placeholder.id;
        }

        // 优先级 2：复用本机已存在的同内容实体文件
        const existingPhysical = localIndex.findPhysicalBySizeAndSha256(diskSize, sha256);
        if (existingPhysical) {
          enqueueExtractedSidecarIfPresent(meta?.id, existingPhysical.id, meta);
          newIdByStagedName.set(stagedName, existingPhysical.id);
          counters.filesDeduped += 1;
          return existingPhysical.id;
        }
      }

      // 优先级 3：单调分配新 ID 并追加
      const allocatedId = nextFileId++;
      const destPath = join(filesDirPath, `${allocatedId}${ext}`);
      stagedFileCopies.push({ srcPath, destPath });
      const created: StoredFile = {
        id: allocatedId,
        path: destPath,
        fileName: meta?.fileName || stagedName,
        mime: meta?.mime || guessMimeFromExt(ext),
        size: diskSize,
        ...(sha256 ? { sha256 } : {}),
      };
      nextFileIndexById.set(allocatedId, nextFiles.length);
      nextFiles.push(created);
      enqueueExtractedSidecarIfPresent(meta?.id, allocatedId, meta);
      newIdByStagedName.set(stagedName, allocatedId);
      filesImported += 1;
      return allocatedId;
    };

    if (existsSync(uploadDir)) {
      for (const meta of incomingFilesMeta) {
        if (isDbFailureFallback && (typeof meta.id !== "number" || !referencedOldIds.has(meta.id))) {
          continue;
        }
        const rawName = isSafeSingleFileName(meta.backupName)
          ? meta.backupName
          : isSafeSingleFileName(meta.fileName)
            ? meta.fileName
            : null;
        if (!rawName) continue;
        const resolvedId = processUploadItem(rawName, meta);
        if (resolvedId !== null && typeof meta.id === "number") {
          oldIdToNewId.set(meta.id, resolvedId);
        }
      }
      // 仅对正常用户主动选择 `[false, true]` 的 v1.5.0~v9 v2 老包兜底扫描未在 state.files 登记的裸 upload/ 条目；
      // 坏库降级模式（isDbFailureFallback）与 v3 双轨包均绝不扫描未引用裸文件防孤儿膨胀。
      if (!isDbFailureFallback && !(Number(rawManifest.version) >= 3)) {
        for (const entry of readdirSync(uploadDir)) {
          if (claimedUploadEntries.has(entry) || !isSafeSingleFileName(entry)) continue;
          processUploadItem(entry, undefined);
        }
      }
    }

    // 兜底：设置头像引用的任何仍未映射 oldId 一律建无冲突虚条目，绝不串号
    for (const oldId of referencedOldIds) {
      if (oldIdToNewId.has(oldId)) continue;
      const meta = incomingMetaById.get(oldId);
      if (meta?.sha256) {
        const existingPhysical = localIndex.findPhysicalBySha256(meta.sha256);
        if (existingPhysical) {
          oldIdToNewId.set(oldId, existingPhysical.id);
          counters.filesDeduped += 1;
          continue;
        }
      }
      allocatePlaceholder(oldId, meta);
    }
  } else {
    // ── 分支 C：[true, true]（全量 PC → PC 替换：重建干净账本 + 同内容本机实体零拷贝复用）──
    nextFiles = [];
    const usedLedgerIds = new Set<number>();
    const uploadDir = join(stagingDir, "upload");
    const claimedUploadEntries = new Set<string>();
    const newIdByStagedName = new Map<string, number>();

    const registerFullReplaceUpload = (stagedName: string, meta?: StoredFile): number | null => {
      const srcPath = join(uploadDir, stagedName);
      let st;
      try {
        st = statSync(srcPath);
      } catch {
        return null;
      }
      if (!st.isFile()) return null;
      claimedUploadEntries.add(stagedName);

      // 仅对 v2 历史内容去重包（多条元数据故意指向同一个 backupName）共享同一新 ID；
      // v3 每个独立 fileId 拥有独立 backupName，各自保持独立生命周期
      const priorBatchId = newIdByStagedName.get(stagedName);
      if (priorBatchId !== undefined) return priorBatchId;

      const diskSize = st.size;
      const sha256 =
        (typeof meta?.sha256 === "string" && meta.sha256.trim() ? meta.sha256.trim().toLowerCase() : null) ??
        hashFileSha256(srcPath)?.toLowerCase() ??
        undefined;
      const ext = extname(stagedName) || extname(meta?.fileName ?? "") || "";

      // 若目标机磁盘已有完全相同字节的实体文件且该本机 ID 尚未被另一独立条目认领，直接零拷贝复用
      if (sha256) {
        const existingLocal = localIndex.findPhysicalBySizeAndSha256(diskSize, sha256);
        if (existingLocal && !usedLedgerIds.has(existingLocal.id)) {
          const existingPath = resolveStoredFilePhysicalPath(existingLocal, filesDirPath);
          if (existingPath) {
            usedLedgerIds.add(existingLocal.id);
            nextFiles.push({
              id: existingLocal.id,
              path: existingPath,
              fileName: meta?.fileName || existingLocal.fileName || stagedName,
              mime: meta?.mime || existingLocal.mime || guessMimeFromExt(ext),
              size: diskSize,
              sha256,
            });
            enqueueExtractedSidecarIfPresent(meta?.id, existingLocal.id, meta);
            newIdByStagedName.set(stagedName, existingLocal.id);
            counters.filesDeduped += 1;
            return existingLocal.id;
          }
        }
      }

      const allocatedId = nextFileId++;
      usedLedgerIds.add(allocatedId);
      const destPath = join(filesDirPath, `${allocatedId}${ext}`);
      stagedFileCopies.push({ srcPath, destPath });
      nextFiles.push({
        id: allocatedId,
        path: destPath,
        fileName: meta?.fileName || stagedName,
        mime: meta?.mime || guessMimeFromExt(ext),
        size: diskSize,
        ...(sha256 ? { sha256 } : {}),
      });
      enqueueExtractedSidecarIfPresent(meta?.id, allocatedId, meta);
      newIdByStagedName.set(stagedName, allocatedId);
      filesImported += 1;
      return allocatedId;
    };

    if (existsSync(uploadDir)) {
      for (const meta of incomingFilesMeta) {
        const rawName = isSafeSingleFileName(meta.backupName)
          ? meta.backupName
          : isSafeSingleFileName(meta.fileName)
            ? meta.fileName
            : null;
        if (!rawName) continue;
        const resolvedId = registerFullReplaceUpload(rawName, meta);
        if (resolvedId !== null && typeof meta.id === "number") {
          oldIdToNewId.set(meta.id, resolvedId);
        }
      }
      if (!(Number(rawManifest.version) >= 3)) {
        for (const entry of readdirSync(uploadDir)) {
          if (claimedUploadEntries.has(entry) || !isSafeSingleFileName(entry)) continue;
          registerFullReplaceUpload(entry, undefined);
        }
      }
    }

    // 源包里本就是待补齐虚条目或源文件缺失的引用项：按 sha256 尝试本机认领，否则建安全虚条目防串号
    for (const oldId of referencedOldIds) {
      if (oldIdToNewId.has(oldId)) continue;
      const meta = incomingMetaById.get(oldId);
      if (meta?.sha256) {
        const existingLocal = localIndex.findPhysicalBySha256(meta.sha256);
        if (existingLocal && !usedLedgerIds.has(existingLocal.id)) {
          const existingPath = resolveStoredFilePhysicalPath(existingLocal, filesDirPath);
          if (existingPath) {
            usedLedgerIds.add(existingLocal.id);
            nextFiles.push({
              id: existingLocal.id,
              path: existingPath,
              fileName: meta.fileName || existingLocal.fileName,
              mime: meta.mime || existingLocal.mime,
              size: existingLocal.size,
              sha256: meta.sha256.toLowerCase(),
            });
            oldIdToNewId.set(oldId, existingLocal.id);
            counters.filesDeduped += 1;
            continue;
          }
        }
      }
      allocatePlaceholder(oldId, meta);
    }
  }

  // 5) Pass 2：执行全栈 7 处引用流式重映射 + pc_engine_entry 双门禁条件重封存（写入磁盘暂存库 pc-staged-restore.db）
  const nextSettings = remapPcFileRefsInJson(normalizedTempState.settings, oldIdToNewId);
  let remappedStudioImages =
    activeScope.effectiveDb && rawGeneratedImages
      ? remapGeneratedImagesLedger(rawGeneratedImages, oldIdToNewId)
      : null;

  let finalConversationsPlan: RestoreConversationsPlan | null = null;
  let conversationsImported = 0;
  if (convSource) {
    liveContext.onProgress?.("正在流式重映射会话暂存数据库...", 76);
    const stagedRestoreDbPath = join(stagingDir, "pc-staged-restore.db");
    try {
      if (convSource.kind === "pc-dump") {
        const streamed = await streamPcConversationsDumpToStagedDb(
          convSource.dumpPath,
          stagedRestoreDbPath,
          oldIdToNewId,
          counters,
          remappedStudioImages,
          liveContext.onProgress,
        );
        finalConversationsPlan = streamed.plan;
        remappedStudioImages = streamed.dedupedStudioImages;
        conversationsImported = streamed.plan.conversationCount;
      } else if (convSource.kind === "transitional-rikka") {
        const streamed = await streamTransitionalRikkaHubDbToStagedDb(
          convSource.dbPath,
          stagedRestoreDbPath,
          backupNameToOldId,
          oldIdToNewId,
          counters,
          remappedStudioImages,
        );
        finalConversationsPlan = streamed.plan;
        remappedStudioImages = streamed.dedupedStudioImages;
        conversationsImported = streamed.plan.conversationCount;
      } else if (convSource.kind === "inline-json") {
        const streamed = await streamInlineJsonConversationsToStagedDb(
          convSource.rawConversations,
          stagedRestoreDbPath,
          oldIdToNewId,
          remappedStudioImages,
        );
        finalConversationsPlan = streamed.plan;
        remappedStudioImages = streamed.dedupedStudioImages;
        conversationsImported = streamed.plan.conversationCount;
      } else {
        finalConversationsPlan = convSource.plan;
        conversationsImported = convSource.plan.conversationCount;
      }
    } catch (pass2Err) {
      try {
        rmSync(stagedRestoreDbPath, { force: true });
      } catch {
        /* ignore */
      }
      // 内联在 pc-backup.json 清单中的 conversations 结构非法属于毒清单，必须直接抛错拒绝，绝不半应用设置！
      if (convSource.kind === "inline-json") {
        throw pass2Err;
      }
      const errMsg = pass2Err instanceof Error ? pass2Err.message : String(pass2Err);
      reportError(
        "backup",
        "error",
        "备份内会话数据库流式重映射失败，仅恢复了设置与其余可用数据",
        pass2Err,
        "pc_db_unreadable",
      );
      // 严禁带着已清空的 Branch C `nextFiles` 半途继续！完整重新收敛回 `effectiveDb = false` 状态机分支，彻底消除脑裂。
      return degradeToFrozenDbPlan(errMsg);
    }
  }

  let studioPlan: RestoreStudioPlan | null = null;
  if (activeScope.effectiveDb && remappedStudioImages) {
    if (!finalConversationsPlan) {
      void pruneDuplicatedChatImagesFromStudioLedger;
    }

    let nextGeneratedImageId = Math.max(
      1,
      typeof incoming.nextGeneratedImageId === "number" ? Math.trunc(incoming.nextGeneratedImageId) : 1,
      liveContext.liveState.nextGeneratedImageId ?? 1,
    );
    for (const img of remappedStudioImages) {
      const numId = Number(img.id);
      if (Number.isFinite(numId) && numId + 1 > nextGeneratedImageId) {
        nextGeneratedImageId = Math.trunc(numId) + 1;
      }
    }
    studioPlan = {
      generatedImages: remappedStudioImages,
      imageSessions: rawImageSessions ?? [],
      nextGeneratedImageId,
    };
  }

  // 6) 目录级资产动作组装（严格遵守 effectiveFiles 门控）
  const globalAgentsAction = scanStagedGlobalAgentsAction(stagingDir);
  let skillsAction: RestoreSkillsAction = { kind: "keep" };
  let skillsImported = 0;
  let fontsAction: RestoreFilesDomainPlan["fontsAction"] = { kind: "keep" };
  let wallpapersAction: RestoreFilesDomainPlan["wallpapersAction"] = { kind: "keep" };
  let mediaCreationAction: RestoreFilesDomainPlan["mediaCreationAction"] = { kind: "keep" };
  let engineUploadsAction: RestoreEngineUploadsAction = { kind: "keep" };

  if (activeScope.effectiveFiles) {
    const scannedSkills = scanStagedSkillsAction(stagingDir, rawManifest.skills);
    skillsAction = scannedSkills.action;
    skillsImported = scannedSkills.count;

    const stagedFonts = join(stagingDir, "fonts");
    fontsAction = {
      kind: "replace-flat",
      srcDir: existsSync(stagedFonts) ? stagedFonts : null,
    };

    const stagedWallpapers = join(stagingDir, WALLPAPERS_SUBDIR);
    wallpapersAction = {
      kind: "replace",
      srcDir: existsSync(stagedWallpapers) ? stagedWallpapers : null,
    };

    const stagedMediaCreation = join(stagingDir, "media_creation");
    mediaCreationAction = {
      kind: "replace",
      srcDir: existsSync(stagedMediaCreation) ? stagedMediaCreation : null,
    };

    engineUploadsAction = scanStagedEngineUploadsAction(stagingDir);
  }

  const allowOrphanFileGc = activeScope.effectiveDb && activeScope.effectiveFiles;

  const warnings = buildRestoreWarnings(counters);

  return {
    source: staged.source,
    format: "pc-zip",
    scope: activeScope,
    settingsImported: true,
    nextSettings,
    appliedMigrations: normalizedTempState.appliedMigrations ?? seededMigrations,
    conversationsPlan: finalConversationsPlan,
    memoryPlan,
    studioPlan,
    androidSidecarAction,
    filesDomain: {
      nextFiles,
      nextFileId,
      stagedFileCopies,
      extractedTextWrites,
      skillsAction,
      fontsAction,
      wallpapersAction,
      mediaCreationAction,
      engineUploadsAction,
      globalAgentsAction,
      allowOrphanFileGc,
    },
    counters,
    stats: {
      filesImported,
      skillsImported,
      conversationsImported,
    },
    warnings,
  };
}
