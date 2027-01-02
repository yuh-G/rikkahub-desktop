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
  loadConversationMetasFromDb,
  safeParseJsonArray,
} from "../../conversations";
import { readEngineTables } from "../../conversations/engine-entries";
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
  JsonValue,
  Message,
  MessageNode,
  MessagePart,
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
import { normalizeAndroidSidecar } from "../android-codec/sidecar-store";
import { inspectBackupArchive } from "../archive/inspect";
import { isFilesDomainEntry } from "../archive/path-safety";
import { withZipReader, type ZipArchiveEntry } from "../archive/zip-reader";
import { hashFileSha256, rewriteAndroidFileUrlsDeep } from "../file-refs";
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
  nextFileIdSafeFloor,
  remapConversationsAndResealEngineTables,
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
  /** 可选注入：当极早期 v1.5.0 PC 备份包仅携带 `rikka_hub.db`（无 `pc_conversations.db`）时的 Room 读取器。 */
  readonly fallbackAndroidDbReader?: (
    dbPath: string,
    stagingDir: string,
    counters: RestoreDegradationCounters,
  ) => RestoreConversationsPlan;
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

function shouldExtractPcEntry(
  entry: ZipArchiveEntry,
  scope: EffectiveRestoreScope,
  selectedGlobalAgentEntry: string | null,
): boolean {
  const name = entry.name;
  if (name === "pc-backup.json" || name === "settings.json") return false;
  if ((GLOBAL_AGENTS_CANDIDATES as readonly string[]).includes(name)) {
    return selectedGlobalAgentEntry !== null && name === selectedGlobalAgentEntry;
  }

  if (
    name === "pc_conversations.db" ||
    name === "rikka_hub.db" ||
    name === "rikka_hub-wal" ||
    name === "rikka_hub.db-wal"
  ) {
    return scope.effectiveDb;
  }

  if (isFilesDomainEntry(name)) {
    return scope.effectiveFiles;
  }

  return false;
}

/**
 * 阶段 A：预检并按有效恢复作用域流式提取 `pc-zip` 所需文件至独立临时目录。
 * 全程不触碰 `pc-data/` 与任何运行时内存状态。
 */
export async function stagePcSnapshotFromZip(
  zipPath: string,
  options?: {
    source?: string;
    requestedItems?: readonly BackupItem[] | readonly string[] | null;
    stagingRootDir?: string;
    onProgress?: BackupProgressCallback;
  },
): Promise<StagedPcSnapshot> {
  const inspection = await inspectBackupArchive(zipPath);
  if (inspection.format !== "pc-zip") {
    throw new Error(`Expected pc-zip backup archive, got ${inspection.format}`);
  }
  const scope = computeEffectiveRestoreScope(options?.requestedItems, inspection);
  const stagingDir =
    options?.stagingRootDir ??
    join(tempDir(), `rikkahub-pc-stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(stagingDir, { recursive: true });

  let rawManifest: Record<string, unknown> | null = null;
  try {
    await withZipReader(zipPath, async (reader) => {
      if (!reader.hasEntry("pc-backup.json")) {
        throw new Error("Invalid PC backup archive: missing pc-backup.json");
      }
      const manifestText = reader.readEntryText("pc-backup.json");
      let parsed: unknown;
      try {
        parsed = JSON.parse(manifestText);
      } catch (err) {
        throw new Error(
          `Invalid pc-backup.json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!isRecord(parsed)) {
        throw new Error("Invalid pc-backup.json: root must be a JSON object");
      }
      const incoming = isRecord(parsed.state) ? parsed.state : parsed;
      if (!isRecord(incoming.settings)) {
        throw new Error("Invalid pc-backup.json: missing state.settings");
      }
      rawManifest = parsed;

      const selectedGlobalAgentEntry =
        GLOBAL_AGENTS_CANDIDATES.find((candidate) => reader.hasEntry(candidate)) ?? null;

      options?.onProgress?.("正在校验并提取备份归档...", 15);
      await reader.extractMatchingToDirectory(stagingDir, {
        filter: (entry) => shouldExtractPcEntry(entry, scope, selectedGlobalAgentEntry),
        sanitizeWindowsReserved: true,
        onProgress: (extracted, total) => {
          if (total > 0) {
            const pct = 15 + Math.round((extracted / total) * 55);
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
    cleanup() {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

// ── SQLite 会话转储读取器（全面兼容 v1.5.0~v10 format 1/2/3 + 过渡期 rikka_hub.db）──

function readPcConversationsDumpFile(
  dumpPath: string,
  counters: RestoreDegradationCounters,
): RestoreConversationsPlan {
  const db = new Database(dumpPath, { readonly: true });
  try {
    const metas = loadConversationMetasFromDb(db);
    // 兼容早期未重命名列 pi_compactions 的过渡期 format 2 库
    const rawConvRows = db.query("SELECT * FROM pc_conversation").all() as Array<
      PcConversationRow & { pi_compactions?: string | null }
    >;
    const legacyPiCompactions = new Map<string, JsonValue[]>();
    for (const r of rawConvRows) {
      if (!r.engine_compactions && r.pi_compactions) {
        const parsed = safeParseJsonArray(r.pi_compactions);
        if (parsed) legacyPiCompactions.set(r.id, parsed);
      }
    }

    const nodeStmt = db.prepare(
      "SELECT id, node_index, messages, select_index FROM pc_message_node WHERE conversation_id = ? ORDER BY node_index ASC",
    );
    try {
      for (const conv of metas) {
        if (!conv.engineCompactions && legacyPiCompactions.has(conv.id)) {
          conv.engineCompactions = legacyPiCompactions.get(conv.id) ?? null;
        }
        const nodeRows = nodeStmt.all(conv.id) as PcMessageNodeRow[];
        conv.messages = nodeRows.map((nr) => {
          let messages: Message[] = [];
          try {
            const parsed = JSON.parse(nr.messages);
            if (Array.isArray(parsed)) {
              messages = parsed as Message[];
            } else {
              counters.messageNodesUnreadable += 1;
            }
          } catch {
            counters.messageNodesUnreadable += 1;
          }
          return {
            id: nr.id,
            messages,
            selectIndex: nr.select_index ?? 0,
          };
        });
      }
    } finally {
      nodeStmt.finalize();
    }

    const hasWorkspaceTable = Boolean(
      db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='pc_workspace'").get(),
    );
    const workspaces = hasWorkspaceTable
      ? (db.query("SELECT * FROM pc_workspace").all() as PcWorkspaceRow[])
      : undefined;

    const engineTables = readEngineTables(db) ?? undefined;

    return {
      conversations: metas,
      ...(workspaces !== undefined ? { workspaces } : {}),
      ...(engineTables !== undefined ? { engineTables } : {}),
    };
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

function coerceLegacyAndroidMessageInPcZip(raw: unknown): Message | null {
  if (!isRecord(raw)) return null;
  const roleStr = typeof raw.role === "string" ? raw.role.toUpperCase() : "USER";
  const allowed: Message["role"][] = ["USER", "ASSISTANT", "SYSTEM", "TOOL"];
  const role: Message["role"] = (allowed as string[]).includes(roleStr)
    ? (roleStr as Message["role"])
    : "USER";
  return {
    id: typeof raw.id === "string" ? raw.id : Bun.randomUUIDv7(),
    role,
    parts: Array.isArray(raw.parts) ? (raw.parts as MessagePart[]) : [],
    annotations: Array.isArray(raw.annotations) ? (raw.annotations as JsonValue[]) : [],
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : null,
    modelId: typeof raw.modelId === "string" ? raw.modelId : null,
    ...(isRecord(raw.modelSnapshot) &&
    typeof raw.modelSnapshot.modelId === "string" &&
    typeof raw.modelSnapshot.displayName === "string"
      ? {
          modelSnapshot: {
            modelId: raw.modelSnapshot.modelId,
            displayName: raw.modelSnapshot.displayName,
          },
        }
      : {}),
    usage: (raw.usage ?? null) as JsonValue | null,
    ...(raw.lastUsage !== undefined ? { lastUsage: (raw.lastUsage ?? null) as JsonValue | null } : {}),
    ...(typeof raw.generationTimeMs === "number" ? { generationTimeMs: raw.generationTimeMs } : {}),
    ...(typeof raw.stepCount === "number" ? { stepCount: raw.stepCount } : {}),
    ...(raw.isContextCheckpoint === true ? { isContextCheckpoint: true } : {}),
    translation: typeof raw.translation === "string" ? raw.translation : null,
  };
}

/**
 * 兜底读取极早期 `v1.5.0`（尚未引入 `pc_conversations.db`）的 PC 备份包内 `rikka_hub.db`。
 * 注意：先删跨架构 `-shm` 并以读写模式执行 `wal_checkpoint(TRUNCATE)`，再读取会话并把安卓 upload URL 映射回原 `fileId`。
 */
function readTransitionalRikkaHubDbInPcZip(
  stagingDir: string,
  dbPath: string,
  backupNameToOldId: ReadonlyMap<string, number>,
  counters: RestoreDegradationCounters,
): RestoreConversationsPlan {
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
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* 单文件库无 WAL 时忽略 */
    }
    const convRows = db.query("SELECT * FROM ConversationEntity ORDER BY update_at DESC").all() as Record<
      string,
      unknown
    >[];
    const nodeStmt = db.prepare(
      "SELECT * FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC",
    );
    const conversations: Conversation[] = [];
    try {
      for (const row of convRows) {
        const convId = String(row.id ?? "").trim();
        if (!convId) continue;
        const nodeRows = nodeStmt.all(convId) as Record<string, unknown>[];
        const nodes: MessageNode[] = nodeRows.map((nr) => {
          let rawList: unknown[] = [];
          try {
            const parsed = JSON.parse(typeof nr.messages === "string" ? nr.messages : "[]");
            if (Array.isArray(parsed)) rawList = parsed;
            else counters.messageNodesUnreadable += 1;
          } catch {
            counters.messageNodesUnreadable += 1;
          }
          const messages = rawList
            .map(coerceLegacyAndroidMessageInPcZip)
            .filter((m): m is Message => m !== null)
            .map((m) => ({
              ...m,
              parts: rewriteAndroidFileUrlsDeep(
                m.parts as unknown as JsonValue,
                backupNameToOldId as Map<string, number>,
              ) as unknown as MessagePart[],
            }));
          return {
            id: String(nr.id ?? Bun.randomUUIDv7()),
            messages,
            selectIndex: typeof nr.select_index === "number" ? nr.select_index : 0,
          };
        });

        const parseStrArr = (raw: unknown): string[] => {
          try {
            const parsed = JSON.parse(typeof raw === "string" && raw ? raw : "[]");
            return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
          } catch {
            return [];
          }
        };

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

        conversations.push({
          id: convId,
          assistantId: String(row.assistant_id ?? DEFAULT_ASSISTANT_ID) || DEFAULT_ASSISTANT_ID,
          systemPrompt: row.custom_system_prompt ? String(row.custom_system_prompt) : null,
          title: String(row.title ?? ""),
          messages: nodes,
          chatSuggestions: parseStrArr(row.suggestions),
          isPinned: row.is_pinned === 1 || row.is_pinned === true,
          createAt: Number(row.create_at ?? Date.now()),
          updateAt: Number(row.update_at ?? Date.now()),
          modeInjectionIds: parseStrArr(row.mode_injection_ids),
          lorebookIds: parseStrArr(row.lorebook_ids),
          extensionSelection,
        });
      }
    } finally {
      nodeStmt.finalize();
    }
    return { conversations };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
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
 * 全程零全局副作用，可直接单测或交由 `restore-committer` 原子执行。
 */
export function buildPcSnapshotRestorePlan(
  staged: StagedPcSnapshot,
  liveContext: PcRestoreLiveContext,
): RestorePlan {
  const { scope, stagingDir, rawManifest } = staged;
  const filesDirPath = liveContext.filesDirPath ?? filesDir;
  const wallpapersDirPath = liveContext.wallpapersDirPath ?? resolveWallpapersDir();
  const counters = newRestoreDegradationCounters();

  const incoming = (isRecord(rawManifest.state) ? rawManifest.state : rawManifest) as Partial<State> &
    Record<string, unknown>;
  if (!isRecord(incoming.settings)) {
    throw new Error("Invalid pc-backup.json: missing state.settings");
  }

  // 1) 归一化设置与迁移标记（纯函数：不触碰全局 state，完整保留 Model 负向模态墓碑）
  const rawMigrations = Array.isArray(incoming.appliedMigrations)
    ? incoming.appliedMigrations.filter((x): x is string => typeof x === "string")
    : [];
  const seededMigrations = uniqueStrings([...rawMigrations, ...RESTORE_GUARANTEED_MIGRATIONS]);
  const normalizedTempState = normalizeState({
    settings: structuredClone(incoming.settings) as Settings,
    appliedMigrations: seededMigrations,
    generatedImages: scope.effectiveDb && Array.isArray(incoming.generatedImages)
      ? (structuredClone(incoming.generatedImages) as GeneratedImage[])
      : [],
    imageSessions: scope.effectiveDb && Array.isArray(incoming.imageSessions)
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

  // 2) DATABASE 域解析（会话/工作区/引擎表 + 三文件记忆 + 画室账本 + 安卓旁车）
  let rawConversationsPlan: RestoreConversationsPlan | null = null;
  let memoryPlan: RestoreMemoryPlan | null = null;
  let rawGeneratedImages: GeneratedImage[] | null = null;
  let rawImageSessions: ImageCreationSession[] | null = null;
  let androidSidecarAction: RestorePlan["androidSidecarAction"] = { kind: "keep" };

  if (scope.effectiveDb) {
    if (Array.isArray(incoming.conversations)) {
      rawConversationsPlan = {
        conversations: structuredClone(incoming.conversations) as Conversation[],
      };
    } else {
      const pcDumpPath = join(stagingDir, "pc_conversations.db");
      const rikkaDbPath = join(stagingDir, "rikka_hub.db");
      if (existsSync(pcDumpPath)) {
        try {
          rawConversationsPlan = readPcConversationsDumpFile(pcDumpPath, counters);
        } catch (dumpErr) {
          counters.dbReadError = dumpErr instanceof Error ? dumpErr.message : String(dumpErr);
          rawConversationsPlan = null;
          reportError(
            "backup",
            "error",
            "备份内桌面端会话库读取失败，仅恢复了设置与其余可用数据",
            dumpErr,
            "pc_db_unreadable",
          );
        }
      } else if (existsSync(rikkaDbPath)) {
        try {
          rawConversationsPlan = liveContext.fallbackAndroidDbReader
            ? liveContext.fallbackAndroidDbReader(rikkaDbPath, stagingDir, counters)
            : readTransitionalRikkaHubDbInPcZip(stagingDir, rikkaDbPath, backupNameToOldId, counters);
        } catch (dbErr) {
          counters.dbReadError = dbErr instanceof Error ? dbErr.message : String(dbErr);
          rawConversationsPlan = null;
          reportError(
            "backup",
            "error",
            "备份内会话数据库读取失败，仅恢复了设置与其余可用数据",
            dbErr,
            "android_db_unreadable",
          );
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

  // 3) 收集本次恢复载荷中实际引用的全部 oldId（确保无任何裸 oldId 漏网劫持目标机同号文件）
  const referencedOldIds = collectAllPcFileRefs(normalizedTempState.settings);
  if (rawConversationsPlan) {
    collectAllPcFileRefs(rawConversationsPlan.conversations, referencedOldIds);
    if (rawConversationsPlan.engineTables) {
      for (const s of rawConversationsPlan.engineTables.sessions) {
        collectAllPcFileRefs(s.header, referencedOldIds);
      }
      for (const e of rawConversationsPlan.engineTables.entries) {
        collectAllPcFileRefs(e.payload, referencedOldIds);
      }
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

  if (!scope.effectiveFiles) {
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
  } else if (!scope.effectiveDb) {
    // ── 分支 B：[false, true]（设置 + 文件资产：保留本机账本，优先原地治愈虚条目 + 追加新文件）──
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
      // 仅对 v1.5.0~v9 的 v2 老包兜底扫描未在 state.files 登记的裸 upload/ 条目；
      // v3 双轨包在 state.files 中权威枚举全部 PC 附件，其余 upload/<stem>_c<k>.<ext> 为 Android 独立持有域副本，跳过防膨胀。
      if (!(Number(rawManifest.version) >= 3)) {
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
    // 注意：若上方会话库读取失败（rawConversationsPlan === null），本机旧会话将被保留，
    // 此时必须保留本机现有 files 账本以免把保留下来的本机会话图片误删！
    const preserveLocalFilesDueToDbFailure =
      rawConversationsPlan === null && staged.inspection.hasDatabase;
    nextFiles = preserveLocalFilesDueToDbFailure
      ? liveContext.liveState.files.map((f) => ({ ...f }))
      : [];
    const usedLedgerIds = new Set<number>(nextFiles.map((f) => f.id));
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

  // 5) 执行全栈 7 处引用重映射 + pc_engine_entry 双门禁条件重封存
  const nextSettings = remapPcFileRefsInJson(normalizedTempState.settings, oldIdToNewId);

  let finalConversationsPlan: RestoreConversationsPlan | null = null;
  let conversationsImported = 0;
  if (rawConversationsPlan) {
    const remapped = remapConversationsAndResealEngineTables(
      rawConversationsPlan.conversations,
      rawConversationsPlan.engineTables,
      oldIdToNewId,
    );
    finalConversationsPlan = {
      conversations: remapped.conversations,
      ...(rawConversationsPlan.workspaces !== undefined ? { workspaces: rawConversationsPlan.workspaces } : {}),
      ...(remapped.engineTables !== undefined ? { engineTables: remapped.engineTables } : {}),
    };
    conversationsImported = remapped.conversations.length;
  }

  let studioPlan: RestoreStudioPlan | null = null;
  if (scope.effectiveDb && rawGeneratedImages) {
    let remappedImages = remapGeneratedImagesLedger(rawGeneratedImages, oldIdToNewId);
    // 兼容早期双写过 chat 图进画室账本的旧备份：若本次有会话数据，按会话消息幂等去重防重影
    if (finalConversationsPlan) {
      const chatFileIds = new Set<number>();
      const chatMsgKeys = new Set<string>();
      for (const conv of finalConversationsPlan.conversations) {
        for (const node of conv.messages ?? []) {
          for (const msg of node.messages ?? []) {
            chatMsgKeys.add(`${conv.id}\u0000${msg.id}`);
            collectAllPcFileRefs(msg.parts, chatFileIds);
          }
        }
      }
      remappedImages = remappedImages.filter((img) => {
        if (img.origin?.surface !== "chat") return true;
        if (typeof img.fileId === "number" && img.fileId > 0 && chatFileIds.has(img.fileId)) return false;
        if (
          img.origin.conversationId &&
          img.origin.messageId &&
          chatMsgKeys.has(`${img.origin.conversationId}\u0000${img.origin.messageId}`)
        ) {
          return false;
        }
        return true;
      });
    } else {
      // 无本次会话替换时由提交器在活库就绪后按需走 pruneDuplicatedChatImagesFromStudioLedger
      void pruneDuplicatedChatImagesFromStudioLedger;
    }

    let nextGeneratedImageId = Math.max(
      1,
      typeof incoming.nextGeneratedImageId === "number" ? Math.trunc(incoming.nextGeneratedImageId) : 1,
      liveContext.liveState.nextGeneratedImageId ?? 1,
    );
    for (const img of remappedImages) {
      const numId = Number(img.id);
      if (Number.isFinite(numId) && numId + 1 > nextGeneratedImageId) {
        nextGeneratedImageId = Math.trunc(numId) + 1;
      }
    }
    studioPlan = {
      generatedImages: remappedImages,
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

  if (scope.effectiveFiles) {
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

  const allowOrphanFileGc =
    scope.effectiveDb &&
    scope.effectiveFiles &&
    !(staged.inspection.hasDatabase && finalConversationsPlan === null);

  const warnings = buildRestoreWarnings(counters);

  return {
    source: staged.source,
    format: "pc-zip",
    scope,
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
