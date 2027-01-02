// backup/android-codec/room-v36-builder.ts — 纯净 Room v36 (14 表) 建库器与双轨导出挂钩
//
// 核心契约（第六章 §6.3，彻底终结二进制僵尸库 `rikka_hub_cached.db`）：
//   1. 单一事实源：100% 从 `android-schema-v36.json` (`version: 36`, `identityHash: "8f4773902922a17974986d8e4646c090"`)
//      全新建库，开启 `PRAGMA foreign_keys = ON`；
//   2. `ConversationEntity` 严格契约：
//      - `preview`：调用 `computeAndroidConversationPreview`（跳过 `isContextCheckpoint`、去 Markdown、截 100 字 + `replaceLoneSurrogates`）；
//      - `config`：未固定配置时**必须写空串 `""`**（严禁写 `"null"`，根治 D-9 反序列化崩溃）；有旁车或 `extensionSelection` 时输出合法 `ConversationConfig`；
//      - `folder_id`：校验存在于本次写入的 `conversation_folder` 表，否则置 `""`；
//   3. 附件按持有域物理隔离（根治 P1-8）：
//      - 追踪 `"settings"` 与每个 `"conv:<id>"` 持有域对 `fileId` 的引用；
//      - 若同一 `fileId` 被多个持有域共享，首个持有域沿用主 `upload/<backupName>`，后续会话派生独立 `<stem>_c<k>.<ext>`
//        物理副本写入 ZIP `upload/`，并仅改写该会话的 `message_node.messages` URL，杜绝手机端删单会话物理误删共享图；
//   4. 旁车 10 表外键自洽回填 + 新鲜 `managed_files` 表生成 + `PRAGMA foreign_key_check` 零容忍断言 + `VACUUM INTO` 单文件输出（无 `-wal/-shm`）。

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  DEFAULT_ASSISTANT_ID,
  flushConvDirtyNow,
  getConversationsDb,
  loadConversationNodesFromDb,
} from "../../conversations";
import { listAllConversationMetas } from "../../conversations/read-queries";
import { androidSidecarPath } from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import { ANDROID_REASONING_LEVELS } from "../../foundation/types/android-contract";
import type { Conversation, JsonValue, MessageNode } from "../../foundation/types";
import type { Settings } from "../../foundation/types/settings";
import { isRecord, uniqueStrings } from "../../foundation/utils";
import { memoryStore } from "../../memory";
import { reportError } from "../../observability/app-errors";
import { deriveDomainCopyUploadName } from "../archive/path-safety";
import type { AndroidExportTrackContext } from "../commit/export-orchestrator";
import { collectAllPcFileRefs } from "../pc-snapshot/file-id-remap";
import type { PcUploadExportPlan, StagedUploadAttachment } from "../pc-snapshot/snapshot-export";
import androidSchemaV36 from "./android-schema-v36.json";
import { replaceLoneSurrogates } from "./json-migrator";
import { buildAndroidMemoryFilesFromPc } from "./memory-bridge";
import {
  computeAndroidConversationPreview,
  encodePcMessageForAndroid,
  isValidUuid,
  materializeWorkspaceCompactionForAndroidNodes,
  rewritePcUrlsToAndroidUpload,
  toDeterministicUuid,
  toDeterministicUuidOrNull,
} from "./message-codec";
import { encodeSettingsForAndroid } from "./settings-contracts";
import { readAndroidSidecar, type AndroidSidecarData } from "./sidecar-store";

interface RoomSchemaFieldSpec {
  columnName: string;
  affinity: string;
  notNull?: boolean;
  defaultValue?: string;
}

interface RoomSchemaSpec {
  database: {
    version: number;
    identityHash: string;
    entities: Array<{
      tableName: string;
      createSql: string;
      fields?: RoomSchemaFieldSpec[];
      indices?: Array<{ name: string; createSql: string }>;
    }>;
    setupQueries?: string[];
  };
}

function parseSqliteDefaultLiteral(rawDefault: string, affinity: string): string | number {
  const trimmed = rawDefault.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith("'") ? inner.replace(/''/g, "'") : inner;
  }
  if (affinity === "INTEGER" || affinity === "REAL") {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

const ROOM_V36_COLUMN_META: ReadonlyMap<
  string,
  ReadonlyMap<string, { notNull: boolean; hasDefault: boolean; defaultLiteral: string | number | null }>
> = (() => {
  const spec = (androidSchemaV36 as unknown as RoomSchemaSpec).database;
  const tableMap = new Map<
    string,
    Map<string, { notNull: boolean; hasDefault: boolean; defaultLiteral: string | number | null }>
  >();
  for (const entity of spec.entities) {
    const colMap = new Map<
      string,
      { notNull: boolean; hasDefault: boolean; defaultLiteral: string | number | null }
    >();
    for (const f of entity.fields ?? []) {
      const hasDefault = typeof f.defaultValue === "string" && f.defaultValue !== "undefined";
      colMap.set(f.columnName, {
        notNull: f.notNull === true,
        hasDefault,
        defaultLiteral: hasDefault ? parseSqliteDefaultLiteral(f.defaultValue!, f.affinity) : null,
      });
    }
    tableMap.set(entity.tableName, colMap);
  }
  return tableMap;
})();

export interface ExtraDomainUploadCopy {
  fileId: number;
  srcPath: string;
  copyUploadName: string;
  originalDisplayName: string;
  mime: string;
  size: number;
}

export interface BuildRoomV36Options {
  targetDbPath: string;
  nativeSettings: Settings;
  uploadPlan: PcUploadExportPlan;
  includeFilesInZip: boolean;
  sidecar?: AndroidSidecarData | null;
  /** 可选注入自定义会话加载器（默认从活库流式逐会话读取）。 */
  conversationsOverride?: readonly Conversation[];
}

export interface BuildRoomV36Result {
  downgradedParts: number;
  conversationCount: number;
  memoryFileCount: number;
  extraUploadCopies: ExtraDomainUploadCopy[];
}

function buildConversationConfigJson(
  conv: Conversation,
  sidecarExtra?: Record<string, JsonValue>,
): string {
  const rawSidecarCfg =
    sidecarExtra && typeof sidecarExtra.config === "string" && sidecarExtra.config.trim()
      ? (() => {
          try {
            const parsed = JSON.parse(sidecarExtra.config);
            return isRecord(parsed) ? parsed : null;
          } catch {
            return null;
          }
        })()
      : sidecarExtra && isRecord(sidecarExtra.configObj)
        ? sidecarExtra.configObj
        : null;

  const ext = conv.extensionSelection;
  if (!rawSidecarCfg && !ext) {
    // 铁律（修复 D-9）：未绑定会话配置时必须写空串 ""，严禁写 "null"！
    return "";
  }

  const base = rawSidecarCfg ?? {};
  const chatModelId = isValidUuid(base.chatModelId) ? String(base.chatModelId).trim() : null;
  const rawReasoning =
    typeof base.reasoningLevel === "string" ? base.reasoningLevel.trim().toLowerCase() : "auto";
  const reasoningLevel = ANDROID_REASONING_LEVELS.has(rawReasoning) ? rawReasoning : "auto";

  const rawMcpList = ext?.mcpServers ?? (Array.isArray(base.mcpServers) ? base.mcpServers : []);
  const mcpServers = uniqueStrings(
    rawMcpList
      .map((x) => (typeof x === "string" ? x.trim() : ""))
      .filter((x) => isValidUuid(x)),
  );

  const rawSkills = ext?.enabledSkills ?? (Array.isArray(base.enabledSkills) ? base.enabledSkills : []);
  const enabledSkills = uniqueStrings(
    rawSkills.filter((x): x is string => typeof x === "string" && x.trim() !== ""),
  );

  const extraWorkspaceIds = Array.isArray(base.extraWorkspaceIds)
    ? uniqueStrings(
        base.extraWorkspaceIds
          .map((x) => (typeof x === "string" ? x.trim() : ""))
          .filter((x) => isValidUuid(x)),
      )
    : [];

  const configObj = {
    chatModelId,
    reasoningLevel,
    enableWebSearch: base.enableWebSearch === true,
    builtInSearch: base.builtInSearch === true,
    mcpServers,
    workspaceId: isValidUuid(base.workspaceId) ? String(base.workspaceId).trim() : null,
    extraWorkspaceIds,
    enabledSkills,
  };

  return replaceLoneSurrogates(JSON.stringify(configObj));
}

function insertSidecarRowsFiltered(
  db: Database,
  tableName: string,
  columns: readonly string[],
  rows: readonly Record<string, JsonValue>[] | undefined,
  predicate?: (row: Record<string, JsonValue>) => boolean,
  onInserted?: (row: Record<string, JsonValue>) => void,
): number {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const tableMeta = ROOM_V36_COLUMN_META.get(tableName);
  const colList = columns.map((c) => `\`${c}\``).join(", ");
  const placeholders = columns.map(() => "?").join(", ");
  const stmt = db.prepare(`INSERT OR IGNORE INTO \`${tableName}\` (${colList}) VALUES (${placeholders})`);
  let inserted = 0;
  try {
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (predicate && !predicate(row)) continue;
      let missingRequiredWithoutDefault = false;
      const vals = columns.map((col) => {
        const v = row[col];
        if (v === undefined || v === null) {
          const colSpec = tableMeta?.get(col);
          if (colSpec?.notNull) {
            if (colSpec.hasDefault) return colSpec.defaultLiteral;
            missingRequiredWithoutDefault = true;
            return null;
          }
          return null;
        }
        if (typeof v === "boolean") return v ? 1 : 0;
        if (typeof v === "string") return replaceLoneSurrogates(v);
        if (typeof v === "number") return Number.isFinite(v) ? v : 0;
        return replaceLoneSurrogates(JSON.stringify(v));
      });
      if (missingRequiredWithoutDefault) continue;
      const res = stmt.run(...(vals as Array<string | number | null>));
      if (res.changes > 0) {
        inserted += 1;
        onInserted?.(row);
      }
    }
  } finally {
    stmt.finalize();
  }
  return inserted;
}

/**
 * 构建完整自洽、单文件无 `-wal/-shm` 的 Android Room v36 `rikka_hub.db`。
 */
export function buildCleanAndroidRoomV36Db(options: BuildRoomV36Options): BuildRoomV36Result {
  const schema = (androidSchemaV36 as unknown as RoomSchemaSpec).database;
  const sidecar = options.sidecar ?? null;
  const counter = { downgraded: 0 };
  const nowMs = Date.now();

  // 先登记 settings 持有域已占用的主附件 fileId，后续会话再引用同一 fileId 时分配独立 `<stem>_c<k>.<ext>` 副本
  const claimedFileIds = collectAllPcFileRefs(options.nativeSettings);
  const copySeqByFileId = new Map<number, number>();
  const usedNamesLower = new Set<string>(options.uploadPlan.usedUploadNamesLower);
  const attachmentById = new Map<number, StagedUploadAttachment>();
  for (const att of options.uploadPlan.attachments) {
    attachmentById.set(att.fileId, att);
  }
  const extraUploadCopies: ExtraDomainUploadCopy[] = [];

  const memDb = new Database(":memory:");
  try {
    memDb.exec("PRAGMA foreign_keys = ON");
    memDb.exec(`PRAGMA user_version = ${Number(schema.version)}`);
    memDb.exec("CREATE TABLE android_metadata (locale TEXT)");
    memDb.prepare("INSERT INTO android_metadata VALUES (?)").run("en_US");

    for (const q of schema.setupQueries ?? []) {
      memDb.exec(q);
    }
    for (const entity of schema.entities) {
      memDb.exec(entity.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
      for (const idx of entity.indices ?? []) {
        memDb.exec(idx.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
      }
    }

    // 1) 回填 conversation_folder 与 workspaces（无外键依赖）
    const validFolderIds = new Set<string>();
    insertSidecarRowsFiltered(
      memDb,
      "conversation_folder",
      ["id", "assistant_id", "name", "sort_index", "create_at"],
      sidecar?.tables?.conversationFolders,
      (row) => {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        const aid = typeof row.assistant_id === "string" ? row.assistant_id.trim() : "";
        return isValidUuid(id) && isValidUuid(aid) && typeof row.name === "string";
      },
      (row) => {
        validFolderIds.add(String(row.id).trim());
      },
    );

    const seenWorkspaceRoots = new Set<string>();
    insertSidecarRowsFiltered(
      memDb,
      "workspaces",
      [
        "id",
        "name",
        "root",
        "shell_status",
        "created_at",
        "updated_at",
        "last_access_at",
        "tool_approvals",
        "shell_compatibility_mode",
        "type",
        "ssh_config",
        "storage_mounts",
        "sandbox_config",
        "sandbox_id",
      ],
      sidecar?.tables?.workspaces,
      (row) => {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        const root = typeof row.root === "string" ? row.root.trim() : "";
        return isValidUuid(id) && Boolean(root) && !seenWorkspaceRoots.has(root);
      },
      (row) => {
        seenWorkspaceRoots.add(String(row.root).trim());
      },
    );

    // 2) 写入 ConversationEntity + message_node
    const insertConv = memDb.prepare(
      `INSERT OR REPLACE INTO \`ConversationEntity\` (
        \`id\`, \`assistant_id\`, \`title\`, \`nodes\`, \`create_at\`, \`update_at\`,
        \`suggestions\`, \`is_pinned\`, \`custom_system_prompt\`, \`mode_injection_ids\`,
        \`lorebook_ids\`, \`workspace_cwd\`, \`folder_id\`, \`config\`, \`preview\`
      ) VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertNode = memDb.prepare(
      `INSERT OR REPLACE INTO \`message_node\` (
        \`id\`, \`conversation_id\`, \`node_index\`, \`messages\`, \`select_index\`
      ) VALUES (?, ?, ?, ?, ?)`,
    );

    const survivingConvIds = new Set<string>();
    const survivingNodePairs = new Set<string>();

    flushConvDirtyNow();
    const liveDb = getConversationsDb();
    const metas: readonly Conversation[] =
      options.conversationsOverride ?? (liveDb ? listAllConversationMetas(liveDb) : []);

    const writeConvsTxn = memDb.transaction(() => {
      for (const conv of metas) {
        const convId = toDeterministicUuidOrNull(conv.id);
        if (!convId) continue;

        const rawNodes: MessageNode[] = options.conversationsOverride
          ? (conv.messages ?? [])
          : liveDb
            ? loadConversationNodesFromDb(liveDb, conv.id)
            : [];

        const exportNodes = materializeWorkspaceCompactionForAndroidNodes(
          rawNodes,
          conv.engineCompactions,
        );

        // 按本会话持有域构建专属 fileId → uploadName 映射（跨持有域碰撞时派生 _c<k> 独立副本）
        const convRefs = collectAllPcFileRefs(exportNodes);
        const convUploadMap = new Map<number, string>();
        for (const fid of convRefs) {
          const primaryName = options.uploadPlan.primaryUploadNameById.get(fid);
          if (!primaryName) continue;
          if (!claimedFileIds.has(fid)) {
            claimedFileIds.add(fid);
            convUploadMap.set(fid, primaryName);
          } else if (options.includeFilesInZip && attachmentById.has(fid)) {
            const att = attachmentById.get(fid)!;
            const nextSeq = (copySeqByFileId.get(fid) ?? 0) + 1;
            copySeqByFileId.set(fid, nextSeq);
            const copyName = deriveDomainCopyUploadName(primaryName, nextSeq, usedNamesLower);
            convUploadMap.set(fid, copyName);
            extraUploadCopies.push({
              fileId: fid,
              srcPath: att.srcPath,
              copyUploadName: copyName,
              originalDisplayName: att.fileName,
              mime: att.mime,
              size: att.size,
            });
          } else {
            // 未勾选 FILES 仅导出轻量 DATABASE 时，不产出物理文件，复用主 URI 名即可
            convUploadMap.set(fid, primaryName);
          }
        }

        const convExtra = sidecar?.conversationExtras?.[conv.id] ?? sidecar?.conversationExtras?.[convId];
        const rawFolderId =
          convExtra && typeof convExtra.folder_id === "string" ? convExtra.folder_id.trim() : "";
        const folderId = rawFolderId && validFolderIds.has(rawFolderId) ? rawFolderId : "";
        const workspaceCwd =
          convExtra && typeof convExtra.workspace_cwd === "string" ? convExtra.workspace_cwd : "";
        const assistantId = toDeterministicUuid(conv.assistantId, DEFAULT_ASSISTANT_ID);

        const filterUuidListJson = (ids: readonly string[] | undefined): string =>
          JSON.stringify(
            uniqueStrings(
              (ids ?? [])
                .map((x) => toDeterministicUuidOrNull(x) ?? "")
                .filter((x) => isValidUuid(x)),
            ),
          );

        const preview = computeAndroidConversationPreview(exportNodes);
        const configJson = buildConversationConfigJson(conv, convExtra);

        insertConv.run(
          convId,
          assistantId,
          replaceLoneSurrogates(conv.title || ""),
          Math.trunc(conv.createAt || nowMs),
          Math.trunc(conv.updateAt || nowMs),
          replaceLoneSurrogates(JSON.stringify(conv.chatSuggestions ?? [])),
          conv.isPinned ? 1 : 0,
          replaceLoneSurrogates(conv.systemPrompt ?? ""),
          filterUuidListJson(conv.modeInjectionIds),
          filterUuidListJson(conv.lorebookIds),
          replaceLoneSurrogates(workspaceCwd),
          folderId,
          configJson,
          preview,
        );
        survivingConvIds.add(convId);

        let nodeIdx = 0;
        for (const node of exportNodes) {
          if (!node || !Array.isArray(node.messages) || node.messages.length === 0) continue;
          const nodeId = toDeterministicUuid(node.id);
          const encodedMsgs = node.messages.map((m) => encodePcMessageForAndroid(m, counter));
          let messagesJson = replaceLoneSurrogates(JSON.stringify(encodedMsgs));
          if (convUploadMap.size > 0) {
            messagesJson = rewritePcUrlsToAndroidUpload(messagesJson, convUploadMap);
          }
          const selectIndex =
            typeof node.selectIndex === "number" &&
            node.selectIndex >= 0 &&
            node.selectIndex < encodedMsgs.length
              ? Math.trunc(node.selectIndex)
              : 0;
          insertNode.run(nodeId, convId, nodeIdx, messagesJson, selectIndex);
          survivingNodePairs.add(`${convId}:${nodeId}`);
          nodeIdx += 1;
        }
      }
    });

    try {
      writeConvsTxn();
    } finally {
      insertConv.finalize();
      insertNode.finalize();
    }

    // 3) 写入 memory_file（Room v28~v36 多文件 Markdown 记忆，集合差无损往返 + /profile.md 生成）
    const validAssistantIds = new Set<string>(["__global__"]);
    for (const a of options.nativeSettings.assistants ?? []) {
      if (a && typeof a.id === "string" && a.id.trim()) {
        validAssistantIds.add(a.id.trim());
        const detId = toDeterministicUuidOrNull(a.id);
        if (detId) validAssistantIds.add(detId);
      }
    }
    const flatMemories = memoryStore.exportFlat();
    const memoryFiles = buildAndroidMemoryFilesFromPc(
      flatMemories,
      sidecar?.memoryFiles,
      nowMs,
      validAssistantIds,
    );
    if (memoryFiles.length > 0) {
      const insertMem = memDb.prepare(
        "INSERT OR REPLACE INTO `memory_file` (`assistant_id`, `path`, `content`, `updated_at`) VALUES (?, ?, ?, ?)",
      );
      const memTxn = memDb.transaction(() => {
        for (const mf of memoryFiles) {
          insertMem.run(
            mf.assistantId,
            mf.path,
            replaceLoneSurrogates(mf.content),
            mf.updatedAt,
          );
        }
      });
      try {
        memTxn();
      } finally {
        insertMem.finalize();
      }
    }

    // 4) 外键过滤回填其余旁车表
    insertSidecarRowsFiltered(
      memDb,
      "memory_consolidation",
      ["conversation_id", "consolidated_at"],
      sidecar?.tables?.memoryConsolidations,
      (row) =>
        typeof row.conversation_id === "string" && survivingConvIds.has(row.conversation_id),
    );

    const seenFavRefKeys = new Set<string>();
    insertSidecarRowsFiltered(
      memDb,
      "favorites",
      ["id", "type", "ref_key", "ref_json", "snapshot_json", "meta_json", "created_at", "updated_at"],
      sidecar?.tables?.favorites,
      (row) => {
        const refKey = typeof row.ref_key === "string" ? row.ref_key : "";
        if (!refKey || seenFavRefKeys.has(refKey)) return false;
        if (row.type === "node") {
          // NodeFavoriteAdapter.buildRefKey = "node:<convId>:<nodeId>"
          const parts = refKey.split(":");
          if (parts.length >= 3) {
            const pairKey = `${parts[1]}:${parts[2]}`;
            if (!survivingNodePairs.has(pairKey)) return false;
          }
        }
        seenFavRefKeys.add(refKey);
        return true;
      },
    );

    const validMediaSessionIds = new Set<string>();
    insertSidecarRowsFiltered(
      memDb,
      "media_creation_session",
      ["id", "title", "draft", "create_at", "update_at"],
      sidecar?.tables?.mediaCreationSessions,
      (row) => {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        return Boolean(id);
      },
      (row) => {
        validMediaSessionIds.add(String(row.id).trim());
      },
    );

    const validMediaNodeIds = new Set<string>();
    insertSidecarRowsFiltered(
      memDb,
      "media_creation_node",
      ["id", "session_id", "selected_record_id", "create_at"],
      sidecar?.tables?.mediaCreationNodes,
      (row) => {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        const sid = typeof row.session_id === "string" ? row.session_id.trim() : "";
        return Boolean(id && validMediaSessionIds.has(sid));
      },
      (row) => {
        validMediaNodeIds.add(String(row.id).trim());
      },
    );

    insertSidecarRowsFiltered(
      memDb,
      "media_creation_record",
      [
        "id",
        "session_id",
        "node_id",
        "provider_id",
        "provider_name",
        "model_id",
        "kind",
        "prompt",
        "params",
        "inputs",
        "status",
        "task_id",
        "error",
        "outputs",
        "create_at",
        "update_at",
      ],
      sidecar?.tables?.mediaCreationRecords,
      (row) => {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        const sid = typeof row.session_id === "string" ? row.session_id.trim() : "";
        const nid = typeof row.node_id === "string" ? row.node_id.trim() : "";
        return Boolean(id && validMediaSessionIds.has(sid) && validMediaNodeIds.has(nid));
      },
    );

    insertSidecarRowsFiltered(
      memDb,
      "GenMediaEntity",
      ["path", "model_id", "prompt", "create_at", "type", "source_paths"],
      sidecar?.tables?.genMedia,
      (row) => typeof row.path === "string" && row.path.trim() !== "",
    );

    insertSidecarRowsFiltered(
      memDb,
      "translation_history",
      ["id", "source_text", "translated_text", "target_language", "model_id", "create_at"],
      sidecar?.tables?.translationHistory,
      (row) => typeof row.id === "string" && row.id.trim() !== "",
    );

    insertSidecarRowsFiltered(
      memDb,
      "usage_record",
      [
        "created_at",
        "source",
        "provider_id",
        "model_id",
        "model_name",
        "assistant_id",
        "conversation_id",
        "prompt_tokens",
        "completion_tokens",
        "cached_tokens",
      ],
      sidecar?.tables?.usageRecords,
      (row) => typeof row.source === "string",
    );

    // 5) 动态生成新鲜 `managed_files` 表（与本次打入 `upload/` 的全部主附件 + 跨持有域副本 1:1 对齐）
    if (options.includeFilesInZip) {
      const insertManaged = memDb.prepare(
        `INSERT OR IGNORE INTO \`managed_files\` (
          \`folder\`, \`relative_path\`, \`display_name\`, \`mime_type\`, \`size_bytes\`, \`created_at\`, \`updated_at\`
        ) VALUES ('upload', ?, ?, ?, ?, ?, ?)`,
      );
      const managedTxn = memDb.transaction(() => {
        for (const att of options.uploadPlan.attachments) {
          insertManaged.run(
            `upload/${att.backupName}`,
            replaceLoneSurrogates(att.fileName || att.backupName),
            att.mime || "application/octet-stream",
            Math.max(0, Math.trunc(att.size || 0)),
            nowMs,
            nowMs,
          );
        }
        for (const extra of extraUploadCopies) {
          insertManaged.run(
            `upload/${extra.copyUploadName}`,
            replaceLoneSurrogates(extra.originalDisplayName || extra.copyUploadName),
            extra.mime || "application/octet-stream",
            Math.max(0, Math.trunc(extra.size || 0)),
            nowMs,
            nowMs,
          );
        }
      });
      try {
        managedTxn();
      } finally {
        insertManaged.finalize();
      }
    }

    // 6) 零容忍外键完整性校验
    const fkViolations = memDb.query("PRAGMA foreign_key_check").all();
    if (fkViolations.length > 0) {
      throw new Error(
        `Room v36 foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations[0])}`,
      );
    }

    // 7) `VACUUM INTO` 直接输出紧凑单文件 SQLite 库（无 `-wal`/`-shm` 残留，对齐 Android DatabaseBackup.kt）
    if (existsSync(options.targetDbPath)) {
      rmSync(options.targetDbPath, { force: true });
    }
    const escapedTarget = options.targetDbPath.replace(/'/g, "''");
    memDb.exec(`VACUUM INTO '${escapedTarget}'`);

    return {
      downgradedParts: counter.downgraded,
      conversationCount: survivingConvIds.size,
      memoryFileCount: memoryFiles.length,
      extraUploadCopies,
    };
  } finally {
    try {
      memDb.close(true);
    } catch {
      try {
        memDb.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 接入 `export-orchestrator.ts` 的 Android 兼容轨写入器：
 * 在同一个流式 `ZipWriter` 中写入 `settings.json`、按需写入 `rikka_hub.db`（Room v36）及跨持有域附件副本。
 */
export async function writeAndroidCompatTrackToZip(
  ctx: AndroidExportTrackContext & { sidecarFilePath?: string },
): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  const sidecar = readAndroidSidecar(ctx.sidecarFilePath ?? androidSidecarPath);
  const downgradeCounter = { downgraded: 0 };

  ctx.onProgress?.("正在编码 APP 端兼容设置 (settings.json)...", 14);
  const androidSettings = encodeSettingsForAndroid(ctx.nativeSettings, {
    sidecar,
    backupNameById: ctx.uploadPlan.primaryUploadNameById,
    downgradeCounter,
  });
  ctx.writer.addJson("settings.json", androidSettings);

  if (ctx.scope.includeDatabase) {
    ctx.onProgress?.("正在构建 APP 端兼容数据库 (Room v36)...", 28);
    const tmpDir = join(
      tempDir(),
      `rikkahub-roomv36-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const tmpDbPath = join(tmpDir, "rikka_hub.db");
    try {
      const built = buildCleanAndroidRoomV36Db({
        targetDbPath: tmpDbPath,
        nativeSettings: ctx.nativeSettings,
        uploadPlan: ctx.uploadPlan,
        includeFilesInZip: ctx.scope.includeFiles,
        sidecar,
      });
      downgradeCounter.downgraded += built.downgradedParts;
      if (existsSync(tmpDbPath)) {
        await ctx.writer.addFile("rikka_hub.db", tmpDbPath);
      }

      if (ctx.scope.includeFiles && built.extraUploadCopies.length > 0) {
        for (const copy of built.extraUploadCopies) {
          if (existsSync(copy.srcPath)) {
            await ctx.writer.addFile(`upload/${copy.copyUploadName}`, copy.srcPath);
          }
        }
      }
    } catch (err) {
      reportError(
        "backup",
        "error",
        "APP 端会话数据库 (rikka_hub.db) 构建失败，导出包恢复到手机将不含会话",
        err,
        "android_db_export_failed",
      );
      warnings.push("对话数据库(rikka_hub.db)生成失败，本备份恢复到 APP 端将不含会话");
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  if (downgradeCounter.downgraded > 0) {
    warnings.push(`${downgradeCounter.downgraded} 段内容 APP 端暂不支持，已在跨端备份中降级为占位文本`);
  }

  return { warnings };
}
