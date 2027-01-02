// backup/catalog-compat.test.ts — 供应商/搜索引擎瘦身目录后的 PC ↔ APP 跨端备份兼容锁(含决策3、P1-3、D-5)。
import { describe, expect, test } from "bun:test";

import { defaultSettings } from "../app-config/defaults";
import { CORE_PROVIDER_IDS, defaultProviders } from "../model-providers";
import {
  CHATGPT_SIWC_PROVIDER_ID,
  GROK_OAUTH_PROVIDER_ID,
  SEAN_AI_PRESET_MODEL_IDS,
  SEAN_AI_PROVIDER_ID,
} from "../model-providers/catalog";
import { normalizeState } from "../persistence/state-load";
import {
  encodeSettingsForAndroid,
  isUntouchedSeanAiTrialProvider,
  mergeAppProvidersIntoPc,
  mergeAppSearchServicesIntoPc,
  SEAN_AI_TRIAL_API_KEY,
} from "./index";

const OPENROUTER_ID = "d5734028-d39b-4d41-9841-fd648d65440e";
const SILICONFLOW_ID = "56a94d29-c88b-41c5-8e09-38a7612d6cf8";
const MARUCODE_ID = "afbc54ad-807e-4455-9594-7d7a546356ad";
const MINIMAX_ID = "b4deabea-20fb-4101-a74c-65679c7e4754";
const NEW_HOPE_ID = "e7277f61-a8e2-47ae-9591-4cd4872754e4";
const SUGAR_TAVERN_ID = "12570f38-c170-4ef6-b92c-d02f5646902a";
const CODEX_PRESET_ID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";

describe("PC → APP 导出净化", () => {
  test("剥除 PC 专属字段（deletedProviderPositions / dismissed* / presetId / oauthFlow / usageOption / balanceApiKey），ChatGPT SIWC 输出原生 chatgpt，其余带模型 OAuth 行置 enabled=false", () => {
    const base = defaultSettings();
    const out = encodeSettingsForAndroid({
      ...base,
      deletedProviderPositions: { [OPENROUTER_ID]: { afterId: MINIMAX_ID, index: 9 } },
      dismissedSearchServiceTypes: ["tavily"],
      providers: [
        {
          id: CHATGPT_SIWC_PROVIDER_ID,
          presetId: CHATGPT_SIWC_PROVIDER_ID,
          oauthFlow: "openai-chatgpt",
          type: "openai",
          name: "ChatGPT",
          baseUrl: "https://chatgpt.com/backend-api",
          apiKey: "",
          enabled: true,
          authMode: "oauth",
          oauth: {
            flow: "openai-chatgpt",
            signedInAt: 1,
            credential: { type: "oauth", access: "a", refresh: "r", expires: 2 },
          },
          models: [],
        },
        {
          id: CODEX_PRESET_ID,
          presetId: CODEX_PRESET_ID,
          oauthFlow: "openai-codex",
          type: "openai",
          name: "OpenAI Codex",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          apiKey: "",
          enabled: true,
          authMode: "oauth",
          oauth: {
            flow: "openai-codex",
            signedInAt: 1,
            credential: { type: "oauth", access: "a2", refresh: "r2", expires: 2 },
          },
          models: [
            {
              id: "11111111-1111-4111-8111-000000000001",
              modelId: "gpt-5.3-codex",
              displayName: "GPT-5.3 Codex",
            },
          ],
        },
        {
          id: OPENROUTER_ID,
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
          id: "22222222-2222-4222-8222-000000000002",
          type: "openai",
          name: "自建中转",
          baseUrl: "https://relay.example/v1",
          apiKey: "sk-x",
          enabled: true,
          usageOption: {
            adapter: "zhipu-coding-plan-team",
            credentials: { zhipu_organization_id: "org", zhipu_project_id: "prj" },
          },
          models: [
            {
              id: "33333333-3333-4333-8333-000000000003",
              modelId: "my-reasoner",
              displayName: "My Reasoner",
              inputModalities: ["TEXT", "IMAGE", "AUDIO", "DOCUMENT"],
              reasoningOverride: { mode: "effort", levels: ["low", "high"], canDisable: true },
            },
          ],
        },
      ],
    } as any) as any;

    expect("deletedProviderPositions" in out).toBe(false);
    expect("dismissedSearchServiceTypes" in out).toBe(false);

    const siwc = out.providers.find((p: any) => p.id === CHATGPT_SIWC_PROVIDER_ID);
    expect(siwc.type).toBe("chatgpt");
    expect(siwc.credential).toBeNull();
    expect("oauth" in siwc).toBe(false);

    const codex = out.providers.find((p: any) => p.id === CODEX_PRESET_ID);
    expect(codex.enabled).toBe(false);
    expect("oauth" in codex).toBe(false);
    expect("authMode" in codex).toBe(false);
    expect("oauthFlow" in codex).toBe(false);
    expect("presetId" in codex).toBe(false);
    expect("usageOption" in codex).toBe(false);

    const api = out.providers.find((p: any) => p.id === OPENROUTER_ID);
    expect(api.enabled).toBe(true);
    expect(api.apiKey).toBe("sk-or");
    expect("presetId" in api).toBe(false);
    expect("balanceApiKey" in api).toBe(false);

    const custom = out.providers.find((p: any) => p.id === "22222222-2222-4222-8222-000000000002");
    expect(custom.apiKey).toBe("sk-x");
    expect("usageOption" in custom).toBe(false);
    expect("reasoningOverride" in custom.models[0]).toBe(false);
    // Android Modality 枚举只接受 TEXT | IMAGE,导出时自动剥离 AUDIO / DOCUMENT
    expect(custom.models[0].inputModalities).toEqual(["TEXT", "IMAGE"]);
  });
});

describe("APP → PC 供应商合并防污染(决策3 + 22+2 目录 + P1-3 + D-5)", () => {
  test("跳过出厂 Sean AI 公开体验 Key、22+2 未配置预置空壳(含新希望/砂糖酒馆)与无模型 Account 子类，保留已配置项", () => {
    const pc = defaultProviders();
    const seanPresetModels = [...SEAN_AI_PRESET_MODEL_IDS].map((id, i) => ({
      id,
      modelId: `sean-model-${i}`,
      displayName: `Sean ${i}`,
    }));
    const appProviders = [
      // 决策 3:出厂未改动的 Sean AI(带公开体验 Key + 4 个出厂模型 UUID)必须视作不存在跳过
      {
        id: SEAN_AI_PROVIDER_ID,
        type: "openai",
        name: "Sean AI",
        baseUrl: "https://api.seanaiai.org/v1",
        apiKey: SEAN_AI_TRIAL_API_KEY,
        enabled: true,
        models: seanPresetModels,
      },
      // APP 内置/推荐未填 Key 空壳(含 v3.5.1 新希望、砂糖酒馆):必须全部跳过
      { id: OPENROUTER_ID, type: "openai", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "", enabled: true, models: [] },
      { id: SILICONFLOW_ID, type: "openai", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "", enabled: true, models: [] },
      { id: MARUCODE_ID, type: "openai", name: "MaruCode", baseUrl: "https://marucode.example/v1", apiKey: "", enabled: true, models: [] },
      { id: NEW_HOPE_ID, type: "openai", name: "新希望", baseUrl: "https://newhope.example/v1", apiKey: "", enabled: true, models: [] },
      { id: SUGAR_TAVERN_ID, type: "openai", name: "砂糖酒馆", baseUrl: "https://sugar.example/v1", apiKey: "", enabled: true, models: [] },
      // 无模型的 Account 空壳:跳过
      { id: "app-acc-1", type: "chatgpt", name: "ChatGPT Account", enabled: true, models: [] },
      { id: "app-acc-2", type: "grok", name: "Grok Account", enabled: true, models: [] },
      // APP 真正配置过的非核心预置（填了 apiKey）：合入并落在 MiniMax 之后
      { id: "ef5d149b-8e34-404b-818c-6ec242e5c3c5", type: "openai", name: "腾讯混元", baseUrl: "https://tokenhub.tencentmaas.com/v1", apiKey: "sk-hy", enabled: true, models: [] },
      // APP 自定义中转站：合入
      { id: "custom-relay", type: "openai", name: "我的中转", baseUrl: "https://relay.example/v1", apiKey: "", enabled: true, models: [] },
      // PC 已存在的核心项（OpenAI），APP 配了 key 而 PC 没配：采纳 APP
      { id: CORE_PROVIDER_IDS[0]!, type: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "sk-from-app", enabled: true, models: [] },
    ];

    expect(isUntouchedSeanAiTrialProvider(appProviders[0])).toBe(true);
    expect(
      isUntouchedSeanAiTrialProvider({
        ...appProviders[0],
        apiKey: "sk-user-paid-sean-key",
      }),
    ).toBe(false);

    const merged = mergeAppProvidersIntoPc(pc as any[], appProviders as any[]);
    const ids = merged.map((p) => p.id);

    expect(ids).not.toContain(SEAN_AI_PROVIDER_ID);
    expect(ids).not.toContain(OPENROUTER_ID);
    expect(ids).not.toContain(SILICONFLOW_ID);
    expect(ids).not.toContain(MARUCODE_ID);
    expect(ids).not.toContain(NEW_HOPE_ID);
    expect(ids).not.toContain(SUGAR_TAVERN_ID);
    expect(ids).not.toContain("app-acc-1");
    expect(ids).not.toContain("app-acc-2");

    expect(merged.find((p) => p.id === CORE_PROVIDER_IDS[0])?.apiKey).toBe("sk-from-app");

    const minimaxIdx = ids.indexOf(MINIMAX_ID);
    expect(ids.slice(minimaxIdx, minimaxIdx + 3)).toEqual([
      MINIMAX_ID,
      "custom-relay",
      "ef5d149b-8e34-404b-818c-6ec242e5c3c5",
    ]);
  });

  test("采纳 APP 的 apiKey 时保留桌面端已配的 usageOption 与 balanceApiKey", () => {
    const pc = defaultProviders().map((p) =>
      p.id === CORE_PROVIDER_IDS[0]
        ? {
            ...p,
            balanceApiKey: "sk-mgmt-pc",
            usageOption: {
              adapter: "volcengine-coding-plan",
              credentials: { volcengine_access_key_id: "AK" },
            },
          }
        : p,
    );
    const merged = mergeAppProvidersIntoPc(pc as any[], [
      {
        id: CORE_PROVIDER_IDS[0]!,
        type: "openai",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-app",
        enabled: true,
        models: [],
      },
    ]);
    const openai = merged.find((p) => p.id === CORE_PROVIDER_IDS[0]) as any;
    expect(openai.apiKey).toBe("sk-app");
    expect(openai.balanceApiKey).toBe("sk-mgmt-pc");
    expect(openai.usageOption?.credentials?.volcengine_access_key_id).toBe("AK");
  });

  test("APP → PC 导入时清洗 APP 出厂默认 contextLength=1_000_000,保留显式修改值与未知模型值,并写入 D-5 负向能力/模态墓碑防二次冲刷", () => {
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
          // 用户在 APP 手动关掉了 gpt-4o 的视觉模态(仅留 TEXT)和工具能力(abilities: []):必须生成负向墓碑
          {
            id: "m1",
            modelId: "gpt-4o",
            displayName: "GPT-4o",
            contextLength: 1_000_000,
            inputModalities: ["TEXT"],
            abilities: [],
          },
          { id: "m2", modelId: "gpt-4o-mini", displayName: "GPT-4o Mini", contextLength: 200_000 },
          { id: "m3", modelId: "my-custom-1m-model", displayName: "Custom 1M", contextLength: 1_000_000 },
          { id: "m4", modelId: "my-zero-model", displayName: "Zero", contextLength: 0 },
        ],
      },
    ]);

    // 经 normalizeState 二次归一化后,墓碑必须阻止 enrichModel 把 IMAGE 与 TOOL 重新打开!
    const normalized = normalizeState({ settings: { ...defaultSettings(), providers: merged as any } });
    const openai = normalized.settings.providers.find((p) => p.id === CORE_PROVIDER_IDS[0]) as any;
    const m1 = openai.models.find((m: any) => m.id === "m1");
    expect(m1?.contextLength).toBeUndefined();
    expect(m1?.disabledInputModalities).toContain("IMAGE");
    expect(m1?.inputModalities).not.toContain("IMAGE");
    expect(m1?.disabledAbilities).toContain("TOOL");
    expect(m1?.abilities).not.toContain("TOOL");

    expect(openai.models.find((m: any) => m.id === "m2")?.contextLength).toBe(200_000);
    expect(openai.models.find((m: any) => m.id === "m3")?.contextLength).toBe(1_000_000);
    expect("contextLength" in openai.models.find((m: any) => m.id === "m4")).toBe(false);
  });

  test("P1-3:APP → PC 导入带模型的 chatgpt/grok 账号订阅时，精确映射至桌面端官方 SIWC ChatGPT(7ff4695a-...)与 Grok OAuth 预置，并在旁车保留 registration", () => {
    const XIAOLIHAI_ID = "66b91691-6ea3-43d5-9cbf-256adf719206";
    const pc = defaultProviders();
    const sidecarAccounts: Record<string, Record<string, any>> = {};

    const merged = mergeAppProvidersIntoPc(
      pc as any[],
      [
        {
          id: XIAOLIHAI_ID,
          type: "openai",
          name: "小力孩文游AI",
          baseUrl: "https://wen.ygxnhzy.cn/v1",
          apiKey: "",
          enabled: true,
          models: [],
        },
        {
          id: "aaaaaaaa-1111-4111-8111-111111111111",
          type: "chatgpt",
          name: "ChatGPT",
          enabled: true,
          credential: { accessToken: "mobile-at", refreshToken: "mobile-rt" },
          registration: { clientId: "client-siwc-1" },
          models: [
            { id: "app-siwc-model-uuid", modelId: "gpt-5.4", displayName: "GPT-5.4", contextLength: 272_000 },
          ],
        },
        {
          id: "bbbbbbbb-2222-4222-8222-222222222222",
          type: "grok",
          name: "Grok",
          enabled: true,
          credential: { accessToken: "grok-at", refreshToken: "grok-rt" },
          models: [
            { id: "app-grok-model-uuid", modelId: "grok-4", displayName: "Grok 4", contextLength: 1_000_000 },
          ],
        },
      ] as any[],
      sidecarAccounts,
    );

    expect(merged.some((p) => p.id === XIAOLIHAI_ID)).toBe(false);

    const siwc = merged.find((p) => p.id === CHATGPT_SIWC_PROVIDER_ID) as any;
    expect(siwc).toBeDefined();
    expect(siwc.authMode).toBe("oauth");
    expect(siwc.oauthFlow).toBe("openai-chatgpt");
    expect(siwc.oauth).toBeUndefined();
    expect(siwc.enabled).toBe(false);
    expect(siwc.models).toHaveLength(1);
    expect(siwc.models[0].id).toBe("app-siwc-model-uuid");
    expect(siwc.models[0].contextLength).toBe(272_000);
    // 旁车保留 registration 但置空 ChatGPT credential
    expect(sidecarAccounts[CHATGPT_SIWC_PROVIDER_ID]?.registration).toEqual({ clientId: "client-siwc-1" });
    expect(sidecarAccounts[CHATGPT_SIWC_PROVIDER_ID]?.credential).toBeNull();
    // 紧跟在宿主 OpenAI 之后
    expect(merged.map((p) => p.id).indexOf(CHATGPT_SIWC_PROVIDER_ID)).toBe(
      merged.map((p) => p.id).indexOf(CORE_PROVIDER_IDS[0]!) + 1,
    );

    const grok = merged.find((p) => p.id === GROK_OAUTH_PROVIDER_ID) as any;
    expect(grok).toBeDefined();
    expect(grok.authMode).toBe("oauth");
    expect(grok.oauthFlow).toBe("xai");
    expect(grok.oauth).toBeUndefined();
    expect(grok.enabled).toBe(false);
    expect(grok.models).toHaveLength(1);
    expect(grok.models[0].id).toBe("app-grok-model-uuid");

    // 二次合入已登录的桌面端 ChatGPT SIWC 行时：不覆盖桌面端已登录 oauth 凭据，且追加缺失的移动端模型 UUID
    const signedInPc = merged.map((p) =>
      p.id === CHATGPT_SIWC_PROVIDER_ID
        ? {
            ...p,
            enabled: true,
            oauth: {
              flow: "openai-chatgpt",
              signedInAt: 1,
              credential: { access: "pc-at", refresh: "pc-rt", expires: 999 },
            },
          }
        : p,
    );
    const mergedAgain = mergeAppProvidersIntoPc(signedInPc as any[], [
      {
        id: "aaaaaaaa-1111-4111-8111-111111111112",
        type: "chatgpt",
        name: "ChatGPT",
        enabled: true,
        models: [
          { id: "app-siwc-model-uuid-2", modelId: "gpt-5.3", displayName: "GPT-5.3", contextLength: 272_000 },
        ],
      },
    ] as any[]);
    const siwcAfter = mergedAgain.find((p) => p.id === CHATGPT_SIWC_PROVIDER_ID) as any;
    expect(siwcAfter.enabled).toBe(true);
    expect(siwcAfter.oauth?.credential?.access).toBe("pc-at");
    expect(siwcAfter.models.map((m: any) => m.id)).toEqual(["app-siwc-model-uuid", "app-siwc-model-uuid-2"]);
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
    const tavilyIds = merged.filter((s) => s.type === "tavily").map((s) => s.id);
    expect(tavilyIds).toEqual(["pc-tavily-1", "app-tavily-2"]);
    expect(merged.map((s) => s.id)).toEqual(["pc-bing", "app-exa-ok", "pc-tavily-1", "app-tavily-2"]);
  });
});
