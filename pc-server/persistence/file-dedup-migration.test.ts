// persistence/file-dedup-migration.test.ts — 启动期历史重复附件归并迁移：游标流式 7 站点重映射、引擎表双门禁重封存与提取旁车迁移回归测试

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rkh-file-dedup-mig-"));
process.env.RIKKAHUB_PC_DATA_DIR = isolatedDataDir;

const paths = await import("../foundation/paths");
const { defaultState } = await import("../app-config/defaults");
const conversations = await import("../conversations");
const { engineVisibleDigest, readEngineTables } = await import("../conversations/engine-entries");
const { extractedTextPath } = await import("../files/index");
const { FILE_DEDUP_MIGRATION, migrateFileDedupIfNeeded } = await import("./state-load");

import type { GeneratedImage, Message, State } from "../foundation/types";

afterAll(() => {
  try {
    conversations.getConversationsDb()?.close(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(isolatedDataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("migrateFileDedupIfNeeded 游标流式单源 7 站点重映射与引擎快照重封存", () => {
  test("归并同内容附件时同步更新会话提示词、消息 metadata.fileId、画室账本、重封存工作区 pc_engine_entry.digest 并迁移提取旁车", async () => {
    conversations.openConversationsDb();
    conversations.initConversationsRuntime();

    mkdirSync(paths.filesDir, { recursive: true });
    const path1 = join(paths.filesDir, "1.png");
    const path2 = join(paths.filesDir, "2.png");
    const path3 = join(paths.filesDir, "3.png");
    writeFileSync(path1, "IDENTICAL-IMAGE-BYTES");
    writeFileSync(path2, "IDENTICAL-IMAGE-BYTES");
    writeFileSync(path3, "DISTINCT-OTHER-BYTES");

    // 仅在将被归并的 2 号文件上预置提取文本旁车，验证迁移后自动补齐到保留的 1 号文件并清理 2 号旁车
    writeFileSync(extractedTextPath(2), "extracted-doc-text-from-dup");

    const preMsg: Message = {
      id: "msg-ws-1",
      role: "USER",
      createdAt: "2027-01-02T00:00:00.000Z",
      finishedAt: "2027-01-02T00:00:00.000Z",
      modelId: null,
      usage: null,
      translation: null,
      annotations: [],
      parts: [
        { type: "image", url: "/api/files/2/content", metadata: { fileId: 2 } },
        // 外部链接同级携带同名 metadata.fileId: 2 时严禁被误改
        {
          type: "document",
          url: "https://example.org/a.pdf",
          fileName: "a.pdf",
          mime: "application/pdf",
          metadata: { fileId: 2 },
        },
      ],
    };

    const unsealedMsg: Message = {
      id: "msg-unsealed",
      role: "ASSISTANT",
      createdAt: "2027-01-02T00:00:01.000Z",
      finishedAt: null,
      modelId: null,
      usage: null,
      translation: null,
      annotations: [],
      parts: [{ type: "text", text: "drafting..." }],
    };

    const preDigest = engineVisibleDigest([preMsg]);

    conversations.resetConversationsDbTo(
      [
        {
          id: "conv-dedup-ws",
          assistantId: conversations.DEFAULT_ASSISTANT_ID,
          title: "Workspace Dedup Session",
          systemPrompt: "参考架构图 /api/files/2/content",
          chatSuggestions: ["查看 /api/files/2/content"],
          isPinned: false,
          createAt: 10,
          updateAt: 20,
          modeInjectionIds: [],
          lorebookIds: [],
          messages: [
            {
              id: "node-ws-1",
              selectIndex: 0,
              messages: [preMsg],
            },
            {
              id: "node-ws-2",
              selectIndex: 0,
              messages: [unsealedMsg],
            },
          ],
        },
      ],
      [],
      {
        sessions: [
          {
            conversation_id: "conv-dedup-ws",
            engine: "pi",
            format: "pi-v1",
            header: '{"cwd":"/tmp","ref":"/api/files/2/content"}',
          },
        ],
        entries: [
          {
            conversation_id: "conv-dedup-ws",
            engine: "pi",
            seq: 0,
            format: "pi-v1",
            anchor_message_id: "msg-ws-1",
            entry_id: "entry-sealed",
            payload: JSON.stringify({ role: "user", imageUrl: "/api/files/2/content", metadata: { fileId: 2 } }),
            digest: preDigest,
          },
          {
            conversation_id: "conv-dedup-ws",
            engine: "pi",
            seq: 1,
            format: "pi-v1",
            anchor_message_id: "msg-unsealed",
            entry_id: "entry-unsealed",
            payload: JSON.stringify({ role: "assistant", draftUrl: "/api/files/2/content" }),
            digest: null,
          },
        ],
      },
    );

    const stateObj = defaultState() as unknown as State;
    stateObj.appliedMigrations = ["conversations-sqlite-1.5", "memory-split-1.3.2"];
    delete stateObj.conversations;
    stateObj.files = [
      { id: 1, path: path1, fileName: "arch.png", mime: "image/png", size: 21 },
      { id: 2, path: path2, fileName: "arch-copy.png", mime: "image/png", size: 21 },
      { id: 3, path: path3, fileName: "other.png", mime: "image/png", size: 20 },
    ];
    stateObj.settings.displaySetting.userAvatar = { type: "url", url: "/api/files/2/content" };
    stateObj.generatedImages = [
      {
        id: "img-1",
        url: "/api/files/2/content",
        fileId: 2,
        maskFileId: 2,
        sourceFileIds: [2, 3],
        sourcePaths: "2,3",
        prompt: "p",
        modelId: "m",
        createdAt: 1,
      } as unknown as GeneratedImage,
    ];

    await migrateFileDedupIfNeeded(stateObj);

    expect(stateObj.appliedMigrations).toContain(FILE_DEDUP_MIGRATION);
    expect(stateObj.files.map((f) => f.id)).toEqual([1, 3]);
    expect(existsSync(path1)).toBe(true);
    expect(existsSync(path2)).toBe(false);
    expect(existsSync(extractedTextPath(1))).toBe(true);
    expect(readFileSync(extractedTextPath(1), "utf8")).toBe("extracted-doc-text-from-dup");
    expect(existsSync(extractedTextPath(2))).toBe(false);

    expect((stateObj.settings.displaySetting.userAvatar as { url?: string }).url).toBe(
      "/api/files/1/content",
    );
    expect(stateObj.generatedImages[0]).toMatchObject({
      url: "/api/files/1/content",
      fileId: 1,
      maskFileId: 1,
      sourceFileIds: [1, 3],
      sourcePaths: "1,3",
    });

    const conv = conversations.getConversation("conv-dedup-ws")!;
    expect(conv.systemPrompt).toBe("参考架构图 /api/files/1/content");
    expect(conv.chatSuggestions).toEqual(["查看 /api/files/1/content"]);
    const postMsg = conv.messages[0]!.messages[0]!;
    expect(postMsg.parts[0]).toEqual({
      type: "image",
      url: "/api/files/1/content",
      metadata: { fileId: 1 },
    });
    expect(postMsg.parts[1]).toEqual({
      type: "document",
      url: "https://example.org/a.pdf",
      fileName: "a.pdf",
      mime: "application/pdf",
      metadata: { fileId: 2 },
    });

    const engineRows = readEngineTables(conversations.getConversationsDb()!)!;
    expect(engineRows.sessions[0]!.header).toContain("/api/files/1/content");
    const sealedRow = engineRows.entries.find((e) => e.entry_id === "entry-sealed")!;
    expect(sealedRow.payload).toContain('"/api/files/1/content"');
    expect(sealedRow.payload).toContain('"fileId":1');
    expect(sealedRow.digest).toBe(engineVisibleDigest([postMsg]));
    expect(sealedRow.digest).not.toBe(preDigest);

    const unsealedRow = engineRows.entries.find((e) => e.entry_id === "entry-unsealed")!;
    expect(unsealedRow.payload).toContain('"/api/files/1/content"');
    expect(unsealedRow.digest).toBeNull();
  });
});
