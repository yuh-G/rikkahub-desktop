// model-providers/auth/live-models.test.ts — Issue #71: ChatGPT / Codex OAuth 动态模型发现与目录并集合并测试。
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { defaultSettings } from "../../app-config/defaults";
import * as store from "../../persistence/json-store";
import { fetchProviderModels } from "../checks";
import { provider } from "../index";
import { bundledModelsFor } from "./catalog";
import {
  CODEX_DISCOVERY_CLIENT_VERSION,
  CODEX_DISCOVERY_ORIGINATOR,
  CODEX_OAUTH_MODELS_URL,
  isOpenAiChatCapableModelId,
  OPENAI_CHATGPT_MODELS_URL,
  parseCodexLiveModels,
} from "./live-models";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeCodexProvider(signedIn: boolean) {
  const base = provider({
    id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
    name: "ChatGPT (Codex)",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    useResponseApi: true,
    apiKey: "",
    authMode: "oauth",
    oauthFlow: "openai-codex",
  });
  if (!signedIn) return base;
  return {
    ...base,
    enabled: true,
    oauth: {
      flow: "openai-codex" as const,
      credential: {
        type: "oauth",
        access: "tok-codex-live",
        refresh: "ref-codex",
        expires: 9999999999000,
        accountId: "acct-plus-work-1",
      },
      signedInAt: 1,
    },
  };
}

function makeChatGptProvider(signedIn: boolean) {
  const base = provider({
    id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
    name: "ChatGPT",
    baseUrl: "https://api.openai.com/v1",
    useResponseApi: true,
    apiKey: "",
    authMode: "oauth",
    oauthFlow: "openai-chatgpt",
  });
  if (!signedIn) return base;
  return {
    ...base,
    enabled: true,
    oauth: {
      flow: "openai-chatgpt" as const,
      credential: {
        type: "oauth",
        access: "tok-chatgpt-live",
        refresh: "ref-chatgpt",
        expires: 9999999999000,
      },
      signedInAt: 1,
    },
  };
}

describe("Issue #71: OAuth 动态模型发现与随包目录并集合并", () => {
  let prevState: typeof store.state;
  beforeEach(() => {
    prevState = store.state;
    store.setState({
      ...prevState,
      settings: structuredClone(defaultSettings()),
      stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} } as any,
      logs: [],
    } as any);
  });
  afterEach(() => {
    store.setState(prevState);
  });

  it("未登录的 ChatGPT / Codex 供应商维持零网络请求,直接返回随包静态目录", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("unsigned-in provider must not touch network");
    }) as unknown as typeof fetch;
    try {
      const codexRes = await fetchProviderModels(makeCodexProvider(false));
      const chatRes = await fetchProviderModels(makeChatGptProvider(false));
      expect(calls).toBe(0);
      expect(codexRes.endpoint).toBe("bundled-catalog://openai-codex");
      expect(codexRes.models.length).toBe(bundledModelsFor("openai-codex").length);
      expect(chatRes.endpoint).toBe("bundled-catalog://openai");
      expect(chatRes.models.length).toBe(bundledModelsFor("openai-chatgpt").length);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("已登录 ChatGPT (Codex):请求官方 codex/models 端点(含 client_version 与 account-id),过滤隐藏项并与随包目录求并集、保留既有 UUID", async () => {
    const originalFetch = globalThis.fetch;
    const seenRequests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenRequests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-work",
              display_name: "GPT-6.2 Work",
              priority: 1,
              visibility: "list",
              input_modalities: ["text", "image"],
              supports_reasoning_summaries: true,
              supports_parallel_tool_calls: true,
            },
            {
              slug: "gpt-5.3-codex",
              display_name: "GPT-5.3 Codex",
              priority: 2,
              visibility: "list",
              supported_reasoning_levels: ["low", "medium", "high"],
            },
            {
              slug: "internal-hidden-canary",
              visibility: "hide",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const codex = makeCodexProvider(true);
      const bundledSample = bundledModelsFor("openai-codex")[0]!;
      codex.models = [
        { ...bundledSample, id: "existing-bundled-uuid" },
        {
          ...bundledSample,
          id: "existing-live-uuid",
          modelId: "gpt-6.2-work",
          displayName: "GPT-6.2 Work",
        },
      ];

      const result = await fetchProviderModels(codex);
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]!.url).toBe(CODEX_OAUTH_MODELS_URL);
      expect(seenRequests[0]!.init?.redirect).toBe("error");
      const headers = seenRequests[0]!.init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer tok-codex-live");
      expect(headers.originator).toBe(CODEX_DISCOVERY_ORIGINATOR);
      expect(headers.version).toBe(CODEX_DISCOVERY_CLIENT_VERSION);
      expect(headers["chatgpt-account-id"]).toBe("acct-plus-work-1");

      expect(result.endpoint).toBe(CODEX_OAUTH_MODELS_URL);
      const ids = result.models.map((m) => m.modelId);
      expect(ids).toContain("gpt-6.2-work");
      expect(ids).toContain("gpt-5.3-codex");
      expect(ids).not.toContain("internal-hidden-canary");
      // 随包目录基线模型不丢失
      expect(ids).toContain(bundledSample.modelId);

      // 既有 UUID 严格保留,新发现模型分配合法 UUID(≠ modelId)
      const workModel = result.models.find((m) => m.modelId === "gpt-6.2-work")!;
      expect(workModel.id).toBe("existing-live-uuid");
      expect(workModel.displayName).toBe("GPT-6.2 Work");
      expect(workModel.abilities).toContain("REASONING");
      expect(workModel.abilities).toContain("TOOL");
      expect(workModel.inputModalities).toContain("IMAGE");

      const keptBundled = result.models.find((m) => m.modelId === bundledSample.modelId)!;
      expect(keptBundled.id).toBe("existing-bundled-uuid");

      const newCodex = result.models.find((m) => m.modelId === "gpt-5.3-codex")!;
      expect(newCodex.id).toMatch(UUID_RE);
      expect(newCodex.id).not.toBe("gpt-5.3-codex");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("已登录 ChatGPT (Sign in with ChatGPT):探测 api.openai.com/v1/models,剔除 embedding/tts/whisper 等非对话模型并与随包目录合并", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(OPENAI_CHATGPT_MODELS_URL);
      expect(init?.redirect).toBe("error");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok-chatgpt-live");
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "gpt-6.2-enterprise-work", object: "model" },
            { id: "text-embedding-3-large", object: "model" },
            { id: "whisper-1", object: "model" },
            { id: "tts-1-hd", object: "model" },
            { id: "omni-moderation-latest", object: "model" },
            { id: "gpt-image-1", object: "model" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const result = await fetchProviderModels(makeChatGptProvider(true));
      expect(result.endpoint).toBe(OPENAI_CHATGPT_MODELS_URL);
      const ids = result.models.map((m) => m.modelId);
      expect(ids).toContain("gpt-6.2-enterprise-work");
      expect(ids).not.toContain("text-embedding-3-large");
      expect(ids).not.toContain("whisper-1");
      expect(ids).not.toContain("tts-1-hd");
      expect(ids).not.toContain("omni-moderation-latest");
      expect(ids).not.toContain("gpt-image-1");
      // 随包基线模型仍在
      expect(ids).toContain("gpt-5.4");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("上游模型列表接口返回 403 / 500 或网络中断时:静默回退随包目录,绝不抛错阻断获取或测试连接", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: "Missing scopes: api.model.read" } }), { status: 403 })) as unknown as typeof fetch;
      const forbidden = await fetchProviderModels(makeChatGptProvider(true));
      expect(forbidden.endpoint).toBe("bundled-catalog://openai");
      expect(forbidden.models.length).toBe(bundledModelsFor("openai-chatgpt").length);

      globalThis.fetch = (async () => {
        throw new TypeError("fetch failed: network down");
      }) as unknown as typeof fetch;
      const offline = await fetchProviderModels(makeCodexProvider(true));
      expect(offline.endpoint).toBe("bundled-catalog://openai-codex");
      expect(offline.models.length).toBe(bundledModelsFor("openai-codex").length);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parseCodexLiveModels 与 isOpenAiChatCapableModelId 兼容多形态字典/数组与非对话过滤", () => {
    const parsedMap = parseCodexLiveModels({
      models: {
        "gpt-6.2-pro": { display_name: "GPT-6.2 Pro", reasoning: true },
        "gpt-6.2-mini": "gpt-6.2-mini",
      },
    });
    expect(parsedMap.map((m) => m.modelId)).toEqual(["gpt-6.2-pro", "gpt-6.2-mini"]);
    expect(isOpenAiChatCapableModelId("gpt-6.2-work")).toBe(true);
    expect(isOpenAiChatCapableModelId("o4-mini")).toBe(true);
    expect(isOpenAiChatCapableModelId("text-embedding-3-small")).toBe(false);
    expect(isOpenAiChatCapableModelId("gpt-4o-realtime-preview")).toBe(false);
    expect(isOpenAiChatCapableModelId("gpt-4o-transcribe")).toBe(false);
  });
});
