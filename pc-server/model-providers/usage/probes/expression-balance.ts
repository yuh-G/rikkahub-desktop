// model-providers/usage/probes/expression-balance.ts — 自定义余额表达式探针：
// 复用 balanceOption（端点 + JSON 表达式）与默认币种，产出 UsageAmount 行。
// 全协议支持（OpenAI / Claude / Gemini），对非 OpenAI 格式自动补齐 Authorization: Bearer。

import { ensureUsageAuthHeaders, headersForProvider } from "../../checks";
import { balanceEndpointOf, balanceValueOf, ParseError } from "../balance-endpoint";
import { usageHttpFailure } from "../http";
import { balanceAxisSupportedFor, defaultBalanceCurrencyFor } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import { UsageProbeError, type UsageProbeResult } from "../types";
import type { Provider } from "../../../foundation/types";

export const EXPRESSION_BALANCE_PROBE_ID = "balance-expression";

/** 自定义表达式余额可执行条件：任意非 OAuth 供应商（OpenAI/Claude/Gemini 全协议）且开关开 + apiPath 非空。 */
export function expressionBalanceApplicable(provider: Provider): boolean {
  if (!balanceAxisSupportedFor(provider)) return false;
  const option = provider.balanceOption;
  return option?.enabled === true && String(option.apiPath ?? "").trim() !== "";
}

export const expressionBalanceProbe: UsageProbe = {
  meta: { id: EXPRESSION_BALANCE_PROBE_ID },
  matches: () => false, // 永不参与窗口轴自动探测；执行器按 custom 模式或显式 balance 轴独立调度
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const option = provider.balanceOption;
    const apiPath = String(option?.apiPath ?? "").trim();
    if (!apiPath) {
      throw new UsageProbeError("自定义余额 API Path 为空", "unavailable", "not_configured");
    }
    const endpoint = balanceEndpointOf(provider.baseUrl, apiPath);
    const headers = await headersForProvider(provider);
    ensureUsageAuthHeaders(provider, headers);
    const response = await ctx.http(endpoint, { headers, logKind: "provider:balance" });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    const resultPath = String(option?.resultPath ?? "").trim();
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
