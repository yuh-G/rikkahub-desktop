// backup/android-codec/android-codec.test.ts — 第九章 §9.3 ③ & ④ 全矩阵跨端协议编解码与往返集成测试
//
// 覆盖矩阵：
//   1. `SettingsJsonMigrator` V1~V5 历史 JSON 迁移 & SQLite 孤立代理对 (`splitSqliteMergedSurrogates`) 自愈；
//   2. 记忆双向确定性桥 (`memory-bridge.ts`)：
//      - `PC → APP` `/profile.md` 生成（对齐 `Migration_27_28.kt`）；
//      - `APP → PC` YAML Frontmatter `title` 优先 (`饮食` vs `food`, D-10)、`[stated]` 剥离、自由段落单条保真；
//      - `APP → PC → APP` `derivedEntries ⊆ liveSet` 集合差原路径无损写回 + PC 侧编辑后自动作废旁车防过期数据复活；
//   3. `PC → APP (Room v36)` 零容错严格契约校验：
//      - 等价 Kotlin `JsonInstant`（零 `coerceInputValues`）校验 `settings.json` 全部非空字段、UUID、小写 `role`、
//        无 `allowConversationPromptInjection` (D-1)、`Model` 仅 `TEXT|IMAGE`；
//      - 校验 `rikka_hub.db` v36 identityHash、14 表、`PRAGMA foreign_key_check = 0`、`ConversationEntity.config = ""` 非 `"null"` (D-9)、
//        `preview` 跳过 `isContextCheckpoint`、工作区 `engineCompactions` 导出副本物化 `isContextCheckpoint`；
//      - 校验跨持有域共享附件 `<stem>_c<k>.<ext>` 物理副本隔离 (P1-8)、纯 ASCII 无 `%` 文件名、`managed_files`、`fonts/` 平铺；
//   4. `APP → PC` 与 `APP → PC → APP` 端到端全保真往返：
//      - Room v36 非空 `rikka_hub-wal` + 跨架构 `rikka_hub-shm` 安全归并恢复 (D-8)；
//      - 决策 3（`Sean AI` 体验 Key 与 `新希望`/`砂糖酒馆` 空壳跳过 + D-4 防悬空模型 UUID）；
//      - P1-3（`ChatGPT` SIWC `7ff4695a-...` `registration` / `Grok` `credential` / `mediaGenerationProviders` + `imageGenerationModelId` / `media_creation/**` `.part` 过滤）；
//      - P1-7（`sendOnEnter` 与 `chatFontFamily` 双端人体工学隔离）、D-5（`Model` 负向能力/模态墓碑）、P0-5（`isContextCheckpoint` + 消息扩展元数据）；
//      - 10 张旁车扩展表往返保真与删会话后的外键自动清洗；
//      - 旧版 Room v24 `MemoryEntity` 兼容读取与 `sweepRetiredCachedAndroidDbIn` 历史残留清理。

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rkh-android-codec-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = isolatedDataDir;

const jsonStore = await import("../../persistence/json-store");
const { defaultSettings, defaultState } = await import("../../app-config/defaults");
const conversations = await import("../../conversations");
const { memoryStore, GLOBAL_MEMORY_ID } = await import("../../memory");
const { sweepRetiredCachedAndroidDbIn } = await import("../../persistence/data-dir-hygiene");
const { customFontsDir, filesDir, mediaCreationDir, skillsDir } = await import("../../foundation/paths");
const {
  ANDROID_ROOM_IDENTITY_HASH,
  ANDROID_ROOM_SCHEMA_VERSION,
} = await import("../../foundation/types/android-contract");
const {
  CHATGPT_SIWC_PROVIDER_ID,
  GROK_OAUTH_PROVIDER_ID,
  SEAN_AI_PRESET_MODEL_IDS,
  SEAN_AI_PROVIDER_ID,
} = await import("../../model-providers/catalog");
const { buildZip } = await import("../../test-utils/build-zip");
const {
  ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY,
  ANDROID_SETTINGS_PROPERTY_REGISTRY,
  buildAndroidMemoryFilesFromPc,
  decodeAndroidMessageToPc,
  executeBackupExportToPath,
  migrateAndroidSettingsJsonObject,
  parseAndroidMemoryFilesToPc,
  readAndroidSidecar,
  replaceLoneSurrogates,
  restoreBackupFromZipPath,
  SEAN_AI_TRIAL_API_KEY,
  splitSqliteMergedSurrogates,
  UUID_RE,
  withZipReader,
  writeAndroidSidecarSync,
} = await import("../index");
import androidSchemaV36 from "./android-schema-v36.json";

import type { Conversation, State } from "../../foundation/types";

const scratchRoot = mkdtempSync(join(tmpdir(), "rkh-android-codec-scratch-"));

function resetCleanPcEnvironment(): void {
  conversations.openConversationsDb();
  conversations.initConversationsRuntime();
  conversations.resetConversationsDbTo([], [], { sessions: [], entries: [] });
  rmSync(filesDir, { recursive: true, force: true });
  rmSync(customFontsDir, { recursive: true, force: true });
  rmSync(skillsDir, { recursive: true, force: true });
  rmSync(mediaCreationDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  jsonStore.setState(defaultState() as unknown as State);
  writeAndroidSidecarSync(null);
  memoryStore.clearAll();
  memoryStore.loaded = true;
}

beforeEach(() => {
  resetCleanPcEnvironment();
  void conversations.getConversationsDb();
});

afterAll(async () => {
  await jsonStore.flushSaveState().catch(() => {});
  await memoryStore.flush().catch(() => {});
  try {
    rmSync(scratchRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("1. SettingsJsonMigrator V1~V5 与孤立代理对自愈", () => {
  test("迁移旧 FQN MCP/Part 类名、tool_call+tool_result 合并、内嵌 quickMessages、V4 禁用注入清空及 V5 balanceOption→quotaQuery", () => {
    const legacy = {
      mcpServers: [
        {
          type: "me.rerere.rikkahub.data.mcp.McpServerConfig.SseTransportServer",
          id: "11111111-1111-4111-8111-000000000001",
          url: "https://mcp.example/sse",
        },
      ],
      providers: [
        {
          type: "openai",
          id: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e",
          name: "OpenAI",
          apiKey: "sk-v4",
          balanceOption: {
            enabled: true,
            apiPath: "/user/balance",
            resultPath: "data.balance",
          },
        },
      ],
      assistants: [
        {
          id: "0950e2dc-9bd5-4801-afa3-aa887aa36b4e",
          name: "旧版助手",
          allowConversationPromptInjection: true,
          modeInjectionIds: ["22222222-2222-4222-8222-000000000001"],
          lorebookIds: ["33333333-3333-4333-8333-000000000001"],
          quickMessages: [{ title: "总结", content: "请总结上文" }],
          presetMessages: [
            {
              role: "assistant",
              parts: [
                {
                  type: "me.rerere.ai.ui.UIMessagePart.ToolCall",
                  toolCallId: "tc-1",
                  toolName: "calc",
                  arguments: '{"expr":"1+1"}',
                },
                {
                  type: "me.rerere.ai.ui.UIMessagePart.ToolResult",
                  toolCallId: "tc-1",
                  toolName: "calc",
                  content: "2",
                },
              ],
            },
          ],
        },
      ],
    };

    const migrated = migrateAndroidSettingsJsonObject(legacy) as any;
    expect(migrated.mcpServers[0].type).toBe("sse");
    expect(migrated.providers[0].quotaQuery).toEqual({
      enabled: true,
      method: "GET",
      url: "{{baseUrl}}/user/balance",
      headers: [{ name: "Authorization", value: "Bearer {{apiKey}}" }],
      body: "",
      resultPath: "data.balance",
    });
    expect("balanceOption" in migrated.providers[0]).toBe(false);

    const assistant = migrated.assistants[0];
    expect("allowConversationPromptInjection" in assistant).toBe(false);
    expect(assistant.modeInjectionIds).toEqual([]);
    expect(assistant.lorebookIds).toEqual([]);
    expect(Array.isArray(migrated.quickMessages) && migrated.quickMessages.length).toBe(1);
    expect(assistant.quickMessageIds).toEqual([migrated.quickMessages[0].id]);

    const presetParts = assistant.presetMessages[0].parts;
    expect(presetParts.map((p: any) => p.type)).toEqual(["tool_call", "tool_result"]);
    // 经消息解码器进一步将旧 tool_call + tool_result 合并为现代单条 tool 部件
    const decodedPreset = decodeAndroidMessageToPc(assistant.presetMessages[0]);
    expect(decodedPreset?.parts).toHaveLength(1);
    expect(decodedPreset?.parts[0]?.type).toBe("tool");
    expect((decodedPreset?.parts[0] as any)?.input).toBe('{"expr":"1+1"}');
    expect((decodedPreset?.parts[0] as any)?.output).toEqual([{ type: "text", text: "2" }]);
  });

  test("replaceLoneSurrogates 与 splitSqliteMergedSurrogates 自愈损坏 UTF-16 代理项", () => {
    expect(replaceLoneSurrogates("hello\uD800world\uDC00!")).toBe("hello\uFFFDworld\uFFFD!");
    // Emoji 😀 (U+1F600) 正常代理对必须完整保留
    expect(splitSqliteMergedSurrogates("正常😀表情")).toBe("正常😀表情");
    // SQLite 合并孤立高代理吞掉紧随其后的 JSON 引号 `"` (0xDC00 | 0x22 = 0xDC22) 时，精确拆出 U+FFFD 与 `"` 恢复合法 JSON!
    const corruptedJson = '{"text":"吞掉引号\uD83D\uDC22}';
    expect(() => JSON.parse(corruptedJson)).toThrow();
    const healedJson = splitSqliteMergedSurrogates(corruptedJson);
    expect(JSON.parse(healedJson)).toEqual({ text: "吞掉引号\uFFFD" });
  });
});

describe("2. 记忆双向确定性桥 (memory-bridge.ts, 决策1 & D-10)", () => {
  const ASSISTANT_A = "aaaaaaaa-1111-4111-8111-000000000001";

  test("APP → PC → APP:YAML title 优先、剥离 [stated]、自由段落整篇保真、未改文件原路径写回、已改文件作废归入 /profile.md", () => {
    const appRows = [
      {
        id: "11111111-0000-4000-8000-000000000001",
        assistantId: "__global__",
        path: "/profile.md",
        content: "---\ntitle: 用户档案\n---\n\n- [stated] 名字叫 Mirsky\n- 使用 Windows 11 工作站\n",
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        id: "11111111-0000-4000-8000-000000000002",
        assistantId: "__global__",
        path: "/food.md",
        content: "---\ntitle: 饮食禁忌\n---\n\n- [stated] 不吃香菜\n- 喜欢冰美式\n",
        createdAt: 1100,
        updatedAt: 2100,
      },
      {
        id: "11111111-0000-4000-8000-000000000003",
        assistantId: ASSISTANT_A,
        path: "/notes/project.md",
        content: "---\ntitle: 架构备忘\n---\n\n这是一段多行自由叙事段落，\n包含上下文说明，不能被拆碎成多条。\n",
        createdAt: 1200,
        updatedAt: 2200,
      },
    ];

    // 1) APP → PC 确定性解析
    const parsed = parseAndroidMemoryFilesToPc(appRows);
    expect(parsed.memories.map((m) => ({ assistantId: m.assistantId, content: m.content }))).toEqual([
      { assistantId: GLOBAL_MEMORY_ID, content: "名字叫 Mirsky" },
      { assistantId: GLOBAL_MEMORY_ID, content: "使用 Windows 11 工作站" },
      // D-10:优先采用 YAML frontmatter title `饮食禁忌` 而非文件名 `food`
      { assistantId: GLOBAL_MEMORY_ID, content: "[饮食禁忌] 不吃香菜" },
      { assistantId: GLOBAL_MEMORY_ID, content: "[饮食禁忌] 喜欢冰美式" },
      {
        assistantId: ASSISTANT_A,
        content: "[架构备忘] 这是一段多行自由叙事段落，\n包含上下文说明，不能被拆碎成多条。",
      },
    ]);

    // 2) 未修改时 PC → APP:非 /profile.md 文件按集合差检验 100% 原路径原内容写回，且不与 /profile.md 重复!
    const roundtripUnchanged = buildAndroidMemoryFilesFromPc(
      parsed.memories,
      parsed.sidecarFiles,
      3000,
    );

    const foodBack = roundtripUnchanged.find((r) => r.assistantId === "__global__" && r.path === "/food.md");
    expect(foodBack?.content).toBe(appRows[1]!.content);
    const profileBack = roundtripUnchanged.find((r) => r.assistantId === "__global__" && r.path === "/profile.md");
    expect(profileBack?.content).toContain("- [stated] 名字叫 Mirsky");
    expect(profileBack?.content).not.toContain("不吃香菜"); // 已由 /food.md 承载，绝不双份重复!

    const notesBack = roundtripUnchanged.find(
      (r) => r.assistantId === ASSISTANT_A && r.path === "/notes/project.md",
    );
    expect(notesBack?.content).toBe(appRows[2]!.content);
    expect(
      roundtripUnchanged.find((r) => r.assistantId === ASSISTANT_A && r.path === "/profile.md"),
    ).toBeUndefined();

    // 3) 用户在 PC 删掉了 `[饮食禁忌] 不吃香菜` 并新增了一条记忆 → /food.md 旁车自动作废不写回，剩余项合入 /profile.md
    const roundtripEdited = buildAndroidMemoryFilesFromPc(
      [
        { assistantId: GLOBAL_MEMORY_ID, content: "名字叫 Mirsky", updatedAt: 3100 },
        { assistantId: GLOBAL_MEMORY_ID, content: "使用 Windows 11 工作站", updatedAt: 3100 },
        { assistantId: GLOBAL_MEMORY_ID, content: "[饮食禁忌] 喜欢冰美式", updatedAt: 3100 },
        { assistantId: GLOBAL_MEMORY_ID, content: "新加的桌面记忆", updatedAt: 3100 },
      ],
      parsed.sidecarFiles,
      3100,
    );
    expect(roundtripEdited.some((r) => r.path === "/food.md")).toBe(false);
    const editedProfile = roundtripEdited.find((r) => r.assistantId === "__global__" && r.path === "/profile.md")!;
    expect(editedProfile.content).not.toContain("不吃香菜");
    expect(editedProfile.content).toContain("- [stated] [饮食禁忌] 喜欢冰美式");
    expect(editedProfile.content).toContain("- [stated] 新加的桌面记忆");
  });
});

describe("3. PC → APP (Room v36) 零容错严格契约与跨持有域附件物理隔离", () => {
  test("导出 settings.json 与 rikka_hub.db 满足 Kotlin JsonInstant 严格契约、外键零违规、共享图片跨会话独立副本、无 % 文件名", async () => {
    // 准备一张被「助手头像 + 会话A + 会话B」三个持有域同时引用的图片（文件名故意带中文、空格与百分号 %）
    const sharedImgDisk = join(filesDir, "1.png");
    writeFileSync(sharedImgDisk, "PNG-SHARED-BYTES");
    const docDisk = join(filesDir, "2.pdf");
    writeFileSync(docDisk, "PDF-DOC-BYTES");

    mkdirSync(customFontsDir, { recursive: true });
    writeFileSync(join(customFontsDir, "Inter.ttf"), "TTF-BYTES");
    // 子目录字体（违规嵌套）绝不能被打包进 Android fonts/
    mkdirSync(join(customFontsDir, "nested-illegal"), { recursive: true });
    writeFileSync(join(customFontsDir, "nested-illegal", "bad.ttf"), "BAD-NESTED");

    const ASSISTANT_UUID = "0950e2dc-9bd5-4801-afa3-aa887aa36b4e";
    const LOREBOOK_UUID = "44444444-1111-4111-8111-000000000001";
    const MODE_UUID = "55555555-1111-4111-8111-000000000001";
    const CONV_A = "66666666-1111-4111-8111-00000000000a";
    const CONV_B = "66666666-1111-4111-8111-00000000000b";
    const CONV_WS = "66666666-1111-4111-8111-00000000000c";

    const base = defaultSettings();
    jsonStore.setState({
      ...(defaultState() as unknown as State),
      files: [
        {
          id: 1,
          path: sharedImgDisk,
          fileName: "100% 架构图 (v1).png",
          mime: "image/png",
          size: 16,
        },
        {
          id: 2,
          path: docDisk,
          fileName: "需求规格 50%.pdf",
          mime: "application/pdf",
          size: 13,
        },
      ],
      nextFileId: 3,
      settings: {
        ...base,
        assistantId: ASSISTANT_UUID,
        selectedASRProviderId: null,
        lorebooks: [
          {
            id: LOREBOOK_UUID,
            name: "世界书A",
            entries: [
              {
                id: "44444444-1111-4111-8111-000000000002",
                name: "词条1",
                enabled: true,
                priority: 0,
                position: "AFTER_SYSTEM_PROMPT",
                content: "设定内容",
                injectDepth: 4,
                role: "USER", // PC 大写 → 导出必须转小写 "user"
                keywords: ["Rikka"],
              },
            ],
          },
        ] as any,
        modeInjections: [
          {
            id: MODE_UUID,
            name: "模式A",
            enabled: true,
            priority: 1,
            position: "TOP_OF_CHAT",
            content: "模式提示",
            injectDepth: 2,
            role: "ASSISTANT", // PC 大写 → 导出必须转小写 "assistant"
          },
        ] as any,
        assistants: [
          {
            ...base.assistants[0]!,
            id: ASSISTANT_UUID,
            name: "主助手",
            avatar: { type: "url", url: "/api/files/1/content" },
            allowConversationPromptInjection: true, // D-1 炸弹源 → 导出必须彻底剥离!
            lorebookIds: [LOREBOOK_UUID],
            modeInjectionIds: [MODE_UUID],
          } as any,
        ],
      },
    });

    memoryStore.importFlatMemories(
      [{ id: 1, assistantId: GLOBAL_MEMORY_ID, content: "偏好深色模式", createdAt: 1000, updatedAt: 1000 }],
      "replace",
    );

    const convA: Conversation = {
      id: CONV_A,
      assistantId: ASSISTANT_UUID,
      title: "会话 A",
      systemPrompt: null,
      chatSuggestions: [],
      isPinned: false,
      messages: [
        {
          id: "77777777-0000-4000-8000-000000000001",
          selectIndex: 0,
          messages: [
            {
              id: "88888888-0000-4000-8000-000000000001",
              role: "USER",
              parts: [
                { type: "image", url: "/api/files/1/content?thumb=1", metadata: { fileId: 1 } },
                { type: "document", url: "/api/files/2/content", fileName: "需求规格 50%.pdf", mime: "application/pdf" },
                { type: "text", text: "旧上下文提问" },
              ],
              annotations: [],
              createdAt: "2026-12-01T10:00:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ],
        },
        {
          id: "77777777-0000-4000-8000-000000000002",
          selectIndex: 0,
          messages: [
            {
              id: "88888888-0000-4000-8000-000000000002",
              role: "USER",
              isContextCheckpoint: true,
              parts: [{ type: "text", text: "## 压缩摘要（不应成为会话列表 preview）" }],
              annotations: [],
              createdAt: "2026-12-01T10:05:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ],
        },
      ],
      createAt: 1000,
      updateAt: 2000,
    };

    const convB: Conversation = {
      id: CONV_B,
      assistantId: ASSISTANT_UUID,
      title: "会话 B（共享同张图片）",
      systemPrompt: null,
      chatSuggestions: [],
      isPinned: false,
      messages: [
        {
          id: "77777777-0000-4000-8000-000000000003",
          selectIndex: 0,
          messages: [
            {
              id: "88888888-0000-4000-8000-000000000003",
              role: "ASSISTANT",
              parts: [
                { type: "image", url: "/api/files/1/content" },
                { type: "text", text: "**最新真实回复**，应作为 preview！" },
              ],
              annotations: [{ type: "model_call_error", message: "strip-me" }],
              createdAt: "2026-12-01T10:10:00.000Z",
              finishedAt: "2026-12-01T10:10:02.000Z",
              modelId: null,
              usage: null,
              translation: null,
              modelSnapshot: { modelId: "gpt-5.4", displayName: "GPT-5.4" },
              generationTimeMs: 1280,
              stepCount: 3,
              lastUsage: { promptTokens: 500, completionTokens: 120, totalTokens: 620 },
            },
          ],
        },
      ],
      createAt: 1100,
      updateAt: 2100,
    };

    const convWs: Conversation = {
      id: CONV_WS,
      assistantId: ASSISTANT_UUID,
      workspaceId: "ws-demo",
      title: "工作区长会话",
      systemPrompt: null,
      chatSuggestions: [],
      isPinned: false,
      engineCompactions: [
        {
          cutMessageId: "88888888-0000-4000-8000-000000000011",
          summary: "工作区前 40 轮文件重构摘要",
          tokensBefore: 18000,
          createdAt: "2026-12-01T09:29:00.000Z",
        },
      ],
      messages: [
        {
          id: "77777777-0000-4000-8000-000000000010",
          selectIndex: 0,
          messages: [
            {
              id: "88888888-0000-4000-8000-000000000010",
              role: "USER",
              parts: [{ type: "text", text: "第 1 轮" }],
              annotations: [],
              createdAt: "2026-12-01T09:00:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ],
        },
        {
          id: "77777777-0000-4000-8000-000000000011",
          selectIndex: 0,
          messages: [
            {
              id: "88888888-0000-4000-8000-000000000011",
              role: "USER",
              parts: [{ type: "text", text: "第 41 轮继续" }],
              annotations: [],
              createdAt: "2026-12-01T09:30:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ],
        },
      ],
      createAt: 1200,
      updateAt: 2200,
    };

    conversations.persistConversation(convA);
    conversations.persistConversation(convB);
    conversations.persistConversation(convWs);

    const zipPath = join(scratchRoot, "pc-to-app-v36.zip");
    await executeBackupExportToPath(zipPath);

    await withZipReader(zipPath, async (reader) => {
      const entryNames = reader.entries().map((e) => e.name);
      // fonts/ 严格单层平铺，严禁带出子目录
      expect(entryNames).toContain("fonts/Inter.ttf");
      expect(entryNames.some((n) => n.startsWith("fonts/") && n.slice("fonts/".length).includes("/"))).toBe(false);

      // upload/ 所有文件名均为纯 ASCII 无 %、无空格、无中文（防 Android Uri.parse 二次解码裂图）
      const uploadFiles = entryNames.filter((n) => n.startsWith("upload/"));
      // fileId=1 被头像 + convA + convB 三域共享 → 3 个独立物理文件；fileId=2 仅 convA 用 → 1 个文件；共 4 个!
      expect(uploadFiles).toHaveLength(4);
      for (const uf of uploadFiles) {
        const baseName = uf.slice("upload/".length);
        expect(baseName).toMatch(/^[A-Za-z0-9._-]+$/);
        expect(baseName.includes("%")).toBe(false);
      }

      // 严格校验 settings.json（模拟 Kotlin JsonInstant 零容错反序列化）
      const settingsObj = JSON.parse(reader.readEntryText("settings.json")) as Record<string, any>;
      expect("init" in settingsObj).toBe(false);
      for (const [key, spec] of Object.entries(ANDROID_SETTINGS_PROPERTY_REGISTRY)) {
        if (spec.kind === "transient") continue;
        if (key === "searchServices" || key === "searchServiceSelected") continue;
        if (!spec.nullable) {
          expect(settingsObj[key] !== null && settingsObj[key] !== undefined, `Settings.${key} 非空字段出现 null/undefined`).toBe(
            true,
          );
        }
      }
      for (const [key, spec] of Object.entries(ANDROID_DISPLAY_SETTING_PROPERTY_REGISTRY)) {
        if (!spec.nullable && key in settingsObj.displaySetting) {
          expect(settingsObj.displaySetting[key] !== null, `DisplaySetting.${key} 非空字段出现 null`).toBe(true);
        }
      }
      for (const uuidKey of [
        "chatModelId",
        "fastModelId",
        "imageGenerationModelId",
        "translateModeId",
        "ocrModelId",
        "assistantId",
        "selectedTTSProviderId",
      ]) {
        expect(settingsObj[uuidKey]).toMatch(UUID_RE);
      }
      expect(settingsObj.selectedASRProviderId).toBeNull();
      expect(settingsObj.lorebooks[0].entries[0].role).toBe("user");
      expect(settingsObj.modeInjections[0].role).toBe("assistant");
      expect("allowConversationPromptInjection" in settingsObj.assistants[0]).toBe(false);
      expect(settingsObj.assistants[0].lorebookIds).toEqual([LOREBOOK_UUID]);
      expect(settingsObj.assistants[0].modeInjectionIds).toEqual([MODE_UUID]);

      // 严格校验 Room v36 rikka_hub.db
      const dbExtractPath = join(scratchRoot, "inspect-rikka_hub.db");
      await reader.extractEntryToFile("rikka_hub.db", dbExtractPath);
      const rk = new Database(dbExtractPath, { readonly: true });
      try {
        expect((rk.query("PRAGMA user_version").get() as any).user_version).toBe(ANDROID_ROOM_SCHEMA_VERSION);
        expect((rk.query("SELECT identity_hash FROM room_master_table WHERE id = 42").get() as any).identity_hash).toBe(
          ANDROID_ROOM_IDENTITY_HASH,
        );
        const fkViolations = rk.query("PRAGMA foreign_key_check").all();
        expect(fkViolations).toEqual([]);

        const expectedTables = (androidSchemaV36.database.entities as Array<{ tableName: string }>)
          .map((e) => e.tableName)
          .sort();
        const actualTables = (
          rk
            .query(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('room_master_table', 'android_metadata')",
            )
            .all() as Array<{ name: string }>
        )
          .map((r) => r.name)
          .sort();
        expect(actualTables).toEqual(expectedTables);

        // D-9:未配 ConversationConfig 时 config 列必须为空串 ""，绝不能是 "null"
        const convRows = rk.query("SELECT id, config, preview FROM ConversationEntity").all() as Array<{
          id: string;
          config: string;
          preview: string;
        }>;
        const rowA = convRows.find((r) => r.id === CONV_A)!;
        const rowB = convRows.find((r) => r.id === CONV_B)!;
        expect(rowA.config).toBe("");
        // preview 必须跳过 isContextCheckpoint，落到真实提问文本
        expect(rowA.preview).toBe("旧上下文提问");
        // preview 剥离粗体 Markdown 标记
        expect(rowB.preview).toBe("最新真实回复，应作为 preview！");

        // P1-8:头像 URI、会话 A 图片 URI、会话 B 图片 URI 必须互不相同（单会话删除互不误伤）
        const avatarUri = settingsObj.assistants[0].avatar.url as string;
        const nodeAJson = (
          rk.query("SELECT messages FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC").all(CONV_A) as Array<{
            messages: string;
          }>
        )[0]!.messages;
        const nodeBJson = (
          rk.query("SELECT messages FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC").all(CONV_B) as Array<{
            messages: string;
          }>
        )[0]!.messages;
        const uriA = JSON.parse(nodeAJson)[0].parts[0].url as string;
        const uriB = JSON.parse(nodeBJson)[0].parts[0].url as string;
        expect(new Set([avatarUri, uriA, uriB]).size).toBe(3);

        // managed_files 保留了人类可读原始文件名
        const managedNames = (
          rk.query("SELECT display_name FROM managed_files").all() as Array<{ display_name: string }>
        ).map((r) => r.display_name);
        expect(managedNames).toContain("100% 架构图 (v1).png");
        expect(managedNames).toContain("需求规格 50%.pdf");

        // 工作区会话导出副本自动在 firstKeptNodeId 前物化了一条 isContextCheckpoint 节点（且未改动 PC 活库）
        const wsNodes = (
          rk.query("SELECT messages FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC").all(CONV_WS) as Array<{
            messages: string;
          }>
        ).map((r) => JSON.parse(r.messages)[0]);
        expect(wsNodes).toHaveLength(3);
        expect(wsNodes[1].isContextCheckpoint).toBe(true);
        expect(wsNodes[1].parts[0].text).toContain("工作区前 40 轮文件重构摘要");

        const livePcWsNodes = conversations.loadConversationNodesFromDb(
          conversations.getConversationsDb()!,
          CONV_WS,
        );
        expect(livePcWsNodes).toHaveLength(2);
      } finally {
        rk.close();
      }
    });
  });
});

describe("4. APP → PC 与 APP → PC → APP 全链路往返 (含 WAL 归并、旁车 10 表、决策3、P1-3、P1-7、D-5、P0-5)", () => {
  test("含未刷盘 -wal 与跨架构 -shm 的 Room v36 安卓包完整导入 PC，并在二次导出给 APP 时无损还原全部专属资产", async () => {
    const appBuildDir = mkdtempSync(join(scratchRoot, "app-v36-wal-"));
    const appDbPath = join(appBuildDir, "rikka_hub.db");

    const APP_CONV_KEEP = "aaaaaaaa-1111-4111-8111-000000000001";
    const APP_CONV_DROP = "aaaaaaaa-1111-4111-8111-000000000002";
    const APP_FOLDER_ID = "ffffffff-1111-4111-8111-000000000001";
    const APP_MEDIA_MODEL_ID = "dddddddd-1111-4111-8111-000000000001";
    const APP_SIWC_MODEL_ID = "eeeeeeee-1111-4111-8111-000000000001";
    const APP_GROK_MODEL_ID = "eeeeeeee-1111-4111-8111-000000000002";
    const SEAN_FIRST_MODEL_ID = [...SEAN_AI_PRESET_MODEL_IDS][0]!;

    // 1) 按 Room v36 Schema 创建数据库，开启 WAL 模式并故意不关闭连接直接拷贝主库 + -wal（制造主库为空、全部数据仅在 -wal 中的极端真实场景!）
    const appDb = new Database(appDbPath);
    appDb.exec("PRAGMA journal_mode = WAL;");
    appDb.exec("PRAGMA synchronous = NORMAL;");
    for (const entity of androidSchemaV36.database.entities) {
      appDb.exec(entity.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
    }
    appDb.exec("CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY, identity_hash TEXT)");
    appDb
      .prepare("INSERT OR REPLACE INTO room_master_table (id, identity_hash) VALUES (42, ?)")
      .run(ANDROID_ROOM_IDENTITY_HASH);
    appDb.exec(`PRAGMA user_version = ${ANDROID_ROOM_SCHEMA_VERSION};`);

    appDb
      .prepare("INSERT INTO conversation_folder (id, assistant_id, name, sort_index, create_at) VALUES (?, ?, ?, ?, ?)")
      .run(APP_FOLDER_ID, "0950e2dc-9bd5-4801-afa3-aa887aa36b4e", "工作研究", 1, 1000);

    appDb
      .prepare(
        `INSERT INTO ConversationEntity (
          id, assistant_id, title, nodes, create_at, update_at, suggestions, is_pinned,
          custom_system_prompt, mode_injection_ids, lorebook_ids, workspace_cwd, folder_id, config, preview
        ) VALUES (?, ?, ?, '[]', ?, ?, '[]', 1, '', '[]', '[]', '/storage/emulated/0/proj', ?, '', '预览')`,
      )
      .run(APP_CONV_KEEP, "0950e2dc-9bd5-4801-afa3-aa887aa36b4e", "保留会话(WAL帧)", 1000, 2000, APP_FOLDER_ID);

    appDb
      .prepare(
        "INSERT INTO ConversationEntity (id, title, nodes, create_at, update_at) VALUES (?, ?, '[]', ?, ?)",
      )
      .run(APP_CONV_DROP, "稍后在PC删除的会话", 1000, 1500);

    const keepNodeId = "bbbbbbbb-1111-4111-8111-000000000001";
    const dropNodeId = "bbbbbbbb-1111-4111-8111-000000000002";
    const checkpointMsg = {
      id: "cccccccc-1111-4111-8111-000000000001",
      role: "assistant",
      isContextCheckpoint: true,
      parts: [
        { type: "text", text: "前情提要检查点" },
        {
          type: "image",
          url: "file:///data/user/0/me.rerere.rikkahub/files/upload/uuid-upload-1.png",
        },
        {
          type: "tool",
          toolCallId: "tc-auto",
          toolName: "web_search",
          input: '{"q":"RikkaHub"}',
          output: [{ type: "text", text: "found" }],
          approvalState: { type: "auto_approved", reason: "只读安全查询" },
          startedAt: "2026-12-20T08:00:00Z",
          finishedAt: "2026-12-20T08:00:02Z",
        },
      ],
      annotations: [],
      createdAt: "2026-12-20T08:00:00",
      finishedAt: "2026-12-20T08:00:03",
      modelId: APP_SIWC_MODEL_ID,
      modelSnapshot: { modelId: "gpt-5.4", displayName: "GPT-5.4" },
      usage: { promptTokens: 1200, completionTokens: 200, totalTokens: 1400 },
      lastUsage: { promptTokens: 450, completionTokens: 80, totalTokens: 530 },
      generationTimeMs: 2450,
      stepCount: 2,
    };
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, 0, ?, 0)")
      .run(keepNodeId, APP_CONV_KEEP, JSON.stringify([checkpointMsg]));
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, 0, ?, 0)")
      .run(
        dropNodeId,
        APP_CONV_DROP,
        JSON.stringify([
          {
            id: "cccccccc-1111-4111-8111-000000000002",
            role: "user",
            parts: [{ type: "text", text: "临时对话" }],
            createdAt: "2026-12-20T08:01:00",
          },
        ]),
      );

    // 写入 memory_file + managed_files + 旁车表（favorites 分别关联保留会话与待删会话以验证外键过滤）
    appDb
      .prepare(
        "INSERT INTO memory_file (assistant_id, path, content, updated_at) VALUES ('__global__', '/habits.md', ?, 200)",
      )
      .run("---\ntitle: 作息习惯\n---\n\n- [stated] 习惯深夜写代码\n");
    appDb
      .prepare(
        "INSERT INTO managed_files (relative_path, folder, display_name, mime_type, size_bytes, created_at, updated_at) VALUES (?, 'upload', ?, 'image/png', 14, 100, 200)",
      )
      .run("upload/uuid-upload-1.png", "手绘系统架构图.png");
    appDb
      .prepare(
        "INSERT INTO favorites (id, type, ref_key, ref_json, snapshot_json, meta_json, created_at, updated_at) VALUES (?, 'node', ?, '{}', '{}', null, 100, 200)",
      )
      .run("11111111-aaaa-4bbb-8ccc-000000000001", `node:${APP_CONV_KEEP}:${keepNodeId}`);
    appDb
      .prepare(
        "INSERT INTO favorites (id, type, ref_key, ref_json, snapshot_json, meta_json, created_at, updated_at) VALUES (?, 'node', ?, '{}', '{}', null, 100, 200)",
      )
      .run("11111111-aaaa-4bbb-8ccc-000000000002", `node:${APP_CONV_DROP}:${dropNodeId}`);
    appDb
      .prepare(
        "INSERT INTO media_creation_session (id, title, draft, create_at, update_at) VALUES (?, '生图会话', '{}', 100, 200)",
      )
      .run("99999999-1111-4111-8111-000000000001");

    // 在连接仍打开、尚未 checkpoint 时直接读取主库与 -wal 字节打进安卓备份包，并附上伪造跨架构 rikka_hub-shm
    const rawMainDbBytes = readFileSync(appDbPath);
    const walFile = `${appDbPath}-wal`;
    const rawWalBytes = existsSync(walFile) ? readFileSync(walFile) : Buffer.alloc(0);
    expect(rawWalBytes.byteLength).toBeGreaterThan(0);
    appDb.close();

    const appSettings = {
      launchCount: 108,
      chatModelId: APP_SIWC_MODEL_ID,
      fastModelId: SEAN_FIRST_MODEL_ID, // 指向即将被跳过的出厂 Sean AI 体验模型 → D-4 必须拦截不留悬空 UUID!
      imageGenerationModelId: APP_MEDIA_MODEL_ID,
      webServerJwtEnabled: true,
      displaySetting: {
        userNickname: "Mirsky Mobile",
        sendOnEnter: false, // P1-7:手机为 false，绝不能把桌面端改成 false，但回导手机仍须为 false
        chatFontFamily: "custom",
        chatCustomFontPath: "fonts/LXGW.ttf",
        chatCustomFontName: "霞鹜文楷",
        splitAssistantBubbleByParagraph: true,
      },
      mediaGenerationProviders: [
        {
          type: "apimart",
          id: "dddddddd-0000-4000-8000-000000000000",
          name: "APIMart",
          apiKey: "sk-apimart",
          baseUrl: "https://api.apimart.ai/v1",
          customHeaders: [],
          models: [
            {
              id: APP_MEDIA_MODEL_ID,
              modelId: "gpt-image-2",
              displayName: "GPT Image 2",
              kind: "IMAGE",
            },
          ],
        },
      ],
      providers: [
        // 决策 3:未改动的 Sean AI 公开体验 Key → 跳过
        {
          type: "openai",
          id: SEAN_AI_PROVIDER_ID,
          name: "Sean AI",
          baseUrl: "https://api.seanaiai.org/v1",
          apiKey: SEAN_AI_TRIAL_API_KEY,
          enabled: true,
          models: [...SEAN_AI_PRESET_MODEL_IDS].map((id, idx) => ({
            id,
            modelId: `sean-${idx}`,
            displayName: `Sean ${idx}`,
          })),
        },
        // 新希望 + 砂糖酒馆空壳 → 跳过
        {
          type: "openai",
          id: "e7277f61-a8e2-47ae-9591-4cd4872754e4",
          name: "新希望",
          baseUrl: "https://www.xinxiwang.org/v1",
          apiKey: "",
          enabled: true,
          models: [],
        },
        {
          type: "openai",
          id: "12570f38-c170-4ef6-b92c-d02f5646902a",
          name: "砂糖酒馆",
          baseUrl: "https://ai.ota1245.top/v1",
          apiKey: "",
          enabled: true,
          models: [],
        },
        // 官方 ChatGPT SIWC
        {
          type: "chatgpt",
          id: "77777777-aaaa-4bbb-8ccc-000000000001",
          name: "ChatGPT",
          enabled: true,
          credential: null,
          registration: {
            clientId: "reg-client-123",
            subject: "sub-abc",
            email: "mirsky@example.com",
            planUsageGranted: true,
          },
          models: [
            {
              id: APP_SIWC_MODEL_ID,
              modelId: "gpt-5.4",
              displayName: "GPT-5.4",
              inputModalities: ["TEXT"], // 用户在手机上关掉了 IMAGE → D-5 必须写负向墓碑
              outputModalities: ["TEXT"],
              abilities: ["TOOL", "REASONING"],
            },
          ],
        },
        // Grok 订阅
        {
          type: "grok",
          id: "77777777-aaaa-4bbb-8ccc-000000000002",
          name: "Grok",
          enabled: true,
          credential: {
            accessToken: "grok-mobile-at",
            refreshToken: "grok-mobile-rt",
            expiresAt: 1900000000000,
          },
          models: [
            {
              id: APP_GROK_MODEL_ID,
              modelId: "grok-4",
              displayName: "Grok 4",
              inputModalities: ["TEXT", "IMAGE"],
              outputModalities: ["TEXT"],
              abilities: ["TOOL"],
            },
          ],
        },
      ],
    };

    const androidZipPath = join(appBuildDir, "from-android-v36.zip");
    writeFileSync(
      androidZipPath,
      buildZip([
        { name: "settings.json", data: JSON.stringify(appSettings) },
        { name: "rikka_hub.db", data: rawMainDbBytes, method: 0 },
        { name: "rikka_hub-wal", data: rawWalBytes, method: 0 },
        { name: "rikka_hub-shm", data: Buffer.from("ARM64-CORRUPT-SHM-HEADER-BYTES"), method: 0 },
        { name: "upload/uuid-upload-1.png", data: Buffer.from("PNG-FROM-PHONE") },
        { name: "fonts/LXGW.ttf", data: Buffer.from("FONT-LXGW-BYTES") },
        { name: "skills/code-review/SKILL.md", data: "---\nname: code-review\n---\nReview rules" },
        { name: "skills/code-review/scripts/check.py", data: "print('ok')\n" },
        { name: "media_creation/gen-1.png", data: Buffer.from("MEDIA-GEN-1") },
        { name: "media_creation/partial.png.part", data: Buffer.from("INCOMPLETE-PART") },
      ]),
    );

    // 2) 执行 APP → PC 导入
    const summary = await restoreBackupFromZipPath(androidZipPath, {
      skipBackgroundExtraction: true,
      skipPluginReinstall: true,
    });
    expect(summary.format).toBe("android-zip");
    expect(summary.dbReadError).toBeNull();
    // WAL 里的 2 条会话被完整归并读出!
    expect(summary.conversationsImported).toBe(2);

    const pcSettings = jsonStore.state.settings;
    // 决策 3 & D-4:Sean AI 与新希望/砂糖酒馆被跳过，fastModelId 未变成悬空的 Sean 模型 UUID
    expect(pcSettings.providers.some((p) => p.id === SEAN_AI_PROVIDER_ID)).toBe(false);
    expect(pcSettings.providers.some((p) => p.id === "e7277f61-a8e2-47ae-9591-4cd4872754e4")).toBe(false);
    expect(pcSettings.providers.some((p) => p.id === "12570f38-c170-4ef6-b92c-d02f5646902a")).toBe(false);
    expect(pcSettings.fastModelId).not.toBe(SEAN_FIRST_MODEL_ID);
    expect(pcSettings.chatModelId).toBe(APP_SIWC_MODEL_ID);

    // P1-3:ChatGPT SIWC 与 Grok 精确落位且 D-5 负向模态墓碑生效
    const siwcProvider = pcSettings.providers.find((p) => p.id === CHATGPT_SIWC_PROVIDER_ID)!;
    expect(siwcProvider).toBeDefined();
    expect(siwcProvider.models[0]!.disabledInputModalities).toContain("IMAGE");
    expect(siwcProvider.models[0]!.inputModalities).not.toContain("IMAGE");
    const grokProvider = pcSettings.providers.find((p) => p.id === GROK_OAUTH_PROVIDER_ID)!;
    expect(grokProvider).toBeDefined();
    expect(grokProvider.models[0]!.id).toBe(APP_GROK_MODEL_ID);

    // P1-7 & 双端物理隔离:sendOnEnter 与 webServerJwtEnabled 不被手机端值篡改
    expect(pcSettings.displaySetting.sendOnEnter).not.toBe(false);
    expect(pcSettings.webServerJwtEnabled).toBe(false);

    // 附件经 managed_files 恢复了人类可读名，字体/多文件技能/media_creation 已落盘且排除了 .part
    const restoredUpload = jsonStore.state.files.find((f) => f.fileName === "手绘系统架构图.png");
    expect(restoredUpload).toBeDefined();
    expect(existsSync(join(customFontsDir, "LXGW.ttf"))).toBe(true);
    expect(existsSync(join(skillsDir, "code-review", "scripts", "check.py"))).toBe(true);
    expect(existsSync(join(mediaCreationDir, "gen-1.png"))).toBe(true);
    expect(existsSync(join(mediaCreationDir, "partial.png.part"))).toBe(false);

    // P0-5:消息检查点与扩展元数据 100% 完整保留
    const keepNodes = conversations.loadConversationNodesFromDb(
      conversations.getConversationsDb()!,
      APP_CONV_KEEP,
    );
    const msg0 = keepNodes[0]!.messages[0]!;
    expect(msg0.isContextCheckpoint).toBe(true);
    expect(msg0.modelSnapshot).toEqual({ modelId: "gpt-5.4", displayName: "GPT-5.4" });
    expect(msg0.lastUsage).toEqual({ promptTokens: 450, completionTokens: 80, totalTokens: 530 });
    expect(msg0.generationTimeMs).toBe(2450);
    expect(msg0.stepCount).toBe(2);
    const toolPart = msg0.parts.find((p) => p.type === "tool") as any;
    expect(toolPart?.approvalState).toEqual({ type: "auto_approved", reason: "只读安全查询" });

    // 记忆按 YAML title 导入
    expect(memoryStore.globalMemories.map((m) => m.content)).toEqual(["[作息习惯] 习惯深夜写代码"]);
    expect(readAndroidSidecar()?.launchCount).toBe(108);

    // 3) 在 PC 上删除 APP_CONV_DROP 会话后导出回 Android (APP → PC → APP)，验证旁车还原与外键过滤!
    conversations.deletePcConversations([APP_CONV_DROP]);

    const reExportZip = join(appBuildDir, "roundtrip-back-to-app.zip");
    await executeBackupExportToPath(reExportZip);

    await withZipReader(reExportZip, async (reader) => {
      const names = reader.entries().map((e) => e.name);
      expect(names).toContain("fonts/LXGW.ttf");
      expect(names).toContain("skills/code-review/scripts/check.py");
      expect(names).toContain("media_creation/gen-1.png");
      expect(names).not.toContain("media_creation/partial.png.part");

      const exportedSettings = JSON.parse(reader.readEntryText("settings.json")) as Record<string, any>;
      expect(exportedSettings.launchCount).toBe(108);
      expect(exportedSettings.imageGenerationModelId).toBe(APP_MEDIA_MODEL_ID);
      expect(exportedSettings.mediaGenerationProviders).toHaveLength(1);
      expect(exportedSettings.mediaGenerationProviders[0].type).toBe("apimart");
      expect(exportedSettings.displaySetting.sendOnEnter).toBe(false);
      expect(exportedSettings.displaySetting.chatFontFamily).toBe("custom");
      expect(exportedSettings.displaySetting.chatCustomFontPath).toBe("fonts/LXGW.ttf");
      expect(exportedSettings.displaySetting.splitAssistantBubbleByParagraph).toBe(true);
      expect(exportedSettings.webServerJwtEnabled).toBe(true);

      const outChatGpt = exportedSettings.providers.find((p: any) => p.type === "chatgpt");
      expect(outChatGpt).toBeDefined();
      expect(outChatGpt.registration?.clientId).toBe("reg-client-123");
      expect(outChatGpt.credential).toBeNull();

      const outGrok = exportedSettings.providers.find((p: any) => p.type === "grok");
      expect(outGrok).toBeDefined();
      expect(outGrok.credential?.refreshToken).toBe("grok-mobile-rt");

      const outDbPath = join(appBuildDir, "roundtrip-rikka_hub.db");
      await reader.extractEntryToFile("rikka_hub.db", outDbPath);
      const outDb = new Database(outDbPath, { readonly: true });
      try {
        expect(outDb.query("PRAGMA foreign_key_check").all()).toEqual([]);

        // /habits.md 未在 PC 被改动 → 按原路径 /habits.md 原样写回!
        const memRow = outDb
          .query("SELECT path, content FROM memory_file WHERE assistant_id = '__global__'")
          .all() as Array<{ path: string; content: string }>;
        expect(memRow).toEqual([
          {
            path: "/habits.md",
            content: "---\ntitle: 作息习惯\n---\n\n- [stated] 习惯深夜写代码\n",
          },
        ]);

        // conversation_folder 还原，且已删会话 APP_CONV_DROP 关联的收藏被外键过滤器干净剔除，只留存活会话收藏!
        const favRefKeys = (outDb.query("SELECT ref_key FROM favorites").all() as Array<{ ref_key: string }>).map(
          (r) => r.ref_key,
        );
        expect(favRefKeys).toEqual([`node:${APP_CONV_KEEP}:${keepNodeId}`]);

        const mediaSessions = outDb.query("SELECT id FROM media_creation_session").all() as Array<{ id: string }>;
        expect(mediaSessions.map((r) => r.id)).toEqual(["99999999-1111-4111-8111-000000000001"]);
      } finally {
        outDb.close();
      }
    });
  });

  test("兼容读取旧版 Room v24 MemoryEntity 表，并支持 sweepRetiredCachedAndroidDbIn 清理历史遗留 rikka_hub_cached.db", async () => {
    const v24Dir = mkdtempSync(join(scratchRoot, "app-v24-legacy-"));
    const v24DbPath = join(v24Dir, "rikka_hub.db");
    const db = new Database(v24DbPath);
    db.exec(`
      CREATE TABLE ConversationEntity (
        id TEXT NOT NULL PRIMARY KEY,
        assistant_id TEXT NOT NULL DEFAULT '0950e2dc-9bd5-4801-afa3-aa887aa36b4e',
        title TEXT NOT NULL,
        nodes TEXT NOT NULL,
        create_at INTEGER NOT NULL,
        update_at INTEGER NOT NULL
      );
      CREATE TABLE MemoryEntity (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        assistant_id TEXT NOT NULL,
        content TEXT NOT NULL
      );
    `);
    db.prepare("INSERT INTO MemoryEntity (assistant_id, content) VALUES ('', '来自 v24 旧版表的全局记忆')").run();
    const dbBytes = db.serialize();
    db.close();

    const v24Zip = join(v24Dir, "v24.zip");
    writeFileSync(v24Zip, buildZip([{ name: "rikka_hub.db", data: Buffer.from(dbBytes) }]));

    await restoreBackupFromZipPath(v24Zip, {
      skipBackgroundExtraction: true,
      skipPluginReinstall: true,
    });
    expect(memoryStore.globalMemories.map((m) => m.content)).toContain("来自 v24 旧版表的全局记忆");

    // 验证 data-dir-hygiene 自动清理退役的 rikka_hub_cached.db 及其 -wal / -shm
    writeFileSync(join(v24Dir, "rikka_hub_cached.db"), "legacy");
    writeFileSync(join(v24Dir, "rikka_hub_cached.db-wal"), "legacy-wal");
    writeFileSync(join(v24Dir, "rikka_hub_cached.db-shm"), "legacy-shm");
    expect(sweepRetiredCachedAndroidDbIn(v24Dir)).toHaveLength(3);
    expect(existsSync(join(v24Dir, "rikka_hub_cached.db"))).toBe(false);
    expect(existsSync(join(v24Dir, "rikka_hub_cached.db-wal"))).toBe(false);
    expect(existsSync(join(v24Dir, "rikka_hub_cached.db-shm"))).toBe(false);
  });

  test("审查回归：MCP InputSchema.Obj 正向构造、旧版 workspaces 旁车 NOT NULL 默认值回填、APP→PC 两步裂图治愈与工作区会话绑定保护", async () => {
    const { encodeSettingsForAndroid, writeAndroidSidecarSync } = await import("./index");
    const { compressConversation } = await import("../../conversations/auxiliary");

    // 1. MCP 无参工具（缺 properties）与带 $defs/$ref 的工具均编码为严格 Kotlin InputSchema.Obj，Search/TTS 严格正向白名单
    const base = defaultSettings();
    const encodedSettings = encodeSettingsForAndroid({
      ...base,
      mcpServers: [
        {
          id: "mcp-non-uuid",
          type: "streamable_http",
          url: "https://mcp.example.com/sse",
          commonOptions: {
            enable: true,
            name: "FastMCP",
            headers: [],
            tools: [
              {
                enable: true,
                name: "ping",
                inputSchema: { type: "object", additionalProperties: false },
              },
              {
                enable: true,
                name: "query",
                inputSchema: {
                  $defs: { Filter: { type: "string" } },
                  properties: { filter: { $ref: "#/$defs/Filter" } },
                  required: ["filter"],
                },
              },
            ],
          },
        } as any,
      ],
      searchServices: [
        {
          id: "doubao-1",
          type: "doubao",
          apiKey: "k",
          mode: "GLOBAL",
          testPassed: true,
          extraPcField: 123,
        } as any,
      ],
      ttsProviders: [
        {
          id: "tts-sys",
          type: "system",
          name: "Sys",
          speechRate: Number.NaN,
          pitch: 1.2,
          apiKey: "pc-leak",
        } as any,
      ],
    });

    const outMcpTools = ((encodedSettings.mcpServers as any[])[0].commonOptions.tools) as any[];
    expect(outMcpTools[0].inputSchema).toEqual({
      type: "object",
      properties: {},
      required: null,
    });
    expect(outMcpTools[1].inputSchema).toEqual({
      type: "object",
      properties: { filter: { type: "string" } },
      required: ["filter"],
    });
    const outSearch = (encodedSettings.searchServices as any[])[0];
    expect(outSearch.mode).toBe("global");
    expect("testPassed" in outSearch).toBe(false);
    expect("extraPcField" in outSearch).toBe(false);
    const outTts = (encodedSettings.ttsProviders as any[])[0];
    expect(outTts.speechRate).toBe(1.0);
    expect("apiKey" in outTts).toBe(false);

    // 2. 同文件含重复列表项的记忆集合差无损保持原路径 + 已删助手空白记忆旁车不幽灵复活
    const dupContent = "---\ntitle: 习惯\n---\n\n- 早起喝水\n- 早起喝水\n";
    const parsedDup = parseAndroidMemoryFilesToPc([
      { assistantId: GLOBAL_MEMORY_ID, path: "/habits.md", content: dupContent, updatedAt: 100 },
      { assistantId: "dead-assistant-uuid", path: "/empty.md", content: "---\ntitle: 空\n---\n", updatedAt: 100 },
    ]);
    const rebuiltMem = buildAndroidMemoryFilesFromPc(
      parsedDup.memories,
      parsedDup.sidecarFiles,
      200,
      new Set([GLOBAL_MEMORY_ID]),
    );
    expect(rebuiltMem.map((r) => r.path)).toEqual(["/habits.md"]);

    // 3. Room v24 旧版 workspaces 旁车行（缺 type / storage_mounts / shell_compatibility_mode）导出 v36 自动回填 schema 默认值不丢行
    writeAndroidSidecarSync({
      version: 1,
      updatedAt: new Date().toISOString(),
      tables: {
        workspaces: [
          {
            id: "88888888-1111-4111-8111-222222222222",
            name: "Legacy v24 Workspace",
            root: "/storage/emulated/0/Work",
            shell_status: "READY",
            created_at: 1000,
            updated_at: 2000,
            last_access_at: 2000,
          },
        ],
      },
    });
    const outV36Zip = join(scratchRoot, "v24-ws-backfill.zip");
    await executeBackupExportToPath(outV36Zip);
    const extractCheckDir = mkdtempSync(join(scratchRoot, "v24-ws-verify-"));
    const { withZipReader } = await import("../archive");
    await withZipReader(outV36Zip, async (reader) => {
      await reader.extractEntryToFile("rikka_hub.db", join(extractCheckDir, "rikka_hub.db"));
    });
    const checkDb = new Database(join(extractCheckDir, "rikka_hub.db"), { readonly: true });
    try {
      const wsRows = checkDb.query("SELECT id, type, storage_mounts, shell_compatibility_mode FROM workspaces").all() as any[];
      expect(wsRows).toEqual([
        {
          id: "88888888-1111-4111-8111-222222222222",
          type: "LOCAL",
          storage_mounts: "[]",
          shell_compatibility_mode: 0,
        },
      ]);
    } finally {
      checkDb.close();
    }

    // 4. APP → PC 两步恢复 ([true, false] → [false, true])：防 file:// 死链头像、原地治愈会话裂图、保留同 ID 工作区绑定
    const sharedConvId = "77777777-1111-4111-8111-333333333333";
    conversations.resetConversationsDbTo([
      {
        id: sharedConvId,
        assistantId: conversations.DEFAULT_ASSISTANT_ID,
        systemPrompt: null,
        title: "PC Workspace Conv",
        workspaceId: "ws-keep-1",
        workspaceCwd: "D:/repo",
        messages: [],
        chatSuggestions: [],
        isPinned: false,
        createAt: 100,
        updateAt: 100,
        modeInjectionIds: [],
        lorebookIds: [],
      },
    ]);
    jsonStore.state.settings.displaySetting.userAvatar = {
      type: "url",
      url: "/api/files/99/content",
    };

    const twoStepDir = mkdtempSync(join(scratchRoot, "app-twostep-"));
    const appDbFile = join(twoStepDir, "rikka_hub.db");
    const appDb = new Database(appDbFile);
    appDb.exec(`
      CREATE TABLE ConversationEntity (
        id TEXT NOT NULL PRIMARY KEY,
        assistant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        nodes TEXT NOT NULL,
        create_at INTEGER NOT NULL,
        update_at INTEGER NOT NULL
      );
      CREATE TABLE message_node (
        id TEXT NOT NULL PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        node_index INTEGER NOT NULL,
        messages TEXT NOT NULL,
        select_index INTEGER NOT NULL
      );
    `);
    appDb
      .prepare("INSERT INTO ConversationEntity VALUES (?, ?, 'Synced From App', '[]', 100, 500)")
      .run(sharedConvId, conversations.DEFAULT_ASSISTANT_ID);
    appDb
      .prepare("INSERT INTO message_node VALUES (?, ?, 0, ?, 0)")
      .run(
        "77777777-2222-4222-8222-333333333333",
        sharedConvId,
        JSON.stringify([
          {
            id: "77777777-3333-4333-8333-333333333333",
            role: "user",
            parts: [
              {
                type: "image",
                url: "file:///data/user/0/me.rerere.rikkahub/files/upload/mobile_shot.png",
              },
            ],
          },
        ]),
      );
    const appDbRaw = appDb.serialize();
    appDb.close();

    const appTwoStepZip = join(twoStepDir, "app-twostep.zip");
    writeFileSync(
      appTwoStepZip,
      buildZip([
        {
          name: "settings.json",
          data: JSON.stringify({
            displaySetting: {
              userAvatar: {
                type: "me.rerere.rikkahub.data.model.Avatar.Image",
                url: "file:///data/user/0/me.rerere.rikkahub/files/upload/unmapped_avatar.png",
              },
            },
            assistants: [
              {
                id: conversations.DEFAULT_ASSISTANT_ID,
                name: "Default",
                presetMessages: [
                  {
                    role: "system",
                    parts: [{ type: "text", text: "手机预设提示词" }],
                  },
                ],
              },
            ],
          }),
        },
        { name: "rikka_hub.db", data: Buffer.from(appDbRaw) },
        { name: "upload/mobile_shot.png", data: Buffer.from("MOBILE-PNG-BYTES") },
      ]),
    );

    // 第一步：仅导 DATABASE（不导 FILES）
    const step1 = await restoreBackupFromZipPath(appTwoStepZip, {
      requestedItems: ["DATABASE"],
      skipBackgroundExtraction: true,
      skipPluginReinstall: true,
    });
    expect(step1.placeholdersCreated).toBe(1);
    // PC 原本正常的头像绝不被未映射的 file:///data/user/0/... 死链覆盖！
    expect(jsonStore.state.settings.displaySetting.userAvatar).toEqual({
      type: "url",
      url: "/api/files/99/content",
    });
    // 预设消息已解码并同步填充 content 供桌面端设置面板直接显示
    const defAssistant = jsonStore.state.settings.assistants.find(
      (a) => a.id === conversations.DEFAULT_ASSISTANT_ID,
    );
    expect((defAssistant?.presetMessages?.[0] as any)?.content).toBe("手机预设提示词");
    // 同 ID 工作区会话保留了 PC 的 workspaceId，且图片已指向安全的待补齐虚条目 ID
    const syncedConv1 = conversations.getConversation(sharedConvId)!;
    expect(syncedConv1.workspaceId).toBe("ws-keep-1");
    const imgUrl1 = (syncedConv1.messages[0]!.messages[0]!.parts[0] as any).url as string;
    const matchPid = /^\/api\/files\/(\d+)\/content$/.exec(imgUrl1);
    expect(matchPid).not.toBeNull();
    const placeholderId = Number(matchPid![1]);
    expect(jsonStore.state.files.find((f) => f.id === placeholderId)?.path).toBe("");

    // 第二步：仅补导 FILES（不动 DATABASE），此前虚条目按 backupName 原地治愈复活！
    const step2 = await restoreBackupFromZipPath(appTwoStepZip, {
      requestedItems: ["FILES"],
      skipBackgroundExtraction: true,
      skipPluginReinstall: true,
    });
    expect(step2.placeholdersHealed).toBe(1);
    const healedEntry = jsonStore.state.files.find((f) => f.id === placeholderId)!;
    expect(healedEntry.path).not.toBe("");
    expect(readFileSync(healedEntry.path, "utf8")).toBe("MOBILE-PNG-BYTES");

    // 5. compressConversation 在上一枚检查点之后无新消息时明确拒绝重复压缩
    const cpConv = {
      id: "cp-guard-conv",
      assistantId: conversations.DEFAULT_ASSISTANT_ID,
      systemPrompt: null,
      title: "CP",
      messages: [
        {
          id: "n-cp",
          selectIndex: 0,
          messages: [
            {
              id: "m-cp",
              role: "USER" as const,
              parts: [{ type: "text" as const, text: "已有摘要" }],
              annotations: [],
              createdAt: new Date().toISOString(),
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
              isContextCheckpoint: true,
            },
          ],
        },
      ],
      chatSuggestions: [],
      isPinned: false,
      createAt: 1,
      updateAt: 1,
      modeInjectionIds: [],
      lorebookIds: [],
    };
    await expect(compressConversation(cpConv)).rejects.toThrow("上一个检查点之后没有可压缩的新消息");
  });

  test("万轮级 APP → PC 增量定点合并：零触碰本机数千轮既有会话、连续多 TOOL 节点单槽前瞻折叠、稀疏 FTS rowidBase 无碰撞与失效引擎锚定裁剪", async () => {
    resetCleanPcEnvironment();
    const liveDb = conversations.getConversationsDb()!;
    const { ensureFtsDirectory, searchMessageFts } = await import("../../conversations/fts");
    const { appendEngineEntries, loadEngineEntries } = await import("../../conversations/engine-entries");

    const LOCAL_UNTOUCHED_CONV = "99999999-0000-4000-8000-000000000001";
    const SHARED_SYNC_CONV = "99999999-0000-4000-8000-000000000002";
    const NEW_MOBILE_CONV = "99999999-0000-4000-8000-000000000003";

    // 1) 在本机活库快速写入 3,000 轮未触碰本地长会话（并刻意删除前序节点制造稀疏不连续的 FTS5 rowid）
    const seedLocal3kTxn = liveDb.transaction(() => {
      liveDb
        .prepare(
          `INSERT INTO pc_conversation (
            id, assistant_id, title, system_prompt, suggestions, is_pinned,
            create_at, update_at, mode_injection_ids, lorebook_ids
          ) VALUES (?, ?, '本地三千轮长会话', '', '[]', 0, 1000, 5000, '[]', '[]')`,
        )
        .run(LOCAL_UNTOUCHED_CONV, conversations.DEFAULT_ASSISTANT_ID);

      const insNode = liveDb.prepare(
        "INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)",
      );
      const insFts = liveDb.prepare(
        "INSERT INTO pc_message_fts (text, conversation_id, node_id, message_id) VALUES (?, ?, ?, ?)",
      );
      const insDir = liveDb.prepare(
        "INSERT INTO pc_message_fts_dir (fts_rowid, node_id) VALUES (?, ?)",
      );
      for (let i = 0; i < 3_005; i += 1) {
        const nid = `91000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const mid = `92000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const text =
          i === 3_004 ? "本地三千轮未触碰锚点KEEP" : `local-untouched-turn-${i}`;
        insNode.run(
          nid,
          LOCAL_UNTOUCHED_CONV,
          i,
          JSON.stringify([
            {
              id: mid,
              role: i % 2 === 0 ? "USER" : "ASSISTANT",
              parts: [{ type: "text", text }],
              annotations: [],
              createdAt: "2027-01-01T00:00:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ]),
        );
        const { lastInsertRowid } = insFts.run(text, LOCAL_UNTOUCHED_CONV, nid, mid);
        insDir.run(lastInsertRowid, nid);
      }
      // 删掉中间 5 个节点制造稀疏 FTS rowid 空洞（MAX(rowid) > COUNT(*)）
      for (let k = 10; k < 15; k += 1) {
        liveDb
          .prepare("DELETE FROM pc_message_node WHERE id = ?")
          .run(`91000000-0000-4000-8000-${String(k).padStart(12, "0")}`);
      }
      insNode.finalize();
      insFts.finalize();
      insDir.finalize();
    });
    seedLocal3kTxn();

    // 2) 在本机活库写入带工作区绑定、enginePluginIds 与两条 pc_engine_entry 的共享会话
    const MSG_SURVIVE = "93000000-0000-4000-8000-000000000001";
    const MSG_DELETED_ON_APP = "93000000-0000-4000-8000-000000000002";
    conversations.persistConversation({
      id: SHARED_SYNC_CONV,
      assistantId: conversations.DEFAULT_ASSISTANT_ID,
      title: "跨端续聊工作区会话(PC旧版)",
      systemPrompt: null,
      chatSuggestions: [],
      isPinned: false,
      createAt: 2000,
      updateAt: 3000,
      workspaceId: "ws-bound-keep",
      workspaceCwd: "D:\\Projects\\Demo",
      engineCompactions: [{ cutMessageId: MSG_SURVIVE, summary: "keep-compaction", tokensBefore: 9000 }],
      extensionSelection: {
        mcpServers: ["11111111-1111-4111-8111-000000000099"],
        enabledSkills: ["pc-skill"],
        enginePluginIds: ["pi:precious-plugin"],
      },
      messages: [
        {
          id: "94000000-0000-4000-8000-000000000001",
          selectIndex: 0,
          messages: [
            {
              id: MSG_SURVIVE,
              role: "USER",
              parts: [{ type: "text", text: "第一轮保留提问" }],
              annotations: [],
              createdAt: "2027-01-01T00:00:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ],
        },
        {
          id: "94000000-0000-4000-8000-000000000002",
          selectIndex: 0,
          messages: [
            {
              id: MSG_DELETED_ON_APP,
              role: "ASSISTANT",
              parts: [{ type: "text", text: "旧PC分支已被手机端删掉的孤本句子OLDGONE" }],
              annotations: [],
              createdAt: "2027-01-01T00:01:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ],
        },
      ],
    });
    appendEngineEntries(liveDb, SHARED_SYNC_CONV, "pi", MSG_SURVIVE, [
      { format: "pi-session-v3", entryId: "eng-survive", payload: { ok: true } },
    ]);
    appendEngineEntries(liveDb, SHARED_SYNC_CONV, "pi", MSG_DELETED_ON_APP, [
      { format: "pi-session-v3", entryId: "eng-should-prune", payload: { dead: true } },
    ]);

    // 3) 构造 APP 端备份包：更新 SHARED_SYNC_CONV（删了第 2 轮并续聊新轮次）+ 新增含连续 2 个远古 TOOL 节点的 NEW_MOBILE_CONV
    const appDir = mkdtempSync(join(scratchRoot, "app-inc-merge-"));
    const appDbFile = join(appDir, "rikka_hub.db");
    const appDb = new Database(appDbFile);
    for (const entity of androidSchemaV36.database.entities) {
      appDb.exec(entity.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
    }
    appDb
      .prepare("INSERT INTO ConversationEntity (id, assistant_id, title, nodes, create_at, update_at) VALUES (?, ?, ?, '[]', ?, ?)")
      .run(SHARED_SYNC_CONV, conversations.DEFAULT_ASSISTANT_ID, "跨端续聊工作区会话(APP新版)", 2000, 8000);
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)")
      .run(
        "94000000-0000-4000-8000-000000000001",
        SHARED_SYNC_CONV,
        0,
        JSON.stringify([
          {
            id: MSG_SURVIVE,
            role: "user",
            parts: [{ type: "text", text: "第一轮保留提问" }],
            createdAt: "2027-01-01T00:00:00",
          },
        ]),
      );
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)")
      .run(
        "94000000-0000-4000-8000-000000000009",
        SHARED_SYNC_CONV,
        1,
        JSON.stringify([
          {
            id: "93000000-0000-4000-8000-000000000009",
            role: "assistant",
            parts: [{ type: "text", text: "手机端续聊后的全新回复APPRENEW" }],
            createdAt: "2027-01-02T00:00:00",
          },
        ]),
      );

    // 远古跨节点连续双 TOOL 结果节点：ASSISTANT(含 tc-1 & tc-2) → TOOL(tc-1) → TOOL(tc-2) → USER
    appDb
      .prepare("INSERT INTO ConversationEntity (id, assistant_id, title, nodes, create_at, update_at) VALUES (?, ?, ?, '[]', ?, ?)")
      .run(NEW_MOBILE_CONV, conversations.DEFAULT_ASSISTANT_ID, "手机连续双工具会话", 3000, 9000);
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)")
      .run(
        "95000000-0000-4000-8000-000000000000",
        NEW_MOBILE_CONV,
        0,
        JSON.stringify([
          {
            id: "96000000-0000-4000-8000-000000000000",
            role: "assistant",
            parts: [
              {
                type: "me.rerere.ai.ui.UIMessagePart.ToolCall",
                toolCallId: "tc-fold-1",
                toolName: "weather",
                arguments: '{"city":"Shanghai"}',
              },
              {
                type: "me.rerere.ai.ui.UIMessagePart.ToolCall",
                toolCallId: "tc-fold-2",
                toolName: "clock",
                arguments: "{}",
              },
            ],
            createdAt: "2027-01-02T01:00:00",
          },
        ]),
      );
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)")
      .run(
        "95000000-0000-4000-8000-000000000001",
        NEW_MOBILE_CONV,
        1,
        JSON.stringify([
          {
            id: "96000000-0000-4000-8000-000000000001",
            role: "tool",
            parts: [
              {
                type: "me.rerere.ai.ui.UIMessagePart.ToolResult",
                toolCallId: "tc-fold-1",
                toolName: "weather",
                content: "Sunny 22C",
              },
            ],
            createdAt: "2027-01-02T01:00:01",
          },
        ]),
      );
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)")
      .run(
        "95000000-0000-4000-8000-000000000002",
        NEW_MOBILE_CONV,
        2,
        JSON.stringify([
          {
            id: "96000000-0000-4000-8000-000000000002",
            role: "tool",
            parts: [
              {
                type: "me.rerere.ai.ui.UIMessagePart.ToolResult",
                toolCallId: "tc-fold-2",
                toolName: "clock",
                content: "22:15",
              },
            ],
            createdAt: "2027-01-02T01:00:02",
          },
        ]),
      );
    appDb
      .prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)")
      .run(
        "95000000-0000-4000-8000-000000000003",
        NEW_MOBILE_CONV,
        3,
        JSON.stringify([
          {
            id: "96000000-0000-4000-8000-000000000003",
            role: "user",
            parts: [{ type: "text", text: "手机端增量导入新对话锚点PHONE" }],
            createdAt: "2027-01-02T01:00:05",
          },
        ]),
      );
    const appDbBytes = readFileSync(appDbFile);
    appDb.close(true);

    const mergeZip = join(appDir, "app-incremental-merge.zip");
    writeFileSync(
      mergeZip,
      buildZip([
        { name: "settings.json", data: JSON.stringify({ launchCount: 5 }) },
        { name: "rikka_hub.db", data: Buffer.from(appDbBytes) },
      ]),
    );

    const summary = await restoreBackupFromZipPath(mergeZip, {
      skipBackgroundExtraction: true,
      skipPluginReinstall: true,
    });
    expect(summary.conversationsImported).toBe(2);

    // 1) FTS5 行号目录 100% 自洽（零 rowid 碰撞），本机 3,000 轮与新增手机会话均精确可搜，被覆盖旧分支从 FTS 中干净摘除！
    expect(ensureFtsDirectory(liveDb)).toBeNull();
    expect(searchMessageFts(liveDb, "本地三千轮未触碰锚点KEEP")[0]?.conversationId).toBe(
      LOCAL_UNTOUCHED_CONV,
    );
    expect(searchMessageFts(liveDb, "手机端续聊后的全新回复APPRENEW")[0]?.conversationId).toBe(
      SHARED_SYNC_CONV,
    );
    expect(searchMessageFts(liveDb, "手机端增量导入新对话锚点PHONE")[0]?.conversationId).toBe(
      NEW_MOBILE_CONV,
    );
    expect(searchMessageFts(liveDb, "旧PC分支已被手机端删掉的孤本句子OLDGONE")).toEqual([]);

    // 2) 本机 3,000 轮未触碰会话节点数丝毫无损
    const untouchedCount = (
      liveDb
        .prepare("SELECT COUNT(*) AS n FROM pc_message_node WHERE conversation_id = ?")
        .get(LOCAL_UNTOUCHED_CONV) as { n: number }
    ).n;
    expect(untouchedCount).toBe(3_000);

    // 3) 共享工作区会话保留了 PC 侧 workspaceId / workspaceCwd / engineCompactions / enginePluginIds，且裁剪了被删锚定的 pc_engine_entry
    const mergedShared = conversations.getConversation(SHARED_SYNC_CONV)!;
    expect(mergedShared.title).toBe("跨端续聊工作区会话(APP新版)");
    expect(mergedShared.workspaceId).toBe("ws-bound-keep");
    expect(mergedShared.workspaceCwd).toBe("D:\\Projects\\Demo");
    expect(mergedShared.engineCompactions).toHaveLength(1);
    expect(mergedShared.extensionSelection?.enginePluginIds).toEqual(["pi:precious-plugin"]);

    const remainingEngineGroups = loadEngineEntries(liveDb, SHARED_SYNC_CONV, "pi");
    expect(remainingEngineGroups.map((g) => g.anchorMessageId)).toEqual([MSG_SURVIVE]);

    // 4) 单槽前瞻累加器将连续 2 个 TOOL 节点全部无损折叠进前序 ASSISTANT 节点（4 个原始节点 → 2 个现代节点）
    const mobileConv = conversations.getConversation(NEW_MOBILE_CONV)!;
    expect(mobileConv.messages).toHaveLength(2);
    const assistantParts = mobileConv.messages[0]!.messages[0]!.parts as any[];
    expect(assistantParts).toHaveLength(2);
    expect(assistantParts[0].output).toEqual([{ type: "text", text: "Sunny 22C" }]);
    expect(assistantParts[1].output).toEqual([{ type: "text", text: "22:15" }]);
  });

  test("对照 Android v3.5.1 Kotlin 源码回归：Fork 工作区压缩检查点主键防抢占、LocalDateTime 本地墙上时钟对齐、translateThinkingBudget=-1、桌面 extensionSelection 扩展项无损合并与 [true,false] 原手机 upload 名保持", async () => {
    resetCleanPcEnvironment();
    const { encodeSettingsForAndroid, toAndroidLocalDateTime, encodePcMessageForAndroid } =
      await import("./index");
    const { withZipReader } = await import("../archive");

    // 1) LocalDateTime：APP 端无时区串原样保持零漂移；PC 端 UTC `Z` 时间戳转换为本地墙上时钟，确保压缩检查点晚于此前手机消息
    expect(toAndroidLocalDateTime("2027-01-02T20:00:00.123")).toBe("2027-01-02T20:00:00.123");
    const localRef = new Date(2027, 0, 2, 20, 5, 6, 0); // 本地 20:05:06
    expect(toAndroidLocalDateTime(localRef.toISOString())).toBe("2027-01-02T20:05:06");
    expect(toAndroidLocalDateTime(localRef.toISOString())! > "2027-01-02T20:00:00.123").toBe(true);

    // 2) Reasoning.finishedAt 缺省时不省略字段（防 Kotlin 默认值 Clock.System.now() 篡改历史思考时长）
    const encodedReasoningMsg = encodePcMessageForAndroid({
      id: "11111111-1111-4111-8111-111111111111",
      role: "ASSISTANT",
      parts: [
        {
          type: "reasoning",
          reasoning: "deep thought",
          createdAt: "2027-01-02T12:00:00.000Z",
        } as any,
      ],
      annotations: [],
      createdAt: "2027-01-02T12:00:00.000Z",
      finishedAt: null,
      modelId: null,
      usage: null,
      translation: null,
    });
    const outReasoningPart = (encodedReasoningMsg.parts as any[])[0];
    expect("finishedAt" in outReasoningPart).toBe(true);
    expect(outReasoningPart.finishedAt).toBe("2027-01-02T12:00:00.000Z");

    // 3) translateThinkingBudget = -1 (ReasoningLevel.AUTO) 与 MCP skills/oauth/serverInfo 非空字段清洗
    const encodedAndroidCfg = encodeSettingsForAndroid({
      ...defaultSettings(),
      translateThinkingBudget: -1,
      mcpServers: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          type: "streamable_http",
          url: "https://mcp.test/http",
          commonOptions: {
            enable: true,
            name: "StrictMCP",
            headers: [],
            tools: [],
            skills: [{ enable: null, uri: null, name: "s1", description: null }],
            oauth: { enabled: null, clientId: "cid", expiresAt: null },
            serverInfo: {
              title: "Srv",
              icons: [{ src: "https://mcp.test/icon.png", theme: null }, { src: null }],
            },
          },
        } as any,
      ],
    });
    expect(encodedAndroidCfg.translateThinkingBudget).toBe(-1);
    const outCommon = (encodedAndroidCfg.mcpServers as any[])[0].commonOptions;
    expect(outCommon.skills).toEqual([{ enable: true, uri: "", name: "s1", description: "" }]);
    expect(outCommon.oauth.enabled).toBe(false);
    expect(outCommon.oauth.expiresAt).toBe(0);
    expect(outCommon.serverInfo.icons).toEqual([{ src: "https://mcp.test/icon.png", theme: null }]);

    // 4) Fork 工作区会话共用同一 cutMessageId 时，导出到 Room v36 的物化检查点节点主键绝不互相抢占！
    const CONV_ORIG = "33333333-1111-4111-8111-000000000001";
    const CONV_FORK = "33333333-1111-4111-8111-000000000002";
    const SHARED_CUT_MSG = "33333333-2222-4222-8222-000000000099";
    const sharedCompaction = [
      {
        cutMessageId: SHARED_CUT_MSG,
        summary: "工作区前序历史压缩摘要",
        createdAt: "2027-01-02T10:00:00.000Z",
      },
    ];
    conversations.resetConversationsDbTo([
      {
        id: CONV_ORIG,
        assistantId: conversations.DEFAULT_ASSISTANT_ID,
        systemPrompt: null,
        title: "Orig WS",
        engineCompactions: sharedCompaction as any,
        extensionSelection: {
          mcpToolOverrides: { srv1: { danger_tool: { enable: false, needsApproval: true } } },
          quickMessageIds: ["qm-1"],
          enginePluginIds: [], // 显式固定为空数组（禁用助手默认插件）
        },
        messages: [
          {
            id: "33333333-3333-4333-8333-000000000001",
            selectIndex: 0,
            messages: [
              {
                id: SHARED_CUT_MSG,
                role: "USER",
                parts: [{ type: "text", text: "Hello WS" }],
                annotations: [],
                createdAt: "2027-01-02T10:01:00.000Z",
                finishedAt: null,
                modelId: null,
                usage: null,
                translation: null,
              },
            ],
          },
        ],
        chatSuggestions: [],
        isPinned: false,
        createAt: 100,
        updateAt: 200,
        modeInjectionIds: [],
        lorebookIds: [],
      },
      {
        id: CONV_FORK,
        assistantId: conversations.DEFAULT_ASSISTANT_ID,
        systemPrompt: null,
        title: "Forked WS",
        engineCompactions: sharedCompaction as any,
        messages: [
          {
            id: "33333333-3333-4333-8333-000000000002",
            selectIndex: 0,
            messages: [
              {
                id: SHARED_CUT_MSG,
                role: "USER",
                parts: [{ type: "text", text: "Hello WS" }],
                annotations: [],
                createdAt: "2027-01-02T10:01:00.000Z",
                finishedAt: null,
                modelId: null,
                usage: null,
                translation: null,
              },
            ],
          },
        ],
        chatSuggestions: [],
        isPinned: false,
        createAt: 101,
        updateAt: 201,
        modeInjectionIds: [],
        lorebookIds: [],
      },
    ]);

    const forkExportZip = join(scratchRoot, "fork-ws-compaction.zip");
    await executeBackupExportToPath(forkExportZip);
    const verifyDir = mkdtempSync(join(scratchRoot, "fork-ws-verify-"));
    const extractedRikkaDb = join(verifyDir, "rikka_hub.db");
    await withZipReader(forkExportZip, async (reader) => {
      await reader.extractEntryToFile("rikka_hub.db", extractedRikkaDb);
    });
    const rdb = new Database(extractedRikkaDb, { readonly: true });
    try {
      const origNodes = rdb
        .query("SELECT node_index, messages FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC")
        .all(CONV_ORIG) as Array<{ node_index: number; messages: string }>;
      const forkNodes = rdb
        .query("SELECT node_index, messages FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC")
        .all(CONV_FORK) as Array<{ node_index: number; messages: string }>;
      // 源会话与 Fork 会话都必须各自拥有完整的 [0: checkpoint, 1: cutMsg] 连续两节点！
      expect(origNodes.map((n) => n.node_index)).toEqual([0, 1]);
      expect(forkNodes.map((n) => n.node_index)).toEqual([0, 1]);
      expect(JSON.parse(origNodes[0]!.messages)[0].isContextCheckpoint).toBe(true);
      expect(JSON.parse(forkNodes[0]!.messages)[0].isContextCheckpoint).toBe(true);

      // 仅含桌面独有 extensionSelection 键时，ConversationEntity.config 保持 ""，绝不误锁死空 mcpServers/enabledSkills
      const origConvRow = rdb
        .query("SELECT config FROM ConversationEntity WHERE id = ?")
        .get(CONV_ORIG) as { config: string };
      expect(origConvRow.config).toBe("");
    } finally {
      rdb.close();
    }

    // 5) 将手机包导回 PC（APP → PC merge）：CONV_ORIG 的 mcpToolOverrides、quickMessageIds 与显式空 enginePluginIds: [] 完整保真
    const phoneSideZip = join(verifyDir, "phone-roundtrip.zip");
    writeFileSync(
      phoneSideZip,
      buildZip([
        { name: "settings.json", data: JSON.stringify(encodedAndroidCfg) },
        { name: "rikka_hub.db", data: readFileSync(extractedRikkaDb) },
        {
          name: "upload/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png",
          data: Buffer.from("PHONE-UUID-IMAGE"),
        },
      ]),
    );
    await restoreBackupFromZipPath(phoneSideZip, {
      skipBackgroundExtraction: true,
      skipPluginReinstall: true,
    });
    const mergedOrig = conversations.getConversation(CONV_ORIG)!;
    expect(mergedOrig.extensionSelection).toEqual({
      mcpToolOverrides: { srv1: { danger_tool: { enable: false, needsApproval: true } } },
      quickMessageIds: ["qm-1"],
      enginePluginIds: [],
    });

    // 6) APP → PC 导入的物理文件名 backupName 保留：当 PC 仅导出 ["DATABASE"]（不打包 upload/）回传同台手机时，仍维持原 UUID 文件名不破图
    const importedPhoneFile = jsonStore.state.files.find(
      (f) => f.backupName === "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png",
    );
    expect(importedPhoneFile).toBeDefined();
    conversations.resetConversationsDbTo([
      {
        id: CONV_ORIG,
        assistantId: conversations.DEFAULT_ASSISTANT_ID,
        systemPrompt: null,
        title: "Orig With Phone Img",
        messages: [
          {
            id: "33333333-4444-4444-8444-000000000001",
            selectIndex: 0,
            messages: [
              {
                id: "33333333-4444-4444-8444-000000000002",
                role: "USER",
                parts: [{ type: "image", url: `/api/files/${importedPhoneFile!.id}/content` }],
                annotations: [],
                createdAt: "2027-01-02T20:00:00",
                finishedAt: null,
                modelId: null,
                usage: null,
                translation: null,
              },
            ],
          },
        ],
        chatSuggestions: [],
        isPinned: false,
        createAt: 100,
        updateAt: 300,
        modeInjectionIds: [],
        lorebookIds: [],
      },
    ]);
    const dbOnlyBackToPhoneZip = join(verifyDir, "db-only-back-to-phone.zip");
    await executeBackupExportToPath(dbOnlyBackToPhoneZip, { items: ["DATABASE"] });
    const dbOnlyCheckPath = join(verifyDir, "db-only-rikka.db");
    await withZipReader(dbOnlyBackToPhoneZip, async (reader) => {
      expect(reader.entryNames().some((n) => n.startsWith("upload/"))).toBe(false);
      await reader.extractEntryToFile("rikka_hub.db", dbOnlyCheckPath);
    });
    const rdb2 = new Database(dbOnlyCheckPath, { readonly: true });
    try {
      const msgRow = rdb2
        .query("SELECT messages FROM message_node WHERE conversation_id = ?")
        .get(CONV_ORIG) as { messages: string };
      expect(msgRow.messages).toContain(
        "file:///data/user/0/me.rerere.rikkahub/files/upload/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png",
      );
    } finally {
      rdb2.close();
    }
  });
});
