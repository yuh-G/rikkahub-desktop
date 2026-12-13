// model-providers/usage/executor.ts — 用量读数执行器与内存快照存储：
// 按模式与当前真实 baseUrl/oauthFlow 路由 → 并行执行窗口与第一方金额轴（或同源中转嗅探）→
// 合并并盖戳（双轨自动静默吞 no_plan）→ 瞬时故障保旧降级（stale + 过期窗剔除）→
// 单飞合并（single-flight）+ 代际守卫（generation）→ SSE 增量广播。
//
// 核心不变量：
// 1. 窗口轴与金额轴在 axis === "all" 时通过 Promise.all 并行拉取，互不阻塞；
//    双轨并行（如智谱按量账号：钱包成功 + 套餐报 no_plan）静默吸收 no_plan，不产生冗余警告。
// 2. 瞬时失败（transient：网络/超时/429/5xx）保留宽限期内的上次成功读数并剔除已过重置点的窗口
//    （status = "stale"）；确定性失败（unavailable：未登录/缺凭据/无套餐/鉴权被拒/无接口）立即清旧读数。
// 3. 配置/凭据/登录态变更或删除供应商时调用 invalidateProviderUsage，递增代际号使所有
//    飞行中的旧请求自动作废，并联动清理中转协议指纹缓存。
// 4. 非强制刷新（force: false）自动遵守 Retry-After 与 maxAgeMs 门控；
//    手动刷新（force: true）穿透门控但仍共享同轴单飞请求。

import { textBody } from "../index";
import type { Provider } from "../../foundation/types";
import { freshSubscriptionCredential } from "../auth/resolve";
import { usageFetchJsonIn, type UsageHttp } from "./http";
import {
  hasVolcengineCredentials,
  isUpstreamUnexposedFor,
  resolveUsageCapability,
  usageModeOf,
} from "./probe-meta";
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
  FIRST_PARTY_BALANCE_PROBES,
  resolveFirstPartyBalanceProbeIn,
} from "./probes/first-party-balance";
import {
  invalidateRelayProtocolCache,
  relayAutoProbe,
} from "./probes/relay-auto-probe";
import {
  createIdleUsageSnapshot,
  isPublicHttpsUrl,
  normalizeUsageWindows,
  pruneExpiredWindows,
  UsageProbeError,
  usageReadingFresh,
  USAGE_RATE_LIMITED_STALE_MAX_AGE_MS,
  USAGE_STALE_MAX_AGE_MS,
  type FirstPartyBalanceProbeId,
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
  /** 第一方原生余额探针集（默认绑 FIRST_PARTY_BALANCE_PROBES；测试可覆写）。 */
  readonly firstPartyBalanceProbes?: Readonly<Record<FirstPartyBalanceProbeId, UsageProbe>>;
  /** 第三方中转站自动嗅探探针（默认绑 relayAutoProbe；测试可覆写）。 */
  readonly relayProbe?: UsageProbe | null;
  /** 是否为用户手动强制刷新（透传给中转站嗅探以穿透 "none" 缓存）。 */
  readonly force?: boolean;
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
 *  - mode = "off"    : 抛 unavailable(not_configured)
 *  - mode = "custom" : 跑自定义 expressionBalanceProbe（全协议可用）
 *  - mode = "auto"   : 官方无接口 0 请求短路 → 已知第一方/OAuth 并行窗口+原生余额（双轨自动吞 no_plan）→
 *                      未知公网 HTTPS 中转站同源瀑布流静默嗅探。 */
export async function fetchProviderUsageIn(
  provider: Provider,
  deps: UsageExecutorDeps,
  axis: UsageAxis = "all",
): Promise<UsageReadingWithNotes> {
  const ctx: UsageProbeContext = {
    http: deps.http,
    now: deps.now,
    oauthCredential: deps.oauthCredential,
    force: deps.force,
  };
  const runWindows = axis === "all" || axis === "windows";
  const runBalance = axis === "all" || axis === "balance";
  const mode = usageModeOf(provider);

  if (mode === "off") {
    throw new UsageProbeError(
      axis === "windows" ? "该供应商没有可用的套餐额度探针" : "该供应商已关闭额度查询",
      "unavailable",
      "not_configured",
    );
  }

  const tasks: Array<Promise<{ kind: "window" | "balance"; outcome: ProbeOutcome }>> = [];

  if (mode === "custom") {
    // 兼容历史：若未显式停用窗口轴且测试/旧配置命中了窗口探针，仍允许并行跑窗口轴。
    const windowProbe = runWindows && usageEnabledFor(provider) ? resolveWindowProbeIn(provider, deps.probes) : null;
    if (windowProbe) {
      tasks.push(runProbe(windowProbe, provider, ctx).then((outcome) => ({ kind: "window", outcome })));
    }
    if (runBalance && expressionBalanceApplicable(provider)) {
      tasks.push(runProbe(expressionBalanceProbe, provider, ctx).then((outcome) => ({ kind: "balance", outcome })));
    }
  } else {
    // mode === "auto"
    if (isUpstreamUnexposedFor(provider)) {
      throw new UsageProbeError("该供应商官方未开放额度查询接口", "unavailable", "not_supported");
    }

    const windowProbe = runWindows && usageEnabledFor(provider) ? resolveWindowProbeIn(provider, deps.probes) : null;
    const balanceRegistry = deps.firstPartyBalanceProbes ?? FIRST_PARTY_BALANCE_PROBES;
    const firstPartyBalanceProbe = runBalance ? resolveFirstPartyBalanceProbeIn(provider, balanceRegistry) : null;

    if (windowProbe) {
      // 火山引擎未填齐 IAM AK/SK 时静默跳过网络调用，返回 missing_credentials（前端 0px 隐形）。
      if (windowProbe.meta.id === "volcengine-coding-plan" && !hasVolcengineCredentials(provider)) {
        const creds = provider.usageOption?.credentials ?? {};
        const missingField = !String(creds.volcengine_access_key_id ?? "").trim()
          ? "volcengine_access_key_id"
          : "volcengine_secret_access_key";
        tasks.push(
          Promise.resolve({
            kind: "window" as const,
            outcome: {
              probeId: windowProbe.meta.id,
              result: null,
              error: new UsageProbeError(
                "填写火山 AccessKey ID / Secret 后可自动查询方舟套餐额度",
                "unavailable",
                "missing_credentials",
                { missingField },
              ),
            },
          }),
        );
      } else {
        tasks.push(runProbe(windowProbe, provider, ctx).then((outcome) => ({ kind: "window", outcome })));
      }
    }

    if (firstPartyBalanceProbe) {
      tasks.push(runProbe(firstPartyBalanceProbe, provider, ctx).then((outcome) => ({ kind: "balance", outcome })));
    }

    // 未命中已知第一方 / OAuth 时，对公网 HTTPS 域名自动执行同源第三方中转站嗅探。
    // 已知第一方窗口域（如 MiniMax / 火山）在局部 axis="balance" 或旧版关闭窗口轴时，绝不误落中转嗅探。
    const isKnownFirstPartyHost =
      resolveWindowProbeIn(provider, deps.probes) !== null ||
      resolveFirstPartyBalanceProbeIn(provider, balanceRegistry) !== null;
    if (tasks.length === 0 && !isKnownFirstPartyHost && axis !== "windows" && provider.authMode !== "oauth") {
      const relayProbe = deps.relayProbe === undefined ? relayAutoProbe : deps.relayProbe;
      if (relayProbe && isPublicHttpsUrl(provider.baseUrl)) {
        tasks.push(runProbe(relayProbe, provider, ctx).then((outcome) => ({ kind: "balance", outcome })));
      }
    }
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
    throw windowOutcome?.error ?? failed[0]!.error!;
  }

  const windowResult = windowOutcome?.result ?? null;
  const balanceResult = balanceOutcome?.result ?? null;
  const amounts = [...(windowResult?.amounts ?? []), ...(balanceResult?.amounts ?? [])];
  const windows = normalizeUsageWindows([...(windowResult?.windows ?? []), ...(balanceResult?.windows ?? [])]);

  // 双轨静默吸收黄金法则：如智谱按量付费账户，钱包余额已成功查出而套餐探针报 no_plan，
  // 属于正常账号形态而非故障，静默吞掉不写入 failures，保持界面绝对干净。
  const relevantFailures = failed.filter((outcome) => {
    if (outcome === windowOutcome && balanceResult !== null && outcome.error?.code === "no_plan") {
      return false;
    }
    return true;
  });

  const failures: UsageReadingFailureNote[] = relevantFailures.map((outcome) => ({
    probeId: outcome.probeId,
    code: outcome.error!.code,
    message: outcome.error!.message,
    failureKind: outcome.error!.failureKind,
    ...(outcome.error!.retryAfterMs !== undefined ? { retryAfterMs: outcome.error!.retryAfterMs } : {}),
    ...(outcome.error!.missingField !== undefined ? { missingField: outcome.error!.missingField } : {}),
  }));

  const rawPreview = windowResult?.preview ?? balanceResult?.preview ?? "";
  const planType = windowResult?.planType ?? balanceResult?.planType;
  const detectedProtocol = windowResult?.detectedProtocol ?? balanceResult?.detectedProtocol;
  const primaryProbeId = windowResult
    ? windowOutcome!.probeId
    : balanceOutcome?.probeId ?? EXPRESSION_BALANCE_PROBE_ID;

  return {
    windows,
    amounts,
    ...(planType ? { planType } : {}),
    ...(detectedProtocol ? { detectedProtocol } : {}),
    probeId: primaryProbeId,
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
  recordPassive(provider: Provider, result: UsageProbeResult, probeId: string): UsageSnapshot;
  get(providerId: string): UsageSnapshot;
  list(providerIds: readonly string[]): Record<string, UsageSnapshot>;
  invalidate(providerId: string): void;
  invalidateAll(): void;
}

/** 工厂化存储（测试可构造独立实例，不污染进程全局单例）。 */
export function createUsageStore(
  createDeps: (provider: Provider, opts?: RefreshUsageOptions) => UsageExecutorDeps,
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
      invalidateRelayProtocolCache(providerId);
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
      invalidateRelayProtocolCache();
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

    recordPassive(provider: Provider, result: UsageProbeResult, probeId: string): UsageSnapshot {
      const now = createDeps(provider).now();
      const reading: UsageReadingWithNotes = {
        windows: normalizeUsageWindows(result.windows ?? []),
        amounts: result.amounts ?? [],
        ...(result.planType ? { planType: result.planType } : {}),
        probeId,
        fetchedAt: now,
        ...(result.preview ? { preview: textBody(result.preview) } : {}),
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
      const deps = createDeps(provider, opts);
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
          const reading = await fetchProviderUsageIn(provider, { ...deps, force }, axis);
          const next: UsageSnapshot = {
            providerId: provider.id,
            status: "ok",
            reading,
            failure: null,
            updatedAt: reading.fetchedAt,
          };
          if (currentGen(provider.id) !== startGen) return next;
          // 仅全轴刷新写入共享快照；局部轴刷新按轴无损并入缓存，防止互相覆盖。
          if (axis === "all" || !snapshots.get(provider.id)?.reading) {
            return commit(next);
          }
          const latestPrev = snapshots.get(provider.id)!.reading!;
          const mergedReading: UsageReadingWithNotes =
            axis === "windows"
              ? {
                  ...reading,
                  amounts:
                    reading.amounts.length > 0
                      ? reading.amounts
                      : latestPrev.amounts,
                }
              : {
                  ...latestPrev,
                  amounts: reading.amounts,
                  fetchedAt: reading.fetchedAt,
                  preview: reading.preview,
                };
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

function defaultDepsFor(provider: Provider, opts?: RefreshUsageOptions): UsageExecutorDeps {
  return {
    probes: USAGE_WINDOW_PROBES,
    firstPartyBalanceProbes: FIRST_PARTY_BALANCE_PROBES,
    relayProbe: relayAutoProbe,
    force: opts?.force,
    http: (url, init) => usageFetchJsonIn(provider, url, init),
    now: () => Date.now(),
    oauthCredential: async (item) => {
      try {
        const credential = await freshSubscriptionCredential(item);
        const enterpriseUrl = (credential as { enterpriseUrl?: unknown }).enterpriseUrl;
        return {
          access: String(credential.access ?? ""),
          ...(typeof credential.accountId === "string" && credential.accountId
            ? { accountId: credential.accountId }
            : {}),
          ...(typeof credential.refresh === "string" && credential.refresh ? { refresh: credential.refresh } : {}),
          ...(typeof enterpriseUrl === "string" && enterpriseUrl ? { enterpriseUrl } : {}),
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

/** 批量刷新多个供应商（有界并发，仅刷新当前配置具备自动查询资格的供应商）。 */
export async function refreshProvidersUsage(
  providers: readonly Provider[],
  opts: Omit<RefreshUsageOptions, "axis"> & { concurrency?: number } = {},
): Promise<Record<string, UsageSnapshot>> {
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4));
  const eligible = providers.filter((provider) => {
    const cap = resolveUsageCapability(provider);
    if (!cap.autoQueryable) return false;
    if (provider.authMode === "oauth") return provider.oauth != null;
    return Boolean(String(provider.apiKey ?? "").trim() || String(provider.balanceApiKey ?? "").trim());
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

/** 将被动响应头捕获到的用量读数（如 openai-chatgpt 的 x-codex-* 头）写穿至统一快照与 SSE 广播。 */
export function recordPassiveUsage(
  provider: Provider,
  result: UsageProbeResult,
  probeId = "passive-headers",
): UsageSnapshot {
  return defaultUsageStore.recordPassive(provider, result, probeId);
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
