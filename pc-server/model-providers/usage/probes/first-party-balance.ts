// model-providers/usage/probes/first-party-balance.ts — 已知第一方 / 云平台原生余额探针集。
//
// 为什么独立于 expression-balance？
// 1. 彻底免疫协议格式切换（OpenAI / Claude / Gemini）：无论 baseUrl 尾部是 /v1、/anthropic
//    还是 /v1beta，永远基于当前真实 {host} 构造官方准确查账端点，绝不拼出 /anthropic/user/balance 404；
// 2. 精确处理厂商口径细节：DeepSeek 双币种去空钱包、小米 MiMo 扣减 frozen_balance、
//    OpenRouter 普通 Key 401/403 自动回落 /api/v1/key、智谱裸 Key 鉴权、Novita ÷10000 换算；
// 3. 编译期穷尽 Record<FirstPartyBalanceProbeId, UsageProbe>，与 catalog / probe-meta 零漂移。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, cleanBearerKey, isRecord, nonEmptyString, requireProviderApiKey } from "../parse-utils";
import { resolveFirstPartyBalanceProbeId, ZHIPU_QUOTA_HOSTS } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  hostOfBaseUrl,
  UsageProbeError,
  usagePercent,
  type FirstPartyBalanceProbeId,
  type UsageAmount,
  type UsageProbeResult,
} from "../types";

function filterZeroCurrencyWallets(amounts: UsageAmount[]): UsageAmount[] {
  const hasPositive = amounts.some((item) => item.balance !== undefined && item.balance > 0);
  if (!hasPositive) return amounts.length > 0 ? [amounts[0]!] : [];
  return amounts.filter((item) => item.balance === undefined || item.balance > 0);
}

function bearerHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
}

const deepseekBalanceProbe: UsageProbe = {
  meta: { id: "deepseek-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "deepseek-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "DeepSeek");
    const host = hostOfBaseUrl(provider.baseUrl) ?? "api.deepseek.com";
    const response = await ctx.http(`https://${host}/user/balance`, {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json) || !Array.isArray(response.json.balance_infos)) {
      throw new UsageProbeError("DeepSeek 余额响应格式异常", "unavailable", "parse_error");
    }
    const rawAmounts: UsageAmount[] = [];
    for (const info of response.json.balance_infos) {
      if (!isRecord(info)) continue;
      const total = asFiniteNumber(info.total_balance);
      if (total === null) continue;
      const currency = nonEmptyString(info.currency) ?? "CNY";
      rawAmounts.push({
        kind: "currency",
        balance: total,
        currencyCode: currency,
        labelKey: "wallet",
      });
    }
    const amounts = filterZeroCurrencyWallets(rawAmounts);
    if (amounts.length === 0) {
      throw new UsageProbeError("DeepSeek 余额响应没有可用的余额项", "unavailable", "parse_error");
    }
    return { amounts, preview: response.text };
  },
};

const zhipuBalanceProbe: UsageProbe = {
  meta: { id: "zhipu-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "zhipu-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "智谱");
    const host = hostOfBaseUrl(provider.baseUrl);
    const originHost = host && ZHIPU_QUOTA_HOSTS.has(host) ? host : "open.bigmodel.cn";
    const response = await ctx.http(`https://${originHost}/api/biz/account/query-customer-account-report`, {
      headers: {
        // 智谱 /api/biz/account 与套餐端点同款，惯例使用裸 Key（不加 Bearer）。
        Authorization: apiKey,
        Accept: "application/json",
        "Accept-Language": "en-US,en",
      },
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("智谱余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    if (response.json.success === false) {
      const msg = nonEmptyString(response.json.msg) ?? "未知错误";
      throw new UsageProbeError(`智谱余额查询失败：${msg}`, "unavailable", "upstream_error");
    }
    const data = isRecord(response.json.data) ? response.json.data : response.json;
    const available = asFiniteNumber(data.availableBalance) ?? asFiniteNumber(data.balance);
    if (available === null) {
      throw new UsageProbeError("智谱余额响应缺少可用余额字段", "unavailable", "parse_error");
    }
    const currencyCode = originHost.endsWith("bigmodel.cn") ? "CNY" : "USD";
    return {
      amounts: [{ kind: "currency", balance: available, currencyCode, labelKey: "wallet" }],
      preview: response.text,
    };
  },
};

const moonshotBalanceProbe: UsageProbe = {
  meta: { id: "moonshot-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "moonshot-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "月之暗面");
    const host = hostOfBaseUrl(provider.baseUrl) === "api.moonshot.ai" ? "api.moonshot.ai" : "api.moonshot.cn";
    const response = await ctx.http(`https://${host}/v1/users/me/balance`, {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("月之暗面余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const data = isRecord(response.json.data) ? response.json.data : response.json;
    const available = asFiniteNumber(data.available_balance);
    if (available === null) {
      throw new UsageProbeError("月之暗面余额响应缺少 available_balance 字段", "unavailable", "parse_error");
    }
    const currencyCode = host.endsWith(".cn") ? "CNY" : "USD";
    return {
      amounts: [{ kind: "currency", balance: available, currencyCode, labelKey: "wallet" }],
      preview: response.text,
    };
  },
};

const stepfunBalanceProbe: UsageProbe = {
  meta: { id: "stepfun-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "stepfun-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "阶跃星辰");
    const host = hostOfBaseUrl(provider.baseUrl) === "api.stepfun.ai" ? "api.stepfun.ai" : "api.stepfun.com";
    const response = await ctx.http(`https://${host}/v1/accounts`, {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("阶跃星辰余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const balance = asFiniteNumber(response.json.balance);
    if (balance === null) {
      throw new UsageProbeError("阶跃星辰余额响应缺少 balance 字段", "unavailable", "parse_error");
    }
    return {
      amounts: [{ kind: "currency", balance, currencyCode: "CNY", labelKey: "wallet" }],
      preview: response.text,
    };
  },
};

const mimoBalanceProbe: UsageProbe = {
  meta: { id: "mimo-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "mimo-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "小米 MiMo");
    const response = await ctx.http("https://api.xiaomimimo.com/v1/platform/balance", {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json) || !Array.isArray(response.json.balance_infos)) {
      throw new UsageProbeError("小米 MiMo 余额响应格式异常", "unavailable", "parse_error");
    }
    const rawAmounts: UsageAmount[] = [];
    for (const info of response.json.balance_infos) {
      if (!isRecord(info)) continue;
      const totalAvailable = asFiniteNumber(info.total_available);
      if (totalAvailable === null) continue;
      const frozen = asFiniteNumber(info.frozen_balance) ?? 0;
      const currency = nonEmptyString(info.currency) ?? "CNY";
      rawAmounts.push({
        kind: "currency",
        balance: totalAvailable - frozen,
        currencyCode: currency,
        labelKey: "wallet",
      });
    }
    const amounts = filterZeroCurrencyWallets(rawAmounts);
    if (amounts.length === 0) {
      throw new UsageProbeError("小米 MiMo 余额响应没有可用的余额项", "unavailable", "parse_error");
    }
    return { amounts, preview: response.text };
  },
};

const openrouterBalanceProbe: UsageProbe = {
  meta: { id: "openrouter-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "openrouter-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const balanceKey = cleanBearerKey(provider.balanceApiKey);
    const mainKey = cleanBearerKey(provider.apiKey);
    const effectiveKey = balanceKey || mainKey;
    if (!effectiveKey) {
      throw new UsageProbeError("请先填写 OpenRouter API Key 后再查询余额", "unavailable", "missing_credentials", {
        missingField: "apiKey",
      });
    }

    const creditsRes = await ctx.http("https://openrouter.ai/api/v1/credits", {
      headers: bearerHeaders(effectiveKey),
      logKind: "provider:balance",
      // 未填管理密钥时普通推理 Key 查 /credits 常回 403，随后自动回落 /key；压制本次预期内失败日志。
      suppressFailureLog: !balanceKey,
    });

    if (creditsRes.ok) {
      if (!isRecord(creditsRes.json)) {
        throw new UsageProbeError("OpenRouter 余额响应不是 JSON 对象", "unavailable", "parse_error");
      }
      const data = isRecord(creditsRes.json.data) ? creditsRes.json.data : creditsRes.json;
      const totalCredits = asFiniteNumber(data.total_credits);
      const totalUsage = asFiniteNumber(data.total_usage);
      if (totalCredits === null || totalUsage === null) {
        throw new UsageProbeError("OpenRouter 余额响应缺少 total_credits / total_usage", "unavailable", "parse_error");
      }
      return {
        amounts: [
          {
            kind: "currency",
            balance: totalCredits - totalUsage,
            spent: totalUsage,
            currencyCode: "USD",
            labelKey: "wallet",
          },
        ],
        preview: creditsRes.text,
      };
    }

    // 配置了专用管理密钥仍被拒，直接报错不掩盖错误凭据。
    if (balanceKey || (creditsRes.status !== 401 && creditsRes.status !== 403)) {
      throw usageHttpFailure(creditsRes.status, creditsRes.text, creditsRes.headers.get("retry-after"), ctx.now());
    }

    // 普通推理 Key 自动回退 /api/v1/key 查看 Key 限额与累计消费。
    const keyRes = await ctx.http("https://openrouter.ai/api/v1/key", {
      headers: bearerHeaders(effectiveKey),
      logKind: "provider:balance",
    });
    if (!keyRes.ok) {
      throw usageHttpFailure(keyRes.status, keyRes.text, keyRes.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(keyRes.json)) {
      throw new UsageProbeError("OpenRouter Key 信息响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const data = isRecord(keyRes.json.data) ? keyRes.json.data : keyRes.json;
    const limit = asFiniteNumber(data.limit);
    const usage = asFiniteNumber(data.usage);
    const remaining = asFiniteNumber(data.limit_remaining);

    if (limit !== null && limit > 0) {
      const spent = usage ?? (remaining !== null ? Math.max(0, limit - remaining) : 0);
      const bal = remaining ?? Math.max(0, limit - spent);
      const usedPct = usagePercent((spent / limit) * 100);
      return {
        amounts: [
          {
            kind: "currency",
            balance: bal,
            spent,
            spendLimit: limit,
            ...(usedPct !== null ? { usedPercent: usedPct } : {}),
            currencyCode: "USD",
            labelKey: "token_quota",
          },
        ],
        preview: keyRes.text,
      };
    }
    if (usage !== null) {
      return {
        amounts: [
          {
            kind: "currency",
            spent: usage,
            currencyCode: "USD",
            labelKey: "key_usage",
          },
        ],
        preview: keyRes.text,
      };
    }
    throw new UsageProbeError("OpenRouter Key 响应缺少可用消费信息", "unavailable", "parse_error");
  },
};

const vercelBalanceProbe: UsageProbe = {
  meta: { id: "vercel-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "vercel-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const effectiveKey = cleanBearerKey(provider.balanceApiKey) || cleanBearerKey(provider.apiKey);
    if (!effectiveKey) {
      throw new UsageProbeError("请先填写 Vercel API Key 后再查询余额", "unavailable", "missing_credentials", {
        missingField: "apiKey",
      });
    }
    const response = await ctx.http("https://ai-gateway.vercel.sh/v1/credits", {
      headers: bearerHeaders(effectiveKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("Vercel 余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const balance = asFiniteNumber(response.json.balance);
    if (balance === null) {
      throw new UsageProbeError("Vercel 余额响应缺少 balance 字段", "unavailable", "parse_error");
    }
    return {
      amounts: [{ kind: "currency", balance, currencyCode: "USD", labelKey: "wallet" }],
      preview: response.text,
    };
  },
};

const siliconflowBalanceProbe: UsageProbe = {
  meta: { id: "siliconflow-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "siliconflow-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "硅基流动");
    const host = hostOfBaseUrl(provider.baseUrl) === "api.siliconflow.com" ? "api.siliconflow.com" : "api.siliconflow.cn";
    const response = await ctx.http(`https://${host}/v1/user/info`, {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("硅基流动余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const data = isRecord(response.json.data) ? response.json.data : response.json;
    const balance = asFiniteNumber(data.totalBalance) ?? asFiniteNumber(data.balance);
    if (balance === null) {
      throw new UsageProbeError("硅基流动余额响应缺少 totalBalance 字段", "unavailable", "parse_error");
    }
    const currencyCode = host.endsWith(".cn") ? "CNY" : "USD";
    return {
      amounts: [{ kind: "currency", balance, currencyCode, labelKey: "wallet" }],
      preview: response.text,
    };
  },
};

const novitaBalanceProbe: UsageProbe = {
  meta: { id: "novita-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "novita-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "Novita AI");
    const response = await ctx.http("https://api.novita.ai/v3/user/balance", {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("Novita AI 余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const raw = asFiniteNumber(response.json.availableBalance);
    if (raw === null) {
      throw new UsageProbeError("Novita AI 余额响应缺少 availableBalance 字段", "unavailable", "parse_error");
    }
    // Novita 金额单位为 0.0001 USD。
    return {
      amounts: [{ kind: "currency", balance: raw / 10_000, currencyCode: "USD", labelKey: "wallet" }],
      preview: response.text,
    };
  },
};

const ollamaCloudBalanceProbe: UsageProbe = {
  meta: { id: "ollama-cloud-balance" },
  matches: (provider) => resolveFirstPartyBalanceProbeId(provider) === "ollama-cloud-balance",
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    const apiKey = requireProviderApiKey(provider, "Ollama Cloud");
    const response = await ctx.http("https://ollama.com/api/balance", {
      headers: bearerHeaders(apiKey),
      logKind: "provider:balance",
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("Ollama Cloud 余额响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const data = isRecord(response.json.data) ? response.json.data : response.json;
    const balance =
      asFiniteNumber(data.balance) ?? asFiniteNumber(data.remaining) ?? asFiniteNumber(data.credits);
    if (balance === null) {
      throw new UsageProbeError("Ollama Cloud 余额响应缺少余额字段", "unavailable", "parse_error");
    }
    const currencyCode = nonEmptyString(data.currency);
    const kind = currencyCode || data.balance !== undefined || data.remaining !== undefined ? "currency" : "credits";
    return {
      amounts: [
        {
          kind,
          balance,
          ...(currencyCode ? { currencyCode } : {}),
          ...(kind === "currency" ? { labelKey: "wallet" } : {}),
        },
      ],
      preview: response.text,
    };
  },
};

export const FIRST_PARTY_BALANCE_PROBES: Readonly<Record<FirstPartyBalanceProbeId, UsageProbe>> = {
  "deepseek-balance": deepseekBalanceProbe,
  "zhipu-balance": zhipuBalanceProbe,
  "moonshot-balance": moonshotBalanceProbe,
  "stepfun-balance": stepfunBalanceProbe,
  "mimo-balance": mimoBalanceProbe,
  "openrouter-balance": openrouterBalanceProbe,
  "vercel-balance": vercelBalanceProbe,
  "siliconflow-balance": siliconflowBalanceProbe,
  "novita-balance": novitaBalanceProbe,
  "ollama-cloud-balance": ollamaCloudBalanceProbe,
};

export function resolveFirstPartyBalanceProbeIn(
  provider: Provider,
  probes: Readonly<Record<FirstPartyBalanceProbeId, UsageProbe>>,
): UsageProbe | null {
  const id = resolveFirstPartyBalanceProbeId(provider);
  return id ? probes[id] ?? null : null;
}

export function resolveFirstPartyBalanceProbe(provider: Provider): UsageProbe | null {
  return resolveFirstPartyBalanceProbeIn(provider, FIRST_PARTY_BALANCE_PROBES);
}
