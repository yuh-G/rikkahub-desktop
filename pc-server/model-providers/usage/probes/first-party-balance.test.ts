// model-providers/usage/probes/first-party-balance.test.ts — 10 家第一方/云平台原生余额探针行为锁。
// 覆盖：全协议免疫 /anthropic 路径变形、DeepSeek 双币种去空钱包、智谱裸 Key 与国内/海外币种、
// 阶跃星辰 /v1 vs /step_plan 分流、小米 MiMo 扣减 frozen_balance 与 tp- 分流、
// OpenRouter /credits → /key 403 自动回退、Vercel / 硅基流动 / Novita / Ollama Cloud。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../../../foundation/types";
import type { UsageHttpInit, UsageHttpResponse } from "../http";
import { isUpstreamUnexposedFor, resolveFirstPartyBalanceProbeId } from "../probe-meta";
import { FIRST_PARTY_BALANCE_PROBES } from "./first-party-balance";

const provider = (extra: Record<string, unknown>): Provider =>
  ({
    type: "openai",
    id: "p",
    enabled: true,
    name: "测试",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "sk-test-key",
    baseUrl: "https://api.deepseek.com/v1",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...extra,
  }) as unknown as Provider;

const jsonResponse = (body: unknown, status = 200): UsageHttpResponse => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text,
    json: status >= 200 && status < 300 ? body : null,
  };
};

const ctxOf = (handler: (url: string, init?: UsageHttpInit) => UsageHttpResponse | Promise<UsageHttpResponse>) => ({
  http: (async (url: string, init?: UsageHttpInit) => await handler(url, init)) as never,
  now: () => 1_733_333_333_000,
  oauthCredential: (async () => ({ access: "tok" })) as never,
});

describe("第一方原生余额探针集 (first-party-balance)", () => {
  test("DeepSeek: Claude 格式 /anthropic 仍准确打 origin /user/balance，且双币种自动剔除 0 空钱包", async () => {
    let sawUrl = "";
    let sawAuth = "";
    const p = provider({ type: "claude", baseUrl: "https://api.deepseek.com/anthropic" });
    expect(resolveFirstPartyBalanceProbeId(p)).toBe("deepseek-balance");
    const res = await FIRST_PARTY_BALANCE_PROBES["deepseek-balance"].fetch(
      p,
      ctxOf((url, init) => {
        sawUrl = url;
        sawAuth = init?.headers?.Authorization ?? "";
        return jsonResponse({
          is_available: true,
          balance_infos: [
            { currency: "CNY", total_balance: "0.00" },
            { currency: "USD", total_balance: "12.34" },
          ],
        });
      }),
    );
    expect(sawUrl).toBe("https://api.deepseek.com/user/balance");
    expect(sawAuth).toBe("Bearer sk-test-key");
    expect(res.amounts).toEqual([{ kind: "currency", balance: 12.34, currencyCode: "USD", labelKey: "wallet" }]);
  });

  test("智谱: 裸 Key 鉴权，国内 CNY、api.z.ai 记 USD，免疫 Claude /api/anthropic", async () => {
    let sawUrl = "";
    let sawAuth = "";
    const resCn = await FIRST_PARTY_BALANCE_PROBES["zhipu-balance"].fetch(
      provider({ type: "claude", baseUrl: "https://open.bigmodel.cn/api/anthropic", apiKey: "zhipu-raw-key" }),
      ctxOf((url, init) => {
        sawUrl = url;
        sawAuth = init?.headers?.Authorization ?? "";
        return jsonResponse({ success: true, data: { availableBalance: 48.2 } });
      }),
    );
    expect(sawUrl).toBe("https://open.bigmodel.cn/api/biz/account/query-customer-account-report");
    expect(sawAuth).toBe("zhipu-raw-key");
    expect(resCn.amounts).toEqual([{ kind: "currency", balance: 48.2, currencyCode: "CNY", labelKey: "wallet" }]);

    const resIntl = await FIRST_PARTY_BALANCE_PROBES["zhipu-balance"].fetch(
      provider({ baseUrl: "https://api.z.ai/api/paas/v4" }),
      ctxOf(() => jsonResponse({ success: true, data: { balance: "15.5" } })),
    );
    expect(resIntl.amounts).toEqual([{ kind: "currency", balance: 15.5, currencyCode: "USD", labelKey: "wallet" }]);
  });

  test("月之暗面: /anthropic 兼容且 .cn=CNY / .ai=USD", async () => {
    let sawUrl = "";
    const res = await FIRST_PARTY_BALANCE_PROBES["moonshot-balance"].fetch(
      provider({ type: "claude", baseUrl: "https://api.moonshot.cn/anthropic" }),
      ctxOf((url) => {
        sawUrl = url;
        return jsonResponse({ data: { available_balance: 33.5 } });
      }),
    );
    expect(sawUrl).toBe("https://api.moonshot.cn/v1/users/me/balance");
    expect(res.amounts).toEqual([{ kind: "currency", balance: 33.5, currencyCode: "CNY", labelKey: "wallet" }]);
  });

  test("阶跃星辰: /v1 查余额，/step_plan 归入 upstream-unexposed 静默排除", async () => {
    const stepPlan = provider({ type: "claude", baseUrl: "https://api.stepfun.com/step_plan" });
    expect(resolveFirstPartyBalanceProbeId(stepPlan)).toBeNull();
    expect(isUpstreamUnexposedFor(stepPlan)).toBe(true);

    const payg = provider({ baseUrl: "https://api.stepfun.com/v1" });
    expect(resolveFirstPartyBalanceProbeId(payg)).toBe("stepfun-balance");
    const res = await FIRST_PARTY_BALANCE_PROBES["stepfun-balance"].fetch(
      payg,
      ctxOf(() => jsonResponse({ balance: 19.8 })),
    );
    expect(res.amounts).toEqual([{ kind: "currency", balance: 19.8, currencyCode: "CNY", labelKey: "wallet" }]);
  });

  test("小米 MiMo: 扣减 frozen_balance；tp- 前缀 Key 不走余额而转给 mimo-token-plan", async () => {
    expect(resolveFirstPartyBalanceProbeId(provider({ baseUrl: "https://api.xiaomimimo.com/v1", apiKey: "tp-plan" }))).toBeNull();
    const res = await FIRST_PARTY_BALANCE_PROBES["mimo-balance"].fetch(
      provider({ baseUrl: "https://api.xiaomimimo.com/v1", apiKey: "sk-mimo" }),
      ctxOf(() =>
        jsonResponse({
          balance_infos: [{ currency: "CNY", total_available: "100.00", frozen_balance: "12.50" }],
        }),
      ),
    );
    expect(res.amounts).toEqual([{ kind: "currency", balance: 87.5, currencyCode: "CNY", labelKey: "wallet" }]);
  });

  test("OpenRouter: 优先 /credits；普通 Key 403 自动回退 /key（有限额与无上限两种形态）；配 balanceApiKey 403 直接报错", async () => {
    // 1) /credits 成功
    const ok = await FIRST_PARTY_BALANCE_PROBES["openrouter-balance"].fetch(
      provider({ baseUrl: "https://openrouter.ai/api/v1", balanceApiKey: "sk-mgmt" }),
      ctxOf((url) => {
        expect(url).toBe("https://openrouter.ai/api/v1/credits");
        return jsonResponse({ data: { total_credits: 50, total_usage: 12.25 } });
      }),
    );
    expect(ok.amounts).toEqual([{ kind: "currency", balance: 37.75, spent: 12.25, currencyCode: "USD", labelKey: "wallet" }]);

    // 2) 未填 balanceApiKey 且 /credits 403 → 自动回退 /key（有限额）
    const calls: string[] = [];
    const fallbackCapped = await FIRST_PARTY_BALANCE_PROBES["openrouter-balance"].fetch(
      provider({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-infer" }),
      ctxOf((url) => {
        calls.push(url);
        if (url.endsWith("/credits")) return jsonResponse({ error: "forbidden" }, 403);
        return jsonResponse({ data: { limit: 10, limit_remaining: 7.5, usage: 2.5 } });
      }),
    );
    expect(calls).toEqual(["https://openrouter.ai/api/v1/credits", "https://openrouter.ai/api/v1/key"]);
    expect(fallbackCapped.amounts).toEqual([
      { kind: "currency", balance: 7.5, spent: 2.5, spendLimit: 10, usedPercent: 25, currencyCode: "USD", labelKey: "token_quota" },
    ]);

    // 3) 未填 balanceApiKey 且 /key 无上限（limit: null）→ 报 key_usage 已用消费
    const fallbackUncapped = await FIRST_PARTY_BALANCE_PROBES["openrouter-balance"].fetch(
      provider({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-infer" }),
      ctxOf((url) =>
        url.endsWith("/credits") ? jsonResponse({}, 403) : jsonResponse({ data: { limit: null, usage: 4.12 } }),
      ),
    );
    expect(fallbackUncapped.amounts).toEqual([{ kind: "currency", spent: 4.12, currencyCode: "USD", labelKey: "key_usage" }]);

    // 4) 已配 balanceApiKey 仍 403 → 直接 auth_rejected，不掩盖错误管理密钥
    await expect(
      FIRST_PARTY_BALANCE_PROBES["openrouter-balance"].fetch(
        provider({ baseUrl: "https://openrouter.ai/api/v1", balanceApiKey: "sk-bad-mgmt" }),
        ctxOf(() => jsonResponse("forbidden", 403)),
      ),
    ).rejects.toMatchObject({ code: "auth_rejected" });
  });

  test("Vercel / 硅基流动 / Novita AI / Ollama Cloud 精确换算与币种", async () => {
    const vercel = await FIRST_PARTY_BALANCE_PROBES["vercel-balance"].fetch(
      provider({ baseUrl: "https://ai-gateway.vercel.sh/v1" }),
      ctxOf(() => jsonResponse({ balance: "9.5" })),
    );
    expect(vercel.amounts).toEqual([{ kind: "currency", balance: 9.5, currencyCode: "USD", labelKey: "wallet" }]);

    const sfCn = await FIRST_PARTY_BALANCE_PROBES["siliconflow-balance"].fetch(
      provider({ baseUrl: "https://api.siliconflow.cn/v1" }),
      ctxOf(() => jsonResponse({ data: { totalBalance: "28.8" } })),
    );
    expect(sfCn.amounts).toEqual([{ kind: "currency", balance: 28.8, currencyCode: "CNY", labelKey: "wallet" }]);

    const novita = await FIRST_PARTY_BALANCE_PROBES["novita-balance"].fetch(
      provider({ baseUrl: "https://api.novita.ai/v3/openai" }),
      ctxOf(() => jsonResponse({ availableBalance: 125_000 })),
    );
    expect(novita.amounts).toEqual([{ kind: "currency", balance: 12.5, currencyCode: "USD", labelKey: "wallet" }]);

    const ollama = await FIRST_PARTY_BALANCE_PROBES["ollama-cloud-balance"].fetch(
      provider({ baseUrl: "https://ollama.com/v1" }),
      ctxOf(() => jsonResponse({ balance: 14, currency: "USD" })),
    );
    expect(ollama.amounts).toEqual([{ kind: "currency", balance: 14, currencyCode: "USD", labelKey: "wallet" }]);
  });
});
