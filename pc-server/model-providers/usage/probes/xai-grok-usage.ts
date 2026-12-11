// model-providers/usage/probes/xai-grok-usage.ts — Grok（SuperGrok/X Premium）用量探针（登记位）。
// 待拿真实订阅账号实证令牌对 billing / gRPC-web 端点的可用性后补齐 fetch。

import type { UsageProbe } from "../registry";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import { UsageProbeError, type UsageProbeResult } from "../types";

export const xaiGrokUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.xaiGrok,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.xaiGrok.id, provider),
  async fetch(): Promise<UsageProbeResult> {
    throw new UsageProbeError("Grok 订阅用量查询暂未接入，敬请期待后续版本", "unavailable", "not_implemented");
  },
};
