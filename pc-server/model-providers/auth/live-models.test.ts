// model-providers/auth/live-models.test.ts — 6 大 OAuth 订阅实时模型发现、Copilot 三协议分流、权威合并与 401 单次刷新重试测试。
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { defaultSettings } from "../../app-config/defaults";
import { modelGrantFor } from "../../engines/model-grant";
import * as store from "../../persistence/json-store";
import { mapGrantToPi } from "../../pi-engine/model-bridge";
import { fetchProviderModels } from "../checks";
import { findModel, model, provider } from "../index";
import { clearRuntimeModelMetadata, getRuntimeModelMetadata } from "../model-spec";
import { bundledModelsFor } from "./catalog";
import { clearOAuthFlowOverride, overrideOAuthFlow } from "./flows";
import {
  ANTHROPIC_MODELS_URL,
  CODEX_DISCOVERY_CLIENT_VERSION,
  CODEX_DISCOVERY_ORIGINATOR,
  CODEX_OAUTH_MODELS_URL,
  GROK_CLI_MODELS_URL,
  isOpenAiChatCapableModelId,
  KIMI_CODING_MODELS_URL,
  OAUTH_PREVIEW_LIMIT,
  OPENAI_CHATGPT_MODELS_URL,
  parseCodexLiveModels,
  XAI_OFFICIAL_MODELS_URL,
} from "./live-models";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeOAuthProvider(
  opts: {
    id: string;
    name: string;
    type?: "openai" | "claude";
    baseUrl: string;
    useResponseApi?: boolean;
    flow: "openai-codex" | "openai-chatgpt" | "github-copilot" | "xai" | "kimi-coding" | "anthropic";
    signedIn: boolean;
    access?: string;
    extraCredential?: Record<string, unknown>;
  },
) {
  const base = provider({
    id: opts.id,
    type: opts.type ?? "openai",
    name: opts.name,
    baseUrl: opts.baseUrl,
    useResponseApi: opts.useResponseApi ?? false,
    apiKey: "",
    authMode: "oauth",
    oauthFlow: opts.flow,
  });
  if (!opts.signedIn) return base;
  return {
    ...base,
    enabled: true,
    oauth: {
      flow: opts.flow,
      credential: {
        type: "oauth",
        access: opts.access ?? `tok-${opts.flow}-live`,
        refresh: `ref-${opts.flow}`,
        expires: 9999999999000,
        ...(opts.extraCredential ?? {}),
      } as any,
      signedInAt: 1,
    },
  };
}

describe("6 大 OAuth 订阅实时模型发现、协议路由与权威目录合并", () => {
  let prevState: typeof store.state;
  beforeEach(() => {
    clearRuntimeModelMetadata();
    prevState = store.state;
    store.setState({
      ...prevState,
      settings: structuredClone(defaultSettings()),
      stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} } as any,
      logs: [],
    } as any);
  });
  afterEach(() => {
    clearOAuthFlowOverride("openai-codex");
    clearOAuthFlowOverride("openai-chatgpt");
    clearOAuthFlowOverride("github-copilot");
    clearOAuthFlowOverride("xai");
    clearOAuthFlowOverride("kimi-coding");
    clearOAuthFlowOverride("anthropic");
    clearRuntimeModelMetadata();
    store.setState(prevState);
  });

  it("未登录的 6 家订阅供应商维持零网络请求,直接返回随包静态目录", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("unsigned-in provider must not touch network");
    }) as unknown as typeof fetch;
    try {
      const flows = [
        makeOAuthProvider({
          id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
          name: "ChatGPT (Codex)",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          useResponseApi: true,
          flow: "openai-codex",
          signedIn: false,
        }),
        makeOAuthProvider({
          id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
          name: "ChatGPT",
          baseUrl: "https://api.openai.com/v1",
          useResponseApi: true,
          flow: "openai-chatgpt",
          signedIn: false,
        }),
        makeOAuthProvider({
          id: "55bff930-76fb-47e4-a19c-6b48e201bf48",
          name: "Copilot",
          baseUrl: "https://api.individual.githubcopilot.com",
          flow: "github-copilot",
          signedIn: false,
        }),
        makeOAuthProvider({
          id: "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1",
          name: "Grok",
          baseUrl: "https://api.x.ai/v1",
          useResponseApi: true,
          flow: "xai",
          signedIn: false,
        }),
        makeOAuthProvider({
          id: "f9622c8b-5037-4540-b875-3d301521367b",
          name: "Kimi Code",
          type: "claude",
          baseUrl: "https://api.kimi.com/coding",
          flow: "kimi-coding",
          signedIn: false,
        }),
        makeOAuthProvider({
          id: "d4f86913-80d5-45e4-84ea-3e652ac63cda",
          name: "Claude",
          type: "claude",
          baseUrl: "https://api.anthropic.com/v1",
          flow: "anthropic",
          signedIn: false,
        }),
      ];
      for (const p of flows) {
        const res = await fetchProviderModels(p);
        expect(res.endpoint.startsWith("bundled-catalog://")).toBe(true);
        expect(res.models.length).toBeGreaterThan(0);
      }
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("openai-codex (0.177.4): 权威合并(不把无权访问静态模型硬塞尾部),100% 保留既有 UUID/用户覆盖/手动添加项,且限制响应预览长度", async () => {
    expect(CODEX_DISCOVERY_CLIENT_VERSION).toBe("0.177.4");
    const bundledSample = bundledModelsFor("openai-codex")[0]!;
    const originalFetch = globalThis.fetch;
    const seenRequests: Array<{ url: string; init?: RequestInit }> = [];
    const hugePadding = "x".repeat(40_000);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenRequests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          padding: hugePadding,
          models: [
            {
              slug: "gpt-6.3-astra",
              display_name: "GPT-6.3 Astra",
              priority: 1,
              visibility: "list",
              input_modalities: ["text", "image"],
              supports_reasoning_summaries: true,
              supports_parallel_tool_calls: true,
              supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
              context_window: 1050000,
            },
            {
              slug: bundledSample.modelId,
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
      const codex = makeOAuthProvider({
        id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
        name: "ChatGPT (Codex)",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        useResponseApi: true,
        flow: "openai-codex",
        signedIn: true,
        access: "tok-codex-live",
        extraCredential: { accountId: "acct-plus-work-1" },
      });
      codex.models = [
        {
          ...bundledSample,
          id: "unreturned-bundled-uuid",
          modelId: "retired-pro-only-model",
          displayName: "Retired Pro Only",
        },
        {
          ...bundledSample,
          id: "existing-astra-uuid",
          modelId: "gpt-6.3-astra",
          displayName: "GPT-6.3 Astra",
          contextLength: 512_000,
          reasoningOverride: { mode: "effort", levels: ["high", "max"], canDisable: false },
          customHeaders: [{ name: "X-Custom", value: "1" }],
        },
        {
          ...model("my-private-codex-finetune", "My Private Finetune"),
          id: "manual-custom-uuid",
          manuallyAdded: true,
        },
      ];

      const result = await fetchProviderModels(codex);
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]!.url).toBe(CODEX_OAUTH_MODELS_URL);
      expect(seenRequests[0]!.init?.redirect).toBe("error");
      const headers = seenRequests[0]!.init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer tok-codex-live");
      expect(headers.originator).toBe(CODEX_DISCOVERY_ORIGINATOR);
      expect(headers.version).toBe("0.177.4");
      expect(headers["chatgpt-account-id"]).toBe("acct-plus-work-1");

      // 预览与日志被严格截断在 16KB 预算附近,防 600KB+ 原始目录撑爆 state.logs
      expect(result.preview.length).toBeLessThan(OAUTH_PREVIEW_LIMIT + 200);

      const ids = result.models.map((m) => m.modelId);
      // 权威合并:只含上游真实返回项 + 用户手动添加项;未返回的静态项与隐藏项绝不混入
      expect(ids).toEqual(["gpt-6.3-astra", bundledSample.modelId, "my-private-codex-finetune"]);

      const astra = result.models.find((m) => m.modelId === "gpt-6.3-astra")!;
      expect(astra.id).toBe("existing-astra-uuid");
      expect(astra.contextLength).toBe(512_000);
      expect(astra.reasoningOverride).toEqual({ mode: "effort", levels: ["high", "max"], canDisable: false });
      expect(astra.customHeaders).toEqual([{ name: "X-Custom", value: "1" }]);
      expect(astra.abilities).toContain("REASONING");
      expect(astra.abilities).toContain("TOOL");
      expect(astra.inputModalities).toContain("IMAGE");

      // 动态挡位与窗口已写入运行时事实表
      const runtimeMeta = getRuntimeModelMetadata(codex.id, "gpt-6.3-astra");
      expect(runtimeMeta?.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(runtimeMeta?.contextLength).toBe(1050000);

      // 随包精修名补齐(上游未给 display_name 时继承随包名)
      const enrichedBundled = result.models.find((m) => m.modelId === bundledSample.modelId)!;
      expect(enrichedBundled.id).toMatch(UUID_RE);
      expect(enrichedBundled.displayName).toBe(bundledSample.displayName);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("openai-chatgpt: 探测 api.openai.com/v1/models,一并剔除 embedding/audio/image 以及历史淘汰型号(gpt-3.5/gpt-4-0613/chatgpt-4o-latest/computer-use)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(OPENAI_CHATGPT_MODELS_URL);
      expect(init?.redirect).toBe("error");
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "gpt-6.2-enterprise-work", object: "model" },
            { id: "gpt-5.4", object: "model" },
            { id: "gpt-3.5-turbo-0125", object: "model" },
            { id: "gpt-4-0613", object: "model" },
            { id: "gpt-4-32k", object: "model" },
            { id: "gpt-4-turbo-2024-04-09", object: "model" },
            { id: "chatgpt-4o-latest", object: "model" },
            { id: "computer-use-preview", object: "model" },
            { id: "codex-mini-latest", object: "model" },
            { id: "text-embedding-3-large", object: "model" },
            { id: "gpt-image-1", object: "model" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const chatgpt = makeOAuthProvider({
        id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
        name: "ChatGPT",
        baseUrl: "https://api.openai.com/v1",
        useResponseApi: true,
        flow: "openai-chatgpt",
        signedIn: true,
      });
      const result = await fetchProviderModels(chatgpt);
      expect(result.endpoint).toBe(OPENAI_CHATGPT_MODELS_URL);
      expect(result.models.map((m) => m.modelId)).toEqual(["gpt-5.4", "gpt-6.2-enterprise-work"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("github-copilot: 解析 proxy-ep 域名,过滤 policy.state=disabled 与 embedding,精确生成三协议 providerOverwrite 并贯通 findModel 与 pi 桥", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.business.githubcopilot.com/models");
      expect(init?.redirect).toBe("error");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Copilot-Integration-Id"]).toBe("vscode-chat");
      expect(headers["X-GitHub-Api-Version"]).toBe("2026-06-01");
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "claude-opus-4.8",
              name: "Claude Opus 4.8",
              vendor: "Anthropic",
              supported_endpoints: ["/v1/messages"],
              capabilities: { type: "chat", supports: { vision: true, tool_calls: true, thinking: true } },
            },
            {
              id: "gpt-6.3-codex-custom",
              name: "GPT-6.3 Codex Custom",
              vendor: "OpenAI",
              supported_endpoints: ["/responses"],
              policy: { state: "enabled" },
              capabilities: { type: "chat", supports: { vision: true, tool_calls: true } },
            },
            {
              id: "gemini-3.8-flash",
              name: "Gemini 3.8 Flash",
              vendor: "Google",
              supported_endpoints: ["/chat/completions"],
              capabilities: { type: "chat", supports: { vision: true, tool_calls: true } },
            },
            {
              id: "claude-disabled-by-org",
              vendor: "Anthropic",
              policy: { state: "disabled" },
              capabilities: { type: "chat" },
            },
            {
              id: "text-embedding-3-small",
              capabilities: { type: "embeddings" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const copilot = makeOAuthProvider({
        id: "55bff930-76fb-47e4-a19c-6b48e201bf48",
        name: "Copilot",
        baseUrl: "https://api.individual.githubcopilot.com",
        flow: "github-copilot",
        signedIn: true,
        access: "tid=1;exp=9999999999;proxy-ep=proxy.business.githubcopilot.com;st=dotcom",
      });
      const result = await fetchProviderModels(copilot);
      expect(result.models.map((m) => m.modelId)).toEqual([
        "claude-opus-4.8",
        "gpt-6.3-codex-custom",
        "gemini-3.8-flash",
      ]);

      const claudeModel = result.models.find((m) => m.modelId === "claude-opus-4.8")!;
      expect(claudeModel.providerOverwrite).toEqual({
        type: "claude",
        baseUrl: "https://api.business.githubcopilot.com",
        useResponseApi: false,
      });

      const responsesModel = result.models.find((m) => m.modelId === "gpt-6.3-codex-custom")!;
      expect(responsesModel.providerOverwrite).toEqual({
        type: "openai",
        baseUrl: "https://api.business.githubcopilot.com",
        useResponseApi: true,
      });

      const chatModel = result.models.find((m) => m.modelId === "gemini-3.8-flash")!;
      expect(chatModel.providerOverwrite).toBeUndefined();

      // 验证 findModel 展开 providerOverwrite 时完整保留父级 authMode / oauthFlow / oauth
      copilot.models = result.models;
      store.setState({
        ...store.state,
        settings: { ...store.state.settings, providers: [copilot] },
      } as any);

      const pickedClaude = findModel(claudeModel.id);
      expect(pickedClaude.provider.type).toBe("claude");
      expect(pickedClaude.provider.authMode).toBe("oauth");
      expect(pickedClaude.provider.oauthFlow).toBe("github-copilot");
      expect(pickedClaude.provider.oauth?.flow).toBe("github-copilot");

      // 验证工作区 ModelGrant → PiModelMapping 携带 preferredApi,使目录外新模型按正确协议克隆模板
      const grantResponses = modelGrantFor(pickedClaude.provider, claudeModel)!;
      const mappedClaude = mapGrantToPi(grantResponses);
      expect(mappedClaude.ok).toBe(true);
      if (mappedClaude.ok && mappedClaude.mapping.kind === "builtin") {
        expect(mappedClaude.mapping.preferredApi).toBe("anthropic-messages");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("xai (Grok): 并行请求 cli-chat-proxy models-v2 与 api.x.ai/v1/models,双源合并去重并过滤图像/视频生成专属 ID", async () => {
    const originalFetch = globalThis.fetch;
    const hitUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      hitUrls.push(url);
      const headers = init?.headers as Record<string, string>;
      if (url === GROK_CLI_MODELS_URL) {
        expect(headers["X-XAI-Token-Auth"]).toBe("xai-grok-cli");
        return new Response(
          JSON.stringify({
            models: [
              { id: "grok-4.7-pro", display_name: "Grok 4.7 Pro", max_prompt_length: 500_000 },
              { id: "grok-4.6", display_name: "Grok 4.6" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === XAI_OFFICIAL_MODELS_URL) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "grok-4.6" },
              { id: "grok-4.5-fast" },
              { id: "grok-2-image-1212" },
              { id: "grok-imagine-video" },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    try {
      const grok = makeOAuthProvider({
        id: "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1",
        name: "Grok",
        baseUrl: "https://api.x.ai/v1",
        useResponseApi: true,
        flow: "xai",
        signedIn: true,
      });
      const result = await fetchProviderModels(grok);
      expect(hitUrls.sort()).toEqual([GROK_CLI_MODELS_URL, XAI_OFFICIAL_MODELS_URL].sort());
      expect(result.models.map((m) => m.modelId)).toEqual(["grok-4.7-pro", "grok-4.6", "grok-4.5-fast"]);
      expect(getRuntimeModelMetadata(grok.id, "grok-4.7-pro")?.contextLength).toBe(500_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("kimi-coding: 请求 api.kimi.com/coding/v1/models 携带 KimiCLI/1.0 UA 并提取动态思考挡位", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(KIMI_CODING_MODELS_URL);
      const headers = init?.headers as Record<string, string>;
      expect(headers["User-Agent"]).toBe("KimiCLI/1.0");
      expect(headers["X-Msh-Platform"]).toBe("rikkahub_pc");
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "k3-next",
              display_name: "Kimi K3 Next",
              context_length: 1_048_576,
              reasoning: { effort: { valid: ["low", "high", "max"] } },
            },
            {
              id: "kimi-for-coding",
              display_name: "Kimi for Coding",
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    try {
      const kimi = makeOAuthProvider({
        id: "f9622c8b-5037-4540-b875-3d301521367b",
        name: "Kimi Code",
        type: "claude",
        baseUrl: "https://api.kimi.com/coding",
        flow: "kimi-coding",
        signedIn: true,
      });
      const result = await fetchProviderModels(kimi);
      expect(result.endpoint).toBe(KIMI_CODING_MODELS_URL);
      expect(result.models.map((m) => m.modelId)).toEqual(["k3-next", "kimi-for-coding"]);
      expect(getRuntimeModelMetadata(kimi.id, "k3-next")?.effortLevels).toEqual(["low", "high", "max"]);
      expect(getRuntimeModelMetadata(kimi.id, "k3-next")?.contextLength).toBe(1_048_576);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("anthropic: 支持 /v1/models 分页合并;受限 OAuth scope 返回 403 时静默回退随包目录", async () => {
    const originalFetch = globalThis.fetch;
    const claude = makeOAuthProvider({
      id: "d4f86913-80d5-45e4-84ea-3e652ac63cda",
      name: "Claude",
      type: "claude",
      baseUrl: "https://api.anthropic.com/v1",
      flow: "anthropic",
      signedIn: true,
    });

    try {
      const seenUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        seenUrls.push(url);
        const headers = init?.headers as Record<string, string>;
        expect(headers["anthropic-beta"]).toBe("oauth-2025-04-20");
        if (!url.includes("after_id=")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "claude-opus-5", display_name: "Claude Opus 5" }],
              has_more: true,
              last_id: "claude-opus-5",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }],
            has_more: false,
            last_id: "claude-sonnet-5",
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const paged = await fetchProviderModels(claude);
      expect(seenUrls).toEqual([
        `${ANTHROPIC_MODELS_URL}?limit=1000`,
        `${ANTHROPIC_MODELS_URL}?limit=1000&after_id=claude-opus-5`,
      ]);
      expect(paged.models.map((m) => m.modelId)).toEqual(["claude-opus-5", "claude-sonnet-5"]);

      // 403 scope 受限时零报错静默回退随包目录
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: "forbidden" } }), { status: 403 })) as unknown as typeof fetch;
      const fallback = await fetchProviderModels(claude);
      expect(fallback.endpoint).toBe("bundled-catalog://anthropic");
      expect(fallback.models.length).toBe(bundledModelsFor("anthropic").length);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("401 单次强制刷新自愈: 令牌未进 5 分钟窗口但被上游提前吊销时强制刷新一次并重试成功", async () => {
    const originalFetch = globalThis.fetch;
    let refreshCalls = 0;
    overrideOAuthFlow("openai-chatgpt", {
      name: "ChatGPT",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCalls += 1;
        return {
          type: "oauth" as const,
          access: "tok-chatgpt-refreshed",
          refresh: "ref-chatgpt-2",
          expires: Date.now() + 3600_000,
        };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });

    const chatgpt = makeOAuthProvider({
      id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
      name: "ChatGPT",
      baseUrl: "https://api.openai.com/v1",
      useResponseApi: true,
      flow: "openai-chatgpt",
      signedIn: true,
      access: "tok-chatgpt-revoked-early",
    });
    store.setState({
      ...store.state,
      settings: { ...store.state.settings, providers: [chatgpt] },
    } as any);

    const authHeadersSeen: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      authHeadersSeen.push(auth);
      if (auth === "Bearer tok-chatgpt-revoked-early") {
        return new Response(JSON.stringify({ error: { message: "invalid_token" } }), { status: 401 });
      }
      return new Response(
        JSON.stringify({ object: "list", data: [{ id: "gpt-6.3-pro", object: "model" }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    try {
      const result = await fetchProviderModels(chatgpt);
      expect(refreshCalls).toBe(1);
      expect(authHeadersSeen).toEqual([
        "Bearer tok-chatgpt-revoked-early",
        "Bearer tok-chatgpt-refreshed",
      ]);
      expect(result.endpoint).toBe(OPENAI_CHATGPT_MODELS_URL);
      expect(result.models.map((m) => m.modelId)).toEqual(["gpt-6.3-pro"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parseCodexLiveModels 与 isOpenAiChatCapableModelId 兼容多形态字典/数组与淘汰型号过滤", () => {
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
    expect(isOpenAiChatCapableModelId("gpt-3.5-turbo")).toBe(false);
    expect(isOpenAiChatCapableModelId("chatgpt-4o-latest")).toBe(false);
    expect(isOpenAiChatCapableModelId("computer-use-preview")).toBe(false);
  });
});
