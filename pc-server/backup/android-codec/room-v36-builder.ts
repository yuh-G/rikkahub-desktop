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
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import {
  DEFAULT_ASSISTANT_ID,
  flushConvDirtyNow,
  getConversationsDb,
} from "../../conversations";
import { parseEngineCompactions } from "../../conversations/engine-compactions";
import { listAllConversationMetas } from "../../conversations/read-queries";
import { androidSidecarPath, conversationsDbPath } from "../../foundation/paths";
import { tempDir } from "../../foundation/platform";
import { ANDROID_REASONING_LEVELS } from "../../foundation/types/android-contract";
import type {
  Conversation,
  JsonValue,
  Message,
  MessageNode,
  PcMessageNodeRow,
} from "../../foundation/types";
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
  encodePcMessageForAndroid,
  extractSingleNodeAndroidPreview,
  isValidUuid,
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
  const hasSharedAndroidExt =
    ext !== null &&
    ext !== undefined &&
    (ext.mcpServers !== undefined || ext.enabledSkills !== undefined);
  if (!rawSidecarCfg && !hasSharedAndroidExt) {
    // 铁律（修复 D-9）：未绑定 Android 可识别的会话配置（或仅含桌面专属 enginePluginIds/mcpToolOverrides）时，
    // 必须写空串 ""，严禁写 "null" 或误把未固定的 mcpServers/enabledSkills 锁死为空数组 []！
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

function safeParseNodeMessagesForExport(raw: string): Message[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Message[]) : [];
  } catch {
    return [];
  }
}

/**
 * 轻量只读游标逆序定位工作区 `engineCompactions` 物化检查点（与 `materializeWorkspaceCompactionForAndroidNodes` 100% 数学等价）：
 * - 99% 普通对话（无 `engineCompactions`）零开销直接返回 `null`；
 * - 若会话内任何节点已含显式 `isContextCheckpoint === true`，立即短路返回 `null`；
 * - 否则按 `parsedRecords` 从新到旧挑出首个命中节点，返回 `(insertBeforeNodeId, checkpointNode)`，状态不足 1 KB。
 */
function resolveStreamingWorkspaceCompactionCheckpoint(
  convId: string,
  engineCompactions: Conversation["engineCompactions"],
  iterateNodes: () => Iterable<MessageNode>,
): { insertBeforeNodeId: string; checkpointNode: MessageNode } | null {
  if (!Array.isArray(engineCompactions) || engineCompactions.length === 0) {
    return null;
  }
  const parsedRecords = parseEngineCompactions(engineCompactions).filter(
    (r) => r.summary.trim().length > 0,
  );
  if (parsedRecords.length === 0) return null;

  const candidateCutIds = new Set<string>(parsedRecords.map((r) => r.cutMessageId));
  const firstHitNodeIdByCutMsgId = new Map<string, string>();
  let sawAnyNode = false;

  for (const node of iterateNodes()) {
    sawAnyNode = true;
    const msgs = node.messages ?? [];
    const active = msgs[node.selectIndex ?? 0] ?? msgs[0];
    if (active?.isContextCheckpoint === true) {
      return null;
    }
    for (const cid of candidateCutIds) {
      if (firstHitNodeIdByCutMsgId.has(cid)) continue;
      if (active?.id === cid || msgs.some((m) => m.id === cid)) {
        firstHitNodeIdByCutMsgId.set(cid, node.id);
      }
    }
  }

  if (!sawAnyNode || firstHitNodeIdByCutMsgId.size === 0) return null;

  for (let i = parsedRecords.length - 1; i >= 0; i -= 1) {
    const rec = parsedRecords[i]!;
    const hitNodeId = firstHitNodeIdByCutMsgId.get(rec.cutMessageId);
    if (!hitNodeId) continue;

    const createdAt =
      typeof rec.createdAt === "string" && rec.createdAt.trim()
        ? rec.createdAt.trim()
        : new Date().toISOString();

    return {
      insertBeforeNodeId: hitNodeId,
      checkpointNode: {
        id: toDeterministicUuid(`ws-compaction:${convId}:${rec.cutMessageId}`),
        selectIndex: 0,
        messages: [
          {
            id: toDeterministicUuid(`ws-compaction-msg:${convId}:${rec.cutMessageId}`),
            role: "USER",
            parts: [{ type: "text", text: rec.summary.trim() }],
            annotations: [],
            createdAt,
            finishedAt: createdAt,
            modelId: null,
            usage: null,
            translation: null,
            isContextCheckpoint: true,
          },
        ],
      },
    };
  }

  return null;
}

/**
 * 构建完整自洽、单文件无 `-wal/-shm` 的 Android Room v36 `rikka_hub.db`（磁盘工作库 + O(1) 逐节点游标流式版）。
 */
export async function buildCleanAndroidRoomV36Db(
  options: BuildRoomV36Options,
): Promise<BuildRoomV36Result> {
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

  mkdirSync(dirname(options.targetDbPath), { recursive: true });
  const workDbPath = join(
    dirname(options.targetDbPath),
    `rikka_hub.work-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.db`,
  );
  if (existsSync(workDbPath)) {
    rmSync(workDbPath, { force: true });
  }

  const workDb = new Database(workDbPath, { create: true, readwrite: true });
  try {
    workDb.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16384;
      PRAGMA foreign_keys = ON;
    `);
    workDb.exec(`PRAGMA user_version = ${Number(schema.version)}`);
    workDb.exec("CREATE TABLE android_metadata (locale TEXT)");
    const metaLocaleStmt = workDb.prepare("INSERT INTO android_metadata VALUES (?)");
    try {
      metaLocaleStmt.run("en_US");
    } finally {
      metaLocaleStmt.finalize();
    }

    for (const q of schema.setupQueries ?? []) {
      workDb.exec(q);
    }
    for (const entity of schema.entities) {
      workDb.exec(entity.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
      for (const idx of entity.indices ?? []) {
        workDb.exec(idx.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
      }
    }

    // 1) 回填 conversation_folder 与 workspaces（无外键依赖）
    const validFolderIds = new Set<string>();
    insertSidecarRowsFiltered(
      workDb,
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
      workDb,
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

    // 2) 逐节点游标流式写入 ConversationEntity + message_node（微事务分批 + 独立只读 MVCC 快照连接）
    const insertConv = workDb.prepare(
      `INSERT OR REPLACE INTO \`ConversationEntity\` (
        \`id\`, \`assistant_id\`, \`title\`, \`nodes\`, \`create_at\`, \`update_at\`,
        \`suggestions\`, \`is_pinned\`, \`custom_system_prompt\`, \`mode_injection_ids\`,
        \`lorebook_ids\`, \`workspace_cwd\`, \`folder_id\`, \`config\`, \`preview\`
      ) VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateConvPreview = workDb.prepare(
      "UPDATE `ConversationEntity` SET `preview` = ? WHERE `id` = ?",
    );
    const insertNode = workDb.prepare(
      `INSERT OR REPLACE INTO \`message_node\` (
        \`id\`, \`conversation_id\`, \`node_index\`, \`messages\`, \`select_index\`
      ) VALUES (?, ?, ?, ?, ?)`,
    );

    let survivingConvCount = 0;

    flushConvDirtyNow();
    const liveDb = getConversationsDb();
    const liveDbFile =
      typeof liveDb?.filename === "string" && liveDb.filename && liveDb.filename !== ":memory:"
        ? liveDb.filename
        : existsSync(conversationsDbPath)
          ? conversationsDbPath
          : null;
    const roSnapshotDb =
      !options.conversationsOverride && liveDb && liveDbFile && existsSync(liveDbFile)
        ? new Database(liveDbFile, { readonly: true })
        : null;
    const sourceReadDb = roSnapshotDb ?? liveDb;
    if (roSnapshotDb) {
      roSnapshotDb.exec("BEGIN");
    }

    const liveNodeStmt =
      !options.conversationsOverride && sourceReadDb
        ? sourceReadDb.prepare(
            "SELECT id, node_index, messages, select_index FROM pc_message_node WHERE conversation_id = ? ORDER BY node_index ASC",
          )
        : null;

    let workInTx = false;
    let workPendingOps = 0;
    const ensureWorkTx = () => {
      if (!workInTx) {
        workDb.exec("BEGIN");
        workInTx = true;
      }
    };
    const commitWorkTx = () => {
      if (workInTx) {
        workDb.exec("COMMIT");
        workInTx = false;
        workPendingOps = 0;
      }
    };

    try {
      const metas: readonly Conversation[] =
        options.conversationsOverride ??
        (sourceReadDb ? listAllConversationMetas(sourceReadDb) : []);

      const filterUuidListJson = (ids: readonly string[] | undefined): string =>
        JSON.stringify(
          uniqueStrings(
            (ids ?? [])
              .map((x) => toDeterministicUuidOrNull(x) ?? "")
              .filter((x) => isValidUuid(x)),
          ),
        );

      for (const conv of metas) {
        const convId = toDeterministicUuidOrNull(conv.id);
        if (!convId) continue;

        const iterateConvNodes = function* (): Iterable<MessageNode> {
          if (options.conversationsOverride) {
            for (const n of conv.messages ?? []) yield n;
            return;
          }
          if (!liveNodeStmt) return;
          for (const nr of liveNodeStmt.iterate(conv.id) as Iterable<PcMessageNodeRow>) {
            yield {
              id: nr.id,
              messages: safeParseNodeMessagesForExport(nr.messages),
              selectIndex: nr.select_index ?? 0,
            };
          }
        };

        const compactionPlan = resolveStreamingWorkspaceCompactionCheckpoint(
          convId,
          conv.engineCompactions,
          iterateConvNodes,
        );

        const convExtra =
          sidecar?.conversationExtras?.[conv.id] ?? sidecar?.conversationExtras?.[convId];
        const rawFolderId =
          convExtra && typeof convExtra.folder_id === "string" ? convExtra.folder_id.trim() : "";
        const folderId = rawFolderId && validFolderIds.has(rawFolderId) ? rawFolderId : "";
        const workspaceCwd =
          convExtra && typeof convExtra.workspace_cwd === "string" ? convExtra.workspace_cwd : "";
        const assistantId = toDeterministicUuid(conv.assistantId, DEFAULT_ASSISTANT_ID);
        const configJson = buildConversationConfigJson(conv, convExtra);

        ensureWorkTx();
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
          "",
        );
        survivingConvCount += 1;
        workPendingOps += 1;

        const convUploadMap = new Map<number, string>();
        let lastPreview = "";
        let nodeIdx = 0;
        let checkpointInserted = false;

        const claimNodeFileRefs = (node: MessageNode) => {
          const nodeRefs = collectAllPcFileRefs(node);
          for (const fid of nodeRefs) {
            if (convUploadMap.has(fid)) continue;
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
              convUploadMap.set(fid, primaryName);
            }
          }
        };

        const encodeAndWriteSingleNode = (node: MessageNode) => {
          if (!node || !Array.isArray(node.messages) || node.messages.length === 0) return;
          claimNodeFileRefs(node);
          const candidatePreview = extractSingleNodeAndroidPreview(node);
          if (candidatePreview.length > 0) {
            lastPreview = candidatePreview;
          }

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
          ensureWorkTx();
          insertNode.run(nodeId, convId, nodeIdx, messagesJson, selectIndex);
          nodeIdx += 1;
          workPendingOps += 1;
        };

        for (const rawNode of iterateConvNodes()) {
          if (!checkpointInserted && compactionPlan && rawNode.id === compactionPlan.insertBeforeNodeId) {
            checkpointInserted = true;
            encodeAndWriteSingleNode(compactionPlan.checkpointNode);
          }
          encodeAndWriteSingleNode(rawNode);
          if (workPendingOps >= 400) {
            commitWorkTx();
            if (roSnapshotDb || options.conversationsOverride) {
              await Bun.sleep(0);
            }
          }
        }

        if (lastPreview.length > 0) {
          ensureWorkTx();
          updateConvPreview.run(lastPreview, convId);
          workPendingOps += 1;
        }
        if (workPendingOps >= 400) {
          commitWorkTx();
          if (roSnapshotDb || options.conversationsOverride) {
            await Bun.sleep(0);
          }
        }
      }
      commitWorkTx();
    } catch (convErr) {
      if (workInTx) {
        try {
          workDb.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        workInTx = false;
      }
      throw convErr;
    } finally {
      liveNodeStmt?.finalize();
      if (roSnapshotDb) {
        try {
          roSnapshotDb.exec("COMMIT");
        } catch {
          /* ignore */
        }
        try {
          roSnapshotDb.close(true);
        } catch {
          try {
            roSnapshotDb.close();
          } catch {
            /* ignore */
          }
        }
      }
      insertConv.finalize();
      updateConvPreview.finalize();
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
      const insertMem = workDb.prepare(
        "INSERT OR REPLACE INTO `memory_file` (`assistant_id`, `path`, `content`, `updated_at`) VALUES (?, ?, ?, ?)",
      );
      const memTxn = workDb.transaction(() => {
        for (const mf of memoryFiles) {
          const normalizedAid =
            mf.assistantId === "__global__" ? "__global__" : toDeterministicUuid(mf.assistantId);
          insertMem.run(
            normalizedAid,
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

    // 4) 基于 workDb 自身主键索引过滤回填其余旁车表（消除全库 survivingConvIds / survivingNodePairs JS 大 Set）
    const hasSurvivingConvStmt = workDb.prepare(
      "SELECT 1 FROM `ConversationEntity` WHERE `id` = ?",
    );
    const hasSurvivingNodeStmt = workDb.prepare(
      "SELECT 1 FROM `message_node` WHERE `id` = ? AND `conversation_id` = ?",
    );
    try {
      insertSidecarRowsFiltered(
        workDb,
        "memory_consolidation",
        ["conversation_id", "consolidated_at"],
        sidecar?.tables?.memoryConsolidations,
        (row) =>
          typeof row.conversation_id === "string" &&
          Boolean(hasSurvivingConvStmt.get(row.conversation_id)),
      );

      const seenFavRefKeys = new Set<string>();
      insertSidecarRowsFiltered(
        workDb,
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
              const convKey = parts[1]!;
              const nodeKey = parts[2]!;
              if (!hasSurvivingNodeStmt.get(nodeKey, convKey)) return false;
            }
          }
          seenFavRefKeys.add(refKey);
          return true;
        },
      );
    } finally {
      hasSurvivingConvStmt.finalize();
      hasSurvivingNodeStmt.finalize();
    }

    const validMediaSessionIds = new Set<string>();
    insertSidecarRowsFiltered(
      workDb,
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
      workDb,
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
      workDb,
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
      workDb,
      "GenMediaEntity",
      ["path", "model_id", "prompt", "create_at", "type", "source_paths"],
      sidecar?.tables?.genMedia,
      (row) => typeof row.path === "string" && row.path.trim() !== "",
    );

    insertSidecarRowsFiltered(
      workDb,
      "translation_history",
      ["id", "source_text", "translated_text", "target_language", "model_id", "create_at"],
      sidecar?.tables?.translationHistory,
      (row) => typeof row.id === "string" && row.id.trim() !== "",
    );

    insertSidecarRowsFiltered(
      workDb,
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
      const insertManaged = workDb.prepare(
        `INSERT OR IGNORE INTO \`managed_files\` (
          \`folder\`, \`relative_path\`, \`display_name\`, \`mime_type\`, \`size_bytes\`, \`created_at\`, \`updated_at\`
        ) VALUES ('upload', ?, ?, ?, ?, ?, ?)`,
      );
      const managedTxn = workDb.transaction(() => {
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
    const fkStmt = workDb.prepare("PRAGMA foreign_key_check");
    const fkViolations = (() => {
      try {
        return fkStmt.all();
      } finally {
        fkStmt.finalize();
      }
    })();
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
    workDb.exec(`VACUUM INTO '${escapedTarget}'`);

    return {
      downgradedParts: counter.downgraded,
      conversationCount: survivingConvCount,
      memoryFileCount: memoryFiles.length,
      extraUploadCopies,
    };
  } finally {
    try {
      workDb.close(true);
    } catch {
      try {
        workDb.close();
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(workDbPath, { force: true });
    } catch {
      /* ignore */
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

  ctx.onProgress?.("正在编码 APP 端兼容设置 (settings.json)...", 78);
  const androidSettings = encodeSettingsForAndroid(ctx.nativeSettings, {
    sidecar,
    backupNameById: ctx.uploadPlan.primaryUploadNameById,
    downgradeCounter,
  });
  ctx.writer.addJson("settings.json", androidSettings);

  if (ctx.scope.includeDatabase) {
    ctx.onProgress?.("正在构建 APP 端兼容数据库 (Room v36)...", 84);
    const tmpDir = join(
      tempDir(),
      `rikkahub-roomv36-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const tmpDbPath = join(tmpDir, "rikka_hub.db");
    try {
      const built = await buildCleanAndroidRoomV36Db({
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
