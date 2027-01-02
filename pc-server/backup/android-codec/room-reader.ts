// backup/android-codec/room-reader.ts — 跨版本 (v1~v36) Android 备份安全读取器与纯数据 RestorePlan 规划器
//
// 核心契约（第六章 §6.3.2 & 第四章 §4.3，根治 D-8、P0-1、P0-5、P1-2、P1-3、P1-7）：
//   1. 两阶段零竞态恢复：
//      - 阶段 A `stageAndroidBackupFromZip`：在进入恢复写闸门外按 `EffectiveRestoreScope` 流式提取所需条目
//        （`effectiveFiles === false` 时 0 磁盘 IO 跳过数 GB 媒体块；绝不提取跨架构 `-shm` 共享内存文件）；
//      - 阶段 B `buildAndroidRestorePlan`：在写闸门内基于最新冻结态 `liveContext` 产出纯数据不可变 `RestorePlan`，
//        零全局 `state` 草稿纸污染；
//   2. WAL 安全归并（根治 D-8）：
//      - 物理删除任何残留 `rikka_hub-shm` / `rikka_hub.db-shm`，将 `rikka_hub-wal` 重命名为 `rikka_hub.db-wal`；
//      - 以 `{ readwrite: true }` 打开临时副本并执行 `PRAGMA wal_checkpoint(TRUNCATE)`，确保未落主库的最新聊天帧 100% 归并；
//   3. 跨代全表读取（v1~v36）：
//      - 会话：`ConversationEntity` + `message_node`（及早期内联 `nodes` 回退），`splitSqliteMergedSurrogates` 代理对自愈，
//        保留 `isContextCheckpoint`、`modelSnapshot`、`lastUsage`、`generationTimeMs`、`stepCount`、`NoticePart`；
//      - 记忆：同时支持 v28~v36 `memory_file`（YAML Frontmatter + 多文件列表拆解 + 自由段落保真 + 旁车记录）
//        与 v18~v27 旧版 `MemoryEntity`；
//      - 文件与旁车：利用 `managed_files` 还原原始人类可读文件名与 MIME，采集全部 10 张扩展表进入 `android-sidecar.json`；
//   4. 严格遵守 `4×2` 选择性合并契约：
//      - 附件按 `sha256` 优先治愈本机 `path: ""` 虚条目，其次复用同内容实体文件，绝不翻倍、绝不运行孤儿文件 GC。

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { Database } from "bun:sqlite";
import { readSelectionPatch } from "../../assistants/extension-selection";
import {
  DEFAULT_ASSISTANT_ID,
  getConversationsDb,
  parseExtensionSelection,
  safeParseJsonArray,
} from "../../conversations";
import { filesDir } from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import type {
  AssistantMemory,
  Conversation,
  JsonValue,
  Message,
  MessageNode,
  StoredFile,
} from "../../foundation/types";
import { guessMimeFromExt, isRecord, uniqueStrings } from "../../foundation/utils";
import { GLOBAL_MEMORY_ID } from "../../memory";
import { reportError } from "../../observability/app-errors";
import {
  applySingleDefaultAssistantMigration,
  normalizeState,
} from "../../persistence/state-load";
import {
  inspectBackupArchive,
  InvalidBackupArchiveError,
  parseValidAndroidSettingsJsonText,
} from "../archive/inspect";
import { ANDROID_ATTACHMENT_FOLDERS } from "../archive/path-safety";
import { withZipReader, type ZipArchiveEntry } from "../archive/zip-reader";
import {
  executeRestoreWithFactory,
  type RestoreCommitEnvironmentOptions,
} from "../commit/restore-committer";
import { StagedConversationsDbWriter } from "../commit/staged-conversations-db";
import { hashFileSha256 } from "../file-refs";
import { withBackupLock, type BackupOperationKind } from "../mutex";
import {
  buildLocalFilesContentIndex,
  nextFileIdSafeFloor,
} from "../pc-snapshot/file-id-remap";
import {
  buildRestoreWarnings,
  newRestoreDegradationCounters,
  RESTORE_GUARANTEED_MIGRATIONS,
  type PcRestoreLiveContext,
} from "../pc-snapshot/snapshot-import";
import {
  computeEffectiveRestoreScope,
  type ArchiveInspection,
  type BackupItem,
  type BackupProgressCallback,
  type EffectiveRestoreScope,
  type RestoreConversationsPlan,
  type RestoreDegradationCounters,
  type RestorePlan,
  type RestoreSummary,
} from "../types";
import { splitSqliteMergedSurrogates } from "./json-migrator";
import { parseAndroidMemoryFilesToPc, type AndroidMemoryFileRow } from "./memory-bridge";
import { decodeAndroidMessageToPc, tryFoldLegacyAndroidToolNode } from "./message-codec";
import { decodeAndMergeAndroidSettingsIntoPc } from "./settings-contracts";
import {
  readAndroidSidecar,
  type AndroidSidecarData,
  type AndroidSidecarMemoryFile,
  type AndroidSidecarTables,
} from "./sidecar-store";

export interface StagedAndroidBackup {
  readonly source: string;
  readonly stagingDir: string;
  readonly inspection: ArchiveInspection;
  readonly scope: EffectiveRestoreScope;
  readonly rawSettings: Record<string, unknown> | null;
  /** Stage A（写闸门外）探测到 `rikka_hub.db` 损坏且包内带合法 `settings.json` 时自动收敛为 `effectiveDb = false` 的错误文本。 */
  readonly stagedDbReadError?: string | null;
  cleanup(): void;
}

const ANDROID_UPLOAD_REF_IN_SETTINGS_RE = /(?:^|[/\\])upload[/\\]([^/\\?#"'\s\\)]+)/g;

function collectAndroidSettingsUploadFileNames(
  value: unknown,
  into: Set<string> = new Set<string>(),
): Set<string> {
  if (typeof value === "string") {
    if (!value.includes("upload")) return into;
    for (const m of value.matchAll(ANDROID_UPLOAD_REF_IN_SETTINGS_RE)) {
      const name = m[1]!;
      into.add(name);
      if (name.includes("%")) {
        try {
          into.add(decodeURIComponent(name));
        } catch {
          /* ignore */
        }
      }
    }
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAndroidSettingsUploadFileNames(item, into);
    return into;
  }
  if (isRecord(value)) {
    for (const child of Object.values(value)) collectAndroidSettingsUploadFileNames(child, into);
  }
  return into;
}

function isAndroidDatabaseArchiveEntry(name: string): boolean {
  return name === "rikka_hub.db" || name === "rikka_hub-wal" || name === "rikka_hub.db-wal";
}

function shouldExtractAndroidNonDbEntry(
  entry: ZipArchiveEntry,
  scope: EffectiveRestoreScope,
  dbFallbackAllowedUploadNames: ReadonlySet<string> | null,
): boolean {
  const name = entry.name;
  if (
    name === "settings.json" ||
    name === "rikka_hub-shm" ||
    name === "rikka_hub.db-shm" ||
    isAndroidDatabaseArchiveEntry(name)
  ) {
    return false;
  }

  const slashIdx = name.indexOf("/");
  if (slashIdx > 0) {
    const folder = name.slice(0, slashIdx);
    if ((ANDROID_ATTACHMENT_FOLDERS as readonly string[]).includes(folder)) {
      if (!scope.effectiveFiles) return false;
      if (dbFallbackAllowedUploadNames && folder === "upload") {
        const subName = name.slice("upload/".length);
        return dbFallbackAllowedUploadNames.has(subName);
      }
      return true;
    }
  }
  return false;
}

/**
 * Stage A（写闸门外）对已提取的 `rikka_hub.db` 归并 WAL、验证 Room 核心表 `ConversationEntity` 存在性（拦截异源伪装 SQLite）
 * 并以只读游标遍历全表 B-tree 数据页，确保任何数据页损坏均在进入写闸门前 100% 暴露。
 */
async function verifyStagedAndroidRoomDatabase(stagingDir: string, dbPath: string): Promise<void> {
  const db = normalizeStagedAndroidWalAndOpen(stagingDir, dbPath);
  try {
    if (!hasSqliteTable(db, "ConversationEntity")) {
      throw new Error("Missing ConversationEntity table in rikka_hub.db");
    }
    const tablesToVerify = [
      "ConversationEntity",
      "message_node",
      "memory_file",
      "MemoryEntity",
      "managed_files",
      "conversation_folder",
      "favorites",
      "memory_consolidation",
      "media_creation_session",
      "media_creation_node",
      "media_creation_record",
      "workspaces",
      "GenMediaEntity",
      "translation_history",
      "usage_record",
    ];
    let step = 0;
    for (const tbl of tablesToVerify) {
      if (!hasSqliteTable(db, tbl)) continue;
      const stmt = db.prepare(`SELECT * FROM \`${tbl}\``);
      try {
        for (const _row of stmt.iterate()) {
          step += 1;
          if (step % 800 === 0) await Bun.sleep(0);
        }
      } finally {
        stmt.finalize();
      }
    }
  } finally {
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
}

/**
 * 阶段 A：预检并按有效作用域流式提取 `android-zip` 所需条目至独立临时目录（全程位于写闸门外）。
 * - 严格通过 `parseValidAndroidSettingsJsonText` 校验 `settings.json`；
 * - 先单抽 `rikka_hub.db` 并执行全表 B-tree 游标校验：
 *   1) 若无合法 `settings.json` 且数据库损坏/异源（0 有效设置可恢复），直接在写闸门外抛 `400 invalid_backup_database`；
 *   2) 若有合法 `settings.json` 而数据库损坏，在写闸门外收敛为 `effectiveDb = false` 并跳过孤儿聊天附件，绝不误杀在途流式对话。
 */
export async function stageAndroidBackupFromZip(
  zipPath: string,
  options?: {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    stagingRootDir?: string;
    onProgress?: BackupProgressCallback;
  },
): Promise<StagedAndroidBackup> {
  const inspection = await inspectBackupArchive(zipPath);
  if (inspection.format !== "android-zip") {
    throw new Error(`Expected android-zip backup archive, got ${inspection.format}`);
  }
  let scope = computeEffectiveRestoreScope(options?.requestedItems, inspection);
  const stagingDir =
    options?.stagingRootDir ??
    join(tempDir(), `rikkahub-app-stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(stagingDir, { recursive: true });

  let rawSettings: Record<string, unknown> | null = null;
  let stagedDbReadError: string | null = null;

  try {
    await withZipReader(zipPath, async (reader) => {
      if (reader.hasEntry("settings.json")) {
        const text = reader.readEntryText("settings.json");
        rawSettings = parseValidAndroidSettingsJsonText(text);
      }

      let dbFallbackAllowedUploadNames: Set<string> | null = null;
      if (scope.effectiveDb) {
        options?.onProgress?.("正在校验 APP 端会话数据库完整性...", 12);
        await reader.extractMatchingToDirectory(stagingDir, {
          filter: (entry) => isAndroidDatabaseArchiveEntry(entry.name),
          sanitizeWindowsReserved: true,
        });
        const stagedDbFile = join(stagingDir, "rikka_hub.db");
        if (existsSync(stagedDbFile)) {
          try {
            await verifyStagedAndroidRoomDatabase(stagingDir, stagedDbFile);
          } catch (dbErr) {
            for (const f of ["rikka_hub.db", "rikka_hub-wal", "rikka_hub.db-wal", "rikka_hub-shm", "rikka_hub.db-shm"]) {
              try {
                rmSync(join(stagingDir, f), { force: true });
              } catch {
                /* ignore */
              }
            }
            if (!rawSettings) {
              throw new InvalidBackupArchiveError(
                "invalid_backup_database",
                "无法读取备份中的 APP 端会话数据库 (rikka_hub.db)，归档已损坏或不是有效的 RikkaHub 数据库",
              );
            }
            stagedDbReadError = dbErr instanceof Error ? dbErr.message : String(dbErr);
            reportError(
              "backup",
              "error",
              "APP 端会话数据库 (rikka_hub.db) 读取失败，已降级为仅恢复设置与可用资产",
              dbErr,
              "android_db_unreadable",
            );
            scope = {
              requested: scope.requested,
              effectiveDb: false,
              effectiveFiles: scope.effectiveFiles,
              appliedItems: scope.effectiveFiles ? ["FILES"] : [],
            };
            dbFallbackAllowedUploadNames = collectAndroidSettingsUploadFileNames(rawSettings);
          }
        }
      }

      options?.onProgress?.("正在校验并提取 APP 端备份归档...", 18);
      await reader.extractMatchingToDirectory(stagingDir, {
        filter: (entry) =>
          shouldExtractAndroidNonDbEntry(entry, scope, dbFallbackAllowedUploadNames),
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
    source: options?.source ?? "android-restore",
    stagingDir,
    inspection,
    scope,
    rawSettings,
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

// ── WAL 安全归一与跨代 Room SQLite 读取器 ────────────────────────────────────

export interface AndroidManagedUploadMeta {
  displayName: string;
  mimeType: string;
}

export interface StreamedAndroidRoomDbResult {
  conversationsPlan: RestoreConversationsPlan;
  conversationExtras: Record<string, Record<string, JsonValue>>;
  memories: AssistantMemory[];
  sidecarMemoryFiles: AndroidSidecarMemoryFile[];
  sidecarTables: AndroidSidecarTables;
  managedUploadsByFileName: Map<string, AndroidManagedUploadMeta>;
}

function normalizeStagedAndroidWalAndOpen(stagingDir: string, dbPath: string): Database {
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
    /* 单文件 VACUUM 库无 WAL 时忽略 */
  }
  return db;
}

function hasSqliteTable(db: Database, tableName: string): boolean {
  const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?");
  try {
    return Boolean(stmt.get(tableName));
  } finally {
    stmt.finalize();
  }
}

function parseNodeMessagesJsonWithSurrogateRepair(
  rawText: string,
  counters: RestoreDegradationCounters,
): unknown[] {
  try {
    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed)) return parsed;
    counters.messageNodesUnreadable += 1;
    return [];
  } catch {
    const repaired = splitSqliteMergedSurrogates(rawText);
    if (repaired !== rawText) {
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

function extractConversationSelectionAndExtras(row: Record<string, unknown>): {
  extensionSelection: Conversation["extensionSelection"];
  extra: Record<string, JsonValue> | null;
} {
  let extensionSelection: Conversation["extensionSelection"] = null;
  const extra: Record<string, JsonValue> = {};

  if (typeof row.folder_id === "string" && row.folder_id.trim()) {
    extra.folder_id = row.folder_id.trim();
  }
  if (typeof row.workspace_cwd === "string" && row.workspace_cwd.trim()) {
    extra.workspace_cwd = row.workspace_cwd.trim();
  }
  if (typeof row.config === "string" && row.config.trim()) {
    extra.config = row.config.trim();
    try {
      const cfg = JSON.parse(row.config);
      if (isRecord(cfg)) {
        extra.configObj = cfg as Record<string, JsonValue>;
        const { mcpServers, enabledSkills } = readSelectionPatch(cfg);
        extensionSelection = {
          mcpServers: mcpServers ?? [],
          enabledSkills: enabledSkills ?? [],
        };
      }
    } catch {
      extensionSelection = null;
    }
  }

  return {
    extensionSelection,
    extra: Object.keys(extra).length > 0 ? extra : null,
  };
}

/**
 * 预读 `managed_files` 表中的 `upload/<name>` 原始 `display_name` 与 `mime_type`（若库存在且含该表）。
 */
function readManagedUploadsMetaIfPresent(stagingDir: string, dbPath: string): Map<string, AndroidManagedUploadMeta> {
  const map = new Map<string, AndroidManagedUploadMeta>();
  if (!existsSync(dbPath)) return map;
  let db: Database | null = null;
  try {
    db = normalizeStagedAndroidWalAndOpen(stagingDir, dbPath);
    if (!hasSqliteTable(db, "managed_files")) return map;
    const stmt = db.prepare(
      "SELECT relative_path, display_name, mime_type FROM managed_files WHERE folder = 'upload'",
    );
    try {
      for (const r of stmt.iterate() as Iterable<{
        relative_path?: unknown;
        display_name?: unknown;
        mime_type?: unknown;
      }>) {
        const rel = typeof r.relative_path === "string" ? r.relative_path.replace(/\\/g, "/") : "";
        const fileName = rel.startsWith("upload/") ? rel.slice("upload/".length) : rel;
        if (!fileName || fileName.includes("/")) continue;
        map.set(fileName, {
          displayName:
            typeof r.display_name === "string" && r.display_name.trim() ? r.display_name.trim() : fileName,
          mimeType:
            typeof r.mime_type === "string" && r.mime_type.trim()
              ? r.mime_type.trim()
              : guessMimeFromExt(extname(fileName)),
        });
      }
    } finally {
      stmt.finalize();
    }
  } catch {
    /* 库损坏交由正式读库环节统一记入 counters.dbReadError */
  } finally {
    try {
      db?.close(true);
    } catch {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return map;
}

/**
 * 游标流式读取跨代 Android Room 数据库（v1~v36）：
 * - 会话与消息节点经 `stmt.iterate()` + 单槽前瞻工具折叠累加器直接落入磁盘暂存库 `stagedRestoreDbPath`（O(1) JS 堆）；
 * - `mode === "merge"` 时按主键单行查询 `liveDb` 同 ID 会话的轻量工作区绑定列（`workspace_id / workspace_cwd / engine_compactions / enginePluginIds`），
 *   绝不触碰或加载本机其余数万轮未受影响会话！
 */
export async function streamAndroidRoomDatabaseToStagedDb(
  stagingDir: string,
  dbPath: string,
  stagedRestoreDbPath: string,
  androidFilenameToPcId: ReadonlyMap<string, number>,
  counters: RestoreDegradationCounters,
  options?: {
    liveDb?: Database | null;
    mode?: "merge" | "replace";
    allocateUnmappedUploadPlaceholder?: (uploadFileName: string) => number | undefined;
  },
): Promise<StreamedAndroidRoomDbResult> {
  const mode = options?.mode ?? "merge";
  const liveDb = options?.liveDb ?? null;
  const allocateUnmappedUploadPlaceholder = options?.allocateUnmappedUploadPlaceholder;

  const db = normalizeStagedAndroidWalAndOpen(stagingDir, dbPath);
  const writer = new StagedConversationsDbWriter(stagedRestoreDbPath);
  const liveMetaStmt =
    liveDb && mode === "merge"
      ? liveDb.prepare(
          "SELECT workspace_id, workspace_cwd, engine_compactions, extension_selection FROM pc_conversation WHERE id = ?",
        )
      : null;

  try {
    const conversationExtras: Record<string, Record<string, JsonValue>> = {};

    if (!hasSqliteTable(db, "ConversationEntity")) {
      throw new Error("Missing ConversationEntity table in rikka_hub.db");
    }

    {
      const convStmt = db.prepare("SELECT * FROM ConversationEntity ORDER BY update_at DESC");
      const hasNodeTable = hasSqliteTable(db, "message_node");
      const nodeStmt = hasNodeTable
        ? db.prepare("SELECT * FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC")
        : null;

      const parseStringList = (val: unknown): string[] => {
        try {
          const decoded = JSON.parse(typeof val === "string" && val ? val : "[]");
          return Array.isArray(decoded) ? decoded.map((x) => String(x)) : [];
        } catch {
          return [];
        }
      };

      try {
        for (const row of convStmt.iterate() as Iterable<Record<string, unknown>>) {
          const convId = String(row.id ?? "").trim();
          if (!convId) continue;

          const { extensionSelection: incomingSelection, extra } =
            extractConversationSelectionAndExtras(row);
          if (extra) {
            conversationExtras[convId] = extra;
          }

          let workspaceId: string | null = null;
          let workspaceCwd: string | null = null;
          let engineCompactions: JsonValue[] | null = null;
          let mergedSelection = incomingSelection;

          if (liveMetaStmt) {
            const liveRow = liveMetaStmt.get(convId) as {
              workspace_id?: string | null;
              workspace_cwd?: string | null;
              engine_compactions?: string | null;
              extension_selection?: string | null;
            } | null;
            if (liveRow) {
              workspaceId = liveRow.workspace_id ?? null;
              workspaceCwd = liveRow.workspace_cwd ?? null;
              engineCompactions = safeParseJsonArray(liveRow.engine_compactions);
              const liveSelection = parseExtensionSelection(liveRow.extension_selection);
              // 保留桌面端独有的 `mcpToolOverrides`、`quickMessageIds` 与 `enginePluginIds`（含显式固定为空数组 `[]`），
              // 同时在 APP 端 `config` 非空时同步更新双端共享的 `mcpServers` 与 `enabledSkills`；
              // 若 APP 端 `config === ""` (`incomingSelection === null`)，原样保留桌面端未固定键（跟随助手默认），绝不误改为空数组。
              if (liveSelection || incomingSelection) {
                mergedSelection = {
                  ...(liveSelection ?? {}),
                  ...(incomingSelection ?? {}),
                };
              }
            }
          }

          writer.writeConversationHeader({
            id: convId,
            assistantId: String(row.assistant_id ?? DEFAULT_ASSISTANT_ID) || DEFAULT_ASSISTANT_ID,
            systemPrompt: row.custom_system_prompt ? String(row.custom_system_prompt) : null,
            title: String(row.title ?? ""),
            chatSuggestions: parseStringList(row.suggestions),
            isPinned: row.is_pinned === 1 || row.is_pinned === true,
            createAt: Number(row.create_at ?? Date.now()),
            updateAt: Number(row.update_at ?? Date.now()),
            modeInjectionIds: parseStringList(row.mode_injection_ids),
            lorebookIds: parseStringList(row.lorebook_ids),
            workspaceId,
            workspaceCwd,
            engineCompactions,
            extensionSelection: mergedSelection,
          });

          let pendingNode: MessageNode | null = null;
          let nodeIdx = 0;
          let sawTableNodes = false;

          const feedDecodedNode = async (currNode: MessageNode) => {
            if (currNode.messages.length === 0) return;
            if (pendingNode === null) {
              pendingNode = currNode;
              return;
            }
            const folded = tryFoldLegacyAndroidToolNode(pendingNode, currNode);
            if (folded) {
              pendingNode = folded;
              return;
            }
            writer.writeDecodedNode(convId, nodeIdx++, pendingNode);
            await writer.yieldIfBatchFull();
            pendingNode = currNode;
          };

          if (nodeStmt) {
            for (const nr of nodeStmt.iterate(convId) as Iterable<Record<string, unknown>>) {
              const rawJson = typeof nr.messages === "string" ? nr.messages : "[]";
              const rawList = parseNodeMessagesJsonWithSurrogateRepair(rawJson, counters);
              const messages = rawList
                .map((m) =>
                  decodeAndroidMessageToPc(
                    m,
                    androidFilenameToPcId,
                    allocateUnmappedUploadPlaceholder,
                  ),
                )
                .filter((m): m is Message => m !== null);
              if (messages.length > 0) sawTableNodes = true;
              const rawSelect = typeof nr.select_index === "number" ? Math.trunc(nr.select_index) : 0;
              await feedDecodedNode({
                id: String(nr.id ?? Bun.randomUUIDv7()),
                messages,
                selectIndex: rawSelect >= 0 && rawSelect < messages.length ? rawSelect : 0,
              });
            }
          }

          // 兼容远古 Room (v1~v14) 内联在 ConversationEntity.nodes 列中的节点列表
          if (
            !sawTableNodes &&
            typeof row.nodes === "string" &&
            row.nodes.trim() &&
            row.nodes.trim() !== "[]"
          ) {
            const inlineNodes = parseNodeMessagesJsonWithSurrogateRepair(row.nodes, counters);
            for (const nr of inlineNodes) {
              if (!isRecord(nr)) continue;
              const rawMsgs = Array.isArray(nr.messages) ? nr.messages : [];
              const messages = rawMsgs
                .map((m) =>
                  decodeAndroidMessageToPc(
                    m,
                    androidFilenameToPcId,
                    allocateUnmappedUploadPlaceholder,
                  ),
                )
                .filter((m): m is Message => m !== null);
              const rawSelect = typeof nr.selectIndex === "number" ? Math.trunc(nr.selectIndex) : 0;
              await feedDecodedNode({
                id: typeof nr.id === "string" && nr.id ? nr.id : Bun.randomUUIDv7(),
                messages,
                selectIndex: rawSelect >= 0 && rawSelect < messages.length ? rawSelect : 0,
              });
            }
          }

          if (pendingNode !== null) {
            writer.writeDecodedNode(convId, nodeIdx++, pendingNode);
            await writer.yieldIfBatchFull();
            pendingNode = null;
          }
          await writer.yieldIfBatchFull();
        }
      } finally {
        nodeStmt?.finalize();
        convStmt.finalize();
      }
    }

    // 记忆读取：优先 Room v28~v36 `memory_file`，同时兼容 v18~v27 旧版 `MemoryEntity`
    const memories: AssistantMemory[] = [];
    const sidecarMemoryFiles: AndroidSidecarMemoryFile[] = [];

    if (hasSqliteTable(db, "memory_file")) {
      const memStmt = db.prepare("SELECT assistant_id, path, content, updated_at FROM memory_file");
      const normalizedRows: AndroidMemoryFileRow[] = [];
      try {
        for (const r of memStmt.iterate() as Iterable<{
          assistant_id?: unknown;
          path?: unknown;
          content?: unknown;
          updated_at?: unknown;
        }>) {
          if (typeof r.path !== "string" || typeof r.content !== "string") continue;
          normalizedRows.push({
            assistantId:
              typeof r.assistant_id === "string" && r.assistant_id.trim()
                ? r.assistant_id.trim()
                : GLOBAL_MEMORY_ID,
            path: String(r.path),
            content: String(r.content),
            updatedAt:
              typeof r.updated_at === "number" && Number.isFinite(r.updated_at)
                ? r.updated_at
                : Date.now(),
          });
        }
      } finally {
        memStmt.finalize();
      }
      const parsedMem = parseAndroidMemoryFilesToPc(normalizedRows);
      memories.push(...parsedMem.memories);
      sidecarMemoryFiles.push(...parsedMem.sidecarFiles);
    }

    if (hasSqliteTable(db, "MemoryEntity")) {
      const legacyStmt = db.prepare("SELECT assistant_id, content FROM MemoryEntity ORDER BY id ASC");
      const now = Date.now();
      let seq = memories.length + 1;
      try {
        for (const r of legacyStmt.iterate() as Iterable<{
          assistant_id?: unknown;
          content?: unknown;
        }>) {
          const content = typeof r.content === "string" ? r.content.trim() : "";
          if (!content) continue;
          memories.push({
            id: seq++,
            assistantId:
              typeof r.assistant_id === "string" && r.assistant_id.trim()
                ? r.assistant_id.trim()
                : GLOBAL_MEMORY_ID,
            content,
            createdAt: now,
            updatedAt: now,
          });
        }
      } finally {
        legacyStmt.finalize();
      }
    }

    // 采集全部 10 张扩展表进入结构化旁车
    const readSidecarTable = (tableName: string): Record<string, JsonValue>[] | undefined => {
      if (!hasSqliteTable(db, tableName)) return undefined;
      const stmt = db.prepare(`SELECT * FROM \`${tableName}\``);
      try {
        const rows = stmt.all() as Record<string, JsonValue>[];
        return rows.length > 0 ? rows : undefined;
      } finally {
        stmt.finalize();
      }
    };

    const sidecarTables: AndroidSidecarTables = {};
    const folders = readSidecarTable("conversation_folder");
    if (folders) sidecarTables.conversationFolders = folders;
    const favorites = readSidecarTable("favorites");
    if (favorites) sidecarTables.favorites = favorites;
    const consolidations = readSidecarTable("memory_consolidation");
    if (consolidations) sidecarTables.memoryConsolidations = consolidations;
    const mediaSessions = readSidecarTable("media_creation_session");
    if (mediaSessions) sidecarTables.mediaCreationSessions = mediaSessions;
    const mediaNodes = readSidecarTable("media_creation_node");
    if (mediaNodes) sidecarTables.mediaCreationNodes = mediaNodes;
    const mediaRecords = readSidecarTable("media_creation_record");
    if (mediaRecords) sidecarTables.mediaCreationRecords = mediaRecords;
    const workspaces = readSidecarTable("workspaces");
    if (workspaces) sidecarTables.workspaces = workspaces;
    const genMedia = readSidecarTable("GenMediaEntity");
    if (genMedia) sidecarTables.genMedia = genMedia;
    const transHistory = readSidecarTable("translation_history");
    if (transHistory) sidecarTables.translationHistory = transHistory;
    const usageRecords = readSidecarTable("usage_record");
    if (usageRecords) sidecarTables.usageRecords = usageRecords;

    const managedUploadsByFileName = new Map<string, AndroidManagedUploadMeta>();
    if (hasSqliteTable(db, "managed_files")) {
      const stmt = db.prepare(
        "SELECT relative_path, display_name, mime_type FROM managed_files WHERE folder = 'upload'",
      );
      try {
        for (const r of stmt.iterate() as Iterable<{
          relative_path?: unknown;
          display_name?: unknown;
          mime_type?: unknown;
        }>) {
          const rel = typeof r.relative_path === "string" ? r.relative_path.replace(/\\/g, "/") : "";
          const fileName = rel.startsWith("upload/") ? rel.slice("upload/".length) : rel;
          if (!fileName || fileName.includes("/")) continue;
          managedUploadsByFileName.set(fileName, {
            displayName:
              typeof r.display_name === "string" && r.display_name.trim() ? r.display_name.trim() : fileName,
            mimeType:
              typeof r.mime_type === "string" && r.mime_type.trim()
                ? r.mime_type.trim()
                : guessMimeFromExt(extname(fileName)),
          });
        }
      } finally {
        stmt.finalize();
      }
    }

    const finalized = writer.finalizeAndClose();

    return {
      conversationsPlan: {
        mode,
        stagedDbPath: finalized.stagedDbPath,
        conversationCount: finalized.conversationCount,
        replaceWorkspaces: false,
        replaceEngineTables: false,
      },
      conversationExtras,
      memories,
      sidecarMemoryFiles,
      sidecarTables,
      managedUploadsByFileName,
    };
  } catch (err) {
    writer.close();
    throw err;
  } finally {
    liveMetaStmt?.finalize();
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
}

/**
 * 供显式自定义回退调用的过渡期 `pc-zip` 内 `rikka_hub.db` 流式读取器。
 */
export async function readAndroidDbConversationsFallback(
  dbPath: string,
  stagingDir: string,
  counters: RestoreDegradationCounters,
): Promise<RestoreConversationsPlan> {
  const staged = await streamAndroidRoomDatabaseToStagedDb(
    stagingDir,
    dbPath,
    join(stagingDir, "fallback-staged-restore.db"),
    new Map(),
    counters,
    { mode: "replace" },
  );
  return staged.conversationsPlan;
}

function countSkillDirectories(skillsDirPath: string): number {
  if (!existsSync(skillsDirPath)) return 0;
  let count = 0;
  try {
    for (const entry of readdirSync(skillsDirPath, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        count += 1;
      } else if (entry.isFile() && !entry.name.startsWith(".")) {
        count += 1;
      }
    }
  } catch {
    /* ignore */
  }
  return count;
}

/**
 * 阶段 B：基于已提取的 `StagedAndroidBackup` 与当前冻结的 `PcRestoreLiveContext` 构造纯数据不可变 `RestorePlan`。
 */
export async function buildAndroidRestorePlan(
  staged: StagedAndroidBackup,
  liveContext: PcRestoreLiveContext & { sidecarFilePath?: string },
): Promise<RestorePlan> {
  const { scope, stagingDir, rawSettings } = staged;
  const filesDirPath = liveContext.filesDirPath ?? filesDir;
  const counters = newRestoreDegradationCounters();
  if (staged.stagedDbReadError) {
    counters.dbReadError = staged.stagedDbReadError;
  }
  const priorSidecar = readAndroidSidecar(liveContext.sidecarFilePath);

  // 1) FILES 域：`upload/*` 内容指纹去重 / 虚条目治愈 / 新文件单调分配
  const nextFiles: StoredFile[] = liveContext.liveState.files.map((f) => ({ ...f }));
  let nextFileIdCursor = nextFileIdSafeFloor(filesDirPath, liveContext.liveState);
  const localIndex = buildLocalFilesContentIndex(nextFiles, filesDirPath);
  const healedIds = new Set<number>();
  const stagedFileCopies: Array<{ srcPath: string; destPath: string }> = [];
  const androidFilenameToPcId = new Map<string, number>();
  let filesImported = 0;

  const stagedDbPath = join(stagingDir, "rikka_hub.db");
  const managedUploadMeta =
    scope.effectiveDb && existsSync(stagedDbPath)
      ? readManagedUploadsMetaIfPresent(stagingDir, stagedDbPath)
      : new Map<string, AndroidManagedUploadMeta>();

  const fallbackAllowedUploads =
    counters.dbReadError !== null && rawSettings !== null
      ? collectAndroidSettingsUploadFileNames(rawSettings)
      : null;

  const stagedUploadDir = join(stagingDir, "upload");
  if (scope.effectiveFiles && existsSync(stagedUploadDir)) {
    const entries = readdirSync(stagedUploadDir, { withFileTypes: true })
      .filter(
        (e) =>
          e.isFile() &&
          !e.isSymbolicLink() &&
          (!fallbackAllowedUploads || fallbackAllowedUploads.has(e.name)),
      )
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const srcPath = join(stagedUploadDir, entry.name);
      let diskSize = 0;
      try {
        diskSize = statSync(srcPath).size;
      } catch {
        continue;
      }
      const sha256 = hashFileSha256(srcPath)?.toLowerCase() ?? undefined;
      const managedMeta = managedUploadMeta.get(entry.name);
      const ext = extname(entry.name) || extname(managedMeta?.displayName ?? "") || "";
      const displayName = managedMeta?.displayName ?? entry.name;
      const mimeType = managedMeta?.mimeType ?? guessMimeFromExt(ext);

      // 优先治愈 `APP → PC` 第一步 `[true, false]` 按 `backupName` 留下的待补齐虚条目
      const namedPlaceholderIdx = nextFiles.findIndex(
        (f) => !f.path && f.backupName === entry.name && !healedIds.has(f.id),
      );
      if (namedPlaceholderIdx >= 0) {
        const placeholder = nextFiles[namedPlaceholderIdx]!;
        healedIds.add(placeholder.id);
        const destPath = join(filesDirPath, `${placeholder.id}${ext}`);
        stagedFileCopies.push({ srcPath, destPath });
        nextFiles[namedPlaceholderIdx] = {
          id: placeholder.id,
          path: destPath,
          fileName:
            placeholder.fileName && placeholder.fileName !== entry.name
              ? placeholder.fileName
              : displayName,
          backupName: entry.name,
          mime: placeholder.mime || mimeType,
          size: diskSize,
          ...(sha256 ? { sha256 } : {}),
        };
        androidFilenameToPcId.set(entry.name, placeholder.id);
        counters.placeholdersHealed += 1;
        filesImported += 1;
        continue;
      }

      if (sha256) {
        // 优先治愈本机此前留下的 path: "" 待补齐虚条目
        const placeholder = localIndex.findPlaceholderBySha256(sha256, healedIds);
        if (placeholder) {
          healedIds.add(placeholder.id);
          const destPath = join(filesDirPath, `${placeholder.id}${ext}`);
          stagedFileCopies.push({ srcPath, destPath });
          const idx = nextFiles.findIndex((f) => f.id === placeholder.id);
          if (idx >= 0) {
            nextFiles[idx] = {
              id: placeholder.id,
              path: destPath,
              fileName: placeholder.fileName || displayName,
              backupName: entry.name,
              mime: placeholder.mime || mimeType,
              size: diskSize,
              sha256,
            };
          }
          androidFilenameToPcId.set(entry.name, placeholder.id);
          counters.placeholdersHealed += 1;
          filesImported += 1;
          continue;
        }

        // 其次按尺寸 + sha256 复用本机既有物理文件（防多轮跨端导入附件翻倍）
        const existingPhysical = localIndex.findPhysicalBySizeAndSha256(diskSize, sha256);
        if (existingPhysical) {
          if (!existingPhysical.backupName) {
            const existingIdx = nextFiles.findIndex((f) => f.id === existingPhysical.id);
            if (existingIdx >= 0) {
              nextFiles[existingIdx] = { ...nextFiles[existingIdx]!, backupName: entry.name };
            }
          }
          androidFilenameToPcId.set(entry.name, existingPhysical.id);
          counters.filesDeduped += 1;
          continue;
        }
      }

      const allocatedId = nextFileIdCursor++;
      const destPath = join(filesDirPath, `${allocatedId}${ext}`);
      stagedFileCopies.push({ srcPath, destPath });
      nextFiles.push({
        id: allocatedId,
        path: destPath,
        fileName: displayName,
        backupName: entry.name,
        mime: mimeType,
        size: diskSize,
        ...(sha256 ? { sha256 } : {}),
      });
      androidFilenameToPcId.set(entry.name, allocatedId);
      filesImported += 1;
    }
  }

  const unmappedPlaceholderByUploadName = new Map<string, number>();
  const allocateAndroidUploadPlaceholder = !scope.effectiveFiles
    ? (rawUploadName: string): number | undefined => {
        const cleanName = rawUploadName.trim();
        if (!cleanName || cleanName.includes("/") || cleanName.includes("\\")) return undefined;
        const existingBatch = unmappedPlaceholderByUploadName.get(cleanName);
        if (existingBatch !== undefined) return existingBatch;
        const existingLive = nextFiles.find((f) => !f.path && f.backupName === cleanName);
        if (existingLive) {
          unmappedPlaceholderByUploadName.set(cleanName, existingLive.id);
          return existingLive.id;
        }
        const managed = managedUploadMeta.get(cleanName);
        const ext = extname(cleanName) || extname(managed?.displayName ?? "") || "";
        const pid = nextFileIdCursor++;
        nextFiles.push({
          id: pid,
          path: "",
          fileName: managed?.displayName ?? cleanName,
          backupName: cleanName,
          mime: managed?.mimeType ?? guessMimeFromExt(ext),
          size: 0,
        });
        unmappedPlaceholderByUploadName.set(cleanName, pid);
        counters.placeholdersCreated += 1;
        return pid;
      }
    : undefined;

  // 2) Settings 解码与七层合并（保持 `state.settings` 纯净，Android 独有项写入 `nextSidecar`）
  let settingsImported = false;
  let mergedSettings = structuredClone(liveContext.liveState.settings);
  let nextSidecar: AndroidSidecarData | null = priorSidecar ? structuredClone(priorSidecar) : null;

  if (rawSettings) {
    const decoded = decodeAndMergeAndroidSettingsIntoPc(mergedSettings, rawSettings, {
      priorSidecar: nextSidecar,
      androidFilenameToPcId,
      allocateUnmappedUploadPlaceholder: allocateAndroidUploadPlaceholder,
    });
    mergedSettings = decoded.mergedSettings;
    nextSidecar = decoded.nextSidecar;
    settingsImported = true;
  }

  const seededMigrations = uniqueStrings([
    ...(liveContext.liveState.appliedMigrations ?? []),
    ...RESTORE_GUARANTEED_MIGRATIONS,
  ]);
  const normalizedTempState = normalizeState({
    settings: mergedSettings,
    appliedMigrations: seededMigrations,
  });
  delete normalizedTempState.settings.lastRestoreReport;
  applySingleDefaultAssistantMigration(normalizedTempState, { androidImportGuardOnly: true });

  // 3) DATABASE 域：流式按需合并会话 + 记忆 + 10 张扩展表旁车
  let conversationsPlan: RestoreConversationsPlan | null = null;
  let memoryPlan: RestorePlan["memoryPlan"] = null;
  let conversationsImported = 0;

  if (scope.effectiveDb && existsSync(stagedDbPath)) {
    try {
      liveContext.onProgress?.("正在流式解码 APP 端会话暂存库...", 76);
      const parsedDb = await streamAndroidRoomDatabaseToStagedDb(
        stagingDir,
        stagedDbPath,
        join(stagingDir, "android-staged-restore.db"),
        androidFilenameToPcId,
        counters,
        {
          liveDb: getConversationsDb(),
          mode: "merge",
          allocateUnmappedUploadPlaceholder: allocateAndroidUploadPlaceholder,
        },
      );
      conversationsPlan = parsedDb.conversationsPlan;
      conversationsImported = parsedDb.conversationsPlan.conversationCount;

      if (parsedDb.memories.length > 0) {
        memoryPlan = {
          mode: "merge-flat",
          entries: parsedDb.memories,
        };
      }

      // 更新旁车中的会话扩展、非 /profile.md 记忆文件与 Room v36 扩展表
      const baseSidecar: AndroidSidecarData = nextSidecar ?? {
        version: 1,
        updatedAt: new Date().toISOString(),
      };
      baseSidecar.updatedAt = new Date().toISOString();
      if (Object.keys(parsedDb.conversationExtras).length > 0) {
        baseSidecar.conversationExtras = {
          ...(baseSidecar.conversationExtras ?? {}),
          ...parsedDb.conversationExtras,
        };
      }
      baseSidecar.memoryFiles = parsedDb.sidecarMemoryFiles;
      baseSidecar.tables = parsedDb.sidecarTables;
      nextSidecar = baseSidecar;
    } catch (err) {
      if (!rawSettings) {
        throw new InvalidBackupArchiveError(
          "invalid_backup_database",
          "无法读取备份中的 APP 端会话数据库 (rikka_hub.db)，归档已损坏或不是有效的 RikkaHub 数据库",
        );
      }
      counters.dbReadError = err instanceof Error ? err.message : String(err);
      conversationsPlan = null;
      reportError(
        "backup",
        "error",
        "APP 端会话数据库 (rikka_hub.db) 读取失败，已降级为仅恢复设置与可用文件",
        err,
        "android_db_unreadable",
      );
    }
  }

  // 4) 目录级资产合并计划（Android 导入采用合并语义，绝不清空 PC 既有技能/字体/壁纸/全局 AGENTS.md）
  const stagedSkillsDir = join(stagingDir, "skills");
  const hasStagedSkills = scope.effectiveFiles && existsSync(stagedSkillsDir);
  const skillsImported = hasStagedSkills ? countSkillDirectories(stagedSkillsDir) : 0;

  const stagedFontsDir = join(stagingDir, "fonts");
  const hasStagedFonts = scope.effectiveFiles && existsSync(stagedFontsDir);

  const stagedMediaDir = join(stagingDir, "media_creation");
  const hasStagedMedia = scope.effectiveFiles && existsSync(stagedMediaDir);

  const warnings = buildRestoreWarnings(counters);

  return {
    source: staged.source,
    format: "android-zip",
    scope,
    settingsImported,
    nextSettings: normalizedTempState.settings,
    appliedMigrations: normalizedTempState.appliedMigrations ?? seededMigrations,
    androidAssistantGuardOnly: true,
    conversationsPlan,
    memoryPlan,
    studioPlan: null,
    androidSidecarAction:
      settingsImported || scope.effectiveDb ? { kind: "write", data: nextSidecar } : { kind: "keep" },
    filesDomain: {
      nextFiles,
      nextFileId: Math.max(nextFileIdCursor, liveContext.liveState.nextFileId),
      stagedFileCopies,
      extractedTextWrites: [],
      skillsAction: hasStagedSkills
        ? { kind: "merge-from-dir", srcDir: stagedSkillsDir }
        : { kind: "keep" },
      fontsAction: hasStagedFonts
        ? { kind: "merge-flat", srcDir: stagedFontsDir }
        : { kind: "keep" },
      wallpapersAction: { kind: "keep" },
      mediaCreationAction: hasStagedMedia
        ? { kind: "merge", srcDir: stagedMediaDir }
        : { kind: "keep" },
      engineUploadsAction: { kind: "keep" },
      globalAgentsAction: { kind: "keep" },
      // Android 合并路径保留本机全部既有文件，严禁运行孤儿物理 GC
      allowOrphanFileGc: false,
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

/**
 * 端到端从磁盘上的 `android-zip` 执行两阶段恢复（提取在写闸门外，规划与提交在 6 阶段写闸门内）。
 */
export async function restoreAndroidBackupFromZipPath(
  zipPath: string,
  options?: RestoreCommitEnvironmentOptions & {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    onProgress?: BackupProgressCallback;
  },
): Promise<RestoreSummary> {
  const staged = await stageAndroidBackupFromZip(zipPath, {
    source: options?.source,
    requestedItems: options?.requestedItems,
    onProgress: options?.onProgress,
  });
  try {
    return await executeRestoreWithFactory(
      staged.scope.effectiveDb,
      (liveCtx) =>
        buildAndroidRestorePlan(staged, {
          ...liveCtx,
          sidecarFilePath: options?.sidecarFilePath,
        }),
      options,
    );
  } finally {
    staged.cleanup();
  }
}

export async function restoreAndroidBackupFromZipPathWithLock(
  operationKind: BackupOperationKind,
  zipPath: string,
  options?: RestoreCommitEnvironmentOptions & {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    onProgress?: BackupProgressCallback;
  },
): Promise<RestoreSummary> {
  return withBackupLock(operationKind, () => restoreAndroidBackupFromZipPath(zipPath, options));
}
