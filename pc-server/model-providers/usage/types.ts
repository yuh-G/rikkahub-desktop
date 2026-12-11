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
  /** 专有名词归属标识（如模型名 "Opus" / "Sonnet" / "Fable" / "MCP"），原样展示。 */
  readonly label?: string;
  /** 可本地化归属键（映射 settings:providers.usage_window_label.<key>，如 "monthly_code"）。 */
  readonly labelKey?: string;
}

export type UsageAmountKind = "currency" | "credits";

/** 金额/点数型读数行（预付钱包余额、订阅超额池、Codex Credits 等）。 */
export interface UsageAmount {
  readonly kind: UsageAmountKind;
  /** 剩余金额/点数；该口径缺失时省略（如 Claude 超额池只报 spent/spendLimit）。 */
  readonly balance?: number;
  readonly spent?: number;
  readonly spendLimit?: number;
  /** 限额口径的已用百分比，0–100。 */
  readonly usedPercent?: number;
  /** currency 的 ISO 4217 币种（"CNY" / "USD"）；未知或 credits 省略，前端不虚构 USD。 */
  readonly currencyCode?: string;
  /** credits 无限标志（Codex credits.unlimited）。 */
  readonly unlimited?: boolean;
  /** 周期重置时刻（unix ms，如月度消费上限重置）；未知省略。 */
  readonly resetsAt?: number;
  /** 专有区分标识（原样展示）。 */
  readonly label?: string;
  /** 可本地化区分键（映射 settings:providers.usage_amount_label.<key>，如 "overage" / "wallet"）。 */
  readonly labelKey?: string;
}

/** 探针产出的读数主体；probeId / fetchedAt 由执行器盖戳，探针不填。 */
export interface UsageProbeResult {
  readonly windows?: UsageWindow[];
  readonly amounts?: UsageAmount[];
  /** 套餐档位（Codex plan_type / GLM level / Volcengine Agent Plan），展示用。 */
  readonly planType?: string;
  /** 原始响应预览（诊断用；截断由执行器统一做）。 */
  readonly preview?: string;
}

export interface UsageReading extends UsageProbeResult {
  readonly windows: UsageWindow[];
  readonly amounts: UsageAmount[];
  /** 产出该读数的主探针 id（窗口轴优先，仅金额轴时为 balance-expression）。 */
  readonly probeId: string;
  /** 执行器盖戳的取数时刻（unix ms）。 */
  readonly fetchedAt: number;
}

export type UsageAxis = "all" | "windows" | "balance";

export type UsageFailureKind = "transient" | "unavailable";

export type UsageFailureCode =
  | "not_configured"
  | "not_signed_in"
  | "missing_credentials"
  | "auth_rejected"
  | "no_plan"
  | "not_implemented"
  | "rate_limited"
  | "network"
  | "upstream_error"
  | "invalid_expression"
  | "parse_error"
  | "unknown";

/** 部分失败明细，挂在成功读数上（例如智谱钱包成功但套餐查询失败）。 */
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
 *  - unavailable: 确定性不可用（未登录/缺凭据/无套餐/鉴权被拒/暂未接入），立即清空旧读数 */
export interface UsageSnapshot {
  readonly providerId: string;
  readonly status: UsageSnapshotStatus;
  readonly reading: UsageReadingWithNotes | null;
  readonly failure: UsageFailureInfo | null;
  readonly updatedAt: number;
}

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

/** 供应商报「剩余百分比」时反转为已用（MiniMax coding_plan 同款口径）。 */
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

/** baseUrl 的小写 host（探针按域命中用）；不合法 URL 返回 null。 */
export function hostOfBaseUrl(baseUrl: string | undefined | null): string | null {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** 浏览器与服务端共享的最小 Provider 视图（同时兼容后端 Provider 与前端 ProviderProfile）。 */
export interface UsageProviderLike {
  readonly id: string;
  readonly type?: string;
  readonly baseUrl?: string;
  readonly authMode?: "apiKey" | "oauth" | string;
  readonly presetId?: string;
  readonly oauthFlow?: OAuthFlowId | string;
  readonly oauth?: { readonly flow?: OAuthFlowId | string } | null;
  readonly oauthStatus?: { readonly flow?: string; readonly signedIn?: boolean } | null;
  readonly usageOption?: {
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
}

// ── 探针元数据（浏览器安全：前端下拉、凭据框与能力预解析只依赖这一层） ──────────

export interface UsageProbeCredentialField {
  /** usageOption.credentials 的键，映射 settings:providers.usage_field.<key>。 */
  readonly key: string;
  /** 敏感凭据（AK/SK 类）：UI 密文输入。 */
  readonly secret?: boolean;
  /** 必填（缺省 true）：缺失时执行器总闸拦截并返回 missing_credentials。 */
  readonly required?: boolean;
}

export interface UsageProbeMeta {
  /** 探针登记 id（如 "zhipu-coding-plan"）；展示名映射 settings:providers.usage_probe.<id 中 - 换 _>。 */
  readonly id: string;
  /** 探针要求的附加凭据；无需附加凭据的探针省略。 */
  readonly credentialFields?: readonly UsageProbeCredentialField[];
  /** 是否仅为占位登记位（Copilot/Grok 暂未接入，便于前端做降级提示）。 */
  readonly placeholder?: boolean;
}

/** 单个供应商的用量/余额能力预解析结果（前后端同源，零漂移）。 */
export interface UsageCapability {
  /** 自动探测命中的窗口探针元数据；无匹配为 null。 */
  readonly autoWindowProbe: UsageProbeMeta | null;
  /** 当前生效的窗口探针元数据（手动 adapter 优先，否则回落 autoWindowProbe）。 */
  readonly activeWindowProbe: UsageProbeMeta | null;
  /** 窗口轴是否启用（usageOption.enabled !== false）。 */
  readonly windowAxisEnabled: boolean;
  /** 该供应商是否支持金额轴表达式余额（非 OAuth 且 OpenAI-compatible）。 */
  readonly balanceAxisSupported: boolean;
  /** 金额轴当前是否已配置且可立即执行。 */
  readonly balanceAxisEnabled: boolean;
  /** 目录登记的默认币种（如 "CNY" / "USD"）；自定义供应商为 undefined。 */
  readonly defaultCurrencyCode?: string;
}
