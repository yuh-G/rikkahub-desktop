// model-providers/usage/probes/oauth-usage-probes.test.ts — OAuth 订阅探针行为锁。
// Claude:五小时/七天顶层窗、limits[] 模型专属周窗(scoped+label)、spend 小额单位折算
//   (exponent)、无 5h/7d 窗时 spend 折 monthly、已用 0 省略 resetsAt、
//   anthropic-beta 头、未登录引导。Codex:primary/secondary 按 limit_window_seconds
//   分类(18000/604800/2592000)、ChatGPT-Account-Id 透传、credits 点数行(无限标志)、
//   spend_control 折 monthly、plan_type。Kimi:两域名、旧计数优先+ratio 补缺、
//   月双桶(monthly/scoped)。登记位:命中但明确「暂未接入」。令牌经 ctx 注入,不触存储。

import { describe, expect, test } from "bun:test";
import type { Provider, ProviderOAuth } from "../../../foundation/types";
import { claudeOauthUsageProbe } from "./claude-oauth-usage";
import { openaiCodexUsageProbe } from "./openai-codex-usage";
import { kimiCodingUsageProbe } from "./kimi-coding-usage";
import { githubCopilotUsageProbe } from "./github-copilot-usage";
import { xaiGrokUsageProbe } from "./xai-grok-usage";
import type { UsageHttpInit, UsageHttpResponse } from "../http";

const oauthOf = (flow: NonNullable<ProviderOAuth["flow"]>): ProviderOAuth => ({
  flow,
  credential: { refresh: "r", access: "tok", expires: Date.now() + 3_600_000 },
  signedInAt: 0,
});

const provider = (extra: Record<string, unknown>): Provider =>
  ({
    type: "openai",
    id: "p",
    enabled: true,
    name: "订阅",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "",
    baseUrl: "https://api.anthropic.com/v1",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...extra,
  }) as unknown as Provider;

const jsonResponse = (body: unknown, status = 200): UsageHttpResponse => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, headers: new Headers(), text, json: status === 200 ? body : null };
};

const FIXED_NOW = 1_733_333_333_000;
const ctxOf = (
  handler: (url: string, init?: UsageHttpInit) => UsageHttpResponse | Promise<UsageHttpResponse>,
  credential: { access?: string; accountId?: string } = { access: "tok" },
) => ({
  http: (async (url: string, init?: UsageHttpInit) => await handler(url, init)) as never,
  now: () => FIXED_NOW,
  oauthCredential: (async () => ({
    access: credential.access ?? "",
    ...(credential.accountId ? { accountId: credential.accountId } : {}),
  })) as never,
});

describe("Claude 订阅探针(claude-oauth-usage)", () => {
  test("five_hour/seven_day → session/weekly;weekly_scoped → scoped+模型名;spend 折算小额单位", async () => {
    let sawAuth = "";
    let sawBeta = "";
    const result = await claudeOauthUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("anthropic") }),
      ctxOf((_url, init) => {
        sawAuth = init?.headers?.Authorization ?? "";
        sawBeta = init?.headers?.["anthropic-beta"] ?? "";
        return jsonResponse({
          five_hour: { utilization: 30, resets_at: 1_733_333_333 },
          seven_day: { used_percentage: 55.5, resets_at: "2030-01-01T00:00:00Z" },
          limits: [{ kind: "weekly_scoped", percent: 12, resets_at: 1_733_390_000, scope: { model: { display_name: "Fable" } } }],
          spend: { used: { amount_minor: 250, currency: "USD", exponent: 2 }, limit: { amount_minor: 10000, currency: "USD", exponent: 2 }, percent: 2.5 },
        });
      }),
    );
    expect(sawAuth).toBe("Bearer tok");
    expect(sawBeta).toBe("oauth-2025-04-20");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 30, windowMinutes: 300, resetsAt: 1_733_333_333_000 },
      { kind: "weekly", usedPercent: 55.5, windowMinutes: 10080, resetsAt: Date.parse("2030-01-01T00:00:00Z") },
      { kind: "scoped", usedPercent: 12, windowMinutes: 10080, label: "Fable", resetsAt: 1_733_390_000_000 },
    ]);
    expect(result.amounts).toEqual([
      { kind: "currency", labelKey: "overage", spent: 2.5, spendLimit: 100, usedPercent: 2.5, currencyCode: "USD" },
    ]);
    expect(result.preview).toContain("five_hour");
  });

  test("extra_usage 按 decimal_places 折主单位，is_enabled:false 跳过，并兼容顶层 seven_day_opus/sonnet", async () => {
    const res = await claudeOauthUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("anthropic") }),
      ctxOf(() =>
        jsonResponse({
          five_hour: { utilization: 10, resets_at: FIXED_NOW + 60_000 },
          seven_day_opus: { utilization: 25, resets_at: FIXED_NOW + 120_000 },
          seven_day_sonnet: { utilization: 15 },
          extra_usage: { is_enabled: true, monthly_limit: 10000, used_credits: 900, currency: "USD", decimal_places: 2 },
        }),
      ),
    );
    expect(res.windows?.map((w) => [w.kind, w.label ?? "", w.usedPercent])).toEqual([
      ["session", "", 10],
      ["scoped", "Opus", 25],
      ["scoped", "Sonnet", 15],
    ]);
    expect(res.amounts).toEqual([
      { kind: "currency", labelKey: "overage", spent: 9, spendLimit: 100, usedPercent: 9, currencyCode: "USD" },
    ]);

    const disabledExtra = await claudeOauthUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("anthropic") }),
      ctxOf(() =>
        jsonResponse({
          five_hour: { utilization: 5 },
          extra_usage: { is_enabled: false, monthly_limit: 5000, used_credits: 100, currency: "USD" },
        }),
      ),
    );
    expect(disabledExtra.amounts).toBeUndefined();
  });

  test("企业席位(无 5h/7d 窗)spend 上限折 monthly;已用 0 的窗口省略 resetsAt(占位值)", async () => {
    const enterprise = await claudeOauthUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("anthropic") }),
      ctxOf(() => jsonResponse({
        spend: { used: { amount_minor: 0, currency: "USD" }, limit: { amount_minor: 50000, currency: "USD" } },
      })),
    );
    expect(enterprise.windows).toEqual([{ kind: "monthly", usedPercent: 0, windowMinutes: 43200 }]);
    expect(enterprise.amounts).toEqual([
      { kind: "currency", labelKey: "overage", spent: 0, spendLimit: 500, usedPercent: 0, currencyCode: "USD" },
    ]);
    const zeroSession = await claudeOauthUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("anthropic") }),
      ctxOf(() => jsonResponse({
        five_hour: { utilization: 0, resets_at: FIXED_NOW + 300_000 },
        seven_day: { utilization: 10, resets_at: FIXED_NOW + 600_000 },
      })),
    );
    // 0% 是真实读数,窗口保留;其 resetsAt 是上游占位值,省略不展示虚假倒计时。
    expect(zeroSession.windows).toEqual([
      { kind: "session", usedPercent: 0, windowMinutes: 300 },
      { kind: "weekly", usedPercent: 10, windowMinutes: 10080, resetsAt: FIXED_NOW + 600_000 },
    ]);
  });

  test("未登录 → unavailable 引导登录;matches 按 anthropic flow 命中", async () => {
    await expect(
      claudeOauthUsageProbe.fetch(provider({ authMode: "oauth", oauthFlow: "anthropic" }), ctxOf(() => jsonResponse({}))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("登录") });
    expect(claudeOauthUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("anthropic") }))).toBe(true);
    expect(claudeOauthUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("xai") }))).toBe(false);
  });
});

describe("ChatGPT 订阅探针(openai-codex-usage)", () => {
  test("primary/secondary 按秒数分类;ChatGPT-Account-Id 透传;credits 点数行 + plan_type", async () => {
    let sawAccount = "";
    const result = await openaiCodexUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("openai-chatgpt") }),
      ctxOf((_url, init) => {
        sawAccount = init?.headers?.["ChatGPT-Account-Id"] ?? "";
        return jsonResponse({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_at: 1_733_333_333 },
            secondary_window: { used_percent: 70, limit_window_seconds: 604800, reset_at: 1_733_390_000 },
          },
          credits: { has_credits: true, balance: "5.5" },
        });
      }, { access: "tok", accountId: "acct-9" }),
    );
    expect(sawAccount).toBe("acct-9");
    expect(result.planType).toBe("plus");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 40, windowMinutes: 300, resetsAt: 1_733_333_333_000 },
      { kind: "weekly", usedPercent: 70, windowMinutes: 10080, resetsAt: 1_733_390_000_000 },
    ]);
    expect(result.amounts).toEqual([{ kind: "credits", balance: 5.5 }]);
  });

  test("免费方案 secondary=30 天月窗;无 rate_limit 时 spend_control 折 monthly(剩余反转)", async () => {
    const free = await openaiCodexUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("openai-codex") }),
      ctxOf(() => jsonResponse({
        rate_limit: { secondary_window: { used_percent: 10, limit_window_seconds: 2_592_000, reset_at: 1_735_000_000 } },
      })),
    );
    expect(free.windows).toEqual([{ kind: "monthly", usedPercent: 10, windowMinutes: 43200, resetsAt: 1_735_000_000_000 }]);
    const capped = await openaiCodexUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("openai-codex") }),
      ctxOf(() => jsonResponse({ spend_control: { individual_limit: { remaining_percent: 25, reset_at: 1_735_000_000 } } })),
    );
    expect(capped.windows).toEqual([{ kind: "monthly", usedPercent: 75, windowMinutes: 43200, resetsAt: 1_735_000_000_000 }]);
  });

  test("matches 命中两个 ChatGPT flow,不认别家", () => {
    expect(openaiCodexUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("openai-chatgpt") }))).toBe(true);
    expect(openaiCodexUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("openai-codex") }))).toBe(true);
    expect(openaiCodexUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("anthropic") }))).toBe(false);
  });
});

describe("Kimi 订阅探针(kimi-coding-usage)", () => {
  test("域名跟随 baseUrl(海外走 api.kimi.ai,统一补 /v1);旧计数优先,ratio 补月双桶", async () => {
    let sawUrl = "";
    const result = await kimiCodingUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("kimi-coding"), baseUrl: "https://api.kimi.ai/coding" }),
      ctxOf((url) => {
        sawUrl = url;
        return jsonResponse({
          limits: [{ window: { duration: 5, timeUnit: "HOUR" }, detail: { limit: "100", remaining: "77", resetTime: "2030-01-01T05:00:00Z" } }],
          usage: { limit: "200", remaining: "80" },
          usages: {
            limit_5h: { used_ratio: 0.99, reset_time: "2030-01-01T05:00:00Z" }, // 旧计数在场,不覆盖
            limit_month_total: { used_ratio: 0.4, reset_time: "2030-02-01T00:00:00Z" },
            limit_month_code: { used_ratio: 0.35 },
          },
        });
      }),
    );
    expect(sawUrl).toBe("https://api.kimi.ai/coding/v1/usages");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 23, windowMinutes: 300, resetsAt: Date.parse("2030-01-01T05:00:00Z") },
      { kind: "weekly", usedPercent: 60, windowMinutes: 10080 },
      { kind: "monthly", usedPercent: 40, windowMinutes: 43200, resetsAt: Date.parse("2030-02-01T00:00:00Z") },
      { kind: "scoped", usedPercent: 35, windowMinutes: 43200, labelKey: "monthly_code" },
    ]);
    expect(result.preview).toContain("limit_month_code");
  });

  test("Kimi 探针兼容 API Key 模式（手动指定探针场景，不强锁 OAuth）", async () => {
    let sawAuth = "";
    const res = await kimiCodingUsageProbe.fetch(
      provider({ apiKey: "sk-kimi-coding", baseUrl: "https://api.kimi.com/coding" }),
      ctxOf((_url, init) => {
        sawAuth = init?.headers?.Authorization ?? "";
        return jsonResponse({ usages: { limit_5h: { used_ratio: 0.5 } } });
      }),
    );
    expect(sawAuth).toBe("Bearer sk-kimi-coding");
    expect(res.windows).toEqual([{ kind: "session", usedPercent: 50, windowMinutes: 300 }]);
  });

  test("仅 ratio 形态也能出 session/weekly;非官方域名 unavailable", async () => {
    const ratioOnly = await kimiCodingUsageProbe.fetch(
      provider({ authMode: "oauth", oauth: oauthOf("kimi-coding"), baseUrl: "https://api.kimi.com/coding" }),
      ctxOf(() => jsonResponse({ usages: { limit_5h: { used_ratio: 0.2 }, limit_7d: { used_ratio: "0.6" } } })),
    );
    expect(ratioOnly.windows?.map((w) => [w.kind, w.usedPercent])).toEqual([["session", 20], ["weekly", 60]]);
    await expect(
      kimiCodingUsageProbe.fetch(
        provider({ authMode: "oauth", oauth: oauthOf("kimi-coding"), baseUrl: "https://relay.example.com/coding" }),
        ctxOf(() => jsonResponse({})),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("官方域名") });
  });
});

describe("登记位探针(Copilot / Grok)", () => {
  test("flow 命中但查询给出明确「暂未接入」文案(unavailable,不是含糊的没有读数)", async () => {
    expect(githubCopilotUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("github-copilot") }))).toBe(true);
    expect(xaiGrokUsageProbe.matches(provider({ authMode: "oauth", oauth: oauthOf("xai") }))).toBe(true);
    await expect(
      githubCopilotUsageProbe.fetch(provider({ authMode: "oauth", oauth: oauthOf("github-copilot") }), ctxOf(() => jsonResponse({}))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("暂未接入") });
    await expect(
      xaiGrokUsageProbe.fetch(provider({ authMode: "oauth", oauth: oauthOf("xai") }), ctxOf(() => jsonResponse({}))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("暂未接入") });
  });
});
