// model-providers/usage/probes/mimo-token-plan.ts — 小米 MiMo Token Plan 套餐额度探针。
//
// 端点（官方 https://mimo.mi.com/docs/zh-CN/api/asset/credits-get）：
//   GET https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan
// 鉴权：Authorization: Bearer <tp-...>
// 响应：{ quota: { total_credits, used_credits, remaining_credits }, period: { end_at: "YYYY-MM-DD HH:mm:ss" } }
// 周期时间无时区且按 UTC 记，先规整为 RFC 3339 再解析为 unix ms。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, requireProviderApiKey } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  parseUsageResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
} from "../types";

const MIMO_TOKEN_PLAN_URL = "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan";

function parseMimoPeriodEnd(value: unknown): number | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
      return parseUsageResetTimestamp(`${trimmed.replace(" ", "T")}Z`);
    }
  }
  return parseUsageResetTimestamp(value);
}

export const mimoTokenPlanProbe: UsageProbe = {
  meta: USAGE_PROBE_META.mimoTokenPlan,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.mimoTokenPlan.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "小米 MiMo");
    const response = await ctx.http(MIMO_TOKEN_PLAN_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("小米 MiMo Token Plan 响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const quota = isRecord(response.json.quota) ? response.json.quota : null;
    const total = quota ? asFiniteNumber(quota.total_credits) : null;
    if (total === null || total <= 0) {
      throw new UsageProbeError("当前小米 MiMo 账号没有可用的 Token Plan 额度", "unavailable", "no_plan");
    }
    const remaining = asFiniteNumber(quota!.remaining_credits);
    const used = asFiniteNumber(quota!.used_credits) ?? (remaining !== null ? total - remaining : null);
    if (used === null) {
      throw new UsageProbeError("小米 MiMo Token Plan 响应缺少已用额度字段", "unavailable", "parse_error");
    }
    const usedPercent = usagePercent((used / total) * 100);
    if (usedPercent === null) {
      throw new UsageProbeError("小米 MiMo Token Plan 百分比计算异常", "unavailable", "parse_error");
    }
    const period = isRecord(response.json.period) ? response.json.period : null;
    const resetsAt = parseMimoPeriodEnd(period?.end_at);

    return {
      windows: [
        {
          kind: "pool",
          usedPercent,
          labelKey: "token_plan",
          ...(resetsAt !== null ? { resetsAt } : {}),
        },
      ],
      planType: "Token Plan",
      preview: response.text,
    };
  },
};
