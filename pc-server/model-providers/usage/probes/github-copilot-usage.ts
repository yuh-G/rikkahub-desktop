// model-providers/usage/probes/github-copilot-usage.ts — Copilot 订阅用量探针（登记位）。
// 待拿真实订阅账号实证令牌对 /copilot_internal/user 的可用性后补齐 fetch。

import type { UsageProbe } from "../registry";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import { UsageProbeError, type UsageProbeResult } from "../types";

export const githubCopilotUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.githubCopilot,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.githubCopilot.id, provider),
  async fetch(): Promise<UsageProbeResult> {
    throw new UsageProbeError("Copilot 订阅用量查询暂未接入，敬请期待后续版本", "unavailable", "not_implemented");
  },
};
