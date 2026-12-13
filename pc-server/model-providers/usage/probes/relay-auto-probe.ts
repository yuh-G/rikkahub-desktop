// model-providers/usage/probes/relay-auto-probe.ts — 同源第三方中转站静默瀑布流嗅探引擎。
//
// 适用对象：未知公网 HTTPS 第三方中转站（含 钠API naapi.cc、自定义供应商，以及借预置卡改填中转 URL 的行）。
// 安全与噪音纪律：
// 1. 仅限公网 HTTPS 同源请求（isPublicHttpsUrl），redirect:"error"，试探单步 5s 超时；
// 2. 试探请求携带 suppressFailureLog:true，未命中 404/405 绝不污染「统计日志」页；
// 3. 进程内按 `${origin}|${sha256(apiKey).slice(0,12)}` 缓存已识别协议（TTL 30 分钟），
//    内存中永不存明文 Key，命中后后续刷新只发 1 次精确请求（none 0 次）；
// 4. 经典 OneAPI Billing 严格守卫 0 < hard_limit_usd < 1_000_000，拦截 NewAPI 1 亿假无限额占位。

import { createHash } from "node:crypto";
import type { Provider } from "../../../foundation/types";
import { providerCustomHeaderRecords } from "../../index";
import { usageHttpFailure, type UsageHttpResponse } from "../http";
import { asFiniteNumber, isRecord, nonEmptyString, requireProviderApiKey } from "../parse-utils";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  isPublicHttpsUrl,
  parseHttpBaseUrl,
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type DetectedRelayProtocol,
  type UsageAmount,
  type UsageProbeResult,
  type UsageWindow,
  type UsageWindowKind,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

export const RELAY_AUTO_PROBE_ID = "relay-auto";

const NEWAPI_QUOTA_UNIT = 500_000;
const ONEAPI_FAKE_UNLIMITED_THRESHOLD = 1_000_000;
const RELAY_PROBE_TIMEOUT_MS = 5_000;
const RELAY_CACHED_TIMEOUT_MS = 12_000;
const RELAY_CACHE_TTL_MS = 30 * 60_000;

type CachedRelayProtocol = DetectedRelayProtocol | "none";

interface CachedProtocolEntry {
  readonly kind: CachedRelayProtocol;
  readonly cachedAt: number;
}

const protocolCache = new Map<string, CachedProtocolEntry>();
const providerCacheKeys = new Map<string, Set<string>>();

function cacheKeyOf(origin: string, apiKey: string): string {
  const digest = createHash("sha256").update(apiKey, "utf8").digest("hex").slice(0, 12);
  return `${origin}|${digest}`;
}

function readCachedProtocol(key: string, now: number): CachedRelayProtocol | null {
  const entry = protocolCache.get(key);
  if (!entry) return null;
  if (now - entry.cachedAt >= RELAY_CACHE_TTL_MS) {
    protocolCache.delete(key);
    return null;
  }
  return entry.kind;
}

function writeCachedProtocol(providerId: string, key: string, kind: CachedRelayProtocol, now: number): void {
  protocolCache.set(key, { kind, cachedAt: now });
  if (providerId) {
    let keys = providerCacheKeys.get(providerId);
    if (!keys) {
      keys = new Set();
      providerCacheKeys.set(providerId, keys);
    }
    keys.add(key);
  }
}

/** 失效中转站协议指纹缓存（配置变更/删除供应商/备份恢复时由 executor.ts 联动调用）。 */
export function invalidateRelayProtocolCache(providerId?: string): void {
  if (!providerId) {
    protocolCache.clear();
    providerCacheKeys.clear();
    return;
  }
  const keys = providerCacheKeys.get(providerId);
  if (!keys) return;
  for (const key of keys) protocolCache.delete(key);
  providerCacheKeys.delete(providerId);
}

function relayHeaders(provider: Provider, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  for (const header of providerCustomHeaderRecords(provider)) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  return headers;
}

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

type ProbeStepOutcome =
  | { readonly matched: true; readonly result: UsageProbeResult }
  | { readonly matched: false; readonly sawTransient?: boolean };

async function tryNewApiSystemToken(
  origin: string,
  accessToken: string,
  userId: string,
  ctx: UsageProbeContext,
): Promise<UsageProbeResult> {
  const response = await ctx.http(`${origin}/api/user/self`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "New-Api-User": userId,
      Accept: "application/json",
    },
    timeoutMs: RELAY_CACHED_TIMEOUT_MS,
    logKind: "provider:balance",
  });
  if (!response.ok) {
    throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
  }
  if (!isRecord(response.json) || !isRecord(response.json.data)) {
    throw new UsageProbeError("NewAPI /api/user/self 响应格式异常", "unavailable", "parse_error");
  }
  const quota = asFiniteNumber(response.json.data.quota);
  if (quota === null) {
    throw new UsageProbeError("NewAPI /api/user/self 响应缺少 quota 字段", "unavailable", "parse_error");
  }
  const usedQuota = asFiniteNumber(response.json.data.used_quota);
  return {
    amounts: [
      {
        kind: "currency",
        balance: quota / NEWAPI_QUOTA_UNIT,
        ...(usedQuota !== null ? { spent: usedQuota / NEWAPI_QUOTA_UNIT } : {}),
        labelKey: "wallet",
      },
    ],
    detectedProtocol: "newapi",
    preview: response.text,
  };
}

async function tryNewApiTokenUsage(
  origin: string,
  headers: Record<string, string>,
  ctx: UsageProbeContext,
  knownProtocol: boolean,
): Promise<ProbeStepOutcome> {
  let response: UsageHttpResponse;
  try {
    response = await ctx.http(`${origin}/api/usage/token/`, {
      headers,
      timeoutMs: knownProtocol ? RELAY_CACHED_TIMEOUT_MS : RELAY_PROBE_TIMEOUT_MS,
      logKind: "provider:balance",
      suppressFailureLog: !knownProtocol,
    });
  } catch (err) {
    if (knownProtocol) throw err;
    if (err instanceof UsageProbeError && err.failureKind === "transient") {
      return { matched: false, sawTransient: true };
    }
    return { matched: false };
  }

  if (response.status === 401 && isRecord(response.json) && ("code" in response.json || "message" in response.json)) {
    throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
  }
  if (!response.ok) {
    if (knownProtocol) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    return { matched: false };
  }
  if (
    !isRecord(response.json) ||
    response.json.code !== true ||
    !isRecord(response.json.data) ||
    !("unlimited_quota" in response.json.data || "total_available" in response.json.data)
  ) {
    return { matched: false };
  }

  const data = response.json.data;
  const amounts: UsageAmount[] = [];

  if (isRecord(data.user_quota)) {
    const walletAvail = asFiniteNumber(data.user_quota.total_available);
    if (walletAvail !== null) {
      const walletUsed = asFiniteNumber(data.user_quota.total_used);
      amounts.push({
        kind: "currency",
        balance: walletAvail / NEWAPI_QUOTA_UNIT,
        ...(walletUsed !== null ? { spent: walletUsed / NEWAPI_QUOTA_UNIT } : {}),
        labelKey: "wallet",
      });
    }
  }

  if (data.unlimited_quota === false) {
    const avail = asFiniteNumber(data.total_available);
    if (avail !== null) {
      const used = asFiniteNumber(data.total_used);
      const granted = asFiniteNumber(data.total_granted);
      const usedPct =
        used !== null && granted !== null && granted > 0 ? usagePercent((used / granted) * 100) : null;
      amounts.push({
        kind: "currency",
        balance: avail / NEWAPI_QUOTA_UNIT,
        ...(used !== null ? { spent: used / NEWAPI_QUOTA_UNIT } : {}),
        ...(granted !== null && granted > 0 ? { spendLimit: granted / NEWAPI_QUOTA_UNIT } : {}),
        ...(usedPct !== null ? { usedPercent: usedPct } : {}),
        labelKey: "token_quota",
      });
    }
  }

  if (amounts.length === 0) {
    throw new UsageProbeError(
      "当前中转站令牌为无限额度，在站点开启「允许查询用户额度」或在高级设置配置系统访问令牌后可显示账户余额",
      "unavailable",
      "unlimited_token",
    );
  }

  return {
    matched: true,
    result: {
      amounts,
      detectedProtocol: "newapi",
      preview: response.text,
    },
  };
}

function parseSub2ApiWindowKind(raw: unknown): { kind: UsageWindowKind; windowMinutes?: number } {
  const key = String(raw ?? "").trim().toLowerCase();
  if (key === "session" || key === "5h" || key === "rolling" || key === "five_hour") {
    return { kind: "session", windowMinutes: USAGE_SESSION_MINUTES };
  }
  if (key === "weekly" || key === "week" || key === "7d") {
    return { kind: "weekly", windowMinutes: USAGE_WEEKLY_MINUTES };
  }
  if (key === "monthly" || key === "month" || key === "30d") {
    return { kind: "monthly", windowMinutes: USAGE_MONTHLY_MINUTES };
  }
  return { kind: "pool" };
}

async function trySub2ApiUsage(
  origin: string,
  headers: Record<string, string>,
  ctx: UsageProbeContext,
  knownProtocol: boolean,
): Promise<ProbeStepOutcome> {
  let response: UsageHttpResponse;
  try {
    response = await ctx.http(`${origin}/v1/usage`, {
      headers,
      timeoutMs: knownProtocol ? RELAY_CACHED_TIMEOUT_MS : RELAY_PROBE_TIMEOUT_MS,
      logKind: "provider:usage",
      suppressFailureLog: !knownProtocol,
    });
  } catch (err) {
    if (knownProtocol) throw err;
    if (err instanceof UsageProbeError && err.failureKind === "transient") {
      return { matched: false, sawTransient: true };
    }
    return { matched: false };
  }

  if (!response.ok) {
    if (knownProtocol) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    return { matched: false };
  }
  if (!isRecord(response.json)) return { matched: false };

  const root = isRecord(response.json.data) ? response.json.data : response.json;
  const hasRemaining = asFiniteNumber(root.remaining) !== null || asFiniteNumber(root.balance) !== null;
  const hasQuota = isRecord(root.quota);
  const hasWindows = Array.isArray(root.windows);
  if (!hasRemaining && !hasQuota && !hasWindows) return { matched: false };

  const windows: UsageWindow[] = [];
  const amounts: UsageAmount[] = [];
  const currencyCode = nonEmptyString(root.currency) ?? nonEmptyString(root.unit) ?? undefined;
  const planType = nonEmptyString(root.planName) ?? nonEmptyString(root.plan_name) ?? nonEmptyString(root.plan_type) ?? undefined;

  if (Array.isArray(root.windows)) {
    for (const item of root.windows) {
      if (!isRecord(item)) continue;
      const rawPct =
        asFiniteNumber(item.usedPercent) ??
        asFiniteNumber(item.used_percent) ??
        asFiniteNumber(item.percent) ??
        asFiniteNumber(item.utilization);
      const usedPercent = rawPct !== null ? usagePercent(rawPct) : null;
      if (usedPercent === null) continue;
      const { kind, windowMinutes } = parseSub2ApiWindowKind(item.kind ?? item.name ?? item.window);
      const resetsAt = parseUsageResetTimestamp(item.resetsAt ?? item.resets_at ?? item.reset_at);
      const label = nonEmptyString(item.label);
      windows.push({
        kind,
        usedPercent,
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
        ...(label ? { label } : {}),
        ...(resetsAt !== null ? { resetsAt } : {}),
      });
    }
  }

  if (isRecord(root.quota)) {
    const limit = asFiniteNumber(root.quota.limit);
    const used = asFiniteNumber(root.quota.used);
    if (limit !== null && limit > 0 && used !== null) {
      const usedPct = usagePercent((used / limit) * 100);
      const resetsAt = parseUsageResetTimestamp(root.quota.resetsAt ?? root.quota.resets_at ?? root.resetsAt);
      const quotaCurrency = nonEmptyString(root.quota.currency) ?? nonEmptyString(root.quota.unit) ?? currencyCode;
      if (windows.length === 0 && usedPct !== null && !quotaCurrency) {
        const { kind, windowMinutes } = parseSub2ApiWindowKind(root.quota.period ?? root.quota.window);
        windows.push({
          kind,
          usedPercent: usedPct,
          ...(windowMinutes !== undefined ? { windowMinutes } : {}),
          ...(resetsAt !== null ? { resetsAt } : {}),
        });
      } else {
        amounts.push({
          kind: "currency",
          balance: Math.max(0, limit - used),
          spent: used,
          spendLimit: limit,
          ...(usedPct !== null ? { usedPercent: usedPct } : {}),
          ...(quotaCurrency ? { currencyCode: quotaCurrency } : {}),
          ...(resetsAt !== null ? { resetsAt } : {}),
          labelKey: "token_quota",
        });
      }
    }
  }

  const remaining = asFiniteNumber(root.remaining) ?? asFiniteNumber(root.balance);
  if (remaining !== null && remaining >= 0 && amounts.length === 0) {
    amounts.push({
      kind: "currency",
      balance: remaining,
      ...(currencyCode ? { currencyCode } : {}),
      labelKey: "wallet",
    });
  }

  if (windows.length === 0 && amounts.length === 0) return { matched: false };

  return {
    matched: true,
    result: {
      ...(windows.length > 0 ? { windows } : {}),
      ...(amounts.length > 0 ? { amounts } : {}),
      ...(planType ? { planType } : {}),
      detectedProtocol: "sub2api",
      preview: response.text,
    },
  };
}

async function tryClassicOneApiBilling(
  origin: string,
  baseUrl: string,
  headers: Record<string, string>,
  ctx: UsageProbeContext,
  knownProtocol: boolean,
): Promise<ProbeStepOutcome> {
  const trimmedBase = baseUrl.trim().replace(/\/+$/, "");
  const billingBase = /\/v1$/i.test(trimmedBase) ? trimmedBase : `${origin}/v1`;
  let subRes: UsageHttpResponse;
  try {
    subRes = await ctx.http(`${billingBase}/dashboard/billing/subscription`, {
      headers,
      timeoutMs: knownProtocol ? RELAY_CACHED_TIMEOUT_MS : RELAY_PROBE_TIMEOUT_MS,
      logKind: "provider:balance",
      suppressFailureLog: !knownProtocol,
    });
  } catch (err) {
    if (knownProtocol) throw err;
    if (err instanceof UsageProbeError && err.failureKind === "transient") {
      return { matched: false, sawTransient: true };
    }
    return { matched: false };
  }

  if (!subRes.ok) {
    if (knownProtocol) {
      throw usageHttpFailure(subRes.status, subRes.text, subRes.headers.get("retry-after"), ctx.now());
    }
    return { matched: false };
  }
  if (!isRecord(subRes.json)) return { matched: false };

  const hardLimit =
    asFiniteNumber(subRes.json.hard_limit_usd) ?? asFiniteNumber(subRes.json.system_hard_limit_usd);
  // 严格拦截 <= 0 或 >= 1,000,000（如 NewAPI 无限额令牌的 100,000,000 假占位值）。
  if (hardLimit === null || hardLimit <= 0 || hardLimit >= ONEAPI_FAKE_UNLIMITED_THRESHOLD) {
    return { matched: false };
  }

  const now = ctx.now();
  const startDate = formatUtcDate(now - 90 * 86_400_000);
  const endDate = formatUtcDate(now + 86_400_000);
  let usageRes: UsageHttpResponse;
  try {
    usageRes = await ctx.http(
      `${billingBase}/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
      {
        headers,
        timeoutMs: RELAY_CACHED_TIMEOUT_MS,
        logKind: "provider:balance",
        suppressFailureLog: !knownProtocol,
      },
    );
  } catch (err) {
    if (knownProtocol) throw err;
    if (err instanceof UsageProbeError && err.failureKind === "transient") {
      return { matched: false, sawTransient: true };
    }
    return { matched: false };
  }

  const totalUsageCents = usageRes.ok && isRecord(usageRes.json) ? asFiniteNumber(usageRes.json.total_usage) : null;
  if (totalUsageCents === null) return { matched: false };

  const spent = Math.max(0, totalUsageCents / 100);
  const balance = Math.max(0, hardLimit - spent);
  const usedPct = usagePercent((spent / hardLimit) * 100);

  return {
    matched: true,
    result: {
      amounts: [
        {
          kind: "currency",
          balance,
          spent,
          spendLimit: hardLimit,
          ...(usedPct !== null ? { usedPercent: usedPct } : {}),
          currencyCode: "USD",
          labelKey: "wallet",
        },
      ],
      detectedProtocol: "oneapi",
      preview: subRes.text,
    },
  };
}

export const relayAutoProbe: UsageProbe = {
  meta: { id: RELAY_AUTO_PROBE_ID },
  matches: (provider) => provider.authMode !== "oauth" && isPublicHttpsUrl(provider.baseUrl),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!isPublicHttpsUrl(provider.baseUrl)) {
      throw new UsageProbeError("本地或非 HTTPS 端点不自动嗅探额度接口", "unavailable", "not_supported");
    }
    const parsed = parseHttpBaseUrl(provider.baseUrl)!;
    const { origin } = parsed;
    const creds = provider.usageOption?.credentials ?? {};
    const newapiToken = String(creds.newapi_access_token ?? "").trim();
    const newapiUserId = String(creds.newapi_user_id ?? "").trim();

    // 用户已配置 NewAPI 系统访问令牌与 User ID → 直查 /api/user/self 账户钱包。
    if (newapiToken && newapiUserId) {
      return tryNewApiSystemToken(origin, newapiToken, newapiUserId, ctx);
    }

    const apiKey = requireProviderApiKey(provider, provider.name || "供应商");
    const headers = relayHeaders(provider, apiKey);
    const now = ctx.now();
    const key = cacheKeyOf(origin, apiKey);
    const cached = readCachedProtocol(key, now);

    // 命中缓存协议时跳过瀑布流直打对应端点；手动 force 刷新可穿透 "none" 缓存重探。
    if (cached === "none" && ctx.force !== true) {
      throw new UsageProbeError("该供应商未检测到标准额度接口", "unavailable", "not_supported");
    }
    if (cached === "newapi") {
      const res = await tryNewApiTokenUsage(origin, headers, ctx, true);
      if (res.matched) return res.result;
    } else if (cached === "sub2api") {
      const res = await trySub2ApiUsage(origin, headers, ctx, true);
      if (res.matched) return res.result;
    } else if (cached === "oneapi") {
      const res = await tryClassicOneApiBilling(origin, provider.baseUrl, headers, ctx, true);
      if (res.matched) return res.result;
    }

    let sawTransient = false;

    // 1) NewAPI / VoAPI / Veloera
    try {
      const newapi = await tryNewApiTokenUsage(origin, headers, ctx, false);
      if (newapi.matched) {
        writeCachedProtocol(provider.id, key, "newapi", now);
        return newapi.result;
      }
      if (newapi.sawTransient) sawTransient = true;
    } catch (err) {
      if (err instanceof UsageProbeError && err.code === "unlimited_token") {
        // 已确认为 NewAPI 站点，记缓存以便前端露出系统令牌选填框且不浪费后续探测。
        writeCachedProtocol(provider.id, key, "newapi", now);
      }
      throw err;
    }

    // 2) Sub2API
    const sub2api = await trySub2ApiUsage(origin, headers, ctx, false);
    if (sub2api.matched) {
      writeCachedProtocol(provider.id, key, "sub2api", now);
      return sub2api.result;
    }
    if (sub2api.sawTransient) sawTransient = true;

    // 3) Classic OneAPI / OpenAI Billing（严格守卫 < 1,000,000）
    const oneapi = await tryClassicOneApiBilling(origin, provider.baseUrl, headers, ctx, false);
    if (oneapi.matched) {
      writeCachedProtocol(provider.id, key, "oneapi", now);
      return oneapi.result;
    }
    if (oneapi.sawTransient) sawTransient = true;

    if (sawTransient) {
      throw new UsageProbeError("中转站额度接口探测超时，请稍后重试", "transient", "network");
    }

    writeCachedProtocol(provider.id, key, "none", now);
    throw new UsageProbeError("该供应商未检测到标准额度接口", "unavailable", "not_supported");
  },
};
