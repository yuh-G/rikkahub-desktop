// model-providers/usage/probes/zhipu-coding-plan-team.ts — 智谱团队版套餐探针。
//
// 与个人版同端点同 shape（zhipu-coding-plan.ts），三处差异：
// - 固定走国内站 open.bigmodel.cn（团队档仅存在于国内站）；
// - 同路径加 ?type=2；
// - 必带 bigmodel-organization / bigmodel-project 两个头（仅手动指定，不参与自动探测）。

import { parseZhipuQuotaPayload, zhipuQuotaHeaders, ZHIPU_QUOTA_PATH } from "./zhipu-coding-plan";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import { usageHttpFailure } from "../http";
import { requireProviderApiKey } from "../parse-utils";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const zhipuCodingPlanTeamProbe: UsageProbe = {
  meta: USAGE_PROBE_META.zhipuCodingPlanTeam,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.zhipuCodingPlanTeam.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "智谱");
    const credentials = provider.usageOption?.credentials ?? {};
    const organizationId = String(credentials.zhipu_organization_id ?? "").trim();
    const projectId = String(credentials.zhipu_project_id ?? "").trim();
    if (!organizationId) {
      throw new UsageProbeError("团队版查询需要组织 ID 与项目 ID", "unavailable", "missing_credentials", {
        missingField: "zhipu_organization_id",
      });
    }
    if (!projectId) {
      throw new UsageProbeError("团队版查询需要组织 ID 与项目 ID", "unavailable", "missing_credentials", {
        missingField: "zhipu_project_id",
      });
    }
    const response = await ctx.http(`https://open.bigmodel.cn${ZHIPU_QUOTA_PATH}?type=2`, {
      headers: zhipuQuotaHeaders(apiKey, {
        "bigmodel-organization": organizationId,
        "bigmodel-project": projectId,
      }),
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    return parseZhipuQuotaPayload(response.json, response.text);
  },
};
