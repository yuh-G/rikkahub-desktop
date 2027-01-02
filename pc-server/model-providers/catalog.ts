// model-providers/catalog.ts — 预置供应商全量目录的单一事实源（零 Node/Bun 依赖，前后端共享）。
//
// 纪律：
// - 出厂常驻左栏只保留核心 9 家（CORE_PROVIDER_IDS）；其余预置与全部订阅收进目录页按需添加；
// - 全部 22 家预置固定 UUID 一经发布不可改动（老用户 state / 备份 / OAuth 反查共同依赖）；
// - 目录层级与顺序严格按产品规划排列：
//   第 2 层：账号订阅（6 项）→ 第 3 层：更多预置供应商（10 项）→ 第 4 层：云厂商（6 项）。

import type { OAuthFlowId, Provider } from "../foundation/types";
import type { PresetQuotaStrategy } from "./usage/types";

export type ProviderCatalogTier = "oauth" | "official" | "cloud";
export type ProviderProtocolKind = "openai" | "claude" | "google";

/** 识别预置族 ID 所需的最小结构视图（前后端共享，无需在调用方强转类型）。 */
export interface PresetIdentifiableProvider {
  readonly id: string;
  readonly presetId?: string | null;
  readonly oauthFlow?: OAuthFlowId | string | null;
  readonly oauth?: { readonly flow?: OAuthFlowId | string | null } | null;
  readonly oauthStatus?: { readonly flow?: string | null } | null;
}

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly tier: ProviderCatalogTier;
  readonly core: boolean;
  readonly type: ProviderProtocolKind;
  readonly name: string;
  readonly baseUrl: string;
  /** 官方多协议端点登记（仅登记与出厂 baseUrl 不同的已实证镜像；同 base 多协议无需登记）。 */
  readonly formatBases?: Partial<Record<ProviderProtocolKind, string>>;
  /** 厂商迁域弃用的历史出厂地址：既计入未配置机器地址，也在加载与切格式时幂等自愈到当前出厂地址。 */
  readonly autoHealBaseUrls?: readonly string[];
  /** 历史冻结旧出厂地址：仅用于老用户收纳判定视为未改过，不强制改写已配凭据的老地址。 */
  readonly legacyBaseUrls?: readonly string[];
  readonly shortDescription: string;
  readonly description?: string;
  readonly enabledByDefault?: boolean;
  readonly authMode?: "oauth";
  readonly oauthFlow?: OAuthFlowId;
  /** 归属宿主预置供应商 ID（如各家账号订阅紧跟在对应官方供应商之后）。 */
  readonly companionOf?: string;
  readonly useResponseApi?: boolean;
  readonly workspaceOnly?: boolean;
  readonly legacy?: boolean;
  readonly presetModelIds?: readonly string[];
  readonly balanceOption?: {
    readonly enabled: boolean;
    readonly apiPath: string;
    readonly resultPath: string;
  };
  /** 金额轴余额的已知 ISO 4217 币种（仅目录元数据，不落盘，不入 APP 备份；未知或自定义供应商省略）。 */
  readonly balanceCurrency?: string;
  /** 编译期强制声明的额度/余额策略（零占位；由 catalog-quota-contract.test.ts 门禁锁死）。 */
  readonly quotaStrategy: PresetQuotaStrategy;
  readonly keywords?: readonly string[];
}

export const OPENAI_PROVIDER_ID = "1eeea727-9ee5-4cae-93e6-6fb01a4d051e";
export const ANTHROPIC_PROVIDER_ID = "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14";
export const XAI_PROVIDER_ID = "ff3cde7e-0f65-43d7-8fb2-6475c99f5990";
export const MOONSHOT_PROVIDER_ID = "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3";
export const MINIMAX_PROVIDER_ID = "b4deabea-20fb-4101-a74c-65679c7e4754";
export const ZHIPU_PROVIDER_ID = "3bc40dc1-b11a-46fa-863b-6306971223be";
export const VOLCENGINE_PROVIDER_ID = "3dfd6f9b-f9d9-417f-80c1-ff8d77184191";
export const TENCENT_PROVIDER_ID = "ef5d149b-8e34-404b-818c-6ec242e5c3c5";
export const DEEPSEEK_PROVIDER_ID = "f099ad5b-ef03-446d-8e78-7e36787f780b";
export const STEPFUN_PROVIDER_ID = "f4f8870e-82d3-495b-9b64-d58e508b3b2c";
export const MIMO_PROVIDER_ID = "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637";
export const OPENROUTER_PROVIDER_ID = "d5734028-d39b-4d41-9841-fd648d65440e";
export const NA_API_PROVIDER_ID = "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04";

// 钠API 预置模型（老用户 models 为空时补全；新出厂默认填入）。
export const NA_API_PRESET_MODELS: readonly string[] = [
  "claude-opus-4-6",
  "gpt-5.5",
  "deepseek-ai/DeepSeek-V4-Flash",
  "deepseek-ai/DeepSeek-V4-Pro",
];

/** 默认左栏常驻核心 9 家，按固定展示顺序排列（用户新加供应商默认插在 MiniMax 之后，最新在前）。 */
export const CORE_PROVIDER_IDS: readonly string[] = [
  "1eeea727-9ee5-4cae-93e6-6fb01a4d051e", // OpenAI
  "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", // Anthropic
  "6ab18148-c138-4394-a46f-1cd8c8ceaa6d", // Gemini
  "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // xAI
  "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04", // 钠API
  "f099ad5b-ef03-446d-8e78-7e36787f780b", // DeepSeek
  "3bc40dc1-b11a-46fa-863b-6306971223be", // 智谱
  "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3", // 月之暗面
  "b4deabea-20fb-4101-a74c-65679c7e4754", // MiniMax
] as const;

export const CORE_PROVIDER_ID_SET: ReadonlySet<string> = new Set(CORE_PROVIDER_IDS);

/**
 * 全量预置供应商目录（添加供应商 / 订阅页按 tier 分组原序渲染）。
 * 第 1 层（自定义配置）为自由新建入口，不在此表；本表覆盖第 2/3/4 层共 22 家。
 *
 * 新增预置供应商四维规范（Single Source of Truth）：
 * ① 推理面：`type` + `baseUrl` + 可选多协议官方镜像 `formatBases`（及迁域自愈 `autoHealBaseUrls`）；
 *    `base-urls.ts` 与 `state-load.ts` 均自动从此表派生，不再手抄第二份 UUID/URL 表；
 * ② 模型发现面：若某格式镜像未在同前缀托管 `/v1/models` 或要求 `Bearer` 鉴权头，在 `models-endpoint.ts` 登记规则；
 * ③ 额度/余额面：必填 `quotaStrategy`（编译期禁止占位），所有已登记协议地址与多开副本均须命中同一策略；
 * ④ 自动门禁：`catalog-quota-contract.test.ts` 与 `provider-base-urls.test.ts` 自动对全目录及其全部协议变体、
 *    多开副本执行往返防漂移、端点合法性与额度路由一致性校验。
 */
export const PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = [
  // ── 第 2 层级：账号订阅（OAuth，6 项）─────────────────────────────────────
  {
    id: "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8",
    tier: "oauth",
    core: false,
    type: "openai",
    name: "ChatGPT",
    baseUrl: "https://api.openai.com/v1",
    shortDescription: "使用 ChatGPT 订阅登录(Sign in with ChatGPT),无需 API Key",
    authMode: "oauth",
    oauthFlow: "openai-chatgpt",
    companionOf: OPENAI_PROVIDER_ID,
    useResponseApi: true,
    quotaStrategy: { kind: "upstream-unexposed", reason: "openai-chatgpt-direct-token-no-rest-usage-api" },
    keywords: ["openai", "chatgpt", "subscription", "oauth", "plus", "pro"],
  },
  {
    id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
    tier: "oauth",
    core: false,
    type: "openai",
    name: "ChatGPT (Codex)",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    shortDescription: "使用 ChatGPT Plus/Pro 订阅登录(旧版通道),无需 API Key",
    authMode: "oauth",
    oauthFlow: "openai-codex",
    companionOf: OPENAI_PROVIDER_ID,
    useResponseApi: true,
    legacy: true,
    quotaStrategy: { kind: "oauth-window", probeId: "openai-codex-usage" },
    keywords: ["openai", "chatgpt", "codex", "legacy", "oauth"],
  },
  {
    id: "d4f86913-80d5-45e4-84ea-3e652ac63cda",
    tier: "oauth",
    core: false,
    type: "claude",
    name: "Claude",
    baseUrl: "https://api.anthropic.com/v1",
    shortDescription: "使用 Claude Pro/Max 订阅登录,仅工作区可用",
    authMode: "oauth",
    oauthFlow: "anthropic",
    companionOf: ANTHROPIC_PROVIDER_ID,
    workspaceOnly: true,
    quotaStrategy: { kind: "oauth-window", probeId: "claude-oauth-usage" },
    keywords: ["anthropic", "claude", "pro", "max", "oauth"],
  },
  {
    id: "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1",
    tier: "oauth",
    core: false,
    type: "openai",
    name: "Grok",
    baseUrl: "https://api.x.ai/v1",
    shortDescription: "使用 SuperGrok / X Premium 订阅登录,无需 API Key",
    authMode: "oauth",
    oauthFlow: "xai",
    companionOf: XAI_PROVIDER_ID,
    useResponseApi: true,
    quotaStrategy: { kind: "oauth-window", probeId: "xai-grok-usage" },
    keywords: ["xai", "grok", "supergrok", "twitter", "oauth"],
  },
  {
    id: "55bff930-76fb-47e4-a19c-6b48e201bf48",
    tier: "oauth",
    core: false,
    type: "openai",
    name: "Copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    shortDescription: "使用 GitHub Copilot 订阅登录,无需 API Key",
    authMode: "oauth",
    oauthFlow: "github-copilot",
    quotaStrategy: { kind: "oauth-window", probeId: "github-copilot-usage" },
    keywords: ["github", "copilot", "oauth"],
  },
  {
    id: "f9622c8b-5037-4540-b875-3d301521367b",
    tier: "oauth",
    core: false,
    type: "claude",
    name: "Kimi Code",
    baseUrl: "https://api.kimi.com/coding",
    shortDescription: "使用 Kimi 订阅登录,无需 API Key",
    authMode: "oauth",
    oauthFlow: "kimi-coding",
    companionOf: MOONSHOT_PROVIDER_ID,
    quotaStrategy: { kind: "oauth-window", probeId: "kimi-coding-usage" },
    keywords: ["kimi", "moonshot", "月之暗面", "oauth"],
  },

  // ── 第 3 层级：更多预置供应商（10 项）──────────────────────────────────────
  {
    id: "1eeea727-9ee5-4cae-93e6-6fb01a4d051e",
    tier: "official",
    core: true,
    type: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    shortDescription: "OpenAI 官方 API",
    presetModelIds: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o-mini"],
    quotaStrategy: { kind: "upstream-unexposed", reason: "openai-api-key-has-no-balance-endpoint" },
    keywords: ["openai", "gpt", "chatgpt"],
  },
  {
    id: "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14",
    tier: "official",
    core: true,
    type: "claude",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    shortDescription: "Anthropic Claude 原生 API",
    presetModelIds: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5-20251001"],
    quotaStrategy: { kind: "upstream-unexposed", reason: "anthropic-api-key-has-no-balance-endpoint" },
    keywords: ["anthropic", "claude"],
  },
  {
    id: "6ab18148-c138-4394-a46f-1cd8c8ceaa6d",
    tier: "official",
    core: true,
    type: "google",
    name: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    formatBases: { openai: "https://generativelanguage.googleapis.com/v1beta/openai" },
    shortDescription: "谷歌官方 Gemini API",
    enabledByDefault: true,
    presetModelIds: ["gemini-2.5-flash", "gemini-2.5-pro"],
    quotaStrategy: { kind: "upstream-unexposed", reason: "google-gemini-api-key-has-no-balance-endpoint" },
    keywords: ["google", "gemini", "谷歌"],
  },
  {
    id: "ff3cde7e-0f65-43d7-8fb2-6475c99f5990",
    tier: "official",
    core: true,
    type: "openai",
    name: "xAI",
    baseUrl: "https://api.x.ai/v1",
    shortDescription: "xAI Grok 官方 API",
    useResponseApi: true,
    quotaStrategy: { kind: "upstream-unexposed", reason: "xai-api-key-has-no-balance-endpoint" },
    keywords: ["xai", "grok"],
  },
  {
    id: DEEPSEEK_PROVIDER_ID,
    tier: "official",
    core: true,
    type: "openai",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    formatBases: { claude: "https://api.deepseek.com/anthropic" },
    shortDescription: "DeepSeek 官方 API",
    balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    balanceCurrency: "CNY",
    quotaStrategy: { kind: "amount", probeId: "deepseek-balance", currency: "CNY" },
    keywords: ["deepseek", "深度求索"],
  },
  {
    id: ZHIPU_PROVIDER_ID,
    tier: "official",
    core: true,
    type: "openai",
    name: "智谱",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    formatBases: { claude: "https://open.bigmodel.cn/api/anthropic" },
    shortDescription: "智谱 AI 开放平台 GLM API",
    // 钱包余额(2026-10-18 实测口径):GET /api/biz/account/query-customer-account-report,
    // 无公开文档但官方有意开放——/api/biz/ 下其余接口对推理 Key 一律 403,唯此接口放行,
    // Authorization 带不带 Bearer 前缀均可。路径不在 baseUrl(/api/paas/v4)前缀下,
    // 故模板登记绝对 URL。data.availableBalance = 扣除冻结后的可用余额,人民币。
    balanceOption: { enabled: true, apiPath: "https://open.bigmodel.cn/api/biz/account/query-customer-account-report", resultPath: "data.availableBalance" },
    balanceCurrency: "CNY",
    quotaStrategy: {
      kind: "hybrid",
      windowProbeId: "zhipu-coding-plan",
      balanceProbeId: "zhipu-balance",
      currency: "CNY",
    },
    keywords: ["zhipu", "glm", "bigmodel", "智谱"],
  },
  {
    id: "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3",
    tier: "official",
    core: true,
    type: "openai",
    name: "月之暗面",
    baseUrl: "https://api.moonshot.cn/v1",
    formatBases: { claude: "https://api.moonshot.cn/anthropic" },
    shortDescription: "月之暗面 Kimi 官方 API",
    balanceOption: { enabled: true, apiPath: "/users/me/balance", resultPath: "data.available_balance" },
    balanceCurrency: "CNY",
    quotaStrategy: { kind: "amount", probeId: "moonshot-balance", currency: "CNY" },
    keywords: ["moonshot", "kimi", "月之暗面"],
  },
  {
    id: MINIMAX_PROVIDER_ID,
    tier: "official",
    core: true,
    type: "claude",
    name: "MiniMax",
    // 2026-12 官方文档域全面切换 api.minimax.cn(旧域 api.minimaxi.com 当前仍解析同 IP,
    // 但已不再是文档口径)。存量旧出厂地址由 state-load 与 base-urls 统一读取 autoHealBaseUrls 自愈。
    baseUrl: "https://api.minimax.cn/anthropic/v1",
    formatBases: { openai: "https://api.minimax.cn/v1" },
    autoHealBaseUrls: ["https://api.minimaxi.com/anthropic/v1", "https://api.minimaxi.com/anthropic"],
    shortDescription: "MiniMax 官方 Anthropic 兼容端点",
    quotaStrategy: { kind: "window", probeId: "minimax-coding-plan" },
    keywords: ["minimax", "海螺"],
  },
  {
    id: STEPFUN_PROVIDER_ID,
    tier: "official",
    core: false,
    type: "openai",
    name: "阶跃星辰",
    baseUrl: "https://api.stepfun.com/v1",
    formatBases: { claude: "https://api.stepfun.com/step_plan" },
    shortDescription: "阶跃星辰 StepFun 官方 API",
    // 官方账户接口 GET {base}/accounts(2026-12-11 核实):{ balance, total_cash_balance,
    // total_voucher_balance },balance 为现金余额,人民币。apiPath 相对 baseUrl(已含 /v1)。
    balanceOption: { enabled: true, apiPath: "/accounts", resultPath: "balance" },
    balanceCurrency: "CNY",
    quotaStrategy: { kind: "amount", probeId: "stepfun-balance", currency: "CNY" },
    keywords: ["stepfun", "step", "阶跃星辰"],
  },
  {
    id: MIMO_PROVIDER_ID,
    tier: "official",
    core: false,
    type: "openai",
    name: "MIMO",
    baseUrl: "https://api.xiaomimimo.com/v1",
    formatBases: { claude: "https://api.xiaomimimo.com/anthropic" },
    shortDescription: "小米 MiMo 官方 OpenAI 兼容 API",
    // 官方「查询账号余额」接口(2026-11-03 上线,2026-12-11 核实:
    // https://mimo.mi.com/docs/zh-CN/api/asset/balance-get):GET /v1/platform/balance,
    // 普通 sk- key 即可(Bearer/api-key 二选一),响应形态与 DeepSeek 同款
    // (balance_infos[0].total_available,字符串两位小数;总额度=现金+赠金+可用授信,已加回冻结)。
    balanceOption: { enabled: true, apiPath: "/platform/balance", resultPath: "balance_infos[0].total_available" },
    balanceCurrency: "CNY",
    quotaStrategy: { kind: "amount", probeId: "mimo-balance", currency: "CNY" },
    keywords: ["mimo", "xiaomi", "小米"],
  },

  // ── 第 4 层级：云厂商（6 项）──────────────────────────────────────────────
  {
    id: NA_API_PROVIDER_ID,
    tier: "cloud",
    core: true,
    type: "openai",
    name: "钠API",
    baseUrl: "https://naapi.cc/v1",
    shortDescription: "钠 API 提供 ChatGPT、Claude、Gemini 等 100+ 全球顶级模型接口",
    description: "钠 API 提供 ChatGPT、Claude、Gemini 等 100+ 全球顶级模型接口,Focusing on competitive pricing and superior stability.",
    presetModelIds: NA_API_PRESET_MODELS,
    // 余额模板不登记(2026-12-11 实测证伪):钠API 是 NewAPI 系,/v1/credits 不存在(404);
    // 由 relay-auto 引擎按同源 NewAPI 协议静默嗅探（/api/usage/token/ 及可选系统访问令牌）。
    quotaStrategy: { kind: "relay-auto" },
    keywords: ["naapi", "钠ai", "钠api", "聚合", "中转"],
  },
  {
    id: OPENROUTER_PROVIDER_ID,
    tier: "cloud",
    core: false,
    type: "openai",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    shortDescription: "OpenRouter 中转站",
    balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits - data.total_usage" },
    balanceCurrency: "USD",
    quotaStrategy: { kind: "amount", probeId: "openrouter-balance", currency: "USD" },
    keywords: ["openrouter", "聚合", "gateway"],
  },
  {
    id: "386e0f29-8228-4512-affe-8fd8add82d88",
    tier: "cloud",
    core: false,
    type: "openai",
    name: "Vercel",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    shortDescription: "Vercel AI Gateway",
    balanceOption: { enabled: true, apiPath: "/credits", resultPath: "balance" },
    balanceCurrency: "USD",
    quotaStrategy: { kind: "amount", probeId: "vercel-balance", currency: "USD" },
    keywords: ["vercel", "gateway"],
  },
  {
    id: "f76cae46-069a-4334-ab8e-224e4979e58c",
    tier: "cloud",
    core: false,
    type: "openai",
    name: "阿里云百炼",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    formatBases: { claude: "https://dashscope.aliyuncs.com/apps/anthropic" },
    shortDescription: "阿里云百炼 DashScope / Qwen 官方平台",
    quotaStrategy: { kind: "upstream-unexposed", reason: "dashscope-api-key-has-no-balance-endpoint" },
    keywords: ["aliyun", "alibaba", "dashscope", "qwen", "通义", "阿里", "百炼"],
  },
  {
    id: VOLCENGINE_PROVIDER_ID,
    tier: "cloud",
    core: false,
    type: "openai",
    name: "火山引擎",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    formatBases: { claude: "https://ark.cn-beijing.volces.com/api/compatible" },
    shortDescription: "字节跳动火山引擎方舟 / 豆包平台",
    quotaStrategy: { kind: "window", probeId: "volcengine-coding-plan", requiresCredentials: true },
    keywords: ["volcengine", "bytedance", "ark", "doubao", "火山", "豆包", "字节"],
  },
  {
    id: TENCENT_PROVIDER_ID,
    tier: "cloud",
    core: false,
    type: "openai",
    name: "腾讯混元",
    baseUrl: "https://tokenhub.tencentmaas.com/v1",
    legacyBaseUrls: ["https://api.hunyuan.cloud.tencent.com/v1"],
    shortDescription: "腾讯云 MaaS 混元 TokenHub 平台",
    quotaStrategy: { kind: "upstream-unexposed", reason: "tencent-tokenhub-api-key-has-no-balance-endpoint" },
    keywords: ["tencent", "hunyuan", "tokenhub", "腾讯", "混元"],
  },
];

const CATALOG_BY_ID = new Map<string, ProviderCatalogEntry>(
  PROVIDER_CATALOG.map((entry) => [entry.id, entry]),
);

export const SEAN_AI_PROVIDER_ID = "d8a0f36a-4b57-4d6d-9952-cf63bd2fc4e7";
export const SEAN_AI_TRIAL_API_KEY_B64 =
  "c2stTmpNTnk1RUtLZFNTWWxNR05hSFhKN1NjczJmZDRLUEREYURmaHpjcmVDa0RhYW5J";
export const SEAN_AI_PRESET_MODEL_IDS: ReadonlySet<string> = new Set([
  "cf44fe16-8dd3-4eef-9f8a-f5d1dd6dfa85", // gemini-3.1-pro
  "198ce89f-3ced-46e5-be84-0ad011081a9c", // deepseek-v4.1-flash
  "76744412-36ac-48a8-9f8c-1c4998ecfe58", // deepseek-v4-pro
  "3599ef7a-3e13-4950-aee3-974c1940cf63", // 入梦 Flash
]);

export const CHATGPT_SIWC_PROVIDER_ID = "7ff4695a-4eec-4e91-8c6a-c5b1e1c349a8";
export const GROK_OAUTH_PROVIDER_ID = "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1";

/** APP 端额外内置/推荐的供应商固定 UUID（PC 不在默认列表里放它们；APP→PC 导入时若未配置则跳过不污染 PC 左栏）。 */
export const ANDROID_EXTRA_PRESET_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "1b1395ed-b702-4aeb-8bc1-b681c4456953", // AiHubMix（历史预置）
  "56a94d29-c88b-41c5-8e09-38a7612d6cf8", // 硅基流动
  "da93779f-3956-48cc-82ef-67bb482eaaf7", // 302.AI
  "2a05506f-3a59-450a-a493-33a82bc85a81", // APIMart
  "aecf04fd-cb5c-4582-aed2-e8bf393923fd", // 随想AI网关（历史预置）
  "afbc54ad-807e-4455-9594-7d7a546356ad", // MaruCode
  "3de58b04-7ac6-4f25-8880-2e2638aeb1d6", // STA1N API
  "66b91691-6ea3-43d5-9cbf-256adf719206", // 小力孩文游AI
  SEAN_AI_PROVIDER_ID,                     // Sean AI
  "228e2443-f3bb-4222-970c-2c800aff514d", // APP 推荐列表中的钠API
  "e7277f61-a8e2-47ae-9591-4cd4872754e4", // 新希望
  "12570f38-c170-4ef6-b92c-d02f5646902a", // 砂糖酒馆
]);

export function catalogEntryById(providerId: string | null | undefined): ProviderCatalogEntry | undefined {
  return providerId ? CATALOG_BY_ID.get(providerId) : undefined;
}

export function isCoreProviderId(providerId: string): boolean {
  return CORE_PROVIDER_ID_SET.has(providerId);
}

/** 识别供应商所属的预置族 ID：优先取显式 presetId（多开副本），其次按自身 id 反查预置目录。 */
export function presetIdOfProvider(provider: PresetIdentifiableProvider): string | null {
  if (typeof provider.presetId === "string" && provider.presetId.trim()) return provider.presetId;
  if (CATALOG_BY_ID.has(provider.id)) return provider.id;
  const flow = provider.oauth?.flow ?? provider.oauthStatus?.flow ?? provider.oauthFlow;
  if (flow) {
    const byFlow = PROVIDER_CATALOG.find((entry) => entry.oauthFlow === flow);
    if (byFlow) return byFlow.id;
  }
  return null;
}

/** 识别供应商的归属宿主预置 ID（例如 ChatGPT / ChatGPT (Codex) 归属 OpenAI，用于紧跟对应官方供应商落位）。 */
export function companionParentIdOfProvider(provider: PresetIdentifiableProvider): string | null {
  const presetId = presetIdOfProvider(provider);
  if (!presetId) return null;
  return CATALOG_BY_ID.get(presetId)?.companionOf ?? null;
}

/**
 * 判定一个非核心预置供应商是否已被老用户配置过（宁保守不误收）。
 * 凡满足以下任一即视为已配置、在老用户收纳迁移中必须原位保留：
 * - 已启用（enabled === true）
 * - 填过 apiKey / 已登录 oauth
 * - 已有模型列表（非核心 13 家出厂 models 均为空）
 * - 改过 baseUrl / 改过名称（排除历史已知改名） / 填过自定义请求头 / 改过余额配置
 */
const LEGACY_PRESET_NAMES: Readonly<Record<string, readonly string[]>> = {
  [TENCENT_PROVIDER_ID]: ["腾讯Hunyuan", "腾讯混元"],
  "386e0f29-8228-4512-affe-8fd8add82d88": ["Vercel AI Gateway", "Vercel"],
  "55bff930-76fb-47e4-a19c-6b48e201bf48": ["GitHub Copilot", "Copilot"],
  "98d0557b-0700-41e5-b1d6-ee875a53ae5a": ["ChatGPT", "ChatGPT (Codex)"],
};

export function isPresetProviderConfigured(provider: Provider): boolean {
  if (provider.enabled) return true;
  if (String(provider.apiKey ?? "").trim() !== "") return true;
  if (provider.oauth != null) return true;
  if (Array.isArray(provider.models) && provider.models.length > 0) return true;
  if (Array.isArray(provider.customHeaders) && provider.customHeaders.length > 0) return true;
  const entry = CATALOG_BY_ID.get(provider.id);
  if (!entry) return true;
  const currentUrl = String(provider.baseUrl ?? "").trim().replace(/\/+$/, "");
  const allowedUrls = new Set<string>(
    [
      entry.baseUrl,
      ...Object.values(entry.formatBases ?? {}),
      ...(entry.autoHealBaseUrls ?? []),
      ...(entry.legacyBaseUrls ?? []),
    ]
      .filter((u): u is string => typeof u === "string" && u.trim() !== "")
      .map((u) => u.trim().replace(/\/+$/, "")),
  );
  if (currentUrl && !allowedUrls.has(currentUrl)) return true;
  const currentName = String(provider.name ?? "").trim();
  const allowedNames = LEGACY_PRESET_NAMES[entry.id] ?? [entry.name];
  if (currentName && !allowedNames.includes(currentName)) return true;
  return false;
}
