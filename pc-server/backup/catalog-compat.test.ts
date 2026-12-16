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
            models: [
              {
                id: "m-custom-1",
                modelId: "my-reasoner",
                displayName: "My Reasoner",
                reasoningOverride: { mode: "effort", levels: ["low", "high"], canDisable: true },
              },
            ],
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
    expect("reasoningOverride" in custom.models[0]).toBe(false);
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

  test("APP → PC 导入时清洗 APP 出厂默认 contextLength=1_000_000,保留显式修改值与未知模型值", () => {
    const pc = defaultProviders();
    const merged = mergeAppProvidersIntoPc(pc as any[], [
      {
        id: CORE_PROVIDER_IDS[0]!,
        type: "openai",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-app",
        enabled: true,
        models: [
          // gpt-4o 可被自动识别(非 1M):APP 默认 1_000_000 应剥离回落自动,避免误锁 1M。
          { id: "m1", modelId: "gpt-4o", displayName: "GPT-4o", contextLength: 1_000_000 },
          // 用户在 APP 显式选了 200K:原样保留。
          { id: "m2", modelId: "gpt-4o-mini", displayName: "GPT-4o Mini", contextLength: 200_000 },
          // PC 完全不认识的私有模型带 1_000_000:原样保留。
          { id: "m3", modelId: "my-custom-1m-model", displayName: "Custom 1M", contextLength: 1_000_000 },
          // 非法值 0:剥离。
          { id: "m4", modelId: "my-zero-model", displayName: "Zero", contextLength: 0 },
        ],
      },
    ]);
    const openai = merged.find((p) => p.id === CORE_PROVIDER_IDS[0]) as any;
    expect(openai.models.find((m: any) => m.id === "m1")?.contextLength).toBeUndefined();
    expect(openai.models.find((m: any) => m.id === "m2")?.contextLength).toBe(200_000);
    expect(openai.models.find((m: any) => m.id === "m3")?.contextLength).toBe(1_000_000);
    expect("contextLength" in openai.models.find((m: any) => m.id === "m4")).toBe(false);
  });

  test("APP → PC 导入带模型的 chatgpt/grok 账号订阅时，模型 UUID 保真映射至桌面端 Codex/Grok OAuth 预置且不携带移动端凭据", () => {
    const CODEX_PRESET_ID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";
    const GROK_PRESET_ID = "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1";
    const XIAOLIHAI_ID = "66b91691-6ea3-43d5-9cbf-256adf719206";
    const pc = defaultProviders();

    const merged = mergeAppProvidersIntoPc(pc as any[], [
      // Android 3.4.0 新增默认内置未配置空壳：必须跳过
      { id: XIAOLIHAI_ID, type: "openai", name: "小力孩文游AI", baseUrl: "https://wen.ygxnhzy.cn/v1", apiKey: "", enabled: true, models: [] },
      // 带已同步模型的移动端 ChatGPT 账号订阅（底层 Codex 通道）
      {
        id: "android-chatgpt-acc",
        type: "chatgpt",
        name: "ChatGPT",
        enabled: true,
        credential: { accessToken: "mobile-at", refreshToken: "mobile-rt" },
        models: [
          { id: "app-codex-model-uuid", modelId: "gpt-5.4", displayName: "GPT-5.4", contextLength: 272_000 },
        ],
      },
      // 带已同步模型的移动端 Grok 账号订阅
      {
        id: "android-grok-acc",
        type: "grok",
        name: "Grok",
        enabled: true,
        credential: { accessToken: "grok-at", refreshToken: "grok-rt" },
        models: [
          { id: "app-grok-model-uuid", modelId: "grok-4", displayName: "Grok 4", contextLength: 1_000_000 },
        ],
      },
    ] as any[]);

    expect(merged.some((p) => p.id === XIAOLIHAI_ID)).toBe(false);

    const codex = merged.find((p) => p.id === CODEX_PRESET_ID) as any;
    expect(codex).toBeDefined();
    expect(codex.authMode).toBe("oauth");
    expect(codex.oauthFlow).toBe("openai-codex");
    expect(codex.oauth).toBeUndefined();
    expect(codex.enabled).toBe(false);
    expect(codex.models).toHaveLength(1);
    expect(codex.models[0].id).toBe("app-codex-model-uuid");
    expect(codex.models[0].contextLength).toBe(272_000);
    // 紧跟在宿主 OpenAI 之后
    expect(merged.map((p) => p.id).indexOf(CODEX_PRESET_ID)).toBe(merged.map((p) => p.id).indexOf(CORE_PROVIDER_IDS[0]!) + 1);

    const grok = merged.find((p) => p.id === GROK_PRESET_ID) as any;
    expect(grok).toBeDefined();
    expect(grok.authMode).toBe("oauth");
    expect(grok.oauthFlow).toBe("xai");
    expect(grok.oauth).toBeUndefined();
    expect(grok.enabled).toBe(false);
    expect(grok.models).toHaveLength(1);
    expect(grok.models[0].id).toBe("app-grok-model-uuid");

    // 二次合入已登录的桌面端 Codex 行时：不覆盖桌面端已登录 oauth 凭据，且追加缺失的移动端模型 UUID
    const signedInPc = merged.map((p) =>
      p.id === CODEX_PRESET_ID
        ? {
            ...p,
            enabled: true,
            oauth: { flow: "openai-codex", signedInAt: 1, credential: { access: "pc-at", refresh: "pc-rt", expires: 999 } },
          }
        : p,
    );
    const mergedAgain = mergeAppProvidersIntoPc(signedInPc as any[], [
      {
        id: "android-chatgpt-acc-2",
        type: "chatgpt",
        name: "ChatGPT",
        enabled: true,
        models: [
          { id: "app-codex-model-uuid-2", modelId: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", contextLength: 272_000 },
        ],
      },
    ] as any[]);
    const codexAfter = mergedAgain.find((p) => p.id === CODEX_PRESET_ID) as any;
    expect(codexAfter.enabled).toBe(true);
    expect(codexAfter.oauth?.credential?.access).toBe("pc-at");
    expect(codexAfter.models.map((m: any) => m.id)).toEqual(["app-codex-model-uuid", "app-codex-model-uuid-2"]);
  });
});

describe("APP → PC 搜索引擎合并（多开保真 + 防空壳污染）", () => {
  test("内置 Bing 去重、跳过废弃 RikkaHub 与未配置第三方空壳、保留同 type 多开已配置实例", () => {
    const pc = [
      { id: "pc-bing", type: "bing_local", name: "Bing" },
      { id: "pc-rikka", type: "rikkahub", name: "RikkaHub" },
      { id: "pc-tavily-1", type: "tavily", name: "Tavily", apiKey: "sk-pc-1" },
    ];
    const app = [
      { id: "app-bing", type: "bing_local", name: "Bing" },
      { id: "app-rikka", type: "rikkahub", name: "RikkaHub", apiKey: "sk-legacy" },
      { id: "app-empty-exa", type: "exa", name: "Exa", apiKey: "" },
      { id: "app-tavily-2", type: "tavily", name: "Tavily-2", apiKey: "sk-app-2" },
      { id: "app-exa-ok", type: "exa", name: "Exa", apiKey: "sk-exa" },
    ];

    const merged = mergeAppSearchServicesIntoPc(pc as any[], app as any[]);
    expect(merged.filter((s) => s.type === "bing_local")).toHaveLength(1);
    expect(merged.some((s) => s.type === "rikkahub")).toBe(false);
    expect(merged.some((s) => s.id === "app-empty-exa")).toBe(false);
    // 两个已配置 Tavily 都保留，且 Tavily-2 紧跟在 Tavily-1 后
    const tavilyIds = merged.filter((s) => s.type === "tavily").map((s) => s.id);
    expect(tavilyIds).toEqual(["pc-tavily-1", "app-tavily-2"]);
    // Exa 插在内置 Bing 之后（核心锚点后 LIFO）
    expect(merged.map((s) => s.id)).toEqual(["pc-bing", "app-exa-ok", "pc-tavily-1", "app-tavily-2"]);
  });
});
