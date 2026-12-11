// model-providers/usage/probes/github-copilot-usage.ts — Copilot 订阅用量探针(登记位)。
//
// 现状:上游可查的口径是 GitHub 内部接口 /copilot_internal/user(官方 gh CLI 凭据直接
// 调;copilot_spacing 三桶 premium_interactions/chat/completions,percent_remaining 反转)。
// 我们持有的是 Copilot 聊天扩展令牌(pi github-copilot flow),它对该接口的可用性未经
// 实证——盲写只会产出一头雾水的 401/404。故本期只登记占位:自动命中后给出明确文案,
// 待拿真实订阅账号实证令牌口径后补 fetch(端点与映射口径已存记忆
// subscription-usage-query-landscape)。

import type { UsageProbe } from "../registry";
import { USAGE_PROBE_META } from "../probe-meta";
import { oauthFlowIdOf, UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const githubCopilotUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.githubCopilot,
  matches(provider: Provider): boolean {
    return oauthFlowIdOf(provider) === "github-copilot";
  },
  async fetch(): Promise<UsageProbeResult> {
    throw new UsageProbeError("Copilot 订阅用量查询暂未接入，敬请期待后续版本", "unavailable");
  },
};
