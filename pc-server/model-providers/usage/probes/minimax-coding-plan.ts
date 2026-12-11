// model-providers/usage/probes/minimax-coding-plan.ts — MiniMax Coding Plan 套餐窗口探针。
//
// 端点（官方控制台同款，普通 API Key Bearer）：
//   GET https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains   （国内，含 api.minimax.cn）
//   GET https://api.minimax.io/v1/api/openplatform/coding_plan/remains     （海外）

import { matchesWindowProbe, MINIMAX_QUOTA_HOST_MAP, USAGE_PROBE_META } from "../probe-meta";
import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, requireProviderApiKey } from "../parse-utils";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  UsageProbeError,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const MINIMAX_CODING_PLAN_PATH = "/v1/api/openplatform/coding_plan/remains";
const MINIMAX_UNAUTHENTICATED_STATUS = 1004;

function minimaxQuotaUrlOf(baseUrl: string): string {
  const host = hostOfBaseUrl(baseUrl);
  const quotaHost = (host && MINIMAX_QUOTA_HOST_MAP[host]) ?? "api.minimaxi.com";
  return `https://${quotaHost}${MINIMAX_CODING_PLAN_PATH}`;
}

export const minimaxCodingPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.minimaxCodingPlan,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.minimaxCodingPlan.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "MiniMax");
    const response = await ctx.http(minimaxQuotaUrlOf(provider.baseUrl), {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
    });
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
    const general = modelRemains.find((item) => isRecord(item) && item.model_name === "general");
    if (!isRecord(general)) {
      throw new UsageProbeError("MiniMax 未返回编程套餐额度（可能未订阅 Coding Plan）", "unavailable", "no_plan");
    }

    const windows: UsageWindow[] = [];
    const intervalRemaining = asFiniteNumber(general.current_interval_remaining_percent);
    const intervalUsed = intervalRemaining !== null ? remainingToUsedPercent(intervalRemaining) : null;
    if (intervalUsed !== null) {
      const resetsAt = parseUsageResetTimestamp(general.end_time);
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
      const weeklyRemaining = asFiniteNumber(general.current_weekly_remaining_percent);
      const weeklyUsed = weeklyRemaining !== null ? remainingToUsedPercent(weeklyRemaining) : null;
      if (weeklyUsed !== null) {
        const resetsAt = parseUsageResetTimestamp(general.weekly_end_time);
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
