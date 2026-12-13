// model-providers/usage/types.ts — 用量/额度读数与快照的统一契约（零运行时 Node/Bun 依赖，
// 前后端共享；仅 type import foundation/types，探针/元数据/注册表/前端均由此取单一事实源）。
//
// 设计原则：
// 1. 统一读数模型（windows + amounts）：覆盖滚动窗口（5h/周/月/模型专属/命名池）、订阅超额池、
//    点数包与预付钱包余额；不丢字段，不合成 0%。
// 2. 统一快照信封（UsageSnapshot）：status 五态（idle / ok / stale / error / unavailable）
//    穿透内存缓存、HTTP 响应与 SSE 增量广播，前后端与未来状态栏/侧栏共享同一契约。
// 3. 结构化失败通道：failureKind（transient / unavailable）+ code 机器码 + retryAfterMs，
//    让 UI 按语义驱动交互（保旧值重试 / 引导登录 / 引导补填凭据 / 平静降级），而非硬匹配中文错误串。

import type { OAuthFlowId } from "../../foundation/types";

export type UsageWindowKind = "session" | "weekly" | "monthly" | "scoped" | "pool";

export interface UsageWindow {
  readonly kind: UsageWindowKind;
  /** 已用百分比，0–100（经 usagePercent 归一）。 */
  readonly usedPercent: number;
  /** 重置时刻（unix ms）；未知或已用 0 的占位时间省略。 */
  readonly resetsAt?: number;
  /** 窗口时长（分钟）；未知省略（scoped/pool 常省）。 */
  readonly windowMinutes?: number;
  /** 专有名词归属标识（如模型名 "Opus" / "Sonnet" / "Fable" / "MCP" / "Premium"），原样展示。 */
  readonly label?: string;
  /** 可本地化归属键（映射 settings:providers.usage_window_label.<key>，如 "monthly_code" / "token_plan"）。 */
  readonly labelKey?: string;
}

export type UsageAmountKind = "currency" | "credits";

/** 金额/点数型读数行（预付钱包余额、订阅超额池、Codex Credits、令牌限额等）。 */
export interface UsageAmount {
  readonly kind: UsageAmountKind;
  /** 剩余金额/点数；该口径缺失时省略（如 Claude 超额池或无上限 OpenRouter Key 只报 spent）。 */
  readonly balance?: number;
  readonly spent?: number;
  readonly spendLimit?: number;
  /** 限额口径的已用百分比，0–100。 */
  readonly usedPercent?: number;
  /** currency 的 ISO 4217 币种（"CNY" / "USD"）；未知或 credits 省略，前端不虚构 USD。 */
  readonly currencyCode?: string;
  /** credits 无限标志（Codex credits.unlimited / Copilot unlimited）。 */
  readonly unlimited?: boolean;
  /** 周期重置时刻（unix ms，如月度消费上限重置）；未知省略。 */
  readonly resetsAt?: number;
  /** 专有区分标识（原样展示）。 */
  readonly label?: string;
  /** 可本地化区分键（映射 settings:providers.usage_amount_label.<key>，如 "overage" / "wallet" / "token_quota" / "key_usage"）。 */
  readonly labelKey?: string;
}

export type DetectedRelayProtocol = "newapi" | "sub2api" | "oneapi";

/** 探针产出的读数主体；probeId / fetchedAt 由执行器盖戳，探针不填。 */
export interface UsageProbeResult {
  readonly windows?: UsageWindow[];
  readonly amounts?: UsageAmount[];
  /** 套餐档位（Codex plan_type / GLM level / Volcengine Agent Plan / SuperGrok / Copilot Pro）。 */
  readonly planType?: string;
  /** 第三方中转站自动嗅探识别出的协议类型（供前端按需展开 NewAPI 系统访问令牌选填框）。 */
  readonly detectedProtocol?: DetectedRelayProtocol;
  /** 原始响应预览（诊断用；截断由执行器统一做）。 */
  readonly preview?: string;
}

export interface UsageReading extends UsageProbeResult {
  readonly windows: UsageWindow[];
  readonly amounts: UsageAmount[];
  /** 产出该读数的主探针 id（窗口轴优先，仅金额轴时为第一方余额探针或 balance-expression）。 */
  readonly probeId: string;
  /** 执行器盖戳的取数时刻（unix ms）。 */
  readonly fetchedAt: number;
}

export type UsageAxis = "all" | "windows" | "balance";

export type UsageFailureKind = "transient" | "unavailable";

export type UsageFailureCode =
  | "not_configured"
  | "not_supported"
  | "not_signed_in"
  | "missing_credentials"
  | "auth_rejected"
  | "no_plan"
  | "unlimited_token"
  | "not_implemented"
  | "rate_limited"
  | "network"
  | "upstream_error"
  | "invalid_expression"
  | "parse_error"
  | "unknown";

/** 部分失败明细，挂在成功读数上（例如智谱钱包成功但套餐查询异常）。 */
export interface UsageReadingFailureNote {
  readonly probeId: string;
  readonly code: UsageFailureCode;
  readonly message: string;
  readonly failureKind: UsageFailureKind;
  readonly retryAfterMs?: number;
  readonly missingField?: string;
}

export type UsageReadingWithNotes = UsageReading & {
  readonly failures?: readonly UsageReadingFailureNote[];
};

export interface UsageFailureInfo {
  readonly code: UsageFailureCode;
  readonly failureKind: UsageFailureKind;
  readonly message: string;
  readonly retryAfterMs?: number;
  readonly missingField?: string;
  readonly at: number;
}

export type UsageSnapshotStatus = "idle" | "ok" | "stale" | "error" | "unavailable";

/** 前后端与 SSE 共享的单一用量快照契约。
 *  - idle       : 尚未查询过（或配置变更后已失效）
 *  - ok         : 最新查询成功（reading 非空，failure 为空）
 *  - stale      : 最近一次遭遇 transient 失败，保留仍在宽限期内的上次成功读数（已剔除过期窗口）
 *  - error      : 遭遇 transient 失败且无可用旧读数
 *  - unavailable: 确定性不可用（未登录/缺凭据/无套餐/鉴权被拒/无查账接口），立即清空旧读数 */
export interface UsageSnapshot {
  readonly providerId: string;
  readonly status: UsageSnapshotStatus;
  readonly reading: UsageReadingWithNotes | null;
  readonly failure: UsageFailureInfo | null;
  readonly updatedAt: number;
}

// ── 目录契约：探针 ID 集合与预置供应商强制声明策略 ───────────────────────────────

export type OAuthUsageProbeId =
  | "claude-oauth-usage"
  | "openai-codex-usage"
  | "kimi-coding-usage"
  | "github-copilot-usage"
  | "xai-grok-usage";

export type ApiKeyWindowProbeId =
  | "zhipu-coding-plan"
  | "zhipu-coding-plan-team"
  | "minimax-coding-plan"
  | "volcengine-coding-plan"
  | "mimo-token-plan"
  | "kimi-coding-usage"
  | "opencode-go-usage";

export type FirstPartyBalanceProbeId =
  | "deepseek-balance"
  | "zhipu-balance"
  | "moonshot-balance"
  | "stepfun-balance"
  | "mimo-balance"
  | "openrouter-balance"
  | "vercel-balance"
  | "siliconflow-balance"
  | "novita-balance"
  | "ollama-cloud-balance";

export type PresetQuotaStrategy =
  | { readonly kind: "oauth-window"; readonly probeId: OAuthUsageProbeId }
  | { readonly kind: "amount"; readonly probeId: FirstPartyBalanceProbeId; readonly currency: "CNY" | "USD" }
  | { readonly kind: "window"; readonly probeId: ApiKeyWindowProbeId; readonly requiresCredentials?: boolean }
  | {
      readonly kind: "hybrid";
      readonly windowProbeId: ApiKeyWindowProbeId;
      readonly balanceProbeId: FirstPartyBalanceProbeId;
      readonly currency: "CNY" | "USD";
    }
  | { readonly kind: "relay-auto" }
  | { readonly kind: "upstream-unexposed"; readonly reason: string };

export const USAGE_SESSION_MINUTES = 300;
export const USAGE_WEEKLY_MINUTES = 10080;
export const USAGE_MONTHLY_MINUTES = 43200;

/** 瞬时失败时保留上次成功读数的默认宽限期（30 分钟；429 限流放宽至 24 小时，对齐业界实践）。 */
export const USAGE_STALE_MAX_AGE_MS = 30 * 60_000;
export const USAGE_RATE_LIMITED_STALE_MAX_AGE_MS = 24 * 60 * 60_000;

export function createIdleUsageSnapshot(providerId: string, updatedAt = 0): UsageSnapshot {
  return {
    providerId,
    status: "idle",
    reading: null,
    failure: null,
    updatedAt,
  };
}

/** 百分比归一：非有限值返回 null（调用方跳过该窗口/行，不合成 0%），有限值 clamp 到 0–100。 */
export function usagePercent(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

/** 供应商报「剩余百分比」时反转为已用（MiniMax coding_plan / Copilot 同款口径）。 */
export function remainingToUsedPercent(remaining: number): number | null {
  return usagePercent(100 - remaining);
}

/** 重置时刻归一（unix ms）：秒（<1e10）/毫秒数值、数字串、ISO 串皆收；0/负值与不可解析值返回 null。 */
export function parseUsageResetTimestamp(value: unknown): number | null {
  const fromNumber = (n: number): number | null => {
    if (!Number.isFinite(n) || n <= 0) return null;
    return n > 10_000_000_000 ? n : n * 1000;
  };
  if (typeof value === "number") return fromNumber(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return fromNumber(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** 滚动窗口重置时刻归一：已用 <= 0% 时上游常返回 now+窗口时长 的占位值，一律返回 null 省略。 */
export function rollingWindowResetTimestamp(usedPercent: number, rawReset: unknown): number | null {
  if (!Number.isFinite(usedPercent) || usedPercent <= 0) return null;
  return parseUsageResetTimestamp(rawReset);
}

/** 单窗口契约归一：所有非固定账期池（kind !== "pool"）在已用 <= 0% 时剥除占位 resetsAt；
 *  固定账期额度池（如小米 MiMo Token Plan 的到期日）原样保留。 */
export function normalizeUsageWindow(window: UsageWindow): UsageWindow {
  if (window.kind !== "pool" && window.usedPercent <= 0 && window.resetsAt !== undefined) {
    const { resetsAt: _ignored, ...rest } = window;
    return rest;
  }
  return window;
}

/** 批量窗口契约归一（在执行器边界统一兜底，确保未来任何新探针都不会泄漏 0% 占位倒计时）。 */
export function normalizeUsageWindows(windows: readonly UsageWindow[]): UsageWindow[] {
  return windows.map(normalizeUsageWindow);
}

/** 读数判龄：fetch 后 maxAgeMs 内视为新鲜；now 注入便于测试。 */
export function usageReadingFresh(reading: Pick<UsageReading, "fetchedAt">, maxAgeMs: number, now: number): boolean {
  return now - reading.fetchedAt < maxAgeMs;
}

/** 保留旧读数（stale 降级）前剔除已过 resetsAt 的窗口——绝不把已过重置点的旧 100% 继续当真，
 *  也不伪造 0%（用户可能已在其他设备消耗）。若剔除后窗口与金额全空，返回 null（降级为 error）。 */
export function pruneExpiredWindows(reading: UsageReadingWithNotes, now: number): UsageReadingWithNotes | null {
  const windows = reading.windows.filter((window) => window.resetsAt === undefined || window.resetsAt > now);
  if (windows.length === 0 && reading.amounts.length === 0) return null;
  if (windows.length === reading.windows.length) return reading;
  return { ...reading, windows };
}

export interface ParsedHttpBaseUrl {
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly origin: string;
  readonly pathname: string;
}

/** 解析 http(s) Base URL：返回小写去尾点的 hostname、origin 与 pathname；非 http(s) 或不合法返回 null。 */
export function parseHttpBaseUrl(baseUrl: string | undefined | null): ParsedHttpBaseUrl | null {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!hostname) return null;
    return {
      protocol: parsed.protocol,
      hostname,
      origin: parsed.origin,
      pathname: parsed.pathname.toLowerCase(),
    };
  } catch {
    // 非法 URL 字符串安全返回 null，调用方据此降级跳过。
    return null;
  }
}

/** baseUrl 的小写 host（探针按域命中用）；不合法 URL 返回 null。 */
export function hostOfBaseUrl(baseUrl: string | undefined | null): string | null {
  return parseHttpBaseUrl(baseUrl)?.hostname ?? null;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "api.example.com" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

/** 是否为可安全执行同源中转嗅探的公网 HTTPS 地址（排除 localhost / 局域网 / 非 HTTPS / 占位域名）。 */
export function isPublicHttpsUrl(baseUrl: string | undefined | null): boolean {
  const parsed = parseHttpBaseUrl(baseUrl);
  if (!parsed || parsed.protocol !== "https:") return false;
  return !isPrivateOrLocalHostname(parsed.hostname);
}

/** 浏览器与服务端共享的最小 Provider 视图（同时兼容后端 Provider 与前端 ProviderProfile）。 */
export interface UsageProviderLike {
  readonly id: string;
  readonly type?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly balanceApiKey?: string;
  readonly authMode?: "apiKey" | "oauth" | string;
  readonly presetId?: string;
  readonly oauthFlow?: OAuthFlowId | string;
  readonly oauth?: { readonly flow?: OAuthFlowId | string } | null;
  readonly oauthStatus?: { readonly flow?: string; readonly signedIn?: boolean } | null;
  readonly usageOption?: {
    readonly mode?: "auto" | "custom" | "off";
    readonly enabled?: boolean;
    readonly adapter?: string;
    readonly credentials?: Record<string, string>;
  } | null;
  readonly balanceOption?: {
    readonly enabled?: boolean;
    readonly apiPath?: string;
    readonly resultPath?: string;
  } | null;
}

/** 订阅探针的 flow 命中：已登录以 oauth.flow / oauthStatus.flow 为准，未登录看显式 oauthFlow；
 *  非订阅供应商返回 null。同时兼容后端 Provider 与前端剥离凭证后的 ProviderProfile。 */
export function oauthFlowIdOf(provider: UsageProviderLike): OAuthFlowId | null {
  if (provider.authMode === "oauth" || provider.oauth || provider.oauthFlow || provider.oauthStatus) {
    const raw = provider.oauth?.flow ?? provider.oauthStatus?.flow ?? provider.oauthFlow ?? "";
    return raw ? (raw as OAuthFlowId) : null;
  }
  return null;
}

// ── 探针失败异常 ────────────────────────────────────────────────────────────

export interface UsageProbeErrorOptions {
  readonly retryAfterMs?: number;
  readonly missingField?: string;
}

export class UsageProbeError extends Error {
  readonly failureKind: UsageFailureKind;
  readonly code: UsageFailureCode;
  /** 上游 Retry-After（429/5xx）换算的绝对重试门槛（unix ms）。 */
  readonly retryAfterMs?: number;
  /** code === "missing_credentials" 时指出具体缺失的字段键（如 "apiKey" 或 credentialField.key）。 */
  readonly missingField?: string;

  constructor(
    message: string,
    failureKind: UsageFailureKind,
    code: UsageFailureCode = "unknown",
    opts?: UsageProbeErrorOptions,
  ) {
    super(message);
    this.name = "UsageProbeError";
    this.failureKind = failureKind;
    this.code = code;
    this.retryAfterMs = opts?.retryAfterMs;
    this.missingField = opts?.missingField;
  }
}

/** OAuth 订阅令牌的最小视图（执行器注入 freshSubscriptionCredential 的投影）。 */
export interface UsageOAuthCredentialView {
  readonly access: string;
  /** Codex 家的 chatgpt_account_id（pi 登录时从 access JWT 提取写进凭证）。 */
  readonly accountId?: string;
  /** GitHub Copilot 的 gho_ OAuth 令牌由 pi 存在 refresh 字段。 */
  readonly refresh?: string;
  /** GitHub Enterprise Server 域名（若有）。 */
  readonly enterpriseUrl?: string;
}

// ── 探针元数据（浏览器安全：前端凭据框与能力预解析只依赖这一层） ──────────────────

export interface UsageProbeCredentialField {
  /** usageOption.credentials 的键，映射 settings:providers.usage_field.<key>。 */
  readonly key: string;
  /** 敏感凭据（AK/SK 类）：UI 密文输入。 */
  readonly secret?: boolean;
  /** 必填（缺省 true）：缺失时执行器总闸拦截并返回 missing_credentials。 */
  readonly required?: boolean;
}

export interface UsageProbeMeta {
  /** 探针登记 id（如 "zhipu-coding-plan"）。 */
  readonly id: string;
  /** 探针要求的附加凭据；无需附加凭据的探针省略。 */
  readonly credentialFields?: readonly UsageProbeCredentialField[];
}

export type UsageMode = "auto" | "custom" | "off";

export type UsageRouteKind =
  | "oauth-window"
  | "upstream-unexposed"
  | "first-party"
  | "relay-auto"
  | "local-unexposed"
  | "custom"
  | "off";

export type UsageAdvancedProfile = "none" | "volcengine" | "zhipu" | "openrouter" | "configurable";

/** 单个供应商的用量/余额能力预解析结果（前后端同源，零漂移）。 */
export interface UsageCapability {
  /** 归一化后的查账模式："auto" | "custom" | "off"。 */
  readonly usageMode: UsageMode;
  /** 路由大类（驱动后端调度与前端自动触发）。 */
  readonly routeKind: UsageRouteKind;
  /** 高级设置露出形态（"none" = 零配置项）。 */
  readonly advancedProfile: UsageAdvancedProfile;
  /** 命中的第一方原生余额探针 ID；无匹配为 null。 */
  readonly firstPartyBalanceProbeId: FirstPartyBalanceProbeId | null;
  /** 当前配置是否具备自动静默查询能力（OAuth 已知窗、第一方且无缺失前置凭据、公网中转、或自定义有效路径）。 */
  readonly autoQueryable: boolean;
  /** 自动探测命中的窗口探针元数据；无匹配为 null。 */
  readonly autoWindowProbe: UsageProbeMeta | null;
  /** 当前生效的窗口探针元数据（手动 adapter 优先，否则回落 autoWindowProbe）。 */
  readonly activeWindowProbe: UsageProbeMeta | null;
  /** 窗口轴是否启用（usageMode !== "off"）。 */
  readonly windowAxisEnabled: boolean;
  /** 该供应商是否支持金额轴/自定义余额接口（所有非 OAuth 供应商全协议支持）。 */
  readonly balanceAxisSupported: boolean;
  /** 金额轴当前是否可执行（第一方原生余额或自定义表达式已启用）。 */
  readonly balanceAxisEnabled: boolean;
  /** 目录登记的默认币种（如 "CNY" / "USD"）；自定义供应商为 undefined。 */
  readonly defaultCurrencyCode?: string;
}
