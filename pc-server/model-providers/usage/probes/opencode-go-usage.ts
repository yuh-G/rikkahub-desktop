// model-providers/usage/probes/opencode-go-usage.ts — OpenCode Go 订阅用量探针。
//
// 端点（上游 routes/zen/go/v1/usage.ts）：
//   GET https://opencode.ai/zen/go/v1/usage
// 鉴权：固定 Authorization: Bearer <apiKey>（兼容 OpenAI 与 Anthropic 两种推理格式）。
// 响应：{ usage: { rolling?, weekly?, monthly?: { status, percent, resetsAt } } }
// 已用 0% 时上游的 resetsAt 为占位时间，省略不展示虚假倒计时。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, requireProviderApiKey } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  rollingWindowResetTimestamp,
  UsageProbeError,
  usagePercent,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
  USAGE_SESSION_MINUTES,
  USAGE_WEEKLY_MINUTES,
} from "../types";

const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

export const opencodeGoUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.opencodeGo,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.opencodeGo.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "OpenCode Go");
    const response = await ctx.http(OPENCODE_GO_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    });
    if (response.status === 403) {
      throw new UsageProbeError("该 API Key 未开通 OpenCode Go 订阅（HTTP 403）", "unavailable", "no_plan");
    }
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json) || !isRecord(response.json.usage)) {
      throw new UsageProbeError("OpenCode Go 用量响应格式异常", "unavailable", "parse_error");
    }
    const usage = response.json.usage;
    const windows: UsageWindow[] = [];

    for (const [key, kind, windowMinutes] of [
      ["rolling", "session", USAGE_SESSION_MINUTES],
      ["weekly", "weekly", USAGE_WEEKLY_MINUTES],
      ["monthly", "monthly", USAGE_MONTHLY_MINUTES],
    ] as const) {
      const meter = isRecord(usage[key]) ? usage[key] : null;
      if (!meter) continue;
      const pct = asFiniteNumber(meter.percent);
      const usedPercent = pct !== null ? usagePercent(pct) : null;
      if (usedPercent === null) continue;
      const resetsAt = rollingWindowResetTimestamp(usedPercent, meter.resetsAt);
      windows.push({
        kind,
        usedPercent,
        windowMinutes,
        ...(resetsAt !== null ? { resetsAt } : {}),
      });
    }

    if (windows.length === 0) {
      throw new UsageProbeError("OpenCode Go 响应没有可用的用量窗口", "unavailable", "parse_error");
    }

    return {
      windows,
      planType: "OpenCode Go",
      preview: response.text,
    };
  },
};
