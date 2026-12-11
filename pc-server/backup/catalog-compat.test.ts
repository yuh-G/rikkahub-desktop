// backup/catalog-compat.test.ts — 供应商/搜索引擎瘦身目录后的 PC ↔ APP 跨端备份兼容锁。
import { describe, expect, test } from "bun:test";

import { PC_AVATAR_TYPE_TO_ANDROID, rewriteAvatarsInSettings } from "./export";
import { mergeAppProvidersIntoPc, mergeAppSearchServicesIntoPc } from "./import";
import { CORE_PROVIDER_IDS, defaultProviders } from "../model-providers";

const OPENROUTER_ID = "d5734028-d39b-4d41-9841-fd648d65440e";
const SILICONFLOW_ID = "56a94d29-c88b-41c5-8e09-38a7612d6cf8";
const MARUCODE_ID = "afbc54ad-807e-4455-9594-7d7a546356ad";
const MINIMAX_ID = "b4deabea-20fb-4101-a74c-65679c7e4754";

describe("PC → APP 导出净化", () => {
  test("剥除 PC 专属字段（deletedProviderPositions / dismissed* / presetId / oauthFlow / usageOption / balanceApiKey），OAuth 剥离行置 enabled=false", () => {
    const out = rewriteAvatarsInSettings(
      {
        deletedProviderPositions: { [OPENROUTER_ID]: { afterId: MINIMAX_ID, index: 9 } },
        dismissedSearchServiceTypes: ["tavily"],
        providers: [
          {
            id: "sub-1",
            presetId: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
            oauthFlow: "openai-chatgpt",
            type: "openai",
            name: "ChatGPT",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "",
            enabled: true,
            authMode: "oauth",
            oauth: { flow: "openai-chatgpt", signedInAt: 1, credential: { type: "oauth", access: "a", refresh: "r", expires: 2 } },
            models: [],
          },
          {
            id: "api-1",
            presetId: OPENROUTER_ID,
            type: "openai",
            name: "OpenRouter",
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: "sk-or",
            enabled: true,
            balanceApiKey: "sk-or-mgmt",
            models: [],
          },
          {
            // 自定义行(无 oauth/presetId):PC-only 用量字段同样剥离——usageOption.credentials
            // 携带长效凭据(火山 AK/SK 等),不进移动端 zip(与 OAuth refresh token 同口径)。
            id: "custom-1",
            type: "openai",
            name: "自建中转",
            baseUrl: "https://relay.example/v1",
            apiKey: "sk-x",
            enabled: true,
            usageOption: { adapter: "zhipu-coding-plan-team", credentials: { zhipu_organization_id: "org", zhipu_project_id: "prj" } },
            models: [],
          },
        ],
      },
      PC_AVATAR_TYPE_TO_ANDROID,
      "to-android",
    );

    expect("deletedProviderPositions" in out).toBe(false);
    expect("dismissedSearchServiceTypes" in out).toBe(false);

    const sub = out.providers.find((p: any) => p.id === "sub-1");
    expect(sub.enabled).toBe(false);
    expect("oauth" in sub).toBe(false);
    expect("authMode" in sub).toBe(false);
    expect("oauthFlow" in sub).toBe(false);
    expect("presetId" in sub).toBe(false);
    expect("usageOption" in sub).toBe(false);

    const api = out.providers.find((p: any) => p.id === "api-1");
    expect(api.enabled).toBe(true);
    expect(api.apiKey).toBe("sk-or");
    expect("presetId" in api).toBe(false);
    expect("balanceApiKey" in api).toBe(false);

    const custom = out.providers.find((p: any) => p.id === "custom-1");
    expect(custom.apiKey).toBe("sk-x");
    expect("usageOption" in custom).toBe(false);
  });
});

describe("APP → PC 供应商合并防污染", () => {
  test("跳过 APP 未配置预置空壳与 Account 子类（chatgpt/grok），保留已配置项并插在 MiniMax 之后", () => {
    const pc = defaultProviders();
    const appProviders = [
      // APP SettingsNormalization 默认回填的 enabled=true 但无 key 无模型空壳：必须跳过。
      { id: OPENROUTER_ID, type: "openai", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "", enabled: true, models: [] },
      { id: SILICONFLOW_ID, type: "openai", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "", enabled: true, models: [] },
      { id: MARUCODE_ID, type: "openai", name: "MaruCode", baseUrl: "https://marucode.example/v1", apiKey: "", enabled: true, models: [] },
      // APP 独有 Account 密封子类：PC 协议层不认，必须过滤。
      { id: "app-acc-1", type: "chatgpt", name: "ChatGPT Account", enabled: true, models: [] },
      { id: "app-acc-2", type: "grok", name: "Grok Account", enabled: true, models: [] },
      // APP 真正配置过的非核心预置（填了 apiKey）：必须合入，并落在 MiniMax 之后。
      { id: "ef5d149b-8e34-404b-818c-6ec242e5c3c5", type: "openai", name: "腾讯混元", baseUrl: "https://tokenhub.tencentmaas.com/v1", apiKey: "sk-hy", enabled: true, models: [] },
      // APP 自定义中转站（即便无 key，也非已知预置壳）：必须合入。
      { id: "custom-relay", type: "openai", name: "我的中转", baseUrl: "https://relay.example/v1", apiKey: "", enabled: true, models: [] },
      // PC 已存在的核心项（OpenAI），APP 配了 key 而 PC 没配：采纳 APP。
      { id: CORE_PROVIDER_IDS[0]!, type: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "sk-from-app", enabled: true, models: [] },
    ];

    const merged = mergeAppProvidersIntoPc(pc as any[], appProviders as any[]);
    const ids = merged.map((p) => p.id);

    expect(ids).not.toContain(OPENROUTER_ID);
    expect(ids).not.toContain(SILICONFLOW_ID);
    expect(ids).not.toContain(MARUCODE_ID);
    expect(ids).not.toContain("app-acc-1");
    expect(ids).not.toContain("app-acc-2");

    expect(merged.find((p) => p.id === CORE_PROVIDER_IDS[0])?.apiKey).toBe("sk-from-app");

    const minimaxIdx = ids.indexOf(MINIMAX_ID);
    // LIFO：先合入腾讯混元，后合入我的中转 → MiniMax, custom-relay, 腾讯混元
    expect(ids.slice(minimaxIdx, minimaxIdx + 3)).toEqual([MINIMAX_ID, "custom-relay", "ef5d149b-8e34-404b-818c-6ec242e5c3c5"]);
  });

  test("采纳 APP 的 apiKey 时保留桌面端已配的 usageOption 与 balanceApiKey", () => {
    const pc = defaultProviders().map((p) =>
      p.id === CORE_PROVIDER_IDS[0]
        ? { ...p, balanceApiKey: "sk-mgmt-pc", usageOption: { adapter: "volcengine-coding-plan", credentials: { volcengine_access_key_id: "AK" } } }
        : p,
    );
    const merged = mergeAppProvidersIntoPc(pc as any[], [
      { id: CORE_PROVIDER_IDS[0]!, type: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "sk-app", enabled: true, models: [] },
    ]);
    const openai = merged.find((p) => p.id === CORE_PROVIDER_IDS[0]) as any;
    expect(openai.apiKey).toBe("sk-app");
    expect(openai.balanceApiKey).toBe("sk-mgmt-pc");
    expect(openai.usageOption?.credentials?.volcengine_access_key_id).toBe("AK");
  });
});

describe("APP → PC 搜索引擎合并（多开保真 + 防空壳污染）", () => {
  test("内置 Bing 去重、跳过未配置第三方空壳、保留同 type 多开已配置实例", () => {
    const pc = [
      { id: "pc-bing", type: "bing_local", name: "Bing" },
      { id: "pc-rikka", type: "rikkahub", name: "RikkaHub" },
      { id: "pc-tavily-1", type: "tavily", name: "Tavily", apiKey: "sk-pc-1" },
    ];
    const app = [
      { id: "app-bing", type: "bing_local", name: "Bing" },
      { id: "app-empty-exa", type: "exa", name: "Exa", apiKey: "" },
      { id: "app-tavily-2", type: "tavily", name: "Tavily-2", apiKey: "sk-app-2" },
      { id: "app-exa-ok", type: "exa", name: "Exa", apiKey: "sk-exa" },
    ];

    const merged = mergeAppSearchServicesIntoPc(pc as any[], app as any[]);
    expect(merged.filter((s) => s.type === "bing_local")).toHaveLength(1);
    expect(merged.some((s) => s.id === "app-empty-exa")).toBe(false);
    // 两个已配置 Tavily 都保留，且 Tavily-2 紧跟在 Tavily-1 后
    const tavilyIds = merged.filter((s) => s.type === "tavily").map((s) => s.id);
    expect(tavilyIds).toEqual(["pc-tavily-1", "app-tavily-2"]);
    // Exa 插在内置 RikkaHub 之后（核心锚点后 LIFO）
    expect(merged.map((s) => s.id)).toEqual(["pc-bing", "pc-rikka", "app-exa-ok", "pc-tavily-1", "app-tavily-2"]);
  });
});
