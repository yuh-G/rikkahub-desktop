// model-providers/usage/probes/xai-grok-usage.ts — Grok(SuperGrok/X Premium)用量探针(登记位)。
//
// 现状:上游有两条实证路线——cli-chat-proxy.grok.com/v1/billing?format=credits(需
// X-XAI-Token-Auth/x-userid 等专有头)与 grok.com 的 gRPC-web GetGrokCreditsConfig
// (protobuf 启发式扫描)。我们持有 pi xai flow 的订阅令牌,它对 billing 端点的头要求
// 与字段形态未经实证——盲写只会产出一头雾水的 4xx。故本期只登记占位,实证后补 fetch
// (两条路线的口径已存记忆 subscription-usage-query-landscape)。Grok Build 2.0
// (cursor::session)形态的账号上游本就不支持用量查询,补实现时也要归 unavailable。

import type { UsageProbe } from "../registry";
import { USAGE_PROBE_META } from "../probe-meta";
import { oauthFlowIdOf, UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const xaiGrokUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.xaiGrok,
  matches(provider: Provider): boolean {
    return oauthFlowIdOf(provider) === "xai";
  },
  async fetch(): Promise<UsageProbeResult> {
    throw new UsageProbeError("Grok 订阅用量查询暂未接入，敬请期待后续版本", "unavailable");
  },
};
