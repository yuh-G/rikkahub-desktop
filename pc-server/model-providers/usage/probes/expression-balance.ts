// model-providers/usage/probes/expression-balance.ts — 金额轴在用量体系里的固定探针：
// 复用 balanceOption（端点 + 表达式）与目录币种元数据，产出 UsageAmount 行。
// 不在窗口探针注册表里（两轴正交），由执行器与窗口探针并行调度并合并入同一 UsageReading。

import { applyBalanceApiKeyOverride, headersForProvider } from "../../checks";
import { balanceEndpointOf, balanceValueOf, ParseError } from "../balance-endpoint";
import { usageHttpFailure } from "../http";
import { balanceAxisEnabledFor, defaultBalanceCurrencyFor } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const EXPRESSION_BALANCE_PROBE_ID = "balance-expression";

/** 金额轴可执行条件（单源委托 probe-meta.ts，与前端展示判定逐字同源）。 */
export function expressionBalanceApplicable(provider: Provider): boolean {
  return balanceAxisEnabledFor(provider);
}

export const expressionBalanceProbe: UsageProbe = {
  meta: { id: EXPRESSION_BALANCE_PROBE_ID },
  matches: () => false, // 永不参与窗口轴自动探测；执行器按 expressionBalanceApplicable 独立调度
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
        throw new UsageProbeError(
          `余额结果路径表达式无效：${resultPath || "(空)"}（${err.message}）`,
          "unavailable",
          "invalid_expression",
        );
      }
      throw err;
    }
    const numeric = Number(value);
    if (value.trim() === "" || !Number.isFinite(numeric)) {
      throw new UsageProbeError(
        `余额结果路径没有取到数值：${resultPath || "(root)"}`,
        "unavailable",
        "parse_error",
      );
    }
    const currencyCode = defaultBalanceCurrencyFor(provider);
    return {
      amounts: [
        {
          kind: "currency",
          balance: numeric,
          ...(currencyCode ? { currencyCode } : {}),
        },
      ],
      preview: response.text,
    };
  },
};
