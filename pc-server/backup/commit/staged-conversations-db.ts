// backup/commit/staged-conversations-db.ts — 万轮级 O(1) 内存磁盘暂存会话库构建器与纯 SQL ATTACH 原子提交/回滚引擎
//
// 核心架构（详见 v10 万轮级 SQLite 游标流式防 OOM 终极方案）：
//   1. JS 堆零 O(N) 驻留：所有消息节点与 `pc_engine_entry` 逐行经 `stmt.iterate()` 处理后立即落入磁盘暂存库
//      `staged.db`，每 400 步提交一次微事务并支持 `await Bun.sleep(0)` 让出事件循环；
//   2. 零 JS Map 的双门禁条件重封存与画室重影去重：在 `staged.db` 内部维护 `staged_anchor_map (WITHOUT ROWID)`
//      与 `staged_chat_file_ids`，仅对确有 `fileId` 改写的消息计算 `(pre_digest, post_digest)`；
//   3. 写闸门内纯 SQL C 层极速提交：
//      - `mode === "replace"` (`PC → PC`)：重建 FTS5 后整表 `INSERT INTO main.* SELECT ... FROM staged.*`；
//      - `mode === "merge"` (`APP → PC`)：绝不读取或重分词本机未变更的数万轮既有会话，仅定点替换命中会话的节点、
//        `ON CONFLICT(id) DO UPDATE` 保护工作区绑定与引擎外键、以 `fts_rowid + rowidBase` 零碰撞追加 FTS5 行，
//        并按 `staged_anchor_map` 裁剪失效的 `pc_engine_entry`；
//   4. 零内存页级回滚：Stage 3 无条件 `VACUUM INTO` 快照至 `rollbackRoot/live-conversations-rollback.db`，
//      Stage 6 异常时经 `ATTACH ... AS rbak` 纯 SQL 完整还原所有会话表、工作区表与 FTS5 索引；
//   5. Windows 文件句柄铁律：涉及任何 `ATTACH` schema (`staged.*` / `rbak.*`) 的 SQL 严禁调用 `db.query(...)`，
//      一律使用 `db.exec(...)` 或 `try ... finally { stmt.finalize(); }`，确保 `DETACH` 后句柄即刻释放。

import { existsSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { Database, type Statement } from "bun:sqlite";
import {
  clearConvDirtyState,
  DEFAULT_ASSISTANT_ID,
  ensureConversationTables,
} from "../../conversations";
import { engineVisibleDigest } from "../../conversations/engine-entries";
import { clearAllFts, ensureFtsDirectory, ensureMessageFtsTable } from "../../conversations/fts";
import { clearWorkingSet } from "../../conversations/working-set";
import type {
  Conversation,
  GeneratedImage,
  JsonValue,
  Message,
  MessageNode,
  PcEngineEntryRow,
  PcEngineSessionRow,
  PcWorkspaceRow,
} from "../../foundation/types";
import { textFromParts } from "../../foundation/utils";
import { parseLocalStoredFileId } from "../../media/image-service";
import {
  collectAllPcFileRefs,
  remapJsonTextPayload,
  remapPcFileRefsInJson,
} from "../pc-snapshot/file-id-remap";
import type { RestoreConversationsPlan, RestoreDegradationCounters } from "../types";

export interface StagedConversationHeaderInput {
  id: string;
  assistantId: string;
  title: string;
  systemPrompt: string | null;
  chatSuggestions: string[];
  isPinned: boolean;
  createAt: number;
  updateAt: number;
  modeInjectionIds: string[];
  lorebookIds: string[];
  workspaceId?: string | null;
  workspaceCwd?: string | null;
  engineCompactions?: JsonValue[] | null;
  extensionSelection?: Conversation["extensionSelection"];
}

export interface RawSqliteNodeInput {
  id: string;
  messages: string;
  select_index?: number | null;
}

const WORKSPACE_TABLE_DDL = (schema: string) => `
  CREATE TABLE IF NOT EXISTS ${schema}.pc_workspace (
    id                TEXT PRIMARY KEY NOT NULL,
    name              TEXT NOT NULL,
    type              TEXT NOT NULL,
    root              TEXT NOT NULL DEFAULT '',
    permission_preset TEXT NOT NULL,
    trusted_at        INTEGER,
    create_at         INTEGER NOT NULL,
    update_at         INTEGER NOT NULL,
    last_access_at    INTEGER NOT NULL
  );
`;

export class StagedConversationsDbWriter {
  readonly stagedDbPath: string;
  private readonly db: Database;
  private readonly batchSize: number;
  private readonly statements: Statement[] = [];

  private readonly hasConvStmt: Statement;
  private readonly upsertConvStmt: Statement;
  private readonly hasNodeStmt: Statement;
  private readonly deleteStagedFtsByNodeStmt: Statement;
  private readonly upsertNodeStmt: Statement;
  private readonly insertFtsSourceStmt: Statement;
  private readonly upsertAnchorStmt: Statement;
  private readonly insertChatFileIdStmt: Statement;
  private readonly lookupAnchorStmt: Statement;
  private readonly insertEngineSessionStmt: Statement;
  private readonly insertEngineEntryStmt: Statement;
  private readonly insertWorkspaceStmt: Statement;
  private readonly hasChatFileIdStmt: Statement;

  private inTx = false;
  private pendingOps = 0;
  private conversationCount = 0;
  private closed = false;

  constructor(stagedDbPath: string, options?: { batchSize?: number }) {
    this.stagedDbPath = stagedDbPath;
    this.batchSize = Math.max(50, options?.batchSize ?? 400);

    mkdirSync(dirname(stagedDbPath), { recursive: true });
    if (existsSync(stagedDbPath)) {
      rmSync(stagedDbPath, { force: true });
    }

    this.db = new Database(stagedDbPath, { create: true, readwrite: true });
    try {
      this.db.exec(`
        PRAGMA journal_mode = OFF;
        PRAGMA synchronous = OFF;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16384;

        CREATE TABLE pc_conversation (
          id                  TEXT PRIMARY KEY NOT NULL,
          assistant_id        TEXT NOT NULL,
          title               TEXT NOT NULL DEFAULT '',
          system_prompt       TEXT NOT NULL DEFAULT '',
          suggestions         TEXT NOT NULL DEFAULT '[]',
          is_pinned           INTEGER NOT NULL DEFAULT 0,
          create_at           INTEGER NOT NULL,
          update_at           INTEGER NOT NULL,
          mode_injection_ids  TEXT NOT NULL DEFAULT '[]',
          lorebook_ids        TEXT NOT NULL DEFAULT '[]',
          workspace_id        TEXT,
          workspace_cwd       TEXT,
          engine_compactions  TEXT,
          extension_selection TEXT
        );

        CREATE TABLE pc_message_node (
          id              TEXT PRIMARY KEY NOT NULL,
          conversation_id TEXT NOT NULL,
          node_index      INTEGER NOT NULL,
          messages        TEXT NOT NULL DEFAULT '[]',
          select_index    INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE pc_workspace (
          id                TEXT PRIMARY KEY NOT NULL,
          name              TEXT NOT NULL,
          type              TEXT NOT NULL,
          root              TEXT NOT NULL DEFAULT '',
          permission_preset TEXT NOT NULL,
          trusted_at        INTEGER,
          create_at         INTEGER NOT NULL,
          update_at         INTEGER NOT NULL,
          last_access_at    INTEGER NOT NULL
        );

        CREATE TABLE pc_engine_session (
          conversation_id TEXT NOT NULL,
          engine          TEXT NOT NULL,
          format          TEXT NOT NULL,
          header          TEXT NOT NULL,
          PRIMARY KEY (conversation_id, engine)
        );

        CREATE TABLE pc_engine_entry (
          conversation_id   TEXT NOT NULL,
          engine            TEXT NOT NULL,
          seq               INTEGER NOT NULL,
          format            TEXT NOT NULL,
          anchor_message_id TEXT NOT NULL,
          entry_id          TEXT,
          payload           TEXT NOT NULL,
          digest            TEXT,
          PRIMARY KEY (conversation_id, engine, seq)
        );
        CREATE UNIQUE INDEX idx_staged_engine_entry_id
          ON pc_engine_entry(conversation_id, engine, entry_id);

        CREATE TABLE staged_fts_source (
          fts_rowid       INTEGER PRIMARY KEY AUTOINCREMENT,
          text            TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          node_id         TEXT NOT NULL,
          message_id      TEXT NOT NULL
        );

        CREATE TABLE staged_anchor_map (
          conversation_id TEXT NOT NULL,
          message_id      TEXT NOT NULL,
          pre_digest      TEXT,
          post_digest     TEXT,
          PRIMARY KEY (conversation_id, message_id)
        ) WITHOUT ROWID;

        CREATE TABLE staged_chat_file_ids (
          file_id INTEGER PRIMARY KEY
        );
      `);

      this.hasConvStmt = this.trackStmt(
        this.db.prepare("SELECT 1 FROM pc_conversation WHERE id = ?"),
      );
      this.upsertConvStmt = this.trackStmt(
        this.db.prepare(`
          INSERT INTO pc_conversation (
            id, assistant_id, title, system_prompt, suggestions, is_pinned,
            create_at, update_at, mode_injection_ids, lorebook_ids,
            workspace_id, workspace_cwd, engine_compactions, extension_selection
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            assistant_id        = excluded.assistant_id,
            title               = excluded.title,
            system_prompt       = excluded.system_prompt,
            suggestions         = excluded.suggestions,
            is_pinned           = excluded.is_pinned,
            create_at           = excluded.create_at,
            update_at           = excluded.update_at,
            mode_injection_ids  = excluded.mode_injection_ids,
            lorebook_ids        = excluded.lorebook_ids,
            workspace_id        = excluded.workspace_id,
            workspace_cwd       = excluded.workspace_cwd,
            engine_compactions  = excluded.engine_compactions,
            extension_selection = excluded.extension_selection
        `),
      );
      this.hasNodeStmt = this.trackStmt(
        this.db.prepare("SELECT 1 FROM pc_message_node WHERE id = ?"),
      );
      this.deleteStagedFtsByNodeStmt = this.trackStmt(
        this.db.prepare("DELETE FROM staged_fts_source WHERE node_id = ?"),
      );
      this.upsertNodeStmt = this.trackStmt(
        this.db.prepare(`
          INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            conversation_id = excluded.conversation_id,
            node_index      = excluded.node_index,
            messages        = excluded.messages,
            select_index    = excluded.select_index
        `),
      );
      this.insertFtsSourceStmt = this.trackStmt(
        this.db.prepare(
          "INSERT INTO staged_fts_source (text, conversation_id, node_id, message_id) VALUES (?, ?, ?, ?)",
        ),
      );
      this.upsertAnchorStmt = this.trackStmt(
        this.db.prepare(
          "INSERT OR REPLACE INTO staged_anchor_map (conversation_id, message_id, pre_digest, post_digest) VALUES (?, ?, ?, ?)",
        ),
      );
      this.insertChatFileIdStmt = this.trackStmt(
        this.db.prepare("INSERT OR IGNORE INTO staged_chat_file_ids (file_id) VALUES (?)"),
      );
      this.lookupAnchorStmt = this.trackStmt(
        this.db.prepare(
          "SELECT pre_digest, post_digest FROM staged_anchor_map WHERE conversation_id = ? AND message_id = ?",
        ),
      );
      this.insertEngineSessionStmt = this.trackStmt(
        this.db.prepare(
          "INSERT OR IGNORE INTO pc_engine_session (conversation_id, engine, format, header) VALUES (?, ?, ?, ?)",
        ),
      );
      this.insertEngineEntryStmt = this.trackStmt(
        this.db.prepare(
          "INSERT OR IGNORE INTO pc_engine_entry (conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ),
      );
      this.insertWorkspaceStmt = this.trackStmt(
        this.db.prepare(
          "INSERT OR REPLACE INTO pc_workspace (id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ),
      );
      this.hasChatFileIdStmt = this.trackStmt(
        this.db.prepare("SELECT 1 FROM staged_chat_file_ids WHERE file_id = ?"),
      );
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private trackStmt(stmt: Statement): Statement {
    this.statements.push(stmt);
    return stmt;
  }

  private ensureTx(): void {
    if (!this.inTx) {
      this.db.exec("BEGIN");
      this.inTx = true;
    }
  }

  private commitTx(): void {
    if (this.inTx) {
      this.db.exec("COMMIT");
      this.inTx = false;
      this.pendingOps = 0;
    }
  }

  /**
   * 当累积写操作达到微事务阈值（默认 400 步）时立即提交当前微事务并让出事件循环，
   * 杜绝数万轮会话流式建暂存库期间阻塞主线程或卡住 SSE 心跳。
   */
  async yieldIfBatchFull(): Promise<void> {
    if (this.pendingOps >= this.batchSize) {
      this.commitTx();
      await Bun.sleep(0);
    }
  }

  getConversationCount(): number {
    return this.conversationCount;
  }

  writeConversationHeader(meta: StagedConversationHeaderInput): void {
    if (!meta.id) return;
    this.ensureTx();
    const existed = Boolean(this.hasConvStmt.get(meta.id));
    this.upsertConvStmt.run(
      meta.id,
      meta.assistantId || DEFAULT_ASSISTANT_ID,
      meta.title || "",
      meta.systemPrompt ?? "",
      JSON.stringify(meta.chatSuggestions ?? []),
      meta.isPinned ? 1 : 0,
      meta.createAt || Date.now(),
      meta.updateAt || Date.now(),
      JSON.stringify(meta.modeInjectionIds ?? []),
      JSON.stringify(meta.lorebookIds ?? []),
      meta.workspaceId ?? null,
      meta.workspaceCwd ?? null,
      meta.engineCompactions?.length ? JSON.stringify(meta.engineCompactions) : null,
      meta.extensionSelection ? JSON.stringify(meta.extensionSelection) : null,
    );
    if (!existed) {
      this.conversationCount += 1;
    }
    this.pendingOps += 1;
  }

  /**
   * 从原始 SQLite `pc_message_node` 行流式解析、单节点重映射 `fileId`、登记双门禁摘要与 FTS 预提取表。
   */
  writeRemappedRawNode(
    convId: string,
    nodeIndex: number,
    rawNode: RawSqliteNodeInput,
    oldIdToNewId: ReadonlyMap<number, number>,
    counters: RestoreDegradationCounters,
  ): void {
    if (!rawNode.id) return;
    let rawMessages: Message[] = [];
    try {
      const parsed = JSON.parse(rawNode.messages);
      if (Array.isArray(parsed)) {
        rawMessages = parsed as Message[];
      } else {
        counters.messageNodesUnreadable += 1;
      }
    } catch {
      counters.messageNodesUnreadable += 1;
    }

    this.writeMessagesInternal(
      convId,
      rawNode.id,
      nodeIndex,
      rawMessages,
      rawNode.select_index ?? 0,
      oldIdToNewId,
      true,
    );
  }

  /**
   * 从已反序列化的 `MessageNode`（如远古内联 JSON 会话）执行单节点重映射并写入暂存库。
   */
  writeRemappedMessageNode(
    convId: string,
    nodeIndex: number,
    preNode: MessageNode,
    oldIdToNewId: ReadonlyMap<number, number>,
  ): void {
    if (!preNode?.id) return;
    this.writeMessagesInternal(
      convId,
      preNode.id,
      nodeIndex,
      Array.isArray(preNode.messages) ? preNode.messages : [],
      preNode.selectIndex ?? 0,
      oldIdToNewId,
      true,
    );
  }

  /**
   * 将已完成解码与工具折叠的节点（如 `APP → PC` 或过渡期 `rikka_hub.db`）直接写入暂存库。
   */
  writeDecodedNode(
    convId: string,
    nodeIndex: number,
    node: MessageNode,
    recordChatFileIds = false,
  ): void {
    if (!node?.id) return;
    this.writeMessagesInternal(
      convId,
      node.id,
      nodeIndex,
      Array.isArray(node.messages) ? node.messages : [],
      node.selectIndex ?? 0,
      null,
      recordChatFileIds,
    );
  }

  private writeMessagesInternal(
    convId: string,
    nodeId: string,
    nodeIndex: number,
    sourceMessages: readonly Message[],
    selectIndex: number,
    oldIdToNewId: ReadonlyMap<number, number> | null,
    recordChatFileIds: boolean,
  ): void {
    this.ensureTx();
    if (this.hasNodeStmt.get(nodeId)) {
      this.deleteStagedFtsByNodeStmt.run(nodeId);
    }

    const shouldRemap = oldIdToNewId !== null && oldIdToNewId.size > 0;
    const finalMessages: Message[] = new Array(sourceMessages.length);

    for (let i = 0; i < sourceMessages.length; i += 1) {
      const preMsg = sourceMessages[i]!;
      const postMsg = shouldRemap ? remapPcFileRefsInJson(preMsg, oldIdToNewId!) : preMsg;
      finalMessages[i] = postMsg;

      if (typeof postMsg?.id === "string" && postMsg.id) {
        if (shouldRemap && postMsg !== preMsg) {
          try {
            const preDigest = engineVisibleDigest([preMsg]);
            const postDigest = engineVisibleDigest([postMsg]);
            if (preDigest !== postDigest) {
              this.upsertAnchorStmt.run(convId, postMsg.id, preDigest, postDigest);
            } else {
              this.upsertAnchorStmt.run(convId, postMsg.id, null, null);
            }
          } catch {
            // 单条畸形旧消息若摘要计算失败，仅放弃该消息重封存，绝不打断全库会话恢复
            this.upsertAnchorStmt.run(convId, postMsg.id, null, null);
          }
        } else {
          this.upsertAnchorStmt.run(convId, postMsg.id, null, null);
        }

        const ftsText = Array.isArray(postMsg.parts) ? textFromParts(postMsg.parts) : "";
        if (ftsText) {
          this.insertFtsSourceStmt.run(ftsText, convId, nodeId, postMsg.id);
        }
      }

      if (recordChatFileIds && Array.isArray(postMsg?.parts) && postMsg.parts.length > 0) {
        const msgFileIds = collectAllPcFileRefs(postMsg.parts);
        for (const fid of msgFileIds) {
          this.insertChatFileIdStmt.run(fid);
        }
      }
    }

    this.upsertNodeStmt.run(
      nodeId,
      convId,
      nodeIndex,
      JSON.stringify(finalMessages),
      selectIndex,
    );
    this.pendingOps += 1;
  }

  writeWorkspaces(workspaces: readonly PcWorkspaceRow[]): void {
    if (workspaces.length === 0) return;
    this.ensureTx();
    for (const w of workspaces) {
      this.insertWorkspaceStmt.run(
        w.id,
        w.name,
        w.type,
        w.root,
        w.permission_preset,
        w.trusted_at,
        w.create_at,
        w.update_at,
        w.last_access_at,
      );
      this.pendingOps += 1;
    }
  }

  /**
   * 游标流式重映射源库中的 `pc_engine_session` 与 `pc_engine_entry`，
   * 通过主键查询 `staged_anchor_map` 完成孤儿条目剔除与双门禁条件重封存（全程 0 个 JS `Map`）。
   */
  async streamEngineTablesFromSourceDb(
    srcDb: Database,
    oldIdToNewId: ReadonlyMap<number, number>,
  ): Promise<{ hasEngineTables: boolean; resealedEntries: number }> {
    const tableCheckStmt = srcDb.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    );
    try {
      if (
        !tableCheckStmt.get("pc_engine_session") ||
        !tableCheckStmt.get("pc_engine_entry")
      ) {
        return { hasEngineTables: false, resealedEntries: 0 };
      }
    } finally {
      tableCheckStmt.finalize();
    }

    const sessionStmt = srcDb.prepare(
      "SELECT conversation_id, engine, format, header FROM pc_engine_session",
    );
    try {
      for (const row of sessionStmt.iterate() as Iterable<PcEngineSessionRow>) {
        if (!this.hasConvStmt.get(row.conversation_id)) continue;
        this.ensureTx();
        const nextHeader =
          oldIdToNewId.size > 0 ? remapJsonTextPayload(row.header, oldIdToNewId) : row.header;
        this.insertEngineSessionStmt.run(
          row.conversation_id,
          row.engine,
          row.format,
          nextHeader,
        );
        this.pendingOps += 1;
        await this.yieldIfBatchFull();
      }
    } finally {
      sessionStmt.finalize();
    }

    let resealedEntries = 0;
    const entryStmt = srcDb.prepare(
      "SELECT conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest FROM pc_engine_entry ORDER BY conversation_id, engine, seq",
    );
    try {
      for (const row of entryStmt.iterate() as Iterable<PcEngineEntryRow>) {
        const anchor = this.lookupAnchorStmt.get(
          row.conversation_id,
          row.anchor_message_id,
        ) as { pre_digest: string | null; post_digest: string | null } | null;
        if (!anchor) continue;

        this.ensureTx();
        const nextPayload =
          oldIdToNewId.size > 0 ? remapJsonTextPayload(row.payload, oldIdToNewId) : row.payload;
        let nextDigest = row.digest;
        if (
          row.digest !== null &&
          anchor.pre_digest !== null &&
          row.digest === anchor.pre_digest
        ) {
          nextDigest = anchor.post_digest;
          if (nextDigest !== row.digest) {
            resealedEntries += 1;
          }
        }
        this.insertEngineEntryStmt.run(
          row.conversation_id,
          row.engine,
          row.seq,
          row.format,
          row.anchor_message_id,
          row.entry_id,
          nextPayload,
          nextDigest,
        );
        this.pendingOps += 1;
        await this.yieldIfBatchFull();
      }
    } finally {
      entryStmt.finalize();
    }

    return { hasEngineTables: true, resealedEntries };
  }

  /**
   * 利用 `staged_chat_file_ids` 与 `staged_anchor_map` 按主键对历史 `origin.surface === "chat"` 画室重影记录幂等去重。
   */
  filterDeduplicatedStudioImages(images: readonly GeneratedImage[]): GeneratedImage[] {
    if (images.length === 0) return [];
    return images.filter((img) => {
      if (img.origin?.surface !== "chat") return true;
      const effectiveFid =
        typeof img.fileId === "number" && img.fileId > 0
          ? img.fileId
          : parseLocalStoredFileId(img.url);
      if (effectiveFid !== null && this.hasChatFileIdStmt.get(effectiveFid)) {
        return false;
      }
      if (
        img.origin.conversationId &&
        img.origin.messageId &&
        this.lookupAnchorStmt.get(img.origin.conversationId, img.origin.messageId)
      ) {
        return false;
      }
      return true;
    });
  }

  finalizeAndClose(): { stagedDbPath: string; conversationCount: number } {
    this.commitTx();
    const count = this.conversationCount;
    this.close();
    return {
      stagedDbPath: this.stagedDbPath,
      conversationCount: count,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.inTx) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      this.inTx = false;
    }
    for (const stmt of this.statements) {
      try {
        stmt.finalize();
      } catch {
        /* ignore */
      }
    }
    this.statements.length = 0;
    try {
      this.db.close(true);
    } catch {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
    }
  }
}

// ── 活库纯 SQL ATTACH 提交与零内存页级回滚原语 ──────────────────────────────

/**
 * 将磁盘暂存库 `plan.stagedDbPath` 在单个同步事务内纯 SQL 提交至活库 `liveDb`（零 JS 内存展开）。
 */
export function applyStagedConversationsDbToLive(
  liveDb: Database,
  plan: RestoreConversationsPlan,
): void {
  liveDb.exec("PRAGMA foreign_keys = ON");
  ensureConversationTables(liveDb);
  ensureMessageFtsTable(liveDb);
  if (plan.mode === "merge") {
    ensureFtsDirectory(liveDb);
  }
  if (plan.replaceWorkspaces) {
    liveDb.exec(WORKSPACE_TABLE_DDL("main"));
  }

  const escapedStaged = plan.stagedDbPath.replace(/'/g, "''");
  liveDb.exec(`ATTACH DATABASE '${escapedStaged}' AS staged`);
  try {
    const txn = liveDb.transaction(() => {
      if (plan.mode === "replace") {
        // 若源备份为不含引擎表的旧版（format 1/2 / 过渡期包），在清空 main.pc_conversation 前
        // 先把仍能锚定在新会话与新消息上的既有引擎行用纯 SQL 保存在 staged.pc_engine_* 中。
        if (!plan.replaceEngineTables) {
          liveDb.exec(`
            DELETE FROM staged.pc_engine_session;
            DELETE FROM staged.pc_engine_entry;
            INSERT OR IGNORE INTO staged.pc_engine_session (conversation_id, engine, format, header)
            SELECT s.conversation_id, s.engine, s.format, s.header
              FROM main.pc_engine_session s
             WHERE EXISTS (SELECT 1 FROM staged.pc_conversation c WHERE c.id = s.conversation_id);
            INSERT OR IGNORE INTO staged.pc_engine_entry (
              conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest
            )
            SELECT
              e.conversation_id, e.engine, e.seq, e.format, e.anchor_message_id, e.entry_id, e.payload, e.digest
              FROM main.pc_engine_entry e
             WHERE EXISTS (
               SELECT 1 FROM staged.staged_anchor_map a
                WHERE a.conversation_id = e.conversation_id
                  AND a.message_id = e.anchor_message_id
             );
          `);
        }

        // 先删表重建空 FTS，再清空会话表（避免级联删除逐行触发 FTS5 重分词）
        clearAllFts(liveDb);
        liveDb.exec(`
          DELETE FROM main.pc_message_node;
          DELETE FROM main.pc_engine_entry;
          DELETE FROM main.pc_engine_session;
          DELETE FROM main.pc_conversation;

          INSERT INTO main.pc_conversation (
            id, assistant_id, title, system_prompt, suggestions, is_pinned,
            create_at, update_at, mode_injection_ids, lorebook_ids,
            workspace_id, workspace_cwd, engine_compactions, extension_selection
          )
          SELECT
            id, assistant_id, title, system_prompt, suggestions, is_pinned,
            create_at, update_at, mode_injection_ids, lorebook_ids,
            workspace_id, workspace_cwd, engine_compactions, extension_selection
          FROM staged.pc_conversation;

          INSERT INTO main.pc_message_node (id, conversation_id, node_index, messages, select_index)
          SELECT id, conversation_id, node_index, messages, select_index
          FROM staged.pc_message_node
          WHERE conversation_id IN (SELECT id FROM main.pc_conversation);

          INSERT OR IGNORE INTO main.pc_engine_session (conversation_id, engine, format, header)
          SELECT conversation_id, engine, format, header
          FROM staged.pc_engine_session
          WHERE conversation_id IN (SELECT id FROM main.pc_conversation);

          INSERT OR IGNORE INTO main.pc_engine_entry (
            conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest
          )
          SELECT
            conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest
          FROM staged.pc_engine_entry
          WHERE conversation_id IN (SELECT id FROM main.pc_conversation);

          INSERT INTO main.pc_message_fts (rowid, text, conversation_id, node_id, message_id)
          SELECT fts_rowid, text, conversation_id, node_id, message_id
          FROM staged.staged_fts_source
          WHERE node_id IN (SELECT id FROM main.pc_message_node);

          INSERT INTO main.pc_message_fts_dir (fts_rowid, node_id)
          SELECT fts_rowid, node_id
          FROM staged.staged_fts_source
          WHERE node_id IN (SELECT id FROM main.pc_message_node);
        `);

        if (plan.replaceWorkspaces) {
          liveDb.exec(`
            DELETE FROM main.pc_workspace;
            INSERT INTO main.pc_workspace (
              id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at
            )
            SELECT
              id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at
            FROM staged.pc_workspace;
          `);
        }
      } else {
        // mode === "merge" (APP → PC 增量定点合并：零触碰本机未变更会话、节点与既有 FTS5 索引)
        // 1) 显式先清目录（触发器摘除旧 FTS 行，双重兜底防外键未启用）再删被覆盖会话的旧节点
        liveDb.exec(`
          DELETE FROM main.pc_message_fts_dir
           WHERE node_id IN (
             SELECT id FROM main.pc_message_node
              WHERE conversation_id IN (SELECT id FROM staged.pc_conversation)
                 OR id IN (SELECT id FROM staged.pc_message_node)
           );

          DELETE FROM main.pc_message_node
           WHERE conversation_id IN (SELECT id FROM staged.pc_conversation)
              OR id IN (SELECT id FROM staged.pc_message_node);

          INSERT INTO main.pc_conversation (
            id, assistant_id, title, system_prompt, suggestions, is_pinned,
            create_at, update_at, mode_injection_ids, lorebook_ids,
            workspace_id, workspace_cwd, engine_compactions, extension_selection
          )
          SELECT
            id, assistant_id, title, system_prompt, suggestions, is_pinned,
            create_at, update_at, mode_injection_ids, lorebook_ids,
            workspace_id, workspace_cwd, engine_compactions, extension_selection
          FROM staged.pc_conversation
          WHERE 1 = 1
          ON CONFLICT(id) DO UPDATE SET
            assistant_id        = excluded.assistant_id,
            title               = excluded.title,
            system_prompt       = excluded.system_prompt,
            suggestions         = excluded.suggestions,
            is_pinned           = excluded.is_pinned,
            create_at           = excluded.create_at,
            update_at           = excluded.update_at,
            mode_injection_ids  = excluded.mode_injection_ids,
            lorebook_ids        = excluded.lorebook_ids,
            workspace_id        = COALESCE(excluded.workspace_id, main.pc_conversation.workspace_id),
            workspace_cwd       = COALESCE(excluded.workspace_cwd, main.pc_conversation.workspace_cwd),
            engine_compactions  = COALESCE(excluded.engine_compactions, main.pc_conversation.engine_compactions),
            extension_selection = excluded.extension_selection;

          INSERT INTO main.pc_message_node (id, conversation_id, node_index, messages, select_index)
          SELECT id, conversation_id, node_index, messages, select_index
          FROM staged.pc_message_node
          WHERE conversation_id IN (SELECT id FROM main.pc_conversation);
        `);

        // 2) 计算当前 main 中最大既有 FTS 行号下界，以 `fts_rowid + rowidBase` 无碰撞追加新 FTS 行
        const baseStmt = liveDb.prepare(`
          SELECT COALESCE(
            MAX(
              COALESCE((SELECT MAX(id) FROM main.pc_message_fts_docsize), 0),
              COALESCE((SELECT MAX(fts_rowid) FROM main.pc_message_fts_dir), 0)
            ),
            0
          ) AS base
        `);
        let rowidBase = 0;
        try {
          rowidBase = (baseStmt.get() as { base: number } | null)?.base ?? 0;
        } finally {
          baseStmt.finalize();
        }

        const insFtsStmt = liveDb.prepare(`
          INSERT INTO main.pc_message_fts (rowid, text, conversation_id, node_id, message_id)
          SELECT fts_rowid + ?, text, conversation_id, node_id, message_id
          FROM staged.staged_fts_source
          WHERE node_id IN (SELECT id FROM main.pc_message_node)
        `);
        try {
          insFtsStmt.run(rowidBase);
        } finally {
          insFtsStmt.finalize();
        }

        const insDirStmt = liveDb.prepare(`
          INSERT INTO main.pc_message_fts_dir (fts_rowid, node_id)
          SELECT fts_rowid + ?, node_id
          FROM staged.staged_fts_source
          WHERE node_id IN (SELECT id FROM main.pc_message_node)
        `);
        try {
          insDirStmt.run(rowidBase);
        } finally {
          insDirStmt.finalize();
        }

        // 3) 精准裁剪被覆盖会话中已在手机端删除的消息锚定（保留仍锚定在有效消息上的引擎行）
        liveDb.exec(`
          DELETE FROM main.pc_engine_entry
           WHERE conversation_id IN (SELECT id FROM staged.pc_conversation)
             AND NOT EXISTS (
               SELECT 1 FROM staged.staged_anchor_map a
                WHERE a.conversation_id = main.pc_engine_entry.conversation_id
                  AND a.message_id = main.pc_engine_entry.anchor_message_id
             );
        `);
      }
    });
    txn.immediate();
  } finally {
    if (liveDb.inTransaction) {
      try {
        liveDb.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    liveDb.exec("DETACH DATABASE staged");
  }

  clearConvDirtyState();
  clearWorkingSet();
}

/**
 * Stage 3 无条件磁盘页级回滚快照（即便当前 `pc_conversation` 为 0 行也完整捕获 `pc_workspace` 与 FTS 状态）。
 */
export function createLiveConversationsRollbackSnapshot(
  liveDb: Database,
  snapshotDbPath: string,
): void {
  mkdirSync(dirname(snapshotDbPath), { recursive: true });
  if (existsSync(snapshotDbPath)) {
    unlinkSync(snapshotDbPath);
  }
  const escaped = snapshotDbPath.replace(/'/g, "''");
  liveDb.exec(`VACUUM INTO '${escaped}'`);
}

function schemaHasTable(db: Database, schema: "main" | "rbak", tableName: string): boolean {
  const stmt = db.prepare(
    `SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`,
  );
  try {
    return Boolean(stmt.get(tableName));
  } finally {
    stmt.finalize();
  }
}

/**
 * Stage 6 零 JS 内存页级全量回滚：通过 `ATTACH ... AS rbak` 在单个同步事务内将活库 100% 还原至 Stage 3 快照。
 */
export function restoreLiveConversationsFromRollbackSnapshot(
  liveDb: Database,
  snapshotDbPath: string,
): void {
  liveDb.exec("PRAGMA foreign_keys = ON");
  ensureConversationTables(liveDb);
  ensureMessageFtsTable(liveDb);

  const escaped = snapshotDbPath.replace(/'/g, "''");
  liveDb.exec(`ATTACH DATABASE '${escaped}' AS rbak`);
  try {
    const rbakHasWorkspace = schemaHasTable(liveDb, "rbak", "pc_workspace");
    const mainHasWorkspace = schemaHasTable(liveDb, "main", "pc_workspace");
    const rbakHasEngineSession = schemaHasTable(liveDb, "rbak", "pc_engine_session");
    const rbakHasEngineEntry = schemaHasTable(liveDb, "rbak", "pc_engine_entry");
    const rbakHasFts = schemaHasTable(liveDb, "rbak", "pc_message_fts");
    const rbakHasFtsDir = schemaHasTable(liveDb, "rbak", "pc_message_fts_dir");

    if (rbakHasWorkspace && !mainHasWorkspace) {
      liveDb.exec(WORKSPACE_TABLE_DDL("main"));
    }

    const txn = liveDb.transaction(() => {
      clearAllFts(liveDb);
      liveDb.exec(`
        DELETE FROM main.pc_message_node;
        DELETE FROM main.pc_engine_entry;
        DELETE FROM main.pc_engine_session;
        DELETE FROM main.pc_conversation;

        INSERT INTO main.pc_conversation (
          id, assistant_id, title, system_prompt, suggestions, is_pinned,
          create_at, update_at, mode_injection_ids, lorebook_ids,
          workspace_id, workspace_cwd, engine_compactions, extension_selection
        )
        SELECT
          id, assistant_id, title, system_prompt, suggestions, is_pinned,
          create_at, update_at, mode_injection_ids, lorebook_ids,
          workspace_id, workspace_cwd, engine_compactions, extension_selection
        FROM rbak.pc_conversation;

        INSERT INTO main.pc_message_node (id, conversation_id, node_index, messages, select_index)
        SELECT id, conversation_id, node_index, messages, select_index
        FROM rbak.pc_message_node
        WHERE conversation_id IN (SELECT id FROM main.pc_conversation);
      `);

      if (rbakHasEngineSession) {
        liveDb.exec(`
          INSERT OR IGNORE INTO main.pc_engine_session (conversation_id, engine, format, header)
          SELECT conversation_id, engine, format, header
          FROM rbak.pc_engine_session
          WHERE conversation_id IN (SELECT id FROM main.pc_conversation);
        `);
      }
      if (rbakHasEngineEntry) {
        liveDb.exec(`
          INSERT OR IGNORE INTO main.pc_engine_entry (
            conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest
          )
          SELECT
            conversation_id, engine, seq, format, anchor_message_id, entry_id, payload, digest
          FROM rbak.pc_engine_entry
          WHERE conversation_id IN (SELECT id FROM main.pc_conversation);
        `);
      }

      if (rbakHasWorkspace) {
        liveDb.exec(`
          DELETE FROM main.pc_workspace;
          INSERT INTO main.pc_workspace (
            id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at
          )
          SELECT
            id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at
          FROM rbak.pc_workspace;
        `);
      } else if (mainHasWorkspace) {
        liveDb.exec("DELETE FROM main.pc_workspace");
      }

      if (rbakHasFts) {
        liveDb.exec(`
          INSERT INTO main.pc_message_fts (rowid, text, conversation_id, node_id, message_id)
          SELECT rowid, text, conversation_id, node_id, message_id
          FROM rbak.pc_message_fts
          WHERE node_id IN (SELECT id FROM main.pc_message_node);
        `);
        if (rbakHasFtsDir) {
          liveDb.exec(`
            INSERT OR REPLACE INTO main.pc_message_fts_dir (fts_rowid, node_id)
            SELECT fts_rowid, node_id
            FROM rbak.pc_message_fts_dir
            WHERE node_id IN (SELECT id FROM main.pc_message_node);
          `);
        }
      }
    });
    txn.immediate();
  } finally {
    if (liveDb.inTransaction) {
      try {
        liveDb.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    liveDb.exec("DETACH DATABASE rbak");
  }

  try {
    ensureFtsDirectory(liveDb);
  } catch {
    /* best-effort directory sync */
  }
  clearConvDirtyState();
  clearWorkingSet();
}
