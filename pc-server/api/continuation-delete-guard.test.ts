// 批6复审 G1 回归:OCR 现统一收归 generateAnswer 的 backfillOcrBeforeGeneration 受控执行。
// 当在长 await(OCR 识别)期间会话被删除时,必须立即中止且丢弃结果:
// persistConversation 是无条件 upsert,不设防会把已删会话连整棵消息树复活("复活删除"),
// 还会给僵尸会话触发引擎 runGeneration 续写。
// 经真实路由驱动 messages POST → generateAnswer → attachOcrToImageParts:
//   - attachOcrToImageParts → 可控 deferred("删除发生在 OCR 完成前")
//   - persistConversation / deletePcConversations / conversationStillExists → 记录桩(无 DB)
//   - runGeneration → 记录桩(验证引擎是否被调用)
// 注意:bun 的 mock.module 全局生效且跨测试文件不回收——本文件用"闸门委托"式桩
// (仅 guardActive 时改写,否则透传真实实现),避免桩泄漏污染后续文件。
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import type { Conversation, State } from "../foundation/types";
import { configureWorkingSet, peekConversation, registerConversation, removeConversations } from "../conversations/working-set";
import { generating } from "../conversations/generation-state";
import { setState, state } from "../persistence/json-store";

import * as actualConversations from "../conversations/index";
import * as actualReadQueries from "../conversations/read-queries";
import * as actualAuxiliary from "../conversations/auxiliary";
import * as actualEngines from "../engines/index";

const realPersistConversation = actualConversations.persistConversation;
const realDeletePcConversations = actualConversations.deletePcConversations;
const realConversationExistsInDb = actualReadQueries.conversationExistsInDb;
const realAttachOcrToImageParts = actualAuxiliary.attachOcrToImageParts;
const realResolveEngine = actualEngines.resolveEngine;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const persistedIds: string[] = [];
const generatedIds: string[] = [];
let ocrGate = deferred();

let guardActive = false;
mock.module("../conversations/index", () => ({
  ...actualConversations,
  persistConversation: (conv: Conversation) => {
    if (!guardActive) return realPersistConversation(conv);
    persistedIds.push(conv.id);
  },
  deletePcConversations: (...args: Parameters<typeof realDeletePcConversations>) => {
    if (!guardActive) return realDeletePcConversations(...args);
  },
}));
mock.module("../conversations/read-queries", () => ({
  ...actualReadQueries,
  conversationExistsInDb: (...args: Parameters<typeof realConversationExistsInDb>) => {
    if (!guardActive) return realConversationExistsInDb(...args);
    return peekConversation(args[1]) !== undefined;
  },
}));
mock.module("../conversations/auxiliary", () => ({
  ...actualAuxiliary,
  attachOcrToImageParts: async (...args: Parameters<typeof realAttachOcrToImageParts>) => {
    if (!guardActive) return realAttachOcrToImageParts(...args);
    await ocrGate.promise;
    return args[0].map((part) =>
      part.type === "image" ? { ...part, metadata: { ocrText: "extracted", ocrDone: true } } : part,
    );
  },
}));
mock.module("../engines/index", () => ({
  ...actualEngines,
  resolveEngine: (conv: Conversation) => {
    const real = realResolveEngine(conv);
    if (!guardActive) return real;
    return {
      workspace: null,
      driver: {
        ...real.driver,
        startTurn: async (turn: { conversationId: string }) => {
          generatedIds.push(turn.conversationId);
          return { text: "ok", compactions: [] };
        },
        abort: async () => {},
      },
    };
  },
}));

const { handleConversationRoutes } = await import("./handlers/conversations");
const { deleteConversationsById } = await import("../conversations/helpers");

const priorState = state;

beforeAll(() => {
  guardActive = true;
  setState({
    settings: {
      assistantId: "a1",
      assistants: [{ id: "a1", name: "guard-test", chatModelId: "m-text", presetMessages: [], regexes: [] }],
      chatModelId: "m-text",
      ocrModelId: "m-vision",
      providers: [
        {
          id: "p1",
          name: "Test",
          type: "openai",
          enabled: true,
          apiKey: "k",
          baseUrl: "http://127.0.0.1",
          models: [
            {
              id: "m-text",
              modelId: "gpt-text",
              displayName: "Text",
              type: "CHAT",
              inputModalities: ["TEXT"],
              outputModalities: ["TEXT"],
            },
            {
              id: "m-vision",
              modelId: "gpt-vision",
              displayName: "Vision",
              type: "CHAT",
              inputModalities: ["TEXT", "IMAGE"],
              outputModalities: ["TEXT"],
            },
          ],
        },
      ],
    },
  } as unknown as State);
  configureWorkingSet({
    loadConversation: () => undefined,
    isGenerating: (id) => generating.has(id),
    hasSseClients: () => false,
    hasDirty: () => false,
  });
});

afterAll(() => {
  guardActive = false;
  setState(priorState);
  removeConversations(["g1-del", "g1-live"]);
});

function makeConversation(id: string): Conversation {
  const now = Date.now();
  return {
    id,
    assistantId: "a1",
    title: "guard",
    systemPrompt: null,
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
  } as unknown as Conversation;
}

async function postMessage(conversationId: string): Promise<Response | null> {
  const url = new URL(`http://127.0.0.1/api/conversations/${conversationId}/messages`);
  const request = new Request(url, {
    method: "POST",
    body: JSON.stringify({
      parts: [
        { type: "text", text: "describe this" },
        { type: "image", url: "/api/files/1/content" },
      ],
    }),
    headers: { "content-type": "application/json" },
  });
  return handleConversationRoutes(request, url, `conversations/${conversationId}/messages`);
}

async function settleContinuation() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe("OCR 续体删除守卫(批6复审 G1,generateAnswer 统一受控版)", () => {
  test("OCR 完成前删除会话:立即中止、不复活(不再 persist)、不触发引擎生成", async () => {
    ocrGate = deferred();
    persistedIds.length = 0;
    generatedIds.length = 0;
    const conv = makeConversation("g1-del");
    registerConversation(conv);

    const response = await postMessage(conv.id);
    expect(response?.status).toBe(202);
    // 立即进入生成态(不再暴露 isGenerating=false 的 OCR 空窗期)
    expect(generating.has(conv.id)).toBe(true);
    expect(persistedIds).toEqual(["g1-del"]);

    deleteConversationsById(new Set([conv.id]));
    const persistCountAfterDelete = persistedIds.length;

    ocrGate.resolve();
    await settleContinuation();

    expect(persistedIds.length).toBe(persistCountAfterDelete);
    expect(generatedIds).toEqual([]);
  });

  test("未删除的正常路径:OCR 完成后落库并触发引擎生成(守卫不误伤)", async () => {
    ocrGate = deferred();
    persistedIds.length = 0;
    generatedIds.length = 0;
    const conv = makeConversation("g1-live");
    registerConversation(conv);

    const response = await postMessage(conv.id);
    expect(response?.status).toBe(202);

    ocrGate.resolve();
    await settleContinuation();

    expect(persistedIds.length).toBeGreaterThanOrEqual(2);
    expect(generatedIds).toEqual(["g1-live"]);
  });
});
