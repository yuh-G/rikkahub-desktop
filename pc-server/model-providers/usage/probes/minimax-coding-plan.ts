// model-providers/usage/probes/minimax-coding-plan.ts — MiniMax Token Plan / Coding Plan 套餐窗口探针。
//
// 端点（官方 FAQ 现役优先，旧版控制台路径兜底，API Key Bearer）：
//   1) GET https://{quotaHost}/v1/token_plan/remains                 （主路径）
//   2) GET https://{quotaHost}/v1/api/openplatform/coding_plan/remains（404/非 JSON 回退）
//   quotaHost: api.minimaxi.com（国内，含 api.minimax.cn）| api.minimax.io（海外）

import { matchesWindowProbe, MINIMAX_QUOTA_HOST_MAP, USAGE_PROBE_META } from "../probe-meta";
import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, asPercentNumber, isRecord, requireProviderApiKey } from "../parse-utils";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const MINIMAX_TOKEN_PLAN_PATH = "/v1/token_plan/remains";
const MINIMAX_CODING_PLAN_PATH = "/v1/api/openplatform/coding_plan/remains";
const MINIMAX_UNAUTHENTICATED_STATUS = 1004;

function minimaxQuotaHostOf(baseUrl: string): string {
  const host = hostOfBaseUrl(baseUrl);
  return (host && MINIMAX_QUOTA_HOST_MAP[host]) ?? "api.minimaxi.com";
}

function minimaxWindowUsedPercent(
  row: Record<string, unknown>,
  prefix: "current_interval" | "current_weekly",
): number | null {
  const remainingPercent = asPercentNumber(row[`${prefix}_remaining_percent`]);
  if (remainingPercent !== null) return remainingToUsedPercent(remainingPercent);

  const usedPct = asPercentNumber(row[`${prefix}_used_percent`]);
  if (usedPct !== null) return usagePercent(usedPct);

  const total = asFiniteNumber(row[`${prefix}_total_count`]);
  const remainingCount = asFiniteNumber(row[`${prefix}_usage_count`]);
  if (total !== null && total > 0 && remainingCount !== null) {
    const clampedRemaining = Math.min(total, Math.max(0, remainingCount));
    return usagePercent(((total - clampedRemaining) / total) * 100);
  }
  return null;
}

/** 重置时间戳解析：
 *  - 已用 0%（剩余 100%）时滚动窗口尚未开始计时，上游会动态填 now+5h / now+7d 占位值，直接省略；
 *  - 已有真实消耗时优先采用 remains_time / weekly_remains_time（相对剩余毫秒，免疫本机/服务端时钟差），
 *    缺失时再回退 end_time / weekly_end_time 绝对时间戳。 */
function minimaxWindowResetsAt(
  usedPercent: number,
  remainsValue: unknown,
  endValue: unknown,
  now: number,
): number | null {
  if (usedPercent <= 0) return null;
  const remainsMs = asFiniteNumber(remainsValue);
  if (remainsMs !== null && remainsMs > 0) {
    return Math.round(now + remainsMs);
  }
  return parseUsageResetTimestamp(endValue);
}

export const minimaxCodingPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.minimaxCodingPlan,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.minimaxCodingPlan.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "MiniMax");
    const quotaHost = minimaxQuotaHostOf(provider.baseUrl);
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };

    let response = await ctx.http(`https://${quotaHost}${MINIMAX_TOKEN_PLAN_PATH}`, {
      headers,
      suppressFailureLog: true,
    });
    if (response.status === 404 || (response.ok && !isRecord(response.json))) {
      response = await ctx.http(`https://${quotaHost}${MINIMAX_CODING_PLAN_PATH}`, { headers });
    }
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    const payload = isRecord(response.json) ? response.json : null;
    if (!payload) throw new UsageProbeError("MiniMax 套餐响应不是 JSON 对象", "unavailable", "parse_error");

    const baseResp = isRecord(payload.base_resp) ? payload.base_resp : null;
    const statusCode = asFiniteNumber(baseResp?.status_code);
    if (statusCode !== null && statusCode !== 0) {
      const statusMsg = typeof baseResp?.status_msg === "string" ? baseResp.status_msg : `code ${statusCode}`;
      if (statusCode === MINIMAX_UNAUTHENTICATED_STATUS) {
        throw new UsageProbeError(
          `MiniMax 凭据已过期（${statusMsg}），请在设置里更新 API Key`,
          "unavailable",
          "auth_rejected",
        );
      }
      throw new UsageProbeError(`MiniMax 套餐查询失败：${statusMsg}`, "unavailable", "upstream_error");
    }

    const modelRemains = Array.isArray(payload.model_remains) ? payload.model_remains : [];
    const general =
      modelRemains.find((item) => isRecord(item) && item.model_name === "general") ??
      modelRemains.find((item) => isRecord(item) && item.model_name !== "video");
    if (!isRecord(general)) {
      throw new UsageProbeError("MiniMax 未返回编程套餐额度（可能未订阅 Coding Plan）", "unavailable", "no_plan");
    }

    const now = ctx.now();
    const windows: UsageWindow[] = [];
    const intervalUsed = minimaxWindowUsedPercent(general, "current_interval");
    if (intervalUsed !== null) {
      const resetsAt = minimaxWindowResetsAt(intervalUsed, general.remains_time, general.end_time, now);
      windows.push({
        kind: "session",
        usedPercent: intervalUsed,
        windowMinutes: USAGE_SESSION_MINUTES,
        ...(resetsAt !== null ? { resetsAt } : {}),
      });
    }
    // 周窗：status 1=正常计时、2=已耗尽（剩余 0%，照常展示）、3=无周限额（跳过）。
    const weeklyStatus = asFiniteNumber(general.current_weekly_status);
    if (weeklyStatus === 1 || weeklyStatus === 2) {
      const weeklyUsed = minimaxWindowUsedPercent(general, "current_weekly");
      if (weeklyUsed !== null) {
        const resetsAt = minimaxWindowResetsAt(weeklyUsed, general.weekly_remains_time, general.weekly_end_time, now);
        windows.push({
          kind: "weekly",
          usedPercent: weeklyUsed,
          windowMinutes: USAGE_WEEKLY_MINUTES,
          ...(resetsAt !== null ? { resetsAt } : {}),
        });
      }
    }
    if (windows.length === 0) {
      throw new UsageProbeError("MiniMax 套餐响应没有可用的限额窗口", "unavailable", "parse_error");
    }
    return { windows, preview: response.text };
  },
};
