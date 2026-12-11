// model-providers/usage/executor.ts — 用量读数执行器与内存快照存储：
// 解析探针 → 并行执行两轴 → 合并并盖戳 → 瞬时故障保旧降级（stale + 过期窗剔除）→
// 单飞合并（single-flight）+ 代际守卫（generation）→ SSE 增量广播。
//
// 核心不变量：
// 1. 窗口轴与金额轴在 axis === "all" 时通过 Promise.all 并行拉取，互不阻塞；
//    也支持 axis === "windows" / "balance" 按轴定向刷新。
// 2. 瞬时失败（transient：网络/超时/429/5xx）保留宽限期内的上次成功读数并剔除已过重置点的窗口
//    （status = "stale"），避免状态栏/设置页闪烁；确定性失败（unavailable：未登录/缺凭据/
//    鉴权被拒/无套餐）立即清旧读数（status = "unavailable"），绝不让过期数值复活。
// 3. 配置/凭据/登录态变更或删除供应商时调用 invalidateProviderUsage，递增代际号使所有
//    飞行中的旧请求自动作废，彻底杜绝跨账号/跨配置串台。
// 4. 非强制刷新（force: false，供未来状态栏/定时调度）自动遵守 Retry-After 与 maxAgeMs 门控；
//    用户主动点击刷新（force: true）穿透门控但仍共享同轴单飞请求。

import { textBody } from "../index";
import type { Provider } from "../../foundation/types";
import { freshSubscriptionCredential } from "../auth/resolve";
import { usageFetchJsonIn, type UsageHttp } from "./http";
import {
  resolveWindowProbeIn,
  usageEnabledFor,
  USAGE_WINDOW_PROBES,
  type UsageProbe,
  type UsageProbeContext,
} from "./registry";
import {
  expressionBalanceApplicable,
  expressionBalanceProbe,
  EXPRESSION_BALANCE_PROBE_ID,
} from "./probes/expression-balance";
import {
  createIdleUsageSnapshot,
  pruneExpiredWindows,
  UsageProbeError,
  usageReadingFresh,
  USAGE_RATE_LIMITED_STALE_MAX_AGE_MS,
  USAGE_STALE_MAX_AGE_MS,
  type UsageAxis,
  type UsageFailureInfo,
  type UsageOAuthCredentialView,
  type UsageProbeResult,
  type UsageReadingFailureNote,
  type UsageReadingWithNotes,
  type UsageSnapshot,
} from "./types";

export interface UsageExecutorDeps {
  readonly probes: readonly UsageProbe[];
  readonly http: UsageHttp;
  readonly now: () => number;
  /** OAuth 订阅令牌解析（默认绑 freshSubscriptionCredential；测试注入假令牌）。 */
  readonly oauthCredential: (provider: Provider) => Promise<UsageOAuthCredentialView>;
}

interface ProbeOutcome {
  readonly probeId: string;
  readonly result: UsageProbeResult | null;
  readonly error: UsageProbeError | null;
}

function normalizeProbeError(err: unknown): UsageProbeError {
  if (err instanceof UsageProbeError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new UsageProbeError(message, "unavailable", "unknown");
}

function checkProbeCredentials(probe: UsageProbe, provider: Provider): UsageProbeError | null {
  for (const field of probe.meta.credentialFields ?? []) {
    if (field.required === false) continue;
    if (!String(provider.usageOption?.credentials?.[field.key] ?? "").trim()) {
      return new UsageProbeError(
        `套餐查询缺少凭据（${field.key}）`,
        "unavailable",
        "missing_credentials",
        { missingField: field.key },
      );
    }
  }
  return null;
}

async function runProbe(
  probe: UsageProbe,
  provider: Provider,
  ctx: UsageProbeContext,
): Promise<ProbeOutcome> {
  const credentialError = checkProbeCredentials(probe, provider);
  if (credentialError) {
    return { probeId: probe.meta.id, result: null, error: credentialError };
  }
  try {
    return { probeId: probe.meta.id, result: await probe.fetch(provider, ctx), error: null };
  } catch (err) {
    return { probeId: probe.meta.id, result: null, error: normalizeProbeError(err) };
  }
}

/** 纯执行入口（无缓存副作用；测试通过 *In 注入假探针与假 HTTP）。
 *  - axis = "all"     : 窗口轴与金额轴并行拉取，部分失败挂 failures，全失败抛主诉错误（窗口优先）。
 *  - axis = "windows" : 仅拉取窗口轴探针。
 *  - axis = "balance" : 仅拉取金额轴表达式余额。 */
export async function fetchProviderUsageIn(
  provider: Provider,
  deps: UsageExecutorDeps,
  axis: UsageAxis = "all",
): Promise<UsageReadingWithNotes> {
  const ctx: UsageProbeContext = { http: deps.http, now: deps.now, oauthCredential: deps.oauthCredential };
  const runWindows = axis === "all" || axis === "windows";
  const runBalance = axis === "all" || axis === "balance";

  const windowProbe = runWindows && usageEnabledFor(provider) ? resolveWindowProbeIn(provider, deps.probes) : null;
  const shouldRunBalance = runBalance && expressionBalanceApplicable(provider);

  const tasks: Array<Promise<{ kind: "window" | "balance"; outcome: ProbeOutcome }>> = [];
  if (windowProbe) {
    tasks.push(runProbe(windowProbe, provider, ctx).then((outcome) => ({ kind: "window", outcome })));
  }
  if (shouldRunBalance) {
    tasks.push(runProbe(expressionBalanceProbe, provider, ctx).then((outcome) => ({ kind: "balance", outcome })));
  }

  if (tasks.length === 0) {
    throw new UsageProbeError(
      axis === "windows" ? "该供应商没有可用的套餐额度探针" : "该供应商没有可用的用量读数",
      "unavailable",
      "not_configured",
    );
  }

  const settled = await Promise.all(tasks);
  const windowOutcome = settled.find((item) => item.kind === "window")?.outcome;
  const balanceOutcome = settled.find((item) => item.kind === "balance")?.outcome;
  const outcomes = settled.map((item) => item.outcome);

  const succeeded = outcomes.filter((outcome) => outcome.result !== null);
  const failed = outcomes.filter((outcome) => outcome.error !== null);
  if (succeeded.length === 0) {
    // 窗口轴错误优先作为主诉
    throw (windowOutcome?.error ?? failed[0]!.error!);
  }

  const windowResult = windowOutcome?.result ?? null;
  const balanceResult = balanceOutcome?.result ?? null;
  const amounts = [...(windowResult?.amounts ?? []), ...(balanceResult?.amounts ?? [])];
  const failures: UsageReadingFailureNote[] = failed.map((outcome) => ({
    probeId: outcome.probeId,
    code: outcome.error!.code,
    message: outcome.error!.message,
    failureKind: outcome.error!.failureKind,
    ...(outcome.error!.retryAfterMs !== undefined ? { retryAfterMs: outcome.error!.retryAfterMs } : {}),
    ...(outcome.error!.missingField !== undefined ? { missingField: outcome.error!.missingField } : {}),
  }));

  const rawPreview = windowResult?.preview ?? balanceResult?.preview ?? "";
  return {
    windows: windowResult?.windows ?? [],
    amounts,
    ...(windowResult?.planType ? { planType: windowResult.planType } : {}),
    probeId: windowResult ? windowProbe!.meta.id : EXPRESSION_BALANCE_PROBE_ID,
    fetchedAt: deps.now(),
    preview: textBody(rawPreview),
    ...(failures.length > 0 ? { failures } : {}),
  };
}

/** 纯策略函数：失败时结合上次缓存决定是降级为 stale（保旧值并剔除过期窗）还是清旧值转 error/unavailable。 */
export function resolveSnapshotOnFailure(
  providerId: string,
  prev: UsageSnapshot | null,
  probeError: UsageProbeError,
  now: number,
): UsageSnapshot {
  const failure: UsageFailureInfo = {
    code: probeError.code,
    failureKind: probeError.failureKind,
    message: probeError.message,
    ...(probeError.retryAfterMs !== undefined ? { retryAfterMs: probeError.retryAfterMs } : {}),
    ...(probeError.missingField !== undefined ? { missingField: probeError.missingField } : {}),
    at: now,
  };

  if (probeError.failureKind === "transient" && prev?.reading) {
    const maxAgeMs =
      probeError.code === "rate_limited" ? USAGE_RATE_LIMITED_STALE_MAX_AGE_MS : USAGE_STALE_MAX_AGE_MS;
    if (usageReadingFresh(prev.reading, maxAgeMs, now)) {
      const pruned = pruneExpiredWindows(prev.reading, now);
      if (pruned) {
        return {
          providerId,
          status: "stale",
          reading: pruned,
          failure,
          updatedAt: now,
        };
      }
    }
  }

  return {
    providerId,
    status: probeError.failureKind === "unavailable" ? "unavailable" : "error",
    reading: null,
    failure,
    updatedAt: now,
  };
}

/** 分类 OAuth 刷新异常：凭据缺失/吊销/失效 → unavailable；网络/超时/5xx → transient。 */
function classifyOAuthCredentialError(err: unknown): UsageProbeError {
  if (err instanceof UsageProbeError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/OAuth credential unavailable/i.test(message)) {
    return new UsageProbeError("请先完成订阅登录后再查询用量", "unavailable", "not_signed_in");
  }
  if (/invalid_grant|revoked|unauthorized|forbidden|401|403/i.test(message)) {
    return new UsageProbeError(`订阅凭据已失效，请重新登录（${message}）`, "unavailable", "auth_rejected");
  }
  if (/timeout|timed out|abort|network|econn|enotfound|fetch failed|5\d\d/i.test(message)) {
    return new UsageProbeError(`订阅令牌刷新暂时失败：${message}`, "transient", "network");
  }
  return new UsageProbeError(`获取订阅令牌失败：${message}`, "unavailable", "auth_rejected");
}

/** 判定供应商用量/余额相关配置是否发生变更（用于保存设置时精确失效缓存，不影响改名/改模型列表等无关改动）。 */
export function providerUsageConfigChanged(prev: Provider, next: Provider): boolean {
  const scalarFields = ["type", "apiKey", "baseUrl", "balanceApiKey", "authMode", "oauthFlow"] as const;
  if (scalarFields.some((key) => String(prev[key] ?? "") !== String(next[key] ?? ""))) return true;
  if (JSON.stringify(prev.balanceOption ?? null) !== JSON.stringify(next.balanceOption ?? null)) return true;
  if (JSON.stringify(prev.usageOption ?? null) !== JSON.stringify(next.usageOption ?? null)) return true;
  if (JSON.stringify(prev.customHeaders ?? []) !== JSON.stringify(next.customHeaders ?? [])) return true;
  if ((prev.oauth?.credential?.refresh ?? null) !== (next.oauth?.credential?.refresh ?? null)) return true;
  return false;
}

// ── 进程内快照存储、单飞合并、代际守卫与 SSE 广播 ───────────────────────────────

let broadcastUsageSnapshot: ((snapshot: UsageSnapshot) => void) | null = null;

/** 由 api/sse.ts::initSseWiring 注入，解耦领域层与 SSE 传输层（与 initProviderAuthBroadcast 同款）。 */
export function initProviderUsageBroadcast(fn: (snapshot: UsageSnapshot) => void): void {
  broadcastUsageSnapshot = fn;
}

export interface RefreshUsageOptions {
  readonly axis?: UsageAxis;
  /** true = 主动强制刷新（绕过 Retry-After 与 maxAgeMs 门控）；false = 后台调度模式（遵守门控）。 */
  readonly force?: boolean;
  /** 仅 force: false 时生效：距上次成功读数未超 maxAgeMs 直接返回缓存。 */
  readonly maxAgeMs?: number;
}

export interface UsageStore {
  refresh(provider: Provider, opts?: RefreshUsageOptions): Promise<UsageSnapshot>;
  recordBalance(provider: Provider, balance: number, preview: string, currencyCode?: string): UsageSnapshot;
  get(providerId: string): UsageSnapshot;
  list(providerIds: readonly string[]): Record<string, UsageSnapshot>;
  invalidate(providerId: string): void;
  invalidateAll(): void;
}

/** 工厂化存储（测试可构造独立实例，不污染进程全局单例）。 */
export function createUsageStore(
  createDeps: (provider: Provider) => UsageExecutorDeps,
  onUpdate?: (snapshot: UsageSnapshot) => void,
): UsageStore {
  const snapshots = new Map<string, UsageSnapshot>();
  const generations = new Map<string, number>();
  const inFlight = new Map<string, Promise<UsageSnapshot>>();
  let globalEpoch = 0;

  const currentGen = (providerId: string): string => `${globalEpoch}:${generations.get(providerId) ?? 0}`;

  const commit = (snapshot: UsageSnapshot): UsageSnapshot => {
    snapshots.set(snapshot.providerId, snapshot);
    onUpdate?.(snapshot);
    return snapshot;
  };

  return {
    get(providerId: string): UsageSnapshot {
      return snapshots.get(providerId) ?? createIdleUsageSnapshot(providerId);
    },

    list(providerIds: readonly string[]): Record<string, UsageSnapshot> {
      const out: Record<string, UsageSnapshot> = {};
      for (const providerId of providerIds) {
        out[providerId] = snapshots.get(providerId) ?? createIdleUsageSnapshot(providerId);
      }
      return out;
    },

    invalidate(providerId: string): void {
      generations.set(providerId, (generations.get(providerId) ?? 0) + 1);
      // 仅清掉该 provider 挂着的单飞引用，避免旧请求复用
      for (const key of inFlight.keys()) {
        if (key.startsWith(`${providerId}:`)) inFlight.delete(key);
      }
      if (snapshots.has(providerId)) {
        snapshots.delete(providerId);
        onUpdate?.(createIdleUsageSnapshot(providerId, Date.now()));
      }
    },

    invalidateAll(): void {
      globalEpoch += 1;
      generations.clear();
      inFlight.clear();
      snapshots.clear();
    },

    recordBalance(provider: Provider, balance: number, preview: string, currencyCode?: string): UsageSnapshot {
      const now = createDeps(provider).now();
      const amount = {
        kind: "currency" as const,
        balance,
        ...(currencyCode ? { currencyCode } : {}),
      };
      const prevReading = snapshots.get(provider.id)?.reading;
      const reading: UsageReadingWithNotes = prevReading
        ? {
            ...prevReading,
            amounts: [amount],
            fetchedAt: now,
            preview: textBody(preview),
          }
        : {
            windows: [],
            amounts: [amount],
            probeId: EXPRESSION_BALANCE_PROBE_ID,
            fetchedAt: now,
            preview: textBody(preview),
          };
      return commit({
        providerId: provider.id,
        status: "ok",
        reading,
        failure: null,
        updatedAt: now,
      });
    },

    async refresh(provider: Provider, opts: RefreshUsageOptions = {}): Promise<UsageSnapshot> {
      const axis: UsageAxis = opts.axis ?? "all";
      const force = opts.force ?? true;
      const deps = createDeps(provider);
      const now = deps.now();
      const prev = snapshots.get(provider.id) ?? null;

      // 后台模式（force: false）遵守 Retry-After 与新鲜度门控，不浪费上游配额。
      if (!force && prev) {
        if (prev.failure?.retryAfterMs !== undefined && prev.failure.retryAfterMs > now) {
          return prev;
        }
        if (
          opts.maxAgeMs !== undefined &&
          prev.status === "ok" &&
          prev.reading &&
          usageReadingFresh(prev.reading, opts.maxAgeMs, now)
        ) {
          return prev;
        }
      }

      const flightKey = `${provider.id}:${axis}`;
      const existingFlight = inFlight.get(flightKey);
      if (existingFlight) return existingFlight;

      const startGen = currentGen(provider.id);
      let task!: Promise<UsageSnapshot>;
      task = (async (): Promise<UsageSnapshot> => {
        try {
          const reading = await fetchProviderUsageIn(provider, deps, axis);
          const next: UsageSnapshot = {
            providerId: provider.id,
            status: "ok",
            reading,
            failure: null,
            updatedAt: reading.fetchedAt,
          };
          if (currentGen(provider.id) !== startGen) return next;
          // 仅全轴刷新写入共享快照；局部轴刷新（如设置页单点窗口或单点余额）按轴无损并入缓存，
          // 防止刷新余额冲掉已查出的套餐窗口，或反之。
          if (axis === "all" || !snapshots.get(provider.id)?.reading) {
            return commit(next);
          }
          const latestPrev = snapshots.get(provider.id)!.reading!;
          const mergedReading: UsageReadingWithNotes =
            axis === "windows"
              ? {
                  ...reading,
                  // 保留之前由 balance-expression 查出的钱包行（若本次窗口探针没自带 amounts）
                  amounts:
                    reading.amounts.length > 0
                      ? reading.amounts
                      : latestPrev.probeId === EXPRESSION_BALANCE_PROBE_ID
                        ? latestPrev.amounts
                        : reading.amounts,
                }
              : {
                  ...latestPrev,
                  amounts: reading.amounts,
                  fetchedAt: reading.fetchedAt,
                  preview: reading.preview,
                };
          // 广播合并后的完整快照，同时给本次调用方返回本次定向请求的精准读数
          commit({
            providerId: provider.id,
            status: "ok",
            reading: mergedReading,
            failure: null,
            updatedAt: reading.fetchedAt,
          });
          return next;
        } catch (err) {
          const probeError = normalizeProbeError(err);
          const currentCached = snapshots.get(provider.id) ?? null;
          const failedSnapshot = resolveSnapshotOnFailure(provider.id, currentCached, probeError, deps.now());
          if (currentGen(provider.id) !== startGen) return failedSnapshot;
          // 局部轴诊断失败不得抹除共享缓存里另一轴的有效数据（例如智谱按量用户点查套餐返回
          // no_plan，不应把共享快照里已查出的钱包余额清空）；调用方仍收到本次局部轴的精确失败快照。
          const otherAxisHasData =
            (axis === "windows" && (currentCached?.reading?.amounts.length ?? 0) > 0) ||
            (axis === "balance" && (currentCached?.reading?.windows.length ?? 0) > 0);
          if (otherAxisHasData) return failedSnapshot;
          return commit(failedSnapshot);
        } finally {
          if (inFlight.get(flightKey) === task) inFlight.delete(flightKey);
        }
      })();

      inFlight.set(flightKey, task);
      return task;
    },
  };
}

function defaultDepsFor(provider: Provider): UsageExecutorDeps {
  return {
    probes: USAGE_WINDOW_PROBES,
    http: (url, init) => usageFetchJsonIn(provider, url, init),
    now: () => Date.now(),
    oauthCredential: async (item) => {
      try {
        const credential = await freshSubscriptionCredential(item);
        return {
          access: String(credential.access ?? ""),
          ...(typeof credential.accountId === "string" && credential.accountId ? { accountId: credential.accountId } : {}),
        };
      } catch (err) {
        throw classifyOAuthCredentialError(err);
      }
    },
  };
}

const defaultUsageStore = createUsageStore(defaultDepsFor, (snapshot) => {
  broadcastUsageSnapshot?.(snapshot);
});

/** 刷新单个供应商的用量快照（永远返回规范化的 UsageSnapshot，不抛上游错误）。 */
export function refreshProviderUsage(provider: Provider, opts?: RefreshUsageOptions): Promise<UsageSnapshot> {
  return defaultUsageStore.refresh(provider, opts);
}

/** 批量刷新多个供应商（有界并发，自动跳过既无窗口探针也未启用余额轴的供应商）。 */
export async function refreshProvidersUsage(
  providers: readonly Provider[],
  opts: Omit<RefreshUsageOptions, "axis"> & { concurrency?: number } = {},
): Promise<Record<string, UsageSnapshot>> {
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4));
  const eligible = providers.filter((provider) => {
    const hasWindow = usageEnabledFor(provider) && resolveWindowProbeIn(provider, USAGE_WINDOW_PROBES) !== null;
    const hasBalance = expressionBalanceApplicable(provider);
    return hasWindow || hasBalance;
  });
  const results: Record<string, UsageSnapshot> = {};
  let cursor = 0;
  const worker = async () => {
    while (cursor < eligible.length) {
      const target = eligible[cursor++]!;
      results[target.id] = await defaultUsageStore.refresh(target, {
        axis: "all",
        force: opts.force ?? false,
        maxAgeMs: opts.maxAgeMs,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, eligible.length) }, () => worker()));
  return results;
}

/** 将旧余额路由（POST settings/provider/balance）查到的数值同步写穿至统一快照与 SSE 广播。 */
export function recordBalanceUsage(
  provider: Provider,
  balance: number,
  preview: string,
  currencyCode?: string,
): UsageSnapshot {
  return defaultUsageStore.recordBalance(provider, balance, preview, currencyCode);
}

/** 读取单个供应商最近一次快照；从未查过返回 status:"idle" 快照。 */
export function cachedUsageSnapshotOf(providerId: string): UsageSnapshot {
  return defaultUsageStore.get(providerId);
}

/** 批量读取全部供应商当前缓存快照（供前端状态栏/侧栏启动首帧水合）。 */
export function listUsageSnapshots(providers: readonly Provider[]): Record<string, UsageSnapshot> {
  return defaultUsageStore.list(providers.map((provider) => provider.id));
}

/** 失效单个供应商的用量缓存（编辑凭据/端点、删除、登录/登出时调用）。 */
export function invalidateProviderUsage(providerId: string): void {
  defaultUsageStore.invalidate(providerId);
}

/** 失效全部用量缓存（备份恢复时调用）。 */
export function invalidateAllProviderUsage(): void {
  defaultUsageStore.invalidateAll();
}
