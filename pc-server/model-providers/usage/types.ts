// model-providers/usage/types.ts — 用量/额度读数的统一形状(纯类型 + 纯函数,零运行时依赖;
// 仅 type import foundation/types,探针与 registry 都从这里取共享形状/工具,避免
// 探针 ↔ registry 的运行时环)。
//
// 两条读数轴(形状对齐主流订阅用量面板的趋同抽象:windows + amounts,端点口径调研
// 结论存记忆 subscription-usage-query-landscape):
// - 金额轴(balanceOption 表达式模板):一个数,APP↔PC 共享契约,不在本文件;
// - 窗口轴(本文件):订阅/套餐的百分比多窗口读数,PC-only,由探针(registry + probes/)
//   归一化产出。前端倒计时 = resetsAt − now 纯数学;新鲜度 = fetchedAt 判龄,本期不做
//   常驻轮询(等前端 UI 定型再接调度)。
//
// 窗口 kind 语义(覆盖「不止 5h/周」与「没有 5h 的订阅」):
// - session: 5 小时滚动窗(Claude/Codex/GLM/Kimi/MiniMax 同款)
// - weekly : 7 天周窗
// - monthly: 月窗(自然月或 30 天滚动——GLM MCP 月度、Codex 免费版 30 天、Kimi 月总额度)
// - scoped : 限定单一模型/子系统的同类窗(Fable 模型专属周窗、Kimi 月编程额度),label 标识归属
// - pool   : 命名额度池(同套餐按模型/用途分桶,Gemini 按模型分桶同款)
// 读数里没有的窗口就是该订阅没有的窗口:取不到百分比的桶直接不产出,绝不合成 0%
// (供应商省略百分比的桶是「不可知」,不是「没用」)。

import type { OAuthFlowId, Provider } from "../../foundation/types";

export type UsageWindowKind = "session" | "weekly" | "monthly" | "scoped" | "pool";

export interface UsageWindow {
  readonly kind: UsageWindowKind;
  /** 已用百分比,0–100(经 usagePercent 归一)。 */
  readonly usedPercent: number;
  /** 重置时刻(unix ms);未知省略。 */
  readonly resetsAt?: number;
  /** 窗口时长(分钟);未知省略(scoped/pool 常省)。 */
  readonly windowMinutes?: number;
  /** scoped/pool 的归属标识(如 "Fable"/"MCP");主窗口省略。 */
  readonly label?: string;
}

export type UsageAmountKind = "currency" | "credits";

/** 金额/点数型读数行(订阅超额池、Codex Credits 等;金额轴的通用表达式余额不经此形状)。 */
export interface UsageAmount {
  readonly kind: UsageAmountKind;
  /** 剩余金额/点数;该口径缺失时省略(如 Claude 超额池只报 spent/limit)。 */
  readonly balance?: number;
  readonly spent?: number;
  readonly spendLimit?: number;
  /** 限额口径的已用百分比,0–100。 */
  readonly usedPercent?: number;
  /** currency 的 ISO 4217 币种("CNY"/"USD");credits 省略。 */
  readonly currencyCode?: string;
  /** credits 无限标志(Codex credits.unlimited)。 */
  readonly unlimited?: boolean;
  /** 同读数内多行时的区分标识(展示用,如 "超额用量")。 */
  readonly label?: string;
}

/** 探针产出的读数主体;probeId/fetchedAt 由执行器盖戳,探针不填。 */
export interface UsageProbeResult {
  readonly windows?: UsageWindow[];
  readonly amounts?: UsageAmount[];
  /** 套餐档位(Codex plan_type / GLM level),展示用。 */
  readonly planType?: string;
  /** 原始响应预览(诊断用;截断由执行器统一做)。 */
  readonly preview?: string;
}

export interface UsageReading extends UsageProbeResult {
  readonly windows: UsageWindow[];
  readonly amounts: UsageAmount[];
  /** 产出该读数的探针 id(registry 登记名)。 */
  readonly probeId: string;
  /** 执行器盖戳的取数时刻(unix ms)。 */
  readonly fetchedAt: number;
}

export const USAGE_SESSION_MINUTES = 300;
export const USAGE_WEEKLY_MINUTES = 10080;
export const USAGE_MONTHLY_MINUTES = 43200;

/** 百分比归一:非有限值返回 null(调用方跳过该窗口/行,不合成 0%),有限值 clamp 到 0–100。 */
export function usagePercent(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

/** 供应商报「剩余百分比」时反转为已用(MiniMax coding_plan 同款口径)。 */
export function remainingToUsedPercent(remaining: number): number | null {
  return usagePercent(100 - remaining);
}

/** 重置时刻归一(unix ms):秒(<1e10)/毫秒数值、数字串、ISO 串皆收;0/负值(无重置的
 * 哨兵,如火山 -1、agy 零值时间)与不可解析值返回 null。1e10 分界与上游各家实报口径
 * 对齐:毫秒时间戳最早 2001-09(>1e10),秒级最晚 2286-11(<1e10)。 */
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

/** 读数判龄:fetch 后 maxAgeMs 内视为新鲜(刷新调度/展示条件用);now 注入便于测试。 */
export function usageReadingFresh(reading: Pick<UsageReading, "fetchedAt">, maxAgeMs: number, now: number): boolean {
  return now - reading.fetchedAt < maxAgeMs;
}

/** baseUrl 的小写 host(探针按域命中用);不合法 URL 返回 null。 */
export function hostOfBaseUrl(baseUrl: string): string | null {
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** 订阅探针的 flow 命中:已登录以 oauth.flow 为准,未登录(尚无凭据)看显式
 *  oauthFlow 字段——登录前也让探针命中,查询时给出「请先登录」而不是「没有读数」。
 *  apiKey 供应商(无任何 oauth 形迹)返回 null。 */
export function oauthFlowIdOf(provider: Provider): OAuthFlowId | null {
  if (provider.authMode === "oauth" || provider.oauth || provider.oauthFlow) {
    return provider.oauth?.flow ?? provider.oauthFlow ?? null;
  }
  return null;
}

// ── 探针失败通道 ────────────────────────────────────────────────────────────
// 瞬时/确定性二分(主流面板的同款约定):
// - transient:网络/超时/上游 5xx/429——调用方保留上次成功读数并允许重试;
// - unavailable:干净的「查不到」——订阅未开通/凭据类型不符/探针不支持,透出文案
//   即可,不当错误吓人(如智谱按量账户查套餐 → 引导走金额轴)。

export type UsageFailureKind = "transient" | "unavailable";

export class UsageProbeError extends Error {
  readonly failureKind: UsageFailureKind;
  /** 上游 Retry-After(429/5xx)换算的重试门槛(unix ms),执行器写入读数缓存元数据。 */
  readonly retryAfterMs?: number;

  constructor(message: string, failureKind: UsageFailureKind, retryAfterMs?: number) {
    super(message);
    this.name = "UsageProbeError";
    this.failureKind = failureKind;
    this.retryAfterMs = retryAfterMs;
  }
}

/** OAuth 订阅令牌的最小视图(执行器注入 freshSubscriptionCredential 的投影;探针经
 *  ctx.oauthCredential 取令牌,不触碰凭据存储——可测性与「刷新权唯一在核心」双收)。 */
export interface UsageOAuthCredentialView {
  readonly access: string;
  /** Codex 家的 chatgpt_account_id(pi 登录时从 access JWT 提取写进凭证)。 */
  readonly accountId?: string;
}

// ── 探针元数据(浏览器安全:前端下拉/凭据输入框渲染只依赖这一层,不 import fetch 实现)──

/** 探针附加凭据字段声明:UI 按 key 渲染输入框写入 usageOption.credentials。 */
export interface UsageProbeCredentialField {
  /** usageOption.credentials 的键。全局唯一,并按约定映射文案键
   *  settings:providers.usage_field.<key>(智谱团队 org/project、火山 AK/SK 同款)。 */
  readonly key: string;
  /** 敏感凭据(AK/SK 类):UI 密文输入。 */
  readonly secret?: boolean;
  /** 必填(缺省 true):缺省时探针自己返回 unavailable 引导补全。 */
  readonly required?: boolean;
}

export interface UsageProbeMeta {
  /** 探针登记 id(如 "zhipu-coding-plan");展示名按约定映射
   *  settings:providers.usage_probe.<id 中 - 换 _>。 */
  readonly id: string;
  /** 探针要求的附加凭据;无需附加凭据的探针省略。 */
  readonly credentialFields?: readonly UsageProbeCredentialField[];
}
