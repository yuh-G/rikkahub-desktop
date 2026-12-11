// model-providers/usage/probes/zhipu-coding-plan-team.ts — 智谱团队版套餐探针。
//
// 与个人版同端点同 shape(zhipu-coding-plan.ts),仅三处差异:
// - 固定走国内站 open.bigmodel.cn(团队档仅存在于国内站,z.ai 国际站无 team);
// - 同路径加 ?type=2;
// - 必带 bigmodel-organization / bigmodel-project 两个头(Key + 组织 + 项目缺一不可)。
// 团队版与个人版 base_url 相同,自动探测无法区分 → matches 恒 false,仅由用户在
// 设置页手动指定(usageOption.adapter = "zhipu-coding-plan-team")。凭据经
// credentialFields 声明(动态凭据基建的首个用例):组织 ID / 项目 ID 两个必填输入框,
// 缺失时执行器总闸拦截。团队版没有套餐时不回落余额:用户显式选了团队版,余额接口
// 也不认组织/项目头,查到的钱未必是这个团队的——unavailable 透出即可,不猜测。

import { parseZhipuQuotaPayload, zhipuQuotaHeaders, ZHIPU_QUOTA_PATH } from "./zhipu-coding-plan";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const zhipuCodingPlanTeamProbe: UsageProbe = {
  meta: {
    id: "zhipu-coding-plan-team",
    credentialFields: [
      { key: "zhipu_organization_id" },
      { key: "zhipu_project_id" },
    ],
  },
  matches: () => false, // 仅手动指定;见头注
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const credentials = provider.usageOption?.credentials ?? {};
    const organizationId = String(credentials.zhipu_organization_id ?? "").trim();
    const projectId = String(credentials.zhipu_project_id ?? "").trim();
    // 执行器对 required 凭据已有总闸,这里再兜一层(绕过执行器直接调用的路径)。
    if (!organizationId || !projectId) {
      throw new UsageProbeError("团队版查询需要组织 ID 与项目 ID", "unavailable");
    }
    const response = await ctx.http(`https://open.bigmodel.cn${ZHIPU_QUOTA_PATH}?type=2`, {
      headers: zhipuQuotaHeaders(provider.apiKey, {
        "bigmodel-organization": organizationId,
        "bigmodel-project": projectId,
      }),
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    return parseZhipuQuotaPayload(response.json);
  },
};
