// backup/pc-snapshot/pc-snapshot.test.ts — 第 2 层桌面原生无损快照、7 处 fileId 重映射、双门禁重封存与 v1.5.0+ 兼容单测

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rkh-pc-snapshot-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = isolatedDataDir;

const paths = await import("../../foundation/paths");
const jsonStore = await import("../../persistence/json-store");
const { defaultState } = await import("../../app-config/defaults");
const conversations = await import("../../conversations");
const {
  appendEngineEntries,
  engineVisibleDigest,
  loadEngineEntries,
  readEngineSessionHeader,
  sealEngineEntries,
  writeEngineSessionHeader,
} = await import("../../conversations/engine-entries");
const { buildEngineSessionView } = await import("../../conversations/engine-session");
const { memoryStore } = await import("../../memory");
const { readGlobalAgentsFile } = await import("../../agents/global-agents");
const { listWorkspaces, workspaceStatus } = await import("../../workspace");
const { resolveWallpapersDir } = await import("../../files/wallpapers");
const { readAndroidSidecar, writeAndroidSidecarSync } = await import("../android-codec/sidecar-store");
const { ZipWriter } = await import("../archive/zip-writer");
const { withZipReader } = await import("../archive/zip-reader");
const { executeBackupExportToPath } = await import("../commit/export-orchestrator");
const { restorePcBackupFromZipPath } = await import("../commit/restore-committer");
const {
  remapConversationsAndResealEngineTables,
  remapGeneratedImagesLedger,
  remapPcFileRefsInJson,
} = await import("./file-id-remap");

import type { Conversation, GeneratedImage, Message, State } from "../../foundation/types";

const scratchDir = mkdtempSync(join(tmpdir(), "rkh-pc-snapshot-zips-"));

function resetCleanRuntime(): void {
  const db = conversations.getConversationsDb() ?? conversations.openConversationsDb();
  conversations.initConversationsRuntime();
  conversations.resetConversationsDbTo([], [], { sessions: [], entries: [] });
  const fresh = defaultState() as unknown as State;
  jsonStore.setState(fresh);
  memoryStore.clearAll();
  memoryStore.loaded = true;
  writeAndroidSidecarSync(null);
  for (const sub of ["files", "skills", "fonts", "media_creation", "workspaces", "engines"]) {
    rmSync(join(paths.dataDir, sub), { recursive: true, force: true });
  }
  for (const cand of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
    rmSync(join(paths.dataDir, cand), { force: true });
  }
  void db;
}

beforeEach(() => {
  resetCleanRuntime();
});

afterAll(async () => {
  await jsonStore.flushSaveState().catch(() => {});
  await memoryStore.flush().catch(() => {});
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* ignore Windows handle lag */
  }
});

describe("file-id-remap: 全栈 7 处引用单遍并行重映射与 pc_engine_entry 双门禁条件重封存", () => {
  test("单遍并行重映射 (1→5, 5→10) 绝不链式串改，且完整覆盖 URL、metadata.fileId 与历史 generate_image 字段", () => {
    const idMap = new Map<number, number>([
      [1, 5],
      [5, 10],
      [88, 208],
    ]);

    const payload = {
      avatarUrl: "/api/files/1/content",
      thumbUrl: "/api/files/5/content?thumb=1",
      markdown: "请看图 ![a](/api/files/1/content) 和 ![b](/api/files/5/content)",
      userPart: {
        type: "image",
        url: "/api/files/1/content",
        metadata: { fileId: 1, ocrText: "keep" },
      },
      presetPart: {
        type: "document",
        url: "/api/files/5/content",
        metadata: { fileId: 5 },
      },
      legacyImageTool: {
        type: "tool",
        toolCallId: "tc-1",
        toolName: "generate_image",
        input: JSON.stringify({ prompt: "edit", reference_file_ids: [1, 5] }),
        output: [
          {
            type: "text",
            text: JSON.stringify({
              status: "succeeded",
              file_id: 88,
              images: [{ id: "cimg_1", file_id: 88 }],
            }),
          },
          {
            type: "image",
            url: "/api/files/88/content",
            metadata: { artworkId: "cimg_1", fileId: 88 },
          },
        ],
      },
    };

    const remapped = remapPcFileRefsInJson(payload, idMap);
    expect(remapped.avatarUrl).toBe("/api/files/5/content");
    expect(remapped.thumbUrl).toBe("/api/files/10/content?thumb=1");
    expect(remapped.markdown).toBe("请看图 ![a](/api/files/5/content) 和 ![b](/api/files/10/content)");
    expect(remapped.userPart.metadata.fileId).toBe(5);
    expect(remapped.presetPart.metadata.fileId).toBe(10);

    const parsedInput = JSON.parse(remapped.legacyImageTool.input);
    expect(parsedInput.reference_file_ids).toEqual([5, 10]);
    const parsedOut = JSON.parse((remapped.legacyImageTool.output[0] as { text: string }).text);
    expect(parsedOut.file_id).toBe(208);
    expect(parsedOut.images[0].file_id).toBe(208);
    expect((remapped.legacyImageTool.output[1] as { url: string }).url).toBe("/api/files/208/content");
    expect((remapped.legacyImageTool.output[1] as { metadata: { fileId: number } }).metadata.fileId).toBe(208);

    const studioLedger: GeneratedImage[] = [
      {
        id: "1",
        prompt: "cat",
        fileId: 88,
        url: "/api/files/88/content",
        fileName: "cat.png",
        mime: "image/png",
        model: "gpt-image-1",
        modelId: "m1",
        type: "image_edit",
        sourceFileIds: [1, 5],
        sourcePaths: "1,5",
        maskFileId: 1,
        createdAt: 1000,
      },
    ];
    const remappedStudio = remapGeneratedImagesLedger(studioLedger, idMap);
    expect(remappedStudio[0]!.fileId).toBe(208);
    expect(remappedStudio[0]!.url).toBe("/api/files/208/content");
    expect(remappedStudio[0]!.sourceFileIds).toEqual([5, 10]);
    expect(remappedStudio[0]!.sourcePaths).toBe("5,10");
    expect(remappedStudio[0]!.maskFileId).toBe(5);
  });

  test("pc_engine_entry 双门禁条件重封存：合法封存组重算 digest 保住原生条目，null 与失配陈旧组绝不伪造封存", () => {
    const sealedMsg: Message = {
      id: "msg-sealed",
      role: "ASSISTANT",
      createdAt: "2027-01-02T00:00:00.000Z",
      finishedAt: "2027-01-02T00:00:02.000Z",
      modelId: "m1",
      usage: null,
      translation: null,
      annotations: [],
      parts: [
        { type: "reasoning", reasoning: "deep thought" },
        { type: "image", url: "/api/files/7/content", metadata: { fileId: 7 } },
      ],
    };
    const unsealedMsg: Message = {
      ...sealedMsg,
      id: "msg-unsealed",
      parts: [{ type: "image", url: "/api/files/7/content" }],
    };
    const staleMsg: Message = {
      ...sealedMsg,
      id: "msg-stale",
      parts: [{ type: "image", url: "/api/files/7/content" }],
    };

    const conv: Conversation = {
      id: "conv-engine",
      assistantId: conversations.DEFAULT_ASSISTANT_ID,
      title: "Engine Reseal",
      systemPrompt: null,
      chatSuggestions: [],
      isPinned: false,
      createAt: 1000,
      updateAt: 2000,
      messages: [
        { id: "n1", selectIndex: 0, messages: [sealedMsg] },
        { id: "n2", selectIndex: 0, messages: [unsealedMsg] },
        { id: "n3", selectIndex: 0, messages: [staleMsg] },
      ],
    };

    const preSealedDigest = engineVisibleDigest([sealedMsg]);
    const engineTables = {
      sessions: [
        {
          conversation_id: conv.id,
          engine: "pi",
          format: "pi-session-v3",
          header: JSON.stringify({ ref: "/api/files/7/content" }),
        },
      ],
      entries: [
        {
          conversation_id: conv.id,
          engine: "pi",
          seq: 0,
          format: "pi-session-v3",
          anchor_message_id: sealedMsg.id,
          entry_id: "e-sealed",
          payload: JSON.stringify({
            type: "message",
            id: "pi-e1",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "deep thought", thinkingSignature: "sig-secret-keep" },
                { type: "text", text: "img=/api/files/7/content" },
              ],
            },
          }),
          digest: preSealedDigest,
        },
        {
          conversation_id: conv.id,
          engine: "pi",
          seq: 1,
          format: "pi-session-v3",
          anchor_message_id: unsealedMsg.id,
          entry_id: "e-unsealed",
          payload: JSON.stringify({ url: "/api/files/7/content" }),
          digest: null,
        },
        {
          conversation_id: conv.id,
          engine: "pi",
          seq: 2,
          format: "pi-session-v3",
          anchor_message_id: staleMsg.id,
          entry_id: "e-stale",
          payload: JSON.stringify({ url: "/api/files/7/content" }),
          digest: "user-edited-after-seal-digest",
        },
      ],
    };

    const idMap = new Map<number, number>([[7, 99]]);
    const result = remapConversationsAndResealEngineTables([conv], engineTables, idMap);
    expect(result.resealedEntries).toBe(1);

    const postSealedMsg = result.conversations[0]!.messages[0]!.messages[0]!;
    expect((postSealedMsg.parts[1] as unknown as { url: string }).url).toBe("/api/files/99/content");
    expect((postSealedMsg.parts[1] as unknown as { metadata: { fileId: number } }).metadata.fileId).toBe(99);

    const [e0, e1, e2] = result.engineTables!.entries;
    expect(e0!.digest).toBe(engineVisibleDigest([postSealedMsg]));
    expect(e0!.payload).toContain("/api/files/99/content");
    expect(e0!.payload).toContain("sig-secret-keep");

    // null 与陈旧失配 digest 绝不被伪造封存
    expect(e1!.digest).toBeNull();
    expect(e2!.digest).toBe("user-edited-after-seal-digest");
    expect(result.engineTables!.sessions[0]!.header).toContain("/api/files/99/content");
  });
});

describe("PC → PC v3 全量无损快照往返 & v1.5.0+ v2/format1 向后兼容", () => {
  test("v3 全量往返：完整保留多模态/负向墓碑、三文件记忆(含 pending & source)、多文件技能树、提取全文、上传插件、AGENTS 去遮蔽、安卓旁车与托管工作区空目录自愈", async () => {
    const db = conversations.getConversationsDb()!;
    mkdirSync(paths.filesDir, { recursive: true });
    mkdirSync(paths.skillsDir, { recursive: true });
    mkdirSync(paths.customFontsDir, { recursive: true });
    mkdirSync(resolveWallpapersDir(), { recursive: true });
    mkdirSync(paths.mediaCreationDir, { recursive: true });

    // 1. 准备含中文/% 的附件 + .extracted.txt 旁车 + 无引用孤儿文件
    const docBytes = Buffer.from("Project specification PDF raw bytes", "utf8");
    const imgBytes = Buffer.from("PNG-4K-SCREENSHOT-BYTES", "utf8");
    const orphanBytes = Buffer.from("ORPHAN-UNUSED-BYTES", "utf8");
    const docPath = join(paths.filesDir, "3.pdf");
    const imgPath = join(paths.filesDir, "4.png");
    const orphanPath = join(paths.filesDir, "5.bin");
    writeFileSync(docPath, docBytes);
    writeFileSync(imgPath, imgBytes);
    writeFileSync(orphanPath, orphanBytes);
    writeFileSync(join(paths.filesDir, "3.extracted.txt"), "Extracted full document text for zero-wait Q&A", "utf8");

    jsonStore.state.files = [
      { id: 3, path: docPath, fileName: "架构方案 100%定稿.pdf", mime: "application/pdf", size: docBytes.length },
      { id: 4, path: imgPath, fileName: "screenshot#1.png", mime: "image/png", size: imgBytes.length },
      { id: 5, path: orphanPath, fileName: "orphan.bin", mime: "application/octet-stream", size: orphanBytes.length },
    ];
    jsonStore.state.nextFileId = 6;

    // 2. 设置：含 AUDIO/VIDEO/PDF 模态 + 负向模态墓碑 + 上传型插件记录 + 壁纸 + 预设消息附件
    const firstProvider = jsonStore.state.settings.providers[0]!;
    firstProvider.models = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        modelId: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        type: "CHAT",
        inputModalities: ["TEXT", "AUDIO", "VIDEO", "PDF"],
        outputModalities: ["TEXT"],
        abilities: ["TOOL"],
        disabledAbilities: ["REASONING"],
        disabledInputModalities: ["IMAGE"],
        tools: [],
      },
    ];
    jsonStore.state.settings.webPasswordHash = "hmac-sha256-secret-hash";
    jsonStore.state.settings.displaySetting = {
      ...jsonStore.state.settings.displaySetting,
      userAvatar: { type: "image", url: "/api/files/4/content" },
      wallpaper: {
        id: "wp-forest",
        name: "Forest",
        enabled: true,
        mode: "glass",
        sharpFile: "wp-forest-sharp.webp",
        blurFile: "wp-forest-blur.jpg",
      },
    };
    writeFileSync(join(resolveWallpapersDir(), "wp-forest-sharp.webp"), "WEBP-SHARP");
    writeFileSync(join(resolveWallpapersDir(), "wp-forest-blur.jpg"), "JPG-BLUR");

    const defaultAssistant = jsonStore.state.settings.assistants[0]!;
    defaultAssistant.presetMessages = [
      {
        id: "preset-1",
        role: "USER",
        createdAt: "2027-01-01T00:00:00.000Z",
        finishedAt: "2027-01-01T00:00:00.000Z",
        modelId: null,
        usage: null,
        translation: null,
        annotations: [],
        parts: [
          {
            type: "document",
            url: "/api/files/3/content",
            fileName: "架构方案 100%定稿.pdf",
            mime: "application/pdf",
            metadata: { fileId: 3 },
          },
        ],
      },
    ];

    // 上传型插件（.tgz 与 scripts/helper.ts）
    const uploadsDir = join(paths.dataDir, "engines", "pi", "uploads");
    mkdirSync(join(uploadsDir, "scripts"), { recursive: true });
    writeFileSync(join(uploadsDir, "my-plugin-1.0.0-abcd1234.tgz"), "FAKE-TGZ-ARCHIVE");
    writeFileSync(join(uploadsDir, "scripts", "helper.ts"), "export default function() {}");
    jsonStore.state.settings.enginePlugins = [
      {
        id: "pi:my-plugin",
        engine: "pi",
        name: "my-plugin",
        source: { kind: "upload", spec: "my-plugin-1.0.0-abcd1234.tgz" },
        version: "1.0.0",
        enabled: true,
        hookSwitches: { toolCall: true },
        toolSwitches: {},
        installedAt: "2027-01-01T00:00:00.000Z",
      },
      {
        id: "pi:helper",
        engine: "pi",
        name: "helper",
        source: { kind: "upload", spec: "scripts/helper.ts" },
        version: null,
        enabled: true,
        hookSwitches: { toolCall: true },
        toolSwitches: {},
        installedAt: "2027-01-01T00:00:00.000Z",
      },
    ];

    // 3. 多文件嵌套技能 + 无 description 草稿技能 + 顶层字体(含违规子目录，断言导出只打平铺文件) + media_creation(含 .part 残片)
    mkdirSync(join(paths.skillsDir, "multi-skill", "scripts"), { recursive: true });
    writeFileSync(
      join(paths.skillsDir, "multi-skill", "SKILL.md"),
      "---\nname: custom-frontmatter-name\ndescription: Multi-file skill\n---\n\nRun scripts/run.py\n",
    );
    writeFileSync(join(paths.skillsDir, "multi-skill", "scripts", "run.py"), "print('hello skill')");
    mkdirSync(join(paths.skillsDir, "draft-skill"), { recursive: true });
    writeFileSync(join(paths.skillsDir, "draft-skill", "SKILL.md"), "---\nname: draft-skill\n---\n\nWIP draft body");

    writeFileSync(join(paths.customFontsDir, "LXGWWenKai.ttf"), "TTF-BYTES");
    mkdirSync(join(paths.customFontsDir, "nested-bad"), { recursive: true });
    writeFileSync(join(paths.customFontsDir, "nested-bad", "ignore.ttf"), "SHOULD-NOT-PACK");

    mkdirSync(join(paths.mediaCreationDir, "sess-1"), { recursive: true });
    writeFileSync(join(paths.mediaCreationDir, "sess-1", "out.png"), "MEDIA-PNG");
    writeFileSync(join(paths.mediaCreationDir, "sess-1", "downloading.png.part"), "PARTIAL-TEMP");

    // 4. 全局工作区指引：源机只有 CLAUDE.md
    writeFileSync(join(paths.dataDir, "CLAUDE.md"), "# Source CLAUDE instructions");

    // 5. 三文件记忆（含 source: "ai" 与 pending 待确认项）+ Android Sidecar
    memoryStore.addMemory({ scope: "global", content: "User prefers Bun & TypeScript", source: "ai" }, false);
    memoryStore.addMemory(
      { scope: "assistant", assistantId: defaultAssistant.id, content: "Speak concisely", source: "manual" },
      false,
    );
    await memoryStore.enqueuePending({
      conversationId: "conv-1",
      conversationTitle: "Architecture Chat",
      assistantId: defaultAssistant.id,
      assistantName: defaultAssistant.name,
      content: "Pending memory awaiting user approval",
    });

    writeAndroidSidecarSync({
      version: 1,
      updatedAt: "2027-01-02T00:00:00.000Z",
      launchCount: 42,
      tables: {
        conversationFolders: [{ id: "folder-1", name: "Work", order_index: 0 }],
      },
    });

    // 6. 会话 + isContextCheckpoint + 托管工作区(磁盘上有私密文件，断言绝不打进备份) + 封存 pi 原生条目
    const managedWsDir = join(paths.workspacesDir, "ws-managed-1", "files");
    mkdirSync(managedWsDir, { recursive: true });
    writeFileSync(join(managedWsDir, "do-not-backup-repo.dat"), "LOCAL-ONLY-WORKSPACE-FILE");

    const userMsg: Message = {
      id: "u-1",
      role: "USER",
      createdAt: "2027-01-02T01:00:00.000Z",
      finishedAt: "2027-01-02T01:00:00.000Z",
      modelId: null,
      usage: null,
      translation: null,
      annotations: [],
      parts: [
        { type: "text", text: "Check screenshot" },
        { type: "image", url: "/api/files/4/content", metadata: { fileId: 4 } },
      ],
    };
    const checkpointMsg: Message = {
      id: "cp-1",
      role: "USER",
      createdAt: "2027-01-02T01:01:00.000Z",
      finishedAt: "2027-01-02T01:01:00.000Z",
      modelId: null,
      usage: null,
      translation: null,
      annotations: [],
      isContextCheckpoint: true,
      parts: [{ type: "text", text: "Summary checkpoint text" }],
    };
    const aiMsg: Message = {
      id: "a-1",
      role: "ASSISTANT",
      createdAt: "2027-01-02T01:02:00.000Z",
      finishedAt: "2027-01-02T01:02:03.000Z",
      modelId: "11111111-1111-4111-8111-111111111111",
      modelSnapshot: { modelId: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
      generationTimeMs: 3000,
      stepCount: 2,
      usage: { promptTokens: 200, completionTokens: 50, totalTokens: 250 },
      lastUsage: { promptTokens: 120, completionTokens: 30, totalTokens: 150 },
      translation: null,
      annotations: [],
      parts: [
        { type: "reasoning", reasoning: "Let me inspect" },
        { type: "text", text: "See attached /api/files/4/content" },
      ],
    };
    const conv: Conversation = {
      id: "conv-1",
      assistantId: defaultAssistant.id,
      title: "Architecture Chat",
      systemPrompt: null,
      chatSuggestions: ["Next"],
      isPinned: true,
      createAt: 1000,
      updateAt: 3000,
      workspaceId: "ws-managed-1",
      messages: [
        { id: "node-u1", selectIndex: 0, messages: [userMsg] },
        { id: "node-cp1", selectIndex: 0, messages: [checkpointMsg] },
        { id: "node-a1", selectIndex: 0, messages: [aiMsg] },
      ],
    };

    conversations.resetConversationsDbTo(
      [conv],
      [
        {
          id: "ws-managed-1",
          name: "默认工作区",
          type: "managed",
          root: "",
          permission_preset: "balanced",
          trusted_at: 1000,
          create_at: 1000,
          update_at: 1000,
          last_access_at: 1000,
        },
        {
          id: "ws-folder-missing",
          name: "Missing Repo",
          type: "folder",
          root: join(scratchDir, "non-existent-user-project"),
          permission_preset: "confirm_each",
          trusted_at: null,
          create_at: 1000,
          update_at: 1000,
          last_access_at: 1000,
        },
      ],
      { sessions: [], entries: [] },
    );

    appendEngineEntries(db, conv.id, "pi", aiMsg.id, [
      {
        format: "pi-session-v3",
        entryId: "pi-entry-1",
        payload: {
          type: "message",
          id: "pi-entry-1",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Let me inspect", thinkingSignature: "sig-keep-alive" },
              { type: "text", text: "See attached /api/files/4/content" },
            ],
          },
        },
      },
    ]);
    sealEngineEntries(db, conv.id, "pi", aiMsg.id, engineVisibleDigest([aiMsg]));
    writeEngineSessionHeader(db, conv.id, "pi", {
      format: "pi-session-v3",
      header: { avatar: "/api/files/4/content" },
    });

    // ── 执行导出 ──
    const zipPath = join(scratchDir, "v3-full.zip");
    const exportRes = await executeBackupExportToPath(zipPath);
    expect(exportRes.warnings).toEqual([]);
    expect(exportRes.includedItems).toEqual(["DATABASE", "FILES"]);

    // 校验 ZIP 内部结构：纯 ASCII upload 名、无孤儿、无 workspaces 文件、无 fonts 子目录、无 .part 残片
    await withZipReader(zipPath, (reader) => {
      const names = reader.entryNames();
      expect(names).toContain("pc-backup.json");
      expect(names).toContain("pc_conversations.db");
      expect(names).toContain("CLAUDE.md");
      expect(names.some((n) => n.startsWith("workspaces/"))).toBe(false);
      expect(names.some((n) => n.includes("nested-bad"))).toBe(false);
      expect(names.some((n) => n.endsWith(".part"))).toBe(false);
      expect(names).toContain("media_creation/sess-1/out.png");
      expect(names).toContain("pc-extracted/3.extracted.txt");
      expect(names).toContain("pc-engine-uploads/pi/my-plugin-1.0.0-abcd1234.tgz");
      expect(names).toContain("pc-engine-uploads/pi/scripts/helper.ts");
      const uploadEntries = names.filter((n) => n.startsWith("upload/"));
      // 2 个 PC 主附件(#3 与 #4) + 1 个 Android 跨持有域物理隔离副本(#4 同时被头像与会话引用 → _c1)，孤儿 #5 被排除
      expect(uploadEntries).toHaveLength(3);
      expect(uploadEntries.some((n) => n.includes("_c1."))).toBe(true);
      for (const u of uploadEntries) {
        const base = u.slice("upload/".length);
        expect(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)).toBe(true);
        expect(base.includes("%")).toBe(false);
      }
    });

    // ── 模拟切换到另一台已有脏数据与旧 ID 占位的目标电脑 ──
    resetCleanRuntime();
    mkdirSync(paths.filesDir, { recursive: true });
    // 目标机预置文件 #1..#20（迫使恢复分配 >= 21 的新 ID）+ 将被清理的旧孤儿文件 + 遮蔽用的旧 AGENTS.md + 旧残留技能
    const oldTargetFile = join(paths.filesDir, "20.txt");
    writeFileSync(oldTargetFile, "TARGET-OLD-FILE-SHOULD-BE-GCED");
    jsonStore.state.files = [
      { id: 20, path: oldTargetFile, fileName: "old.txt", mime: "text/plain", size: 30 },
    ];
    jsonStore.state.nextFileId = 21;
    writeFileSync(join(paths.dataDir, "AGENTS.md"), "# Old target AGENTS.md that used to shadow CLAUDE.md");
    mkdirSync(join(paths.skillsDir, "stale-target-skill"), { recursive: true });
    writeFileSync(join(paths.skillsDir, "stale-target-skill", "SKILL.md"), "---\nname: stale\ndescription: stale\n---");

    const summary = await restorePcBackupFromZipPath(zipPath, {
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(summary.format).toBe("pc-zip");
    expect(summary.appliedItems).toEqual(["DATABASE", "FILES"]);
    expect(summary.conversationsImported).toBe(1);
    expect(summary.skillsImported).toBe(2);

    // 1) 目标机旧磁盘附件已被精确物理回收（修复 D-13）
    expect(existsSync(oldTargetFile)).toBe(false);
    expect(jsonStore.state.files).toHaveLength(2);
    const restoredDoc = jsonStore.state.files.find((f) => f.fileName === "架构方案 100%定稿.pdf")!;
    const restoredImg = jsonStore.state.files.find((f) => f.fileName === "screenshot#1.png")!;
    expect(restoredDoc.id).toBeGreaterThanOrEqual(21);
    expect(restoredImg.id).toBeGreaterThanOrEqual(21);
    expect(readFileSync(restoredDoc.path, "utf8")).toBe("Project specification PDF raw bytes");
    expect(
      readFileSync(join(paths.filesDir, `${restoredDoc.id}.extracted.txt`), "utf8"),
    ).toBe("Extracted full document text for zero-wait Q&A");

    // 2) 多模态与负向墓碑 100% 无损保留
    const restoredModel = jsonStore.state.settings.providers[0]!.models[0]!;
    expect(restoredModel.inputModalities).toEqual(["TEXT", "AUDIO", "VIDEO", "PDF"]);
    expect(restoredModel.disabledAbilities).toEqual(["REASONING"]);
    expect(restoredModel.disabledInputModalities).toEqual(["IMAGE"]);
    expect(jsonStore.state.settings.webPasswordHash).toBe("hmac-sha256-secret-hash");
    expect((jsonStore.state.settings.displaySetting.userAvatar as { url: string }).url).toBe(
      `/api/files/${restoredImg.id}/content`,
    );
    expect(
      (
        jsonStore.state.settings.assistants[0]!.presetMessages[0] as unknown as {
          parts: Array<{ metadata: { fileId: number } }>;
        }
      ).parts[0]!.metadata.fileId,
    ).toBe(restoredDoc.id);

    // 3) AGENTS.md 遮蔽消除：目标机旧 AGENTS.md 已删，源机 CLAUDE.md 生效！
    expect(existsSync(join(paths.dataDir, "AGENTS.md"))).toBe(false);
    const activeAgents = readGlobalAgentsFile();
    expect(activeAgents.exists).toBe(true);
    expect(activeAgents.fileName).toBe("CLAUDE.md");
    expect(activeAgents.content).toBe("# Source CLAUDE instructions");

    // 4) 技能目录原子替换：旧残留技能被清除，多文件脚本与草稿技能完整保留
    expect(existsSync(join(paths.skillsDir, "stale-target-skill"))).toBe(false);
    expect(readFileSync(join(paths.skillsDir, "multi-skill", "scripts", "run.py"), "utf8")).toBe(
      "print('hello skill')",
    );
    expect(readFileSync(join(paths.skillsDir, "draft-skill", "SKILL.md"), "utf8")).toContain("WIP draft body");

    // 5) 上传型引擎插件包已恢复落位
    expect(existsSync(join(paths.dataDir, "engines", "pi", "uploads", "my-plugin-1.0.0-abcd1234.tgz"))).toBe(true);
    expect(existsSync(join(paths.dataDir, "engines", "pi", "uploads", "scripts", "helper.ts"))).toBe(true);

    // 6) 三文件记忆含 source: "ai" 与 pending 待确认队列完整恢复，Android Sidecar 无损带回
    expect(memoryStore.getGlobalMemories()[0]?.source).toBe("ai");
    expect(memoryStore.getGlobalMemories()[0]?.content).toBe("User prefers Bun & TypeScript");
    expect(memoryStore.getPending()).toHaveLength(1);
    expect(memoryStore.getPending()[0]?.content).toBe("Pending memory awaiting user approval");
    expect(readAndroidSidecar()?.launchCount).toBe(42);
    expect(readAndroidSidecar()?.tables?.conversationFolders?.[0]?.name).toBe("Work");

    // 7) 托管工作区自动补建空 files/ 与 tmp/ 立即可用(status === "ready")，缺失 folder 型仅补 tmp/ 保持 "missing"
    const restoredWorkspaces = listWorkspaces();
    const managedWs = restoredWorkspaces.find((w) => w.id === "ws-managed-1")!;
    const folderWs = restoredWorkspaces.find((w) => w.id === "ws-folder-missing")!;
    expect(workspaceStatus(managedWs)).toBe("ready");
    expect(existsSync(join(managedWs.root, "do-not-backup-repo.dat"))).toBe(false);
    expect(workspaceStatus(folderWs)).toBe("missing");
    expect(existsSync(join(paths.workspacesDir, "ws-folder-missing", "tmp"))).toBe(true);

    // 8) 会话检查点元数据与 pi_engine_entry 封存摘要 100% 命中（零退化！）
    const restoredConv = conversations.getConversation("conv-1")!;
    const restoredUser = restoredConv.messages[0]!.messages[0]!;
    const restoredCp = restoredConv.messages[1]!.messages[0]!;
    const restoredAi = restoredConv.messages[2]!.messages[0]!;
    expect((restoredUser.parts[1] as unknown as { metadata: { fileId: number } }).metadata.fileId).toBe(restoredImg.id);
    expect(restoredCp.isContextCheckpoint).toBe(true);
    expect(restoredAi.modelSnapshot).toEqual({ modelId: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" });
    expect(restoredAi.lastUsage).toEqual({ promptTokens: 120, completionTokens: 30, totalTokens: 150 });

    const view = buildEngineSessionView(conversations.getConversationsDb(), {
      conversationId: restoredConv.id,
      engine: "pi",
      neutral: [restoredUser, restoredCp, restoredAi],
      enriched: [restoredUser, restoredCp, restoredAi],
      syntheticIds: new Set(),
      userInputs: {},
      compactions: [],
    });
    const aiViewItem = view.items.find((item) => item.message.id === restoredAi.id)!;
    expect(aiViewItem.native).toBeDefined();
    expect(JSON.stringify(aiViewItem.native)).toContain("sig-keep-alive");
    expect(JSON.stringify(aiViewItem.native)).toContain(`/api/files/${restoredImg.id}/content`);
    expect(
      JSON.stringify(readEngineSessionHeader(conversations.getConversationsDb()!, restoredConv.id, "pi")?.header),
    ).toContain(`/api/files/${restoredImg.id}/content`);
    expect(loadEngineEntries(conversations.getConversationsDb()!, restoredConv.id, "pi")[0]?.digest).toBe(
      engineVisibleDigest([restoredAi]),
    );
  });

  test("v1.5.0 老备份向后兼容：v2 pc-backup.json (扁平 memories + JSON skills) + format 1 10 列 pc_conversations.db", async () => {
    // 预设目标机已有一个工作区（format 1 老库无 pc_workspace 表，恢复后目标机现有工作区必须原样保留）
    conversations.resetConversationsDbTo(
      [],
      [
        {
          id: "ws-keep-existing",
          name: "Existing Target Workspace",
          type: "managed",
          root: "",
          permission_preset: "balanced",
          trusted_at: 100,
          create_at: 100,
          update_at: 100,
          last_access_at: 100,
        },
      ],
      { sessions: [], entries: [] },
    );

    const legacyDumpPath = join(scratchDir, "legacy-format1.db");
    rmSync(legacyDumpPath, { force: true });
    const legacyDb = new Database(legacyDumpPath, { create: true, readwrite: true });
    legacyDb.exec(`
      CREATE TABLE pc_dump_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      INSERT INTO pc_dump_meta VALUES ('format', '1');
      CREATE TABLE pc_conversation (
        id TEXT PRIMARY KEY NOT NULL,
        assistant_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        suggestions TEXT NOT NULL DEFAULT '[]',
        is_pinned INTEGER NOT NULL DEFAULT 0,
        create_at INTEGER NOT NULL,
        update_at INTEGER NOT NULL
      );
      CREATE TABLE pc_message_node (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL,
        node_index INTEGER NOT NULL,
        messages TEXT NOT NULL DEFAULT '[]',
        select_index INTEGER NOT NULL DEFAULT 0
      );
    `);
    legacyDb
      .prepare("INSERT INTO pc_conversation VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("legacy-conv-1", conversations.DEFAULT_ASSISTANT_ID, "v1.5.0 Chat", "", "[]", 0, 500, 600);
    legacyDb
      .prepare("INSERT INTO pc_message_node VALUES (?, ?, ?, ?, ?)")
      .run(
        "legacy-node-1",
        "legacy-conv-1",
        0,
        JSON.stringify([
          {
            id: "legacy-m1",
            role: "USER",
            parts: [{ type: "text", text: "Hello from v1.5.0" }],
            annotations: [],
            createdAt: "2026-06-01T00:00:00.000Z",
            finishedAt: "2026-06-01T00:00:00.000Z",
            modelId: null,
            usage: null,
            translation: null,
          },
        ]),
        0,
      );
    legacyDb.close();

    const legacyZipPath = join(scratchDir, "legacy-v1.5.0.zip");
    const writer = new ZipWriter(legacyZipPath);
    writer.addJson("pc-backup.json", {
      version: 2,
      app: "RikkaHub PC",
      exportedAt: "2026-06-01T00:00:00.000Z",
      state: {
        settings: defaultState().settings,
        files: [],
        memories: [
          {
            id: 1,
            assistantId: "global",
            content: "Legacy flat global memory",
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
      skills: [
        {
          name: "legacy-json-skill",
          description: "From legacy JSON array",
          content: "---\nname: legacy-json-skill\ndescription: From legacy JSON array\n---\n\nLegacy body",
        },
      ],
    });
    await writer.addFile("pc_conversations.db", legacyDumpPath);
    writer.finalize();

    const summary = await restorePcBackupFromZipPath(legacyZipPath, {
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(summary.conversationsImported).toBe(1);
    expect(summary.skillsImported).toBe(1);
    expect(conversations.getConversation("legacy-conv-1")?.title).toBe("v1.5.0 Chat");
    expect(memoryStore.getGlobalMemories()[0]?.content).toBe("Legacy flat global memory");
    expect(existsSync(join(paths.skillsDir, "legacy-json-skill", "SKILL.md"))).toBe(true);
    // format 1 老库无 pc_workspace 表，目标机现有工作区保留不丢
    expect(listWorkspaces().some((w) => w.id === "ws-keep-existing")).toBe(true);
  });
});
