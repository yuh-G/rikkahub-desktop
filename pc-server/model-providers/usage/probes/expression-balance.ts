// model-providers/usage/probes/expression-balance.ts — 金额轴在用量体系里的固定探针:
// 复用 balanceOption(端点 + 表达式)产出 UsageAmount 行。不在窗口探针注册表里
// (见 registry.ts 头注的两轴纪律),由执行器在窗口探针之外独立执行、结果并入同一份
// UsageReading——状态栏等未来统一视图一次调用拿全两轴。
//
// 取数语义与 checks.ts fetchProviderBalance 完全同源(端点拼装/表达式/数值格式共用
// usage/balance-endpoint 与 checks 的凭据链),但错误走 UsageProbeError 通道;旧余额
// 路由(POST settings/provider/balance)行为不变,仍是金额块查询按钮的落点。

import { applyBalanceApiKeyOverride, headersForProvider } from "../../checks";
import { balanceEndpointOf, balanceValueOf, ParseError } from "../balance-endpoint";
import { usageHttpFailure } from "../http";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const EXPRESSION_BALANCE_PROBE_ID = "balance-expression";

/** 金额轴可执行的条件:openai 型(余额出线路仅此型)、开关开、apiPath 非空。 */
export function expressionBalanceApplicable(provider: Provider): boolean {
  if (provider.type !== "openai") return false;
  const option = provider.balanceOption;
  return option?.enabled === true && String(option.apiPath ?? "").trim() !== "";
}

export const expressionBalanceProbe: UsageProbe = {
  meta: { id: EXPRESSION_BALANCE_PROBE_ID },
  matches: () => false, // 永不参与窗口轴自动探测;执行器按 expressionBalanceApplicable 独立调度
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const option = provider.balanceOption!;
    const endpoint = balanceEndpointOf(provider.baseUrl, String(option.apiPath ?? ""));
    const headers = await headersForProvider(provider);
    applyBalanceApiKeyOverride(provider, headers);
    const response = await ctx.http(endpoint, { headers });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    const resultPath = String(option.resultPath ?? "").trim();
    let value: string;
    try {
      value = balanceValueOf(resultPath, response.json ?? {});
    } catch (err) {
      if (err instanceof ParseError) {
        throw new UsageProbeError(`余额结果路径表达式无效：${resultPath || "(空)"}（${err.message}）`, "unavailable");
      }
      throw err;
    }
    const numeric = Number(value);
    if (value.trim() === "" || !Number.isFinite(numeric)) {
      throw new UsageProbeError(`余额结果路径没有取到数值：${resultPath || "(root)"}`, "unavailable");
    }
    return {
      amounts: [{ kind: "currency", balance: numeric }],
      preview: response.text,
    };
  },
};
