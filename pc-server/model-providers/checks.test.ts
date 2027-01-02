// checks 单测:endpointFor/modelsEndpointFor URL 拼接矩阵(A:claude 归一化,与 pi
// piBaseUrlFor 同款规则)与 upstreamHttpError 报文(B:404 形态诊断)。
import { describe, expect, it } from "bun:test";

import { upstreamHttpError } from "../inference-engine/providers";
import { endpointFor, fetchProviderModels, runProviderCheck } from "./checks";
import { clearClaudeBearerCacheForTest } from "./claude-auth";
import { modelsEndpointFor, provider, providerHeaders, resolveModelsEndpoint, resolveModelsEndpointCandidates } from "./index";

function make(input: Parameters<typeof provider>[0]) {
  return provider({ apiKey: "sk-test", ...input });
}

describe("fetchProviderModels:订阅供应商走随包目录,不打上游 /models", () => {
  it("Kimi Code(未登录也一样)直接返回捆绑目录,零网络;既有 id 按 modelId 保留", async () => {
    const originalFetch = globalThis.fetch;
    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      throw new Error("network must not be touched");
    }) as unknown as typeof fetch;
    try {
      const kimi = make({
        id: "f9622c8b-5037-4540-b875-3d301521367b",
        name: "Kimi Code",
        baseUrl: "https://api.kimi.com/coding",
        type: "claude",
        apiKey: "",
        authMode: "oauth",
      });
      kimi.models = [{ ...kimi.models[0], id: "keep-k3", modelId: "k3", displayName: "K3", abilities: [], inputModalities: ["TEXT"], outputModalities: ["TEXT"], tools: [], type: "CHAT" }];
      const result = await fetchProviderModels(kimi);
      expect(networkCalls).toBe(0);
      expect(result.endpoint).toBe("bundled-catalog://kimi-coding");
      expect(result.models.length).toBeGreaterThan(0);
      expect(result.models.find((m) => m.modelId === "k3")?.id).toBe("keep-k3");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("endpointFor URL 拼接", () => {
  it("claude 归一化(A):剥尾部 /v1 拼 /v1/messages,带不带 /v1、尾斜杠、中转深路径都收敛到同一形态", () => {
    for (const baseUrl of [
      "https://api.anthropic.com/v1",
      "https://api.anthropic.com",
      "https://api.anthropic.com/v1/",
      "https://api.anthropic.com/",
    ]) {
      expect(endpointFor(make({ id: "c", name: "C", baseUrl, type: "claude" }))).toBe(
        "https://api.anthropic.com/v1/messages",
      );
    }
    // 中转深路径:claude 兼容端点同样是 /v1/messages 后缀,两种填法等价。
    for (const baseUrl of ["https://relay.example.com/claude/v1", "https://relay.example.com/claude"]) {
      expect(endpointFor(make({ id: "c", name: "C", baseUrl, type: "claude" }))).toBe(
        "https://relay.example.com/claude/v1/messages",
      );
    }
  });

  it("openai/google 拼接不受 A 影响(行为回归锁)", () => {
    expect(endpointFor(make({ id: "o", name: "O", baseUrl: "https://api.openai.com/v1" }))).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(
      endpointFor(make({ id: "o2", name: "O", baseUrl: "https://api.openai.com/v1", useResponseApi: true })),
    ).toBe("https://api.openai.com/v1/responses");
    // §2.3 responsesPath:自定义路径生效(Azure/网关非标准 Responses 端点);空白回落 /responses。
    expect(
      endpointFor(
        make({
          id: "o2c",
          name: "O",
          baseUrl: "https://my.azure.com/openai/deployments/gpt5",
          useResponseApi: true,
          responsesPath: "/responses?api-version=2025-04-01-preview",
        }),
      ),
    ).toBe("https://my.azure.com/openai/deployments/gpt5/responses?api-version=2025-04-01-preview");
    expect(
      endpointFor(make({ id: "o2d", name: "O", baseUrl: "https://api.openai.com/v1", useResponseApi: true, responsesPath: "   " })),
    ).toBe("https://api.openai.com/v1/responses");
    expect(
      endpointFor(
        make({ id: "o3", name: "O", baseUrl: "https://x.example.com", chatCompletionsPath: "/api/chat" }),
      ),
    ).toBe("https://x.example.com/api/chat");
    // baseUrlOverride:订阅供应商凭据派生的 baseUrl 接力(Copilot 企业域名/proxy-ep)。
    // 空白 override 回落预设 baseUrl。
    expect(endpointFor(make({ id: "cp", name: "C", baseUrl: "https://api.individual.githubcopilot.com" }), "https://company.ghe.com")).toBe(
      "https://company.ghe.com/chat/completions",
    );
    expect(endpointFor(make({ id: "cp2", name: "C", baseUrl: "https://api.individual.githubcopilot.com" }), "   ")).toBe(
      "https://api.individual.githubcopilot.com/chat/completions",
    );
    expect(endpointFor(make({ id: "cp3", name: "C", baseUrl: "https://api.individual.githubcopilot.com", useResponseApi: true }), "https://api.business.githubcopilot.com")).toBe(
      "https://api.business.githubcopilot.com/responses",
    );
    expect(
      endpointFor(make({ id: "g", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", type: "google" })),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent");
  });
});

describe("modelsEndpointFor URL 拼接", () => {
  it("claude 归一化(A):剥尾部 /v1 拼 /v1/models;openai/google 不受影响", () => {
    for (const baseUrl of ["https://api.anthropic.com/v1", "https://api.anthropic.com"]) {
      expect(modelsEndpointFor(make({ id: "c", name: "C", baseUrl, type: "claude" }))).toBe(
        "https://api.anthropic.com/v1/models",
      );
    }
    expect(modelsEndpointFor(make({ id: "o", name: "O", baseUrl: "https://api.openai.com/v1" }))).toBe(
      "https://api.openai.com/v1/models",
    );
    expect(
      modelsEndpointFor(make({ id: "g", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", type: "google" })),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100");
  });

  it("不提供 /anthropic/v1/models 的官方兼容镜像自动映射至规范 /models 端点并补发 Bearer 鉴权", async () => {
    expect(resolveModelsEndpoint("claude", "https://api.moonshot.cn/anthropic")).toEqual({
      endpoint: "https://api.moonshot.cn/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://api.moonshot.ai/anthropic/v1")).toEqual({
      endpoint: "https://api.moonshot.ai/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://dashscope.aliyuncs.com/apps/anthropic")).toEqual({
      endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://dashscope-intl.aliyuncs.com/apps/anthropic/v1")).toEqual({
      endpoint: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://api.xiaomimimo.com/anthropic")).toEqual({
      endpoint: "https://api.xiaomimimo.com/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://ark.cn-beijing.volces.com/api/compatible")).toEqual({
      endpoint: "https://ark.cn-beijing.volces.com/api/compatible/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://ark.cn-beijing.volces.com/api/coding")).toEqual({
      endpoint: "https://ark.cn-beijing.volces.com/api/coding/v1/models",
      requiresBearerAuth: true,
    });
    expect(resolveModelsEndpoint("claude", "https://api.anthropic.com/v1")).toEqual({
      endpoint: "https://api.anthropic.com/v1/models",
      requiresBearerAuth: false,
    });
    expect(resolveModelsEndpoint("claude", "https://api.deepseek.com/anthropic")).toEqual({
      endpoint: "https://api.deepseek.com/anthropic/v1/models",
      requiresBearerAuth: false,
    });

    const store = await import("../persistence/json-store");
    const prevState = store.state;
    store.setState({
      ...prevState,
      stats: prevState?.stats ?? { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} },
      logs: prevState?.logs ?? [],
    });
    const originalFetch = globalThis.fetch;
    let sawUrl = "";
    let sawAuth = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      sawAuth = headers.get("Authorization") ?? "";
      return new Response(JSON.stringify({ data: [{ id: "kimi-k2.5" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const moonshot = make({
        id: "moonshot",
        name: "月之暗面",
        baseUrl: "https://api.moonshot.cn/anthropic",
        type: "claude",
        apiKey: "Bearer sk-moonshot-1",
      });
      const result = await fetchProviderModels(moonshot);
      expect(sawUrl).toBe("https://api.moonshot.cn/v1/models");
      expect(sawAuth).toBe("Bearer sk-moonshot-1");
      expect(result.endpoint).toBe("https://api.moonshot.cn/v1/models");
      expect(result.models.map((m) => m.modelId)).toEqual(["kimi-k2.5"]);
    } finally {
      globalThis.fetch = originalFetch;
      store.setState(prevState);
    }
  });

  it("第三方 Claude 兼容中转站 /v1/models 遇 401 自动改发纯 Bearer；未知 /anthropic 子路径 404 自动回退根 /v1/models；官方域与 sk-ant- 密钥永不误切 Bearer", async () => {
    const store = await import("../persistence/json-store");
    const { defaultSettings } = await import("../app-config/defaults");
    const prevState = store.state;
    store.setState({
      ...prevState,
      settings: {
        ...structuredClone(defaultSettings()),
        ...(prevState?.settings ?? {}),
        assistants: prevState?.settings?.assistants ?? structuredClone(defaultSettings().assistants),
        providers: prevState?.settings?.providers ?? structuredClone(defaultSettings().providers),
      },
      stats: prevState?.stats ?? { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} },
      logs: [],
    });
    const originalFetch = globalThis.fetch;
    try {
      // 1) 第三方兼容网关：/v1/models 仅认 Authorization: Bearer，发 x-api-key 回 401「未提供令牌」
      const relayBearerCalls: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        relayBearerCalls.push({ url, auth: headers.get("Authorization"), xApiKey: headers.get("x-api-key") });
        if (!headers.get("Authorization")) {
          return new Response(JSON.stringify({ error: { message: "未提供令牌", type: "relay_api_error" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-6" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const relayBearerProvider = make({
        id: "relay-bearer",
        name: "RelayGate",
        baseUrl: "https://relay.example.net",
        type: "claude",
        apiKey: "sk-relay-1",
      });
      const relayBearerRes = await fetchProviderModels(relayBearerProvider);
      expect(relayBearerRes.endpoint).toBe("https://relay.example.net/v1/models");
      expect(relayBearerRes.models.map((m) => m.modelId)).toEqual(["claude-sonnet-4-6"]);
      expect(relayBearerCalls).toEqual([
        { url: "https://relay.example.net/v1/models", auth: null, xApiKey: "sk-relay-1" },
        { url: "https://relay.example.net/v1/models", auth: "Bearer sk-relay-1", xApiKey: null },
      ]);

      // 2) 未知第三方中转站以 /anthropic 结尾：/anthropic/v1/models 404 → 自动回退 {root}/v1/models + Bearer
      expect(resolveModelsEndpointCandidates("claude", "https://my-relay.example.com/anthropic").map((c) => c.endpoint)).toEqual([
        "https://my-relay.example.com/anthropic/v1/models",
        "https://my-relay.example.com/v1/models",
        "https://my-relay.example.com/models",
      ]);
      const relayCalls: Array<{ url: string; auth: string | null }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        relayCalls.push({ url, auth: headers.get("Authorization") });
        if (url.includes("/anthropic/")) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ data: [{ id: "claude-opus-4-6" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      const relayRes = await fetchProviderModels(
        make({ id: "relay", name: "Relay", baseUrl: "https://my-relay.example.com/anthropic", type: "claude", apiKey: "sk-relay" }),
      );
      expect(relayRes.endpoint).toBe("https://my-relay.example.com/v1/models");
      expect(relayRes.models.map((m) => m.modelId)).toEqual(["claude-opus-4-6"]);
      expect(relayCalls).toEqual([
        { url: "https://my-relay.example.com/anthropic/v1/models", auth: null },
        { url: "https://my-relay.example.com/v1/models", auth: "Bearer sk-relay" },
      ]);

      // 3) 官方 api.anthropic.com 与 sk-ant- 密钥（含 CF 反代）遇 401 绝不误切 Bearer（仅 1 次请求）
      let officialCalls = 0;
      globalThis.fetch = (async () => {
        officialCalls += 1;
        return new Response('{"error":{"type":"authentication_error"}}', { status: 401 });
      }) as unknown as typeof fetch;
      await expect(
        fetchProviderModels(make({ id: "ant", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", type: "claude", apiKey: "sk-any" })),
      ).rejects.toThrow();
      expect(officialCalls).toBe(1);

      officialCalls = 0;
      await expect(
        fetchProviderModels(make({ id: "cfp", name: "CFProxy", baseUrl: "https://my-proxy.workers.dev", type: "claude", apiKey: "sk-ant-api03-secret" })),
      ).rejects.toThrow();
      expect(officialCalls).toBe(1);

      // 4) runProviderCheck（POST /v1/messages）：Bearer-only 中转站遇 401 自动协商并记住，第二次首包直发 Bearer
      clearClaudeBearerCacheForTest();
      const checkCalls: Array<{ auth: string | null; xApiKey: string | null }> = [];
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        checkCalls.push({ auth: headers.get("Authorization"), xApiKey: headers.get("x-api-key") });
        if (headers.get("Authorization") !== "Bearer sk-bearer-only") {
          return new Response('{"error":{"message":"未提供令牌"}}', { status: 401 });
        }
        return new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      const bearerRelay = make({
        id: "bearer-relay",
        name: "BearerRelay",
        baseUrl: "https://bearer-only.example.com",
        type: "claude",
        apiKey: "sk-bearer-only",
      });
      const firstCheck = await runProviderCheck(bearerRelay, "non_stream", "claude-sonnet-4-6");
      expect(firstCheck.ok).toBe(true);
      expect(checkCalls).toEqual([
        { auth: null, xApiKey: "sk-bearer-only" },
        { auth: "Bearer sk-bearer-only", xApiKey: null },
      ]);
      const secondCheck = await runProviderCheck(bearerRelay, "non_stream", "claude-sonnet-4-6");
      expect(secondCheck.ok).toBe(true);
      expect(checkCalls).toHaveLength(3);
      expect(checkCalls[2]).toEqual({ auth: "Bearer sk-bearer-only", xApiKey: null });
    } finally {
      clearClaudeBearerCacheForTest();
      globalThis.fetch = originalFetch;
      store.setState(prevState);
    }
  });
});

describe("upstreamHttpError 报文(B:404 形态诊断)", () => {
  const p = make({ id: "e", name: "Anthropic", baseUrl: "https://api.anthropic.com", type: "claude" });

  it("404:报文带最终请求 URL 与 Base URL 形态提示(正文常为 HTML/空串,URL 才是线索)", () => {
    const err = upstreamHttpError(p, "https://api.anthropic.com/messages", 404, "<html>Not Found</html>");
    expect(err.message).toContain("Anthropic 404");
    expect(err.message).toContain("https://api.anthropic.com/messages");
    expect(err.message).toContain("Base URL");
    expect(err.message).toContain("<html>Not Found</html>");
    // 空正文不产生悬空换行。
    const bare = upstreamHttpError(p, "https://x/v1/messages", 404, "");
    expect(bare.message.endsWith("\n")).toBe(false);
  });

  it("非 404/413 常规错误:保持原样拼接(厂商正文自带解释,不加多余提示);正文截断 500 字符", () => {
    const err = upstreamHttpError(p, "https://api.anthropic.com/v1/messages", 429, "rate limited");
    expect(err.message).toBe("Anthropic 429: rate limited");
    expect(err.message).not.toContain("Base URL");
    const normal400 = upstreamHttpError(p, "https://api.anthropic.com/v1/messages", 400, "invalid temperature");
    expect(normal400.message).toBe("Anthropic 400: invalid temperature");
    const long = upstreamHttpError(p, "https://x", 500, "x".repeat(600));
    expect(long.message.length).toBeLessThanOrEqual("Anthropic 500: ".length + 500);
  });

  it("413 或明确的多图/请求体超限 400:保留原厂错误并附加上下文压缩 (/compact) 指引", () => {
    const err413 = upstreamHttpError(p, "https://api.anthropic.com/v1/messages", 413, "Request Entity Too Large");
    expect(err413.message).toContain("Anthropic 413: Request Entity Too Large");
    expect(err413.message).toContain("/compact");

    const errTooManyImages = upstreamHttpError(
      p,
      "https://api.anthropic.com/v1/messages",
      400,
      '{"error":{"type":"invalid_request_error","message":"Too many images: at most 20 images allowed"}}',
    );
    expect(errTooManyImages.message).toContain("Too many images");
    expect(errTooManyImages.message).toContain("/compact");
  });
});

describe("订阅供应商凭据解析(headersForProvider)", () => {
  it("apiKey 供应商走原 providerHeaders,行为不变", () => {
    const p = make({ id: "p", name: "P", baseUrl: "https://x/v1", type: "openai" });
    const h = providerHeaders(p);
    expect(h.Authorization).toBe("Bearer sk-test");
  });

  it("oauth 供应商未登录时 providerHeaders 发空 Bearer(这是既有行为,401 由上游返回)", () => {
    // 真正的 OAuth 注入在 resolveProviderAuthForProvider(见 resolve.test.ts)。
    // 这里只确认 checks 不再裸调 providerHeaders 发空凭据——headersForProvider 已收口,
    // oauth 轨会经 resolveProviderAuthForProvider 解析,apiKey 轨保持原样。
    const p = make({ id: "p", name: "P", baseUrl: "https://x/v1", type: "openai", apiKey: "" });
    const h = providerHeaders(p);
    expect(h.Authorization).toBe("Bearer ");
  });
});

describe("providerAuthChanged:OAuth 登录/注销/轮换", () => {
  it("登录(从无到有)不算凭据变更——赋能而非配置退化", () => {
    const prev = make({ id: "t", name: "T", baseUrl: "https://x/v1" });
    const next = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: Date.now(),
        credential: { type: "oauth" as const, access: "acc", refresh: "ref", expires: 9999999999000 },
      },
    });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(false);
  });

  it("注销(从有到无)算凭据变更", () => {
    const prev = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc", refresh: "ref", expires: 9999999999000 },
      },
    });
    const next = make({ id: "t", name: "T", baseUrl: "https://x/v1", authMode: "apiKey" as const });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(true);
  });

  it("刷新轮换(refresh token 变化)算凭据变更", () => {
    const prev = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "old-acc", refresh: "old-ref", expires: 1 },
      },
    });
    const next = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "new-acc", refresh: "new-ref", expires: 2 },
      },
    });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(true);
  });

  it("OAuth 凭证不变(refresh 相同)不算变更", () => {
    const prev = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc1", refresh: "same-ref", expires: 1 },
      },
    });
    const next = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc2", refresh: "same-ref", expires: 2 },
      },
    });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(false);
  });
});

describe("runProviderCheck:订阅供应商整形(§13.3 整形全路径覆盖)", () => {
  it("探测请求带凭证派生头与 body 整形(chatgpt-account-id / include / 无 max_output_tokens)", async () => {
    const store = await import("../persistence/json-store");
    const { defaultSettings } = await import("../app-config/defaults");
    const { overrideOAuthFlow } = await import("./auth/flows");
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        throw new Error("not in test");
      },
      toAuth: async (cred: { access: string }) => ({ apiKey: cred.access }),
    });
    const codex = make({
      id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
      name: "ChatGPT(Codex)",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      type: "openai",
      useResponseApi: true,
      apiKey: "",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc-x", refresh: "r-x", expires: 9999999999000, accountId: "acct_42" },
      },
    });
    // runProviderCheck 会 addLog(读 state.stats/logs):测试进程未跑 bootstrap,补最小字段。
    store.setState({
      ...store.state,
      stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} },
      logs: [],
      settings: { ...structuredClone(defaultSettings()), providers: [codex] },
    } as any);
    const originalFetch = globalThis.fetch;
    let captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null = null;
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      captured = { url: _url, headers: init.headers, body: JSON.parse(init.body) };
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const { runProviderCheck } = await import("./checks");
      const result = await runProviderCheck(codex, "non_stream", "gpt-5");
      expect(result.ok).toBe(true);
      const hit = captured as unknown as { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null;
      expect(hit).not.toBeNull();
      expect(hit!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(hit!.headers.Authorization).toBe("Bearer acc-x");
      expect(hit!.headers["chatgpt-account-id"]).toBe("acct_42");
      expect(hit!.headers["OpenAI-Beta"]).toBe("responses=experimental");
      expect(hit!.headers.originator).toBe("codex_cli_rs");
      expect(hit!.body.stream).toBe(true);
      expect((hit!.body.include as string[])).toContain("reasoning.encrypted_content");
      expect("max_output_tokens" in hit!.body).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      store.setState({ ...store.state, settings: { ...store.state.settings, providers: [] } } as any);
    }
  });

  it("runProviderCheck honors model.providerOverwrite for multi-protocol OAuth (Copilot Claude) and retries once on 401", async () => {
    const store = await import("../persistence/json-store");
    const { defaultSettings } = await import("../app-config/defaults");
    const { clearOAuthFlowOverride, overrideOAuthFlow } = await import("./auth/flows");
    const { model } = await import("./index");
    let refreshCalls = 0;
    overrideOAuthFlow("github-copilot", {
      name: "GitHub Copilot",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCalls += 1;
        return {
          type: "oauth" as const,
          access: "copilot-token-fresh",
          refresh: "ghu_refresh_2",
          expires: Date.now() + 3600_000,
        };
      },
      toAuth: async (cred: { access: string }) => ({
        apiKey: cred.access,
        baseUrl: "https://api.business.githubcopilot.com",
      }),
    });
    const copilotClaudeModel = {
      ...model("claude-sonnet-4.6", "Claude Sonnet 4.6"),
      providerOverwrite: {
        type: "claude" as const,
        baseUrl: "https://api.business.githubcopilot.com",
        useResponseApi: false,
      },
    };
    const copilot = make({
      id: "55bff930-76fb-47e4-a19c-6b48e201bf48",
      type: "openai",
      name: "Copilot",
      baseUrl: "https://api.individual.githubcopilot.com",
      apiKey: "",
      authMode: "oauth" as const,
      oauthFlow: "github-copilot" as const,
      models: [copilotClaudeModel],
      oauth: {
        flow: "github-copilot" as const,
        signedInAt: 1,
        credential: {
          type: "oauth" as const,
          access: "copilot-token-stale",
          refresh: "ghu_refresh_1",
          expires: Date.now() + 30 * 60_000,
        },
      },
    });
    store.setState({
      ...store.state,
      stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} },
      logs: [],
      settings: { ...structuredClone(defaultSettings()), providers: [copilot] },
    } as any);
    const originalFetch = globalThis.fetch;
    const hits: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      hits.push({ url: _url, headers: init.headers, body: JSON.parse(init.body) });
      if (hits.length === 1) {
        return new Response(JSON.stringify({ error: "token revoked" }), { status: 401 });
      }
      return new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const { runProviderCheck } = await import("./checks");
      const result = await runProviderCheck(copilot, "non_stream", "claude-sonnet-4.6");
      expect(result.ok).toBe(true);
      expect(refreshCalls).toBe(1);
      expect(hits).toHaveLength(2);
      expect(hits[0]!.url).toBe("https://api.business.githubcopilot.com/v1/messages");
      expect(hits[0]!.headers.Authorization).toBe("Bearer copilot-token-stale");
      expect(hits[1]!.url).toBe("https://api.business.githubcopilot.com/v1/messages");
      expect(hits[1]!.headers.Authorization).toBe("Bearer copilot-token-fresh");
      expect(hits[1]!.headers["Copilot-Integration-Id"]).toBe("vscode-chat");
    } finally {
      globalThis.fetch = originalFetch;
      clearOAuthFlowOverride("github-copilot");
      store.setState({ ...store.state, settings: { ...store.state.settings, providers: [] } } as any);
    }
  });
});
