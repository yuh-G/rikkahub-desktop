import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.RIKKAHUB_PC_DATA_DIR) {
  process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-stage2-cp-"));
}

const { handleConversationRoutes } = await import("../api/handlers/conversations");
const { handleSettingsRoutes } = await import("../api/handlers/settings");
const { defaultAssistant } = await import("../assistants");
const { defaultState } = await import("../app-config/defaults");
const { id, message, textFromParts } = await import("../foundation/utils");
const { CHECKPOINT_CONTINUATION_HINT, enrichMessages } = await import("../inference-engine/message-enrichment");
const { enrichModel, model, provider } = await import("../model-providers");
const { mergeOAuthDiscoveredModels } = await import("../model-providers/auth/live-models");
const { backfillModelCapabilities } = await import("../model-providers/display-names");
const jsonStore = await import("../persistence/json-store");
const conversations = await import("./index");
const { getConversationMeta } = await import("./read-queries");
const { generating } = await import("./generation-state");
const { canResumeToolExecution } = await import("./helpers");
const { configureWorkingSet, registerConversation } = await import("./working-set");

import type { Conversation, Message, Model } from "../foundation/types";

const priorState = jsonStore.state;
const db = conversations.getConversationsDb() ?? conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: (convId) => {
    const meta = getConversationMeta(db, convId);
    if (!meta) return undefined;
    meta.messages = conversations.loadConversationNodesFromDb(db, convId);
    return meta;
  },
  isGenerating: (cid) => generating.has(cid),
  hasSseClients: () => false,
  hasDirty: () => false,
});

let testDir = "";

function makeTextMessage(role: Message["role"], text: string, opts?: Partial<Message>): Message {
  return {
    ...message(role, [{ type: "text", text }]),
    ...opts,
  };
}

beforeEach(() => {
  testDir = join(tmpdir(), `rikkahub-stage2-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(testDir, { recursive: true });
  jsonStore.setState(defaultState());
});

afterEach(() => {
  if (testDir && existsSync(testDir)) {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  if (priorState) jsonStore.setState(priorState);
});

describe("Stage 2: isContextCheckpoint windowing, continuation hint, in-place edit & fork", () => {
  test("enrichMessages anchors last isContextCheckpoint, applies limit only after it, and adds continuation hint only when next message is non-USER", () => {
    const assistant = {
      ...defaultAssistant(),
      contextMessageLimit: 2,
      messageTemplate: "[WRAP] {{ message }}",
      enableTimeReminder: true,
    };
    const testModel = model("gpt-5", "GPT-5");

    const m0 = makeTextMessage("USER", "ancient user 0");
    const m1 = makeTextMessage("ASSISTANT", "ancient reply 1");
    const cp1 = makeTextMessage("USER", "Old summary 1", { isContextCheckpoint: true });
    const m2 = makeTextMessage("USER", "middle user 2");
    const cp2 = makeTextMessage("USER", "Latest summary 2", { isContextCheckpoint: true });
    const aAfter = makeTextMessage("ASSISTANT", "assistant right after checkpoint");
    const u3 = makeTextMessage("USER", "post user 3");
    const a3 = makeTextMessage("ASSISTANT", "post reply 3");
    const u4 = makeTextMessage("USER", "post user 4");

    const conv: Conversation = {
      id: id(),
      assistantId: assistant.id,
      systemPrompt: null,
      title: "cp-test",
      messages: [],
      chatSuggestions: [],
      isPinned: false,
      createAt: Date.now(),
      updateAt: Date.now(),
    };

    // Case 1: [..., cp2, aAfter] -> 紧跟 ASSISTANT，追加 CHECKPOINT_CONTINUATION_HINT 且不污染原 cp2.parts，也不套 [WRAP]
    const enrichedMidTurn = enrichMessages([m0, m1, cp1, m2, cp2, aAfter], {
      conversation: conv,
      assistant,
      model: testModel,
    });
    expect(cp2.parts).toEqual([{ type: "text", text: "Latest summary 2" }]); // 原对象零变异
    const realMid = enrichedMidTurn.messages.filter((m) => !enrichedMidTurn.syntheticIds.has(m.id));
    expect(realMid.map((m) => m.id)).toEqual([cp2.id, aAfter.id]);
    expect(textFromParts(realMid[0]!.parts)).toContain("Latest summary 2");
    expect(textFromParts(realMid[0]!.parts)).toContain(CHECKPOINT_CONTINUATION_HINT);
    expect(textFromParts(realMid[0]!.parts)).not.toContain("[WRAP]");

    // Case 2a: 紧随检查点的是 USER ([u3, a3])，不追加多余的 CONTINUATION_HINT
    const enrichedUserFollow = enrichMessages([m0, m1, cp1, m2, cp2, u3, a3], {
      conversation: conv,
      assistant,
      model: testModel,
    });
    const realUserFollow = enrichedUserFollow.messages.filter((m) => !enrichedUserFollow.syntheticIds.has(m.id));
    expect(realUserFollow.map((m) => m.id)).toEqual([cp2.id, u3.id, a3.id]);
    expect(textFromParts(realUserFollow[0]!.parts)).toBe("Latest summary 2");

    // Case 2b: 检查点后有多轮新消息超过 contextMessageLimit=2，contextMessageLimit 仅截断检查点之后的新消息，检查点自身永不被挤出窗口
    const a4 = makeTextMessage("ASSISTANT", "post reply 4");
    const u5 = makeTextMessage("USER", "post user 5");
    const enrichedLong = enrichMessages([m0, m1, cp1, m2, cp2, u3, a3, u4, a4, u5], {
      conversation: conv,
      assistant,
      model: testModel,
    });
    const realLong = enrichedLong.messages.filter((m) => !enrichedLong.syntheticIds.has(m.id));
    expect(realLong[0]!.id).toBe(cp2.id);
    expect(realLong.some((m) => m.id === m0.id || m.id === cp1.id || m.id === u3.id)).toBe(false);
    expect(realLong[realLong.length - 1]!.id).toBe(u5.id);
  });

  test("editing an isContextCheckpoint message updates parts in-place without creating branches or truncating later turns, and fork supports fromLastCheckpoint", async () => {
    const u0 = makeTextMessage("USER", "turn 0");
    const a0 = makeTextMessage("ASSISTANT", "reply 0");
    const cp = makeTextMessage("USER", "initial summary", { isContextCheckpoint: true });
    const u1 = makeTextMessage("USER", "turn 1");
    const a1 = makeTextMessage("ASSISTANT", "reply 1");

    const convId = id();
    const conv: Conversation = {
      id: convId,
      assistantId: jsonStore.state.settings.assistantId,
      systemPrompt: null,
      title: "Checkpoint Edit & Fork",
      messages: [u0, a0, cp, u1, a1].map((m) => ({ id: id(), messages: [m], selectIndex: 0 })),
      chatSuggestions: [],
      isPinned: false,
      createAt: Date.now(),
      updateAt: Date.now(),
    };
    registerConversation(conv);
    conversations.persistConversation(conv);

    // 1. 原地编辑检查点摘要
    const editUrl = new URL(`http://localhost/api/conversations/${convId}/messages/${cp.id}/edit`);
    const editRes = await handleConversationRoutes(
      new Request(editUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text: "refined summary v2" }] }),
      }),
      editUrl,
      `conversations/${convId}/messages/${cp.id}/edit`,
    );
    expect(editRes?.status).toBe(200);
    expect(conv.messages.length).toBe(5); // 后续 u1, a1 绝不被截断！
    expect(conv.messages[2]!.messages.length).toBe(1); // 原地更新，不生新分支！
    expect(conv.messages[2]!.messages[0]!.isContextCheckpoint).toBe(true);
    expect(textFromParts(conv.messages[2]!.messages[0]!.parts)).toBe("refined summary v2");

    // 2. 从检查点创建分叉 (fromLastCheckpoint: true) vs 完整分叉 (fromLastCheckpoint: false)
    const forkUrl = new URL(`http://localhost/api/conversations/${convId}/fork`);
    const forkCpRes = await handleConversationRoutes(
      new Request(forkUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageId: a1.id, fromLastCheckpoint: true }),
      }),
      forkUrl,
      `conversations/${convId}/fork`,
    );
    expect(forkCpRes?.status).toBe(200);
    const { conversationId: forkedFromCpId } = (await forkCpRes!.json()) as { conversationId: string };
    const forkedFromCp = conversations.getConversation(forkedFromCpId)!;
    expect(forkedFromCp.messages.length).toBe(3); // [cp, u1, a1]
    expect(forkedFromCp.messages[0]!.messages[0]!.isContextCheckpoint).toBe(true);
    expect(textFromParts(forkedFromCp.messages[0]!.messages[0]!.parts)).toBe("refined summary v2");

    const forkFullRes = await handleConversationRoutes(
      new Request(forkUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageId: a1.id, fromLastCheckpoint: false }),
      }),
      forkUrl,
      `conversations/${convId}/fork`,
    );
    const { conversationId: forkedFullId } = (await forkFullRes!.json()) as { conversationId: string };
    expect(conversations.getConversation(forkedFullId)!.messages.length).toBe(5); // [u0, a0, cp, u1, a1]
  });

  test("non-destructive compressConversation preserves historical images on disk and compresses incrementally from last checkpoint", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as { messages?: Array<{ content?: string }> };
        const promptText = String(body.messages?.[0]?.content ?? "");
        const summaryReply = promptText.includes("turn-0-ancient")
          ? "Summary-Pass-1"
          : "Summary-Pass-2-Incremental";
        return Response.json({
          choices: [{ message: { role: "assistant", content: summaryReply }, finish_reason: "stop" }],
        });
      },
    });

    try {
      const m = model("gpt-4o-mini", "GPT-4o mini");
      const p = provider({
        id: id(),
        name: "Local Mock",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "sk-test",
        enabled: true,
        models: [m],
      });
      jsonStore.state.settings.providers = [p];
      jsonStore.state.settings.chatModelId = m.id;
      jsonStore.state.settings.compressModelId = m.id;

      // 挂载一张真实物理图片文件，验证 /compact 绝不删除历史图片文件
      const imgPath = join(testDir, "history-attachment.png");
      writeFileSync(imgPath, Buffer.from("fake-png-bytes"));
      jsonStore.state.files.push({
        id: 77,
        path: imgPath,
        fileName: "history-attachment.png",
        mime: "image/png",
        size: 14,
      });

      const convId = id();
      const conv: Conversation = {
        id: convId,
        assistantId: jsonStore.state.settings.assistantId,
        systemPrompt: null,
        title: "Non-destructive compact",
        messages: [
          {
            id: id(),
            selectIndex: 0,
            messages: [
              message("USER", [
                { type: "text", text: "turn-0-ancient with image" },
                { type: "image", url: "/api/files/77/content", metadata: { fileId: 77 } },
              ]),
            ],
          },
          { id: id(), selectIndex: 0, messages: [makeTextMessage("ASSISTANT", "reply-0")] },
          { id: id(), selectIndex: 0, messages: [makeTextMessage("USER", "turn-1-recent")] },
          { id: id(), selectIndex: 0, messages: [makeTextMessage("ASSISTANT", "reply-1")] },
        ],
        chatSuggestions: [],
        isPinned: false,
        createAt: Date.now(),
        updateAt: Date.now(),
      };
      registerConversation(conv);
      conversations.persistConversation(conv);

      const compressUrl = new URL(`http://localhost/api/conversations/${convId}/compress`);
      const res1 = await handleConversationRoutes(
        new Request(compressUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ keepRecentMessages: 2, targetTokens: 512 }),
        }),
        compressUrl,
        `conversations/${convId}/compress`,
      );
      expect(res1?.status).toBe(200);
      // 4 条原消息 + 第 2 条后插入的 1 条检查点 = 5 个节点，且物理图片完好无损！
      expect(conv.messages.length).toBe(5);
      expect(conv.messages[2]!.messages[0]!.isContextCheckpoint).toBe(true);
      expect(textFromParts(conv.messages[2]!.messages[0]!.parts)).toBe("Summary-Pass-1");
      expect(existsSync(imgPath)).toBe(true);
      expect(jsonStore.state.files.some((f) => f.id === 77)).toBe(true);

      // 追加新对话后执行第 2 次压缩：必须从上一枚检查点增量起算（不再重扫 turn-0-ancient）
      conv.messages.push(
        { id: id(), selectIndex: 0, messages: [makeTextMessage("USER", "turn-2-newer")] },
        { id: id(), selectIndex: 0, messages: [makeTextMessage("ASSISTANT", "reply-2")] },
      );
      conversations.persistConversation(conv);

      const res2 = await handleConversationRoutes(
        new Request(compressUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ keepRecentMessages: 2, targetTokens: 512 }),
        }),
        compressUrl,
        `conversations/${convId}/compress`,
      );
      expect(res2?.status).toBe(200);
      expect(conv.messages.length).toBe(8);
      expect(conv.messages[5]!.messages[0]!.isContextCheckpoint).toBe(true);
      expect(textFromParts(conv.messages[5]!.messages[0]!.parts)).toBe("Summary-Pass-2-Incremental");
    } finally {
      await server.stop(true);
    }
  });
});

describe("Stage 2: ToolApprovalState auto_approved, Model negative modality tombstones & MCP field fidelity", () => {
  test("canResumeToolExecution accepts auto_approved alongside approved/denied/answered", () => {
    expect(canResumeToolExecution({ type: "tool", approvalState: { type: "auto_approved", reason: "safe read" } })).toBe(true);
    expect(canResumeToolExecution({ type: "tool", approvalState: { type: "approved" } })).toBe(true);
    expect(canResumeToolExecution({ type: "tool", approvalState: { type: "pending" } })).toBe(false);
    expect(canResumeToolExecution({ type: "tool", approvalState: { type: "auto" } })).toBe(false);
  });

  test("disabledInputModalities & disabledOutputModalities survive enrichModel, backfillModelCapabilities, OAuth merge, and settings/provider save", async () => {
    const rawVisionModel: Model = {
      id: id(),
      modelId: "gpt-4o",
      displayName: "GPT-4o Text Only",
      type: "CHAT",
      inputModalities: ["TEXT"],
      outputModalities: ["TEXT"],
      abilities: ["TOOL"],
      tools: [],
      disabledInputModalities: ["IMAGE"],
      disabledOutputModalities: ["IMAGE"],
    };

    // 1. enrichModel 绝不把用户手动关闭的 IMAGE 重新塞回 inputModalities / outputModalities
    const enriched = enrichModel(rawVisionModel, {
      input_modalities: ["text", "image"],
      output_modalities: ["text", "image"],
    });
    expect(enriched.inputModalities).toEqual(["TEXT"]);
    expect(enriched.outputModalities).toEqual(["TEXT"]);
    expect(enriched.disabledInputModalities).toEqual(["IMAGE"]);
    expect(enriched.disabledOutputModalities).toEqual(["IMAGE"]);

    // 2. OAuth 动态发现合并同样继承负向模态墓碑
    const liveDiscovered: Model = {
      ...rawVisionModel,
      inputModalities: ["TEXT", "IMAGE"],
      outputModalities: ["TEXT", "IMAGE"],
      disabledInputModalities: undefined,
      disabledOutputModalities: undefined,
    };
    const oauthMerged = mergeOAuthDiscoveredModels([liveDiscovered], [], [enriched]);
    expect(oauthMerged[0]!.inputModalities).toEqual(["TEXT"]);
    expect(oauthMerged[0]!.outputModalities).toEqual(["TEXT"]);
    expect(oauthMerged[0]!.disabledInputModalities).toEqual(["IMAGE"]);

    // 3. POST settings/provider 清洗保存 + backfillModelCapabilities 刷新均不冲刷关闭意图
    const p = provider({
      id: id(),
      name: "Vision Test Provider",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      enabled: true,
      models: [enriched],
    });
    const saveUrl = new URL("http://localhost/api/settings/provider");
    const saveRes = await handleSettingsRoutes(
      new Request(saveUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(p),
      }),
      saveUrl,
      "settings/provider",
    );
    expect(saveRes?.status).toBe(200);

    backfillModelCapabilities({
      openai: {
        models: {
          "gpt-4o": {
            id: "gpt-4o",
            name: "GPT-4o",
            tool_call: true,
            modalities: { input: ["text", "image"], output: ["text"] },
          },
        },
      },
    } as never);

    const savedProvider = jsonStore.state.settings.providers.find((item) => item.id === p.id)!;
    expect(savedProvider.models[0]!.inputModalities).toEqual(["TEXT"]);
    expect(savedProvider.models[0]!.disabledInputModalities).toEqual(["IMAGE"]);
  });

  test("POST settings/mcp-server/detail preserves Android commonOptions.skills and serverInfo pass-through fields", async () => {
    const serverId = id();
    jsonStore.state.settings.mcpServers = [
      {
        id: serverId,
        type: "streamable_http",
        url: "",
        commonOptions: {
          enable: false,
          name: "Imported Android MCP",
          headers: [],
          tools: [],
          skills: [{ name: "mcp-skill-1", enable: true }],
          serverInfo: { name: "rikkahub-mcp", version: "1.2.0" },
        },
      },
    ];

    const mcpUrl = new URL("http://localhost/api/settings/mcp-server/detail");
    const res = await handleSettingsRoutes(
      new Request(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: serverId,
          type: "streamable_http",
          url: "",
          commonOptions: {
            enable: false,
            name: "Renamed Desktop MCP",
            headers: [{ first: "X-Custom", second: "1" }],
            tools: [],
          },
        }),
      }),
      mcpUrl,
      "settings/mcp-server/detail",
    );
    expect(res?.status).toBe(200);
    const updated = (jsonStore.state.settings.mcpServers as Array<Record<string, unknown>>).find(
      (item) => item.id === serverId,
    )!;
    const updatedCommon = updated.commonOptions as Record<string, unknown>;
    expect(updatedCommon.name).toBe("Renamed Desktop MCP");
    expect(updatedCommon.skills).toEqual([{ name: "mcp-skill-1", enable: true }]);
    expect(updatedCommon.serverInfo).toEqual({ name: "rikkahub-mcp", version: "1.2.0" });
  });
});
