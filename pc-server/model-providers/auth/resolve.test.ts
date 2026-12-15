// model-providers/auth/resolve.test.ts — 锁 resolveProviderAuthForProvider 的双轨语义。
// apiKey 轨:逐字节对齐 providerHeaders()(不引入任何新口径);oauth 轨:走 pi-ai
// resolveProviderAuth(读-改-写锁内刷新)+ toAuth 归一成 headers/baseUrl。

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  forceRefreshProviderAuthForProvider,
  forceRefreshSubscriptionCredential,
  freshSubscriptionCredential,
  resolveProviderAuthForProvider,
} from "./resolve";
import { clearOAuthFlowOverride, overrideOAuthFlow } from "./flows";
import { setState, state } from "../../persistence/json-store";
import { defaultSettings } from "../../app-config/defaults";
import type { Provider } from "../../foundation/types";

function makeProvider(overrides: Partial<Provider>): Provider {
  return {
    id: "p1",
    type: "openai",
    enabled: true,
    name: "Test",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...overrides,
  } as Provider;
}

describe("resolveProviderAuthForProvider", () => {
  beforeEach(() => setState({ settings: structuredClone(defaultSettings()) } as any));
  afterEach(() => setState({ ...state, settings: { ...state.settings, providers: [] } } as any));

  test("apiKey provider: headers identical to providerHeaders()", async () => {
    const provider = makeProvider({ authMode: "apiKey", apiKey: "sk-live" });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(resolved.headers).toEqual({ Authorization: "Bearer sk-live" });
    expect(resolved.baseUrl).toBeUndefined();
  });

  test("claude apiKey provider: x-api-key + anthropic-version", async () => {
    const provider = makeProvider({ type: "claude", authMode: "apiKey", apiKey: "sk-ant" });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(resolved.headers).toEqual({ "x-api-key": "sk-ant", "anthropic-version": "2023-06-01" });
  });

  test("chatCapable:false 的订阅(Claude Pro/Max)在宿主全路径闸门拒绝,人话报错(仅工作区可用)", async () => {
    // 宿主引擎的凭证都经本函数:对话/辅助/图像/连通性测试在此统一拦下。pi 引擎(工作区)
    // 经 freshSubscriptionCredential 取令牌,不经过本函数——闸门不能误伤工作区。
    const provider = makeProvider({
      authMode: "oauth",
      oauth: {
        flow: "anthropic",
        signedInAt: 1,
        credential: { type: "oauth", access: "ant-acc", refresh: "ant-ref", expires: Date.now() + 3600_000 },
      },
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    try {
      await resolveProviderAuthForProvider(provider);
      throw new Error("expected gate rejection");
    } catch (error) {
      expect((error as Error).message).toContain("仅在工作区可用");
    }
  });

  test("oauth provider with credential: resolves via pi-ai (toAuth 不触网)", async () => {
    // 注入假 toAuth——真实 openai-codex 的 toAuth 会解码 JWT 提 accountId,不触网;
    // 但为防未来 pi 实现变化引入网络依赖,这里显式替身,测试锁定「解析归一」语义。
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => { throw new Error("not in test"); },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const provider = makeProvider({
      authMode: "oauth",
      oauth: {
        flow: "openai-codex",
        credential: { type: "oauth", access: "a", refresh: "r", expires: 9999999999000 },
        signedInAt: 1,
      },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(resolved.headers.Authorization).toBe("Bearer a");
  });

  test("oauth provider without credential row in state: throws", async () => {
    // authMode=oauth 但 state.providers 里找不到该 provider(或行内无 oauth)→
    // readCredential 返回 undefined,resolveProviderAuth 回落 ambient(空)→ undefined → 抛。
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60000 }, signedInAt: 1 },
      apiKey: "",
    });
    // 不把 provider 放进 state —— readCredential 找不到行。
    await expect(resolveProviderAuthForProvider(provider)).rejects.toThrow();
  });

  test("登出的订阅供应商(authMode=oauth 且无 oauth 行):快速失败,不落空 apiKey 轨", async () => {
    // 登出剥 oauth 行后,用户在对话页直接发消息:此前落回 providerHeaders() 拿空 key
    // 裸拼 Bearer,把「重新登录」伪装成上游 401 鉴权失败。必须以 OAuth credential
    // unavailable 形态抛出(classifyOAuthCredentialError 归类为「请重新登录」)。
    // 用预置固定 UUID——未登录的订阅行只有靠它才反查出 flow(oauthFlowFor)。
    const provider = makeProvider({
      id: "f9622c8b-5037-4540-b875-3d301521367b", // Kimi Code 预置 id
      authMode: "oauth",
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    await expect(resolveProviderAuthForProvider(provider)).rejects.toThrow("OAuth credential unavailable");
  });

  test("oauth provider with unknown flow: throws", async () => {
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow: "unknown-flow" as any, credential: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60000 }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    await expect(resolveProviderAuthForProvider(provider)).rejects.toThrow("not registered");
  });

  test("凭证进入刷新窗口(<5min):锁内刷新恰好一次,轮换后的 refresh 回写宿主行,后续解析不再刷", async () => {
    // 长对话跨刷新窗口压测(P1 遗留)的单元锁:临期触发一次自动刷新 → 新 access 立即生效
    // → 轮换 refresh 落盘(CAS)→ 凭证新鲜后同一请求链不再刷新(无感继续生成)。
    let refreshCalls = 0;
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCalls += 1;
        return { type: "oauth", access: `a-${refreshCalls}`, refresh: `r-${refreshCalls}`, expires: Date.now() + 30 * 60_000 };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a-old", refresh: "r-old", expires: Date.now() + 60_000 }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(refreshCalls).toBe(1);
    expect(resolved.headers.Authorization).toBe("Bearer a-1");
    expect(state.settings.providers[0]?.oauth?.credential?.refresh).toBe("r-1");
    const again = await resolveProviderAuthForProvider(state.settings.providers[0]);
    expect(refreshCalls).toBe(1);
    expect(again.headers.Authorization).toBe("Bearer a-1");
  });

  test("minOAuthValidityMs 要求更长余量:默认窗口内但余量不足 → 同样触发刷新(读即新鲜语义)", async () => {
    let refreshCalls = 0;
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCalls += 1;
        return { type: "oauth", access: "a-fresh", refresh: "r-fresh", expires: Date.now() + 30 * 60_000 };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const provider = makeProvider({
      authMode: "oauth",
      // 距过期 6 分钟:>默认 5min 窗口,<调用方要求的 10min —— 必须刷新。
      oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a-old", refresh: "r-old", expires: Date.now() + 6 * 60_000 }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider, { minOAuthValidityMs: 10 * 60_000 });
    expect(refreshCalls).toBe(1);
    expect(resolved.headers.Authorization).toBe("Bearer a-fresh");
  });
});

describe("freshSubscriptionCredential(引擎取令牌的应用侧实现)", () => {
  beforeEach(() => setState({ settings: structuredClone(defaultSettings()) } as any));
  afterEach(() => setState({ ...state, settings: { ...state.settings, providers: [] } } as any));

  function seed(expiresInMs: number, flow: "openai-codex" | "anthropic" = "openai-codex"): Provider {
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow, credential: { type: "oauth", access: "a-old", refresh: "r-old", expires: Date.now() + expiresInMs }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    return provider;
  }

  function countingRefresh(flow: "openai-codex" | "anthropic") {
    const calls = { n: 0 };
    overrideOAuthFlow(flow, {
      name: "Test",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        calls.n += 1;
        return { type: "oauth", access: `a-${calls.n}`, refresh: `r-${calls.n}`, expires: Date.now() + 30 * 60_000 };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    return calls;
  }

  test("余量充足:原样返回,不刷新", async () => {
    const calls = countingRefresh("openai-codex");
    const provider = seed(30 * 60_000);
    const credential = await freshSubscriptionCredential(provider);
    expect(credential.access).toBe("a-old");
    expect(calls.n).toBe(0);
  });

  test("进入 5 分钟窗口:应用侧锁内刷新一次并回写行;并发取共享同一次刷新", async () => {
    const calls = countingRefresh("openai-codex");
    const provider = seed(60_000);
    const [first, second] = await Promise.all([freshSubscriptionCredential(provider), freshSubscriptionCredential(provider)]);
    expect(calls.n).toBe(1);
    expect(first.access).toBe("a-1");
    expect(second.access).toBe("a-1");
    expect(state.settings.providers[0]?.oauth?.credential?.refresh).toBe("r-1");
  });

  test("minValidityMs 要求更长余量时同样刷新", async () => {
    const calls = countingRefresh("openai-codex");
    const provider = seed(6 * 60_000);
    const credential = await freshSubscriptionCredential(provider, { minValidityMs: 10 * 60_000 });
    expect(calls.n).toBe(1);
    expect(credential.access).toBe("a-1");
  });

  test("仅工作区的订阅(Claude Pro/Max)不被聊天轨闸门拦截", async () => {
    countingRefresh("anthropic");
    const provider = seed(30 * 60_000, "anthropic");
    expect((await freshSubscriptionCredential(provider)).access).toBe("a-old");
  });

  test("已登出(无 oauth 行):以 credential unavailable 形态抛出(归类为「请重新登录」)", async () => {
    const provider = makeProvider({ id: "f9622c8b-5037-4540-b875-3d301521367b", authMode: "oauth", apiKey: "" });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    await expect(freshSubscriptionCredential(provider)).rejects.toThrow("OAuth credential unavailable");
  });
});

describe("多账号 OAuth 订阅凭据与刷新隔离", () => {
  afterEach(() => {
    clearOAuthFlowOverride("openai-chatgpt");
    setState({ ...state, settings: { ...state.settings, providers: [] } } as any);
  });

  test("同 flow 两个订阅实例（预置 id + 多开副本）各自读写与刷新互不串号", async () => {
    const presetId = "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8"; // ChatGPT 预置
    const cloneId = "clone-chatgpt-account-2";
    const refreshedRefreshTokens: string[] = [];
    overrideOAuthFlow("openai-chatgpt", {
      name: "Test ChatGPT",
      login: async () => { throw new Error("not in test"); },
      refresh: async (cred) => {
        refreshedRefreshTokens.push(cred.refresh);
        return {
          type: "oauth" as const,
          access: `fresh-for-${cred.refresh}`,
          refresh: `rotated-${cred.refresh}`,
          expires: Date.now() + 3600_000,
        };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });

    const accountA = makeProvider({
      id: presetId,
      name: "ChatGPT",
      authMode: "oauth",
      oauthFlow: "openai-chatgpt",
      apiKey: "",
      oauth: {
        flow: "openai-chatgpt",
        signedInAt: 100,
        credential: { type: "oauth", access: "a-expired", refresh: "r-account-A", expires: Date.now() + 30_000 },
      },
    });
    const accountB = makeProvider({
      id: cloneId,
      presetId,
      name: "ChatGPT-2",
      authMode: "oauth",
      oauthFlow: "openai-chatgpt",
      apiKey: "",
      oauth: {
        flow: "openai-chatgpt",
        signedInAt: 200,
        credential: { type: "oauth", access: "b-valid", refresh: "r-account-B", expires: Date.now() + 30 * 60_000 },
      },
    });
    setState({ ...state, settings: { ...state.settings, providers: [accountA, accountB] } } as any);

    // 账号 A 触发刷新，账号 B 余量充足不刷新；各自拿到独立 access token 且回写只动各自的行。
    const [credA, credB] = await Promise.all([
      freshSubscriptionCredential(accountA),
      freshSubscriptionCredential(accountB),
    ]);
    expect(refreshedRefreshTokens).toEqual(["r-account-A"]);
    expect(credA.access).toBe("fresh-for-r-account-A");
    expect(credB.access).toBe("b-valid");

    const storedA = state.settings.providers.find((p) => p.id === presetId);
    const storedB = state.settings.providers.find((p) => p.id === cloneId);
    expect(storedA?.oauth?.credential?.refresh).toBe("rotated-r-account-A");
    expect(storedB?.oauth?.credential?.refresh).toBe("r-account-B");

    // 对话轨解析同样按宿主 id 隔离。
    const authA = await resolveProviderAuthForProvider(storedA!);
    const authB = await resolveProviderAuthForProvider(storedB!);
    expect(authA.headers.Authorization).toBe("Bearer fresh-for-r-account-A");
    expect(authB.headers.Authorization).toBe("Bearer b-valid");
  });

  test("forceRefreshSubscriptionCredential / forceRefreshProviderAuthForProvider: 401 强制刷新且按 failedAccessToken 并发去重", async () => {
    let refreshCount = 0;
    overrideOAuthFlow("openai-chatgpt", {
      name: "Test ChatGPT",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCount += 1;
        return {
          type: "oauth" as const,
          access: `forced-access-${refreshCount}`,
          refresh: `forced-refresh-${refreshCount}`,
          expires: Date.now() + 3600_000,
        };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const row = makeProvider({
      id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
      authMode: "oauth",
      oauthFlow: "openai-chatgpt",
      apiKey: "",
      oauth: {
        flow: "openai-chatgpt",
        signedInAt: 1,
        credential: {
          type: "oauth",
          access: "early-revoked-token",
          refresh: "r-initial",
          expires: Date.now() + 45 * 60_000, // 远未到 5 分钟窗口
        },
      },
    });
    setState({ ...state, settings: { ...state.settings, providers: [row] } } as any);

    const [c1, c2] = await Promise.all([
      forceRefreshSubscriptionCredential(row, { failedAccessToken: "early-revoked-token" }),
      forceRefreshProviderAuthForProvider(row, { failedAccessToken: "early-revoked-token" }),
    ]);
    expect(refreshCount).toBe(1);
    expect(c1.access).toBe("forced-access-1");
    expect(c2.headers.Authorization).toBe("Bearer forced-access-1");
  });
});
