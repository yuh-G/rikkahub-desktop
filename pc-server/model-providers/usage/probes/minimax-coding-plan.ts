// model-providers/usage/probes/minimax-coding-plan.ts — MiniMax Coding Plan 套餐窗口探针。
//
// 端点(官方控制台同款,普通 API Key Bearer 即可——Admin Key 那套 /v1/admin/balance 是
// 钱包余额接口,与本探针无关):
//   GET https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains   (国内,含新推理域名 api.minimax.cn 的账号体系)
//   GET https://api.minimax.io/v1/api/openplatform/coding_plan/remains     (海外)
// 额度接口只在旧域名 api.minimaxi.com / api.minimax.io 有公开出处;2026-12 迁移的
// api.minimax.cn 是推理域名,未见该接口文档——查询固定走旧域名(同一账号体系与 Key)。
//
// 响应形态(口径 2026-12-11 核实,详见记忆 subscription-usage-query-landscape):
//   { base_resp: { status_code, status_msg },
//     model_remains: [{ model_name: "general" | "video" | ...,
//       current_interval_remaining_percent,  // 5h 窗【剩余】百分比(0-100,需反转)
//       start_time, end_time,                // 5h 窗起止(unix ms)
//       current_weekly_status,               // 1=正常计时 2=周额度已耗尽(仍展示) 3=无周限额(跳过)
//       current_weekly_remaining_percent, weekly_end_time }] }
// 只取 model_name == "general"(编程套餐;video 等非编程模型跳过);过期识别
// base_resp.status_code == 1004(或 HTTP 401/403)→ unavailable 引导更新 Key。

import { presetIdOfProvider, MINIMAX_PROVIDER_ID } from "../../index";
import { USAGE_PROBE_META } from "../probe-meta";
import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  UsageProbeError,
  type UsageProbeResult,
  type UsageWindow,
} from "../types";

const MINIMAX_CODING_PLAN_PATH = "/v1/api/openplatform/coding_plan/remains";
/** 推理域名 → 额度查询域名(海外站查海外站,其余含 api.minimax.cn 一律走国内旧域)。 */
const MINIMAX_QUOTA_HOSTS: Readonly<Record<string, string>> = {
  "api.minimax.io": "api.minimax.io",
  "api.minimaxi.com": "api.minimaxi.com",
  "api.minimax.cn": "api.minimaxi.com",
};
const MINIMAX_UNAUTHENTICATED_STATUS = 1004;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function minimaxQuotaUrlOf(baseUrl: string): string {
  const host = hostOfBaseUrl(baseUrl);
  const quotaHost = (host && MINIMAX_QUOTA_HOSTS[host]) ?? "api.minimaxi.com";
  return `https://${quotaHost}${MINIMAX_CODING_PLAN_PATH}`;
}

export const minimaxCodingPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.minimaxCodingPlan,
  matches(provider) {
    if (presetIdOfProvider(provider) === MINIMAX_PROVIDER_ID) return true;
    const host = hostOfBaseUrl(provider.baseUrl);
    return host !== null && host in MINIMAX_QUOTA_HOSTS;
  },
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const response = await ctx.http(minimaxQuotaUrlOf(provider.baseUrl), {
      headers: {
        Authorization: `Bearer ${provider.apiKey.trim()}`,
        "Content-Type": "application/json",
      },
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    const payload = isRecord(response.json) ? response.json : null;
    if (!payload) throw new UsageProbeError("MiniMax 套餐响应不是 JSON 对象", "unavailable");

    const baseResp = isRecord(payload.base_resp) ? payload.base_resp : null;
    const statusCode = asNumber(baseResp?.status_code);
    if (statusCode !== null && statusCode !== 0) {
      const statusMsg = typeof baseResp?.status_msg === "string" ? baseResp.status_msg : `code ${statusCode}`;
      if (statusCode === MINIMAX_UNAUTHENTICATED_STATUS) {
        throw new UsageProbeError(`MiniMax 凭据已过期（${statusMsg}），请在设置里更新 API Key`, "unavailable");
      }
      throw new UsageProbeError(`MiniMax 套餐查询失败：${statusMsg}`, "unavailable");
    }

    const modelRemains = Array.isArray(payload.model_remains) ? payload.model_remains : [];
    const general = modelRemains.find((item) => isRecord(item) && item.model_name === "general");
    if (!isRecord(general)) {
      throw new UsageProbeError("MiniMax 未返回编程套餐额度（可能未订阅 Coding Plan）", "unavailable");
    }

    const windows: UsageWindow[] = [];
    // 5h 窗:报的是剩余%,反转成已用。
    const intervalRemaining = asNumber(general.current_interval_remaining_percent);
    const intervalUsed = intervalRemaining !== null ? remainingToUsedPercent(intervalRemaining) : null;
    if (intervalUsed !== null) {
      const resetsAt = parseUsageResetTimestamp(general.end_time);
      windows.push({
        kind: "session",
        usedPercent: intervalUsed,
        windowMinutes: 300,
        ...(resetsAt !== null ? { resetsAt } : {}),
      });
    }
    // 周窗:status 1=正常计时、2=已耗尽(剩余 0%,照常展示成已用完)、3=该套餐无周限额
    // (remaining 恒 100,不可当「没用」)→ 跳过。
    const weeklyStatus = asNumber(general.current_weekly_status);
    if (weeklyStatus === 1 || weeklyStatus === 2) {
      const weeklyRemaining = asNumber(general.current_weekly_remaining_percent);
      const weeklyUsed = weeklyRemaining !== null ? remainingToUsedPercent(weeklyRemaining) : null;
      if (weeklyUsed !== null) {
        const resetsAt = parseUsageResetTimestamp(general.weekly_end_time);
        windows.push({
          kind: "weekly",
          usedPercent: weeklyUsed,
          windowMinutes: 10080,
          ...(resetsAt !== null ? { resetsAt } : {}),
        });
      }
    }
    if (windows.length === 0) {
      throw new UsageProbeError("MiniMax 套餐响应没有可用的限额窗口", "unavailable");
    }
    return { windows };
  },
};
