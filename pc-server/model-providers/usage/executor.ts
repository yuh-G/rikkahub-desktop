// model-providers/usage/executor.ts — 用量读数执行器:解析探针 → 执行 → 合并两轴 →
// 盖戳(fetchedAt/probeId) → 内存缓存。路由层只做 providerId → provider 查表与
// 502 错误通道,取数语义全部在这里。
//
// 合并语义:
// - 窗口轴:usageEnabledFor 且 resolveWindowProbe 命中 → 执行;手动 adapter 优先。
// - 金额轴:expressionBalanceApplicable(独立开关 balanceOption.enabled)→ 执行。
// - 两轴独立尝试,成功者并入同一份 UsageReading;部分失败不整体失败,失败明细挂在
//   reading.failures(UI 可提示「钱包正常,套餐查询失败:...」);全部失败才 throw
//   (首个窗口轴错误优先——它是套餐查询按钮的主诉)。
// - 都没有可执行轴 = 该供应商没有用量读数,unavailable 而非报错。
//
// 缓存:内存 Map(providerId → {reading?, failure?}),进程内有效、不持久化(读数是
// 快照不是配置,settings/SSE 不背这份流量;跨启动保留等前端 UI 定型再议)。GET 路由
// 读缓存,POST 路由强制刷新并写缓存。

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
import { expressionBalanceApplicable, expressionBalanceProbe, EXPRESSION_BALANCE_PROBE_ID } from "./probes/expression-balance";
import { UsageProbeError, type UsageFailureKind, type UsageOAuthCredentialView, type UsageReading, type UsageProbeResult } from "./types";

export interface UsageReadingFailure {
  readonly message: string;
  readonly failureKind: UsageFailureKind;
  readonly retryAfterMs?: number;
  readonly at: number;
}

export interface UsageCacheEntry {
  readonly reading: UsageReading | null;
  readonly failure: UsageReadingFailure | null;
}

export interface UsageExecutorDeps {
  readonly probes: readonly UsageProbe[];
  readonly http: UsageHttp;
  readonly now: () => number;
  /** OAuth 订阅令牌解析(默认绑 freshSubscriptionCredential;测试注入假令牌)。 */
  readonly oauthCredential: (provider: Provider) => Promise<UsageOAuthCredentialView>;
}

/** 部分失败明细,挂在成功读数上(见头注合并语义)。 */
export interface UsageReadingFailureNote {
  readonly probeId: string;
  readonly message: string;
  readonly failureKind: UsageFailureKind;
}

export type UsageReadingWithNotes = UsageReading & { failures?: readonly UsageReadingFailureNote[] };

interface ProbeOutcome {
  probeId: string;
  result: UsageProbeResult | null;
  error: UsageProbeError | null;
}

async function runProbe(
  probe: UsageProbe,
  provider: Provider,
  ctx: UsageProbeContext,
): Promise<ProbeOutcome> {
  try {
    return { probeId: probe.meta.id, result: await probe.fetch(provider, ctx), error: null };
  } catch (err) {
    // 非通道错误(探针实现 bug)也归 unavailable 透出,不吞栈。
    const error =
      err instanceof UsageProbeError
        ? err
        : new UsageProbeError(err instanceof Error ? err.message : String(err), "unavailable");
    return { probeId: probe.meta.id, result: null, error };
  }
}

export async function fetchProviderUsageIn(
  provider: Provider,
  deps: UsageExecutorDeps,
): Promise<UsageReadingWithNotes> {
  const now = deps.now();
  const ctx: UsageProbeContext = { http: deps.http, now: deps.now, oauthCredential: deps.oauthCredential };
  const windowProbe = usageEnabledFor(provider) ? resolveWindowProbeIn(provider, deps.probes) : null;
  // 必填凭据总闸:探针声明 required(缺省即必填)的凭据缺任何一个 → unavailable 引导
  // 补全,不发出请求(凭据不齐的请求只会换来一头雾水的上游 4xx)。
  for (const field of windowProbe?.meta.credentialFields ?? []) {
    if (field.required === false) continue;
    if (!String(provider.usageOption?.credentials?.[field.key] ?? "").trim()) {
      throw new UsageProbeError(`套餐查询缺少凭据（${field.key}）`, "unavailable");
    }
  }

  const outcomes: ProbeOutcome[] = [];
  let windowOutcome: ProbeOutcome | undefined;
  if (windowProbe) {
    windowOutcome = await runProbe(windowProbe, provider, ctx);
    outcomes.push(windowOutcome);
  }
  if (expressionBalanceApplicable(provider)) {
    outcomes.push(await runProbe(expressionBalanceProbe, provider, ctx));
  }

  const succeeded = outcomes.filter((outcome) => outcome.result !== null);
  const failed = outcomes.filter((outcome) => outcome.error !== null);
  if (succeeded.length === 0) {
    if (failed.length > 0) throw failed[0].error!;
    throw new UsageProbeError("该供应商没有可用的用量读数", "unavailable");
  }

  const windowResult = windowOutcome?.result ?? null;
  const amounts = [...(windowResult?.amounts ?? [])];
  for (const outcome of outcomes) {
    if (outcome !== windowOutcome) amounts.push(...(outcome.result?.amounts ?? []));
  }

  const reading: UsageReadingWithNotes = {
    windows: windowResult?.windows ?? [],
    amounts,
    planType: windowResult?.planType,
    probeId: windowProbe ? windowProbe.meta.id : EXPRESSION_BALANCE_PROBE_ID,
    fetchedAt: now,
    preview: textBody(windowResult?.preview ?? succeeded.find((o) => o.result?.preview)?.result?.preview ?? ""),
    ...(failed.length > 0
      ? {
          failures: failed.map((outcome) => ({
            probeId: outcome.probeId,
            message: outcome.error!.message,
            failureKind: outcome.error!.failureKind,
          })),
        }
      : {}),
  };
  return reading;
}

// ── 进程内缓存与默认执行入口(路由层用;测试走 *In 注入) ─────────────────────

const usageReadings = new Map<string, UsageCacheEntry>();

function toCacheFailure(err: UsageProbeError, now: number): UsageReadingFailure {
  return {
    message: err.message,
    failureKind: err.failureKind,
    ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    at: now,
  };
}

export async function fetchProviderUsage(provider: Provider): Promise<UsageReadingWithNotes> {
  const now = () => Date.now();
  try {
    const reading = await fetchProviderUsageIn(provider, {
      probes: USAGE_WINDOW_PROBES,
      http: (url, init) => usageFetchJsonIn(provider, url, init),
      now,
      oauthCredential: async (item) => {
        const credential = await freshSubscriptionCredential(item);
        return {
          access: String(credential.access ?? ""),
          ...(typeof credential.accountId === "string" && credential.accountId ? { accountId: credential.accountId } : {}),
        };
      },
    });
    usageReadings.set(provider.id, { reading, failure: null });
    return reading;
  } catch (err) {
    const probeError =
      err instanceof UsageProbeError
        ? err
        : new UsageProbeError(err instanceof Error ? err.message : String(err), "unavailable");
    usageReadings.set(provider.id, { reading: null, failure: toCacheFailure(probeError, now()) });
    throw probeError;
  }
}

/** 最近一次读数(成功或失败形态);从未查过返回 null。GET 路由的落点。 */
export function cachedUsageReadingOf(providerId: string): UsageCacheEntry | null {
  return usageReadings.get(providerId) ?? null;
}
