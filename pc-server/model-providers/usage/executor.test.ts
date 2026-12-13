// model-providers/usage/executor.test.ts — 执行器与解析的行为锁:
// ① 解析顺序:手动 adapter 优先于 matches,未知 id 兜底 null;② 两轴独立合并
// (窗口探针 + 金额表达式探针同读数);③ 部分失败挂 failures 不整体失败,全失败才
// throw 且窗口轴错误优先;④ 无可执行轴 = unavailable;⑤ enabled:false 只关窗口轴,
// 金额轴照跑;⑥ 盖戳 probeId/fetchedAt 与 preview 截断。
// 全部经 *In 注入假探针/假 HTTP,不碰模块级注册表与全局 fetch。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../../foundation/types";
import type { UsageHttpInit, UsageHttpResponse } from "./http";
import { resolveWindowProbeIn, usageEnabledFor, USAGE_WINDOW_PROBES, type UsageProbe } from "./registry";
import { USAGE_PROBE_META_LIST } from "./probe-meta";
import { expressionBalanceApplicable, expressionBalanceProbe } from "./probes/expression-balance";
import {
  createUsageStore,
  fetchProviderUsageIn,
  providerUsageConfigChanged,
  resolveSnapshotOnFailure,
} from "./executor";
import { DEEPSEEK_PROVIDER_ID, MINIMAX_PROVIDER_ID, MOONSHOT_PROVIDER_ID, OPENAI_PROVIDER_ID, ZHIPU_PROVIDER_ID } from "../catalog";
import { UsageProbeError, type UsageProbeResult, type UsageSnapshot } from "./types";

const baseProvider = (overrides: Partial<Provider> = {}): Provider =>
  ({
    type: "openai",
    id: "p1",
    enabled: true,
    name: "测试供应商",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/v1",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...overrides,
  }) as unknown as Provider;

const fakeProbe = (id: string, result: UsageProbeResult, matches = true): UsageProbe => ({
  meta: { id },
  matches: () => matches,
  fetch: () => Promise.resolve(result),
});

const failingProbe = (id: string, err: UsageProbeError, matches = true): UsageProbe => ({
  meta: { id },
  matches: () => matches,
  fetch: () => {
    throw err;
  },
});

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

const FIXED_NOW = 1_733_333_333_000;
const depsOf = (http: (url: string, init?: UsageHttpInit) => Promise<UsageHttpResponse>, probes: readonly UsageProbe[] = []) => ({
  probes,
  http: http as never,
  now: () => FIXED_NOW,
  oauthCredential: (async () => ({ access: "fake-token" })) as never,
});

describe("resolveWindowProbeIn — 解析顺序", () => {
  const a = fakeProbe("zhipu-coding-plan", {});
  const b = fakeProbe("zhipu-coding-plan-team", {});
  const probes = [a, b];

  test("手动 adapter 优先于 matches(团队版不参与自动探测的场景)", () => {
    const provider = baseProvider({ usageOption: { adapter: "zhipu-coding-plan-team" } });
    expect(resolveWindowProbeIn(provider, probes)?.meta.id).toBe("zhipu-coding-plan-team");
  });
  test("无 adapter 按表序首个 matches 命中", () => {
    expect(resolveWindowProbeIn(baseProvider(), probes)?.meta.id).toBe("zhipu-coding-plan");
    expect(resolveWindowProbeIn(baseProvider(), [failingProbe("x", new UsageProbeError("e", "unavailable"), false)])).toBeNull();
  });
  test("手动指向未知 id → null(设置页下拉只列真探针,此处只兜底)", () => {
    expect(resolveWindowProbeIn(baseProvider({ usageOption: { adapter: "no-such" } }), probes)).toBeNull();
  });
  test("usageEnabledFor 缺省启用,enabled:false 关闭", () => {
    expect(usageEnabledFor(baseProvider())).toBe(true);
    expect(usageEnabledFor(baseProvider({ usageOption: { enabled: false } }))).toBe(false);
  });
});

describe("fetchProviderUsageIn — 两轴合并", () => {
  test("窗口探针 + 金额表达式探针并入同一读数,盖戳窗口探针 id", async () => {
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const http = async (url: string) =>
      url === "https://api.example.com/v1/user/balance"
        ? jsonResponse({ balance_infos: [{ total_balance: "6.91" }] })
        : jsonResponse({});
    const reading = await fetchProviderUsageIn(
      provider,
      depsOf(http, [
        fakeProbe("zhipu-coding-plan", {
          windows: [{ kind: "session", usedPercent: 42 }],
          planType: "Lite",
        }),
      ]),
    );
    expect(reading.windows).toEqual([{ kind: "session", usedPercent: 42 }]);
    expect(reading.planType).toBe("Lite");
    expect(reading.amounts).toEqual([{ kind: "currency", balance: 6.91 }]);
    expect(reading.probeId).toBe("zhipu-coding-plan");
    expect(reading.fetchedAt).toBe(FIXED_NOW);
    expect(reading.failures).toBeUndefined();
  });

  test("仅金额轴(DeepSeek 形态):probeId 落金额表达式探针", async () => {
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const reading = await fetchProviderUsageIn(provider, depsOf(async () => jsonResponse({ balance_infos: [{ total_balance: 6.91 }] })));
    expect(reading.windows).toEqual([]);
    expect(reading.amounts).toEqual([{ kind: "currency", balance: 6.91 }]);
    expect(reading.probeId).toBe("balance-expression");
  });

  test("部分失败:窗口轴挂失败但金额轴成功 → 读数照回,failures 带明细", async () => {
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const reading = await fetchProviderUsageIn(
      provider,
      depsOf(async () => jsonResponse({ balance_infos: [{ total_balance: "1.00" }] }), [
        failingProbe("zhipu-coding-plan", new UsageProbeError("该账户没有 Coding Plan", "unavailable")),
      ]),
    );
    expect(reading.amounts).toEqual([{ kind: "currency", balance: 1 }]);
    expect(reading.failures).toEqual([
      {
        probeId: "zhipu-coding-plan",
        code: "unknown",
        message: "该账户没有 Coding Plan",
        failureKind: "unavailable",
      },
    ]);
  });

  test("全失败 throw 且窗口轴错误优先;无窗口探针时金额轴错误成为主诉", async () => {
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    await expect(
      fetchProviderUsageIn(
        provider,
        depsOf(async () => jsonResponse("oops", 503), [
          failingProbe("zhipu-coding-plan", new UsageProbeError("该账户没有 Coding Plan", "unavailable")),
        ]),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: "该账户没有 Coding Plan" });
    // 金额轴 503 → transient(错误通道类别由 http.ts 映射,此处锁传递)。
    await expect(fetchProviderUsageIn(provider, depsOf(async () => jsonResponse("oops", 503)))).rejects.toMatchObject({
      failureKind: "transient",
      message: expect.stringContaining("HTTP 503"),
    });
  });

  test("两轴皆无可执行 → unavailable「没有可用的用量读数」", async () => {
    await expect(fetchProviderUsageIn(baseProvider(), depsOf(async () => jsonResponse({})))).rejects.toMatchObject({
      failureKind: "unavailable",
      message: "该供应商没有可用的用量读数",
    });
  });

  test("usageOption.enabled:false 只关窗口轴,金额轴照跑", async () => {
    const provider = baseProvider({
      usageOption: { enabled: false },
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const reading = await fetchProviderUsageIn(
      provider,
      depsOf(async () => jsonResponse({ balance_infos: [{ total_balance: "2.5" }] }), [
        fakeProbe("zhipu-coding-plan", { windows: [{ kind: "weekly", usedPercent: 10 }] }),
      ]),
    );
    expect(reading.windows).toEqual([]);
    expect(reading.amounts).toEqual([{ kind: "currency", balance: 2.5 }]);
    expect(reading.probeId).toBe("balance-expression");
  });

  test("执行器窗口契约兜底：任何探针返回已用 0% 的滚动窗口都自动剥除占位 resetsAt，固定账期 pool 保留", async () => {
    const reading = await fetchProviderUsageIn(
      baseProvider(),
      depsOf(async () => jsonResponse({}), [
        fakeProbe("zhipu-coding-plan", {
          windows: [
            { kind: "session", usedPercent: 0, windowMinutes: 300, resetsAt: FIXED_NOW + 18_000_000 },
            { kind: "weekly", usedPercent: 25, windowMinutes: 10080, resetsAt: FIXED_NOW + 604_800_000 },
            { kind: "pool", usedPercent: 0, labelKey: "token_plan", resetsAt: FIXED_NOW + 86_400_000 },
          ],
        }),
      ]),
    );
    expect(reading.windows).toEqual([
      { kind: "session", usedPercent: 0, windowMinutes: 300 },
      { kind: "weekly", usedPercent: 25, windowMinutes: 10080, resetsAt: FIXED_NOW + 604_800_000 },
      { kind: "pool", usedPercent: 0, labelKey: "token_plan", resetsAt: FIXED_NOW + 86_400_000 },
    ]);
  });

  test("历史 usageOption.enabled:false 在第一方余额厂商照跑官方余额，在纯窗口第一方厂商不误落中转站探测", async () => {
    const moonshot = baseProvider({
      id: MOONSHOT_PROVIDER_ID,
      type: "claude",
      baseUrl: "https://api.moonshot.cn/anthropic",
      apiKey: "sk-standard",
      usageOption: { enabled: false },
    });
    let sawMoonshotUrl = "";
    const moonshotReading = await fetchProviderUsageIn(
      moonshot,
      depsOf(async (url) => {
        sawMoonshotUrl = url;
        return jsonResponse({ data: { available_balance: 49.58 } });
      }),
    );
    expect(sawMoonshotUrl).toBe("https://api.moonshot.cn/v1/users/me/balance");
    expect(moonshotReading.amounts).toEqual([
      { kind: "currency", balance: 49.58, currencyCode: "CNY", labelKey: "wallet" },
    ]);

    const minimax = baseProvider({
      id: MINIMAX_PROVIDER_ID,
      type: "claude",
      baseUrl: "https://api.minimax.io/anthropic",
      apiKey: "sk-mm",
      usageOption: { enabled: false },
    });
    let relayCalls = 0;
    await expect(
      fetchProviderUsageIn(
        minimax,
        depsOf(
          async () => {
            relayCalls += 1;
            return jsonResponse({});
          },
          USAGE_WINDOW_PROBES,
        ),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable" });
    expect(relayCalls).toBe(0);
  });
});

describe("expressionBalanceProbe — 金额轴探针行为", () => {
  const ctxOf = (http: (url: string, init?: UsageHttpInit) => Promise<UsageHttpResponse>) => ({
    http: http as never,
    now: () => FIXED_NOW,
    oauthCredential: (async () => ({ access: "fake-token" })) as never,
  });

  test("端点拼装(相对路径) + 表达式运算(减法) + balanceApiKey 覆盖鉴权头", async () => {
    const provider = baseProvider({
      apiKey: "sk-chat",
      balanceApiKey: "sk-mgmt",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits - data.total_usage" },
    });
    let sawAuth = "";
    const http = async (_url: string, init?: UsageHttpInit) => {
      sawAuth = init?.headers?.Authorization ?? "";
      return jsonResponse({ data: { total_credits: 100, total_usage: 25.5 } });
    };
    const result = await expressionBalanceProbe.fetch(provider, ctxOf(http));
    expect(sawAuth).toBe("Bearer sk-mgmt");
    expect(result.amounts).toEqual([{ kind: "currency", balance: 74.5 }]);
  });

  test("绝对 URL apiPath 直连(智谱钱包形态),不拼 baseUrl", async () => {
    const provider = baseProvider({
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      balanceOption: { enabled: true, apiPath: "https://open.bigmodel.cn/api/biz/account/query-customer-account-report", resultPath: "data.availableBalance" },
    });
    let sawUrl = "";
    const http = async (url: string) => {
      sawUrl = url;
      return jsonResponse({ data: { availableBalance: 12.34 } });
    };
    const result = await expressionBalanceProbe.fetch(provider, ctxOf(http));
    expect(sawUrl).toBe("https://open.bigmodel.cn/api/biz/account/query-customer-account-report");
    expect(result.amounts).toEqual([{ kind: "currency", balance: 12.34, currencyCode: "CNY" }]);
  });

  test("路径没取到数值 → unavailable(不合成 0)", async () => {
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.nope" },
    });
    await expect(expressionBalanceProbe.fetch(provider, ctxOf(async () => jsonResponse({ data: {} })))).rejects.toMatchObject({
      failureKind: "unavailable",
    });
  });

  test("401 → unavailable 凭据被拒;表达式语法错误 → unavailable", async () => {
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total" },
    });
    await expect(expressionBalanceProbe.fetch(provider, ctxOf(async () => jsonResponse("denied", 401)))).rejects.toMatchObject({
      failureKind: "unavailable",
      message: expect.stringContaining("401"),
    });
    const badExpr = baseProvider({
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.((((" },
    });
    await expect(expressionBalanceProbe.fetch(badExpr, ctxOf(async () => jsonResponse({ data: { total: 1 } })))).rejects.toMatchObject({
      failureKind: "unavailable",
      message: expect.stringContaining("表达式无效"),
    });
  });

  test("expressionBalanceApplicable 全协议通吃（OpenAI/Claude/Google），仅排除 OAuth 与空路径", () => {
    const on = baseProvider({ balanceOption: { enabled: true, apiPath: "/credits", resultPath: "x" } });
    expect(expressionBalanceApplicable(on)).toBe(true);
    expect(expressionBalanceApplicable(baseProvider({ balanceOption: { enabled: false, apiPath: "/credits", resultPath: "x" } }))).toBe(false);
    expect(expressionBalanceApplicable(baseProvider({ balanceOption: { enabled: true, apiPath: "  ", resultPath: "x" } }))).toBe(false);
    expect(
      expressionBalanceApplicable(baseProvider({ type: "claude", balanceOption: { enabled: true, apiPath: "/x", resultPath: "x" } })),
    ).toBe(true);
    expect(
      expressionBalanceApplicable(baseProvider({ type: "google", balanceOption: { enabled: true, apiPath: "/x", resultPath: "x" } })),
    ).toBe(true);
    expect(
      expressionBalanceApplicable(baseProvider({ authMode: "oauth", balanceOption: { enabled: true, apiPath: "/x", resultPath: "x" } })),
    ).toBe(false);
  });

  test("Claude / Google 格式自定义余额自动补齐 Authorization: Bearer", async () => {
    let sawClaudeAuth = "";
    const claudeCustom = baseProvider({
      type: "claude",
      apiKey: "sk-claude-relay",
      balanceOption: { enabled: true, apiPath: "/wallet", resultPath: "balance" },
    });
    await expressionBalanceProbe.fetch(
      claudeCustom,
      ctxOf(async (_url, init) => {
        sawClaudeAuth = init?.headers?.Authorization ?? "";
        return jsonResponse({ balance: 11.5 });
      }),
    );
    expect(sawClaudeAuth).toBe("Bearer sk-claude-relay");

    let sawGoogleAuth = "";
    const googleCustom = baseProvider({
      type: "google",
      apiKey: "sk-google-relay",
      balanceOption: { enabled: true, apiPath: "/wallet", resultPath: "balance" },
    });
    await expressionBalanceProbe.fetch(
      googleCustom,
      ctxOf(async (_url, init) => {
        sawGoogleAuth = init?.headers?.Authorization ?? "";
        return jsonResponse({ balance: 22 });
      }),
    );
    expect(sawGoogleAuth).toBe("Bearer sk-google-relay");
  });

  test("智谱双轨静默吞 no_plan；借预置卡改填中转 URL 绝不跨站发往官方域；官方无接口 0 请求短路", async () => {
    // 1) 智谱按量账户：钱包成功 + 套餐报 no_plan → 静默吞掉 no_plan，failures 为 undefined
    const zhipuPayg = baseProvider({
      id: ZHIPU_PROVIDER_ID,
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      apiKey: "zhipu-key",
    });
    const zhipuRes = await fetchProviderUsageIn(zhipuPayg, {
      probes: [failingProbe("zhipu-coding-plan", new UsageProbeError("无套餐", "unavailable", "no_plan"))],
      http: (async (url: string) => {
        expect(url).toBe("https://open.bigmodel.cn/api/biz/account/query-customer-account-report");
        return jsonResponse({ success: true, data: { availableBalance: 66.6 } });
      }) as never,
      now: () => FIXED_NOW,
      oauthCredential: (async () => ({ access: "t" })) as never,
    });
    expect(zhipuRes.amounts).toEqual([{ kind: "currency", balance: 66.6, currencyCode: "CNY", labelKey: "wallet" }]);
    expect(zhipuRes.failures).toBeUndefined();

    // 2) 借 DeepSeek / OpenAI 预置卡改填第三方中转 URL → 走同源中转嗅探，绝不打 api.deepseek.com
    const seenUrls: string[] = [];
    const hijackedDeepSeek = baseProvider({
      id: DEEPSEEK_PROVIDER_ID,
      baseUrl: "https://my-custom-relay.example.org/v1",
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const relayRes = await fetchProviderUsageIn(hijackedDeepSeek, {
      probes: [],
      http: (async (url: string) => {
        seenUrls.push(url);
        if (url === "https://my-custom-relay.example.org/api/usage/token/") {
          return jsonResponse({ code: true, data: { unlimited_quota: true, user_quota: { total_available: 10_000_000 } } });
        }
        return jsonResponse("404", 404);
      }) as never,
      now: () => FIXED_NOW,
      oauthCredential: (async () => ({ access: "t" })) as never,
    });
    expect(seenUrls).toEqual(["https://my-custom-relay.example.org/api/usage/token/"]);
    expect(relayRes.amounts).toEqual([{ kind: "currency", balance: 20, labelKey: "wallet" }]);

    // 3) 官方无查账接口域（api.openai.com）→ 0 请求短路返回 not_supported
    let openAiCalls = 0;
    await expect(
      fetchProviderUsageIn(
        baseProvider({ id: OPENAI_PROVIDER_ID, baseUrl: "https://api.openai.com/v1" }),
        depsOf(async () => {
          openAiCalls += 1;
          return jsonResponse({});
        }),
      ),
    ).rejects.toMatchObject({ failureKind: "unavailable", code: "not_supported" });
    expect(openAiCalls).toBe(0);
  });

  test("预置供应商金额轴按实际域名携带币种（DeepSeek=CNY、OpenRouter=USD），改填自定义域名省略币种", async () => {
    const deepseek = baseProvider({
      id: "f099ad5b-ef03-446d-8e78-7e36787f780b",
      baseUrl: "https://api.deepseek.com/v1",
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const dsRes = await expressionBalanceProbe.fetch(
      deepseek,
      ctxOf(async () => jsonResponse({ balance_infos: [{ total_balance: "12.5" }] })),
    );
    expect(dsRes.amounts).toEqual([{ kind: "currency", balance: 12.5, currencyCode: "CNY" }]);

    const hijackedDeepseek = baseProvider({
      id: "f099ad5b-ef03-446d-8e78-7e36787f780b",
      baseUrl: "https://api.example.com/v1",
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    const hijackedRes = await expressionBalanceProbe.fetch(
      hijackedDeepseek,
      ctxOf(async () => jsonResponse({ balance_infos: [{ total_balance: "12.5" }] })),
    );
    expect(hijackedRes.amounts).toEqual([{ kind: "currency", balance: 12.5 }]);

    const openrouter = baseProvider({
      id: "d5734028-d39b-4d41-9841-fd648d65440e",
      baseUrl: "https://openrouter.ai/api/v1",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "data.total_credits - data.total_usage" },
    });
    const orRes = await expressionBalanceProbe.fetch(
      openrouter,
      ctxOf(async () => jsonResponse({ data: { total_credits: 20, total_usage: 5 } })),
    );
    expect(orRes.amounts).toEqual([{ kind: "currency", balance: 15, currencyCode: "USD" }]);
  });
});

describe("元数据与注册表一致性 + 轴向过滤 + 快照保旧/单飞/代际守卫", () => {
  test("USAGE_WINDOW_PROBES 与 USAGE_PROBE_META_LIST 严格同序同集", () => {
    expect(USAGE_WINDOW_PROBES.map((p) => p.meta.id)).toEqual(USAGE_PROBE_META_LIST.map((m) => m.id));
  });

  test("axis:'windows' 定向刷新不执行金额轴，axis:'balance' 不执行窗口轴", async () => {
    let windowCalls = 0;
    let httpCalls = 0;
    const provider = baseProvider({
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "balance" },
    });
    const probe: UsageProbe = {
      meta: { id: "zhipu-coding-plan" },
      matches: () => true,
      fetch: async () => {
        windowCalls += 1;
        return { windows: [{ kind: "session", usedPercent: 10 }] };
      },
    };
    const deps = depsOf(async () => {
      httpCalls += 1;
      return jsonResponse({ balance: 9 });
    }, [probe]);

    const wOnly = await fetchProviderUsageIn(provider, deps, "windows");
    expect(windowCalls).toBe(1);
    expect(httpCalls).toBe(0);
    expect(wOnly.windows).toHaveLength(1);
    expect(wOnly.amounts).toEqual([]);

    const bOnly = await fetchProviderUsageIn(provider, deps, "balance");
    expect(windowCalls).toBe(1);
    expect(httpCalls).toBe(1);
    expect(bOnly.windows).toEqual([]);
    expect(bOnly.amounts).toEqual([{ kind: "currency", balance: 9 }]);
  });

  test("resolveSnapshotOnFailure: transient 宽限期内保旧读数并剔除过期窗；unavailable 立即清空", () => {
    const prev: UsageSnapshot = {
      providerId: "p1",
      status: "ok",
      reading: {
        probeId: "zhipu-coding-plan",
        fetchedAt: FIXED_NOW - 5 * 60_000,
        windows: [
          { kind: "session", usedPercent: 100, resetsAt: FIXED_NOW - 1_000 },
          { kind: "weekly", usedPercent: 40, resetsAt: FIXED_NOW + 60_000 },
        ],
        amounts: [],
      },
      failure: null,
      updatedAt: FIXED_NOW - 5 * 60_000,
    };

    const stale = resolveSnapshotOnFailure(
      "p1",
      prev,
      new UsageProbeError("HTTP 503", "transient", "upstream_error", { retryAfterMs: FIXED_NOW + 30_000 }),
      FIXED_NOW,
    );
    expect(stale.status).toBe("stale");
    expect(stale.reading?.windows).toEqual([{ kind: "weekly", usedPercent: 40, resetsAt: FIXED_NOW + 60_000 }]);
    expect(stale.failure?.code).toBe("upstream_error");
    expect(stale.failure?.retryAfterMs).toBe(FIXED_NOW + 30_000);

    const unavailable = resolveSnapshotOnFailure(
      "p1",
      prev,
      new UsageProbeError("凭据被拒", "unavailable", "auth_rejected"),
      FIXED_NOW,
    );
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.reading).toBeNull();
    expect(unavailable.failure?.code).toBe("auth_rejected");
  });

  test("createUsageStore: 单飞合并、代际失效防乱序、非强制刷新遵守 Retry-After 与 maxAgeMs", async () => {
    let clock = FIXED_NOW;
    let fetchCount = 0;
    let releaseFirst!: () => void;
    const broadcasted: UsageSnapshot[] = [];
    const slowProbe: UsageProbe = {
      meta: { id: "zhipu-coding-plan" },
      matches: () => true,
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { windows: [{ kind: "session", usedPercent: fetchCount * 10 }] };
      },
    };
    const store = createUsageStore(
      () => ({
        probes: [slowProbe],
        http: (async () => jsonResponse({})) as never,
        now: () => clock,
        oauthCredential: (async () => ({ access: "t" })) as never,
      }),
      (snap) => broadcasted.push(snap),
    );
    const p = baseProvider();

    // 并发两次刷新共享同一飞行请求
    const reqA = store.refresh(p, { axis: "all", force: true });
    const reqB = store.refresh(p, { axis: "all", force: true });
    releaseFirst();
    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(fetchCount).toBe(1);
    expect(resA).toEqual(resB);
    expect(resA.status).toBe("ok");

    // 非强制刷新在 maxAgeMs 内直接命中缓存，不发新请求
    clock += 10_000;
    const cached = await store.refresh(p, { axis: "all", force: false, maxAgeMs: 60_000 });
    expect(fetchCount).toBe(1);
    expect(cached.reading?.windows[0]?.usedPercent).toBe(10);

    // 失效后缓存回落 idle 并触发广播
    store.invalidate(p.id);
    expect(store.get(p.id).status).toBe("idle");
    expect(broadcasted.at(-1)?.status).toBe("idle");
  });

  test("createUsageStore: 飞行中被 invalidate 的陈旧响应不得污染缓存", async () => {
    let resolveSlow!: (v: UsageProbeResult) => void;
    const store = createUsageStore(() => ({
      probes: [
        {
          meta: { id: "zhipu-coding-plan" },
          matches: () => true,
          fetch: () =>
            new Promise<UsageProbeResult>((resolve) => {
              resolveSlow = resolve;
            }),
        },
      ],
      http: (async () => jsonResponse({})) as never,
      now: () => FIXED_NOW,
      oauthCredential: (async () => ({ access: "t" })) as never,
    }));
    const p = baseProvider();
    const pending = store.refresh(p, { axis: "all", force: true });
    store.invalidate(p.id);
    resolveSlow({ windows: [{ kind: "session", usedPercent: 99 }] });
    await pending;
    expect(store.get(p.id).status).toBe("idle");
    expect(store.get(p.id).reading).toBeNull();
  });

  test("createUsageStore: 局部轴失败不得抹除共享缓存里另一轴的有效读数，recordBalance 写穿并保留窗口", async () => {
    const broadcasted: UsageSnapshot[] = [];
    const store = createUsageStore(
      () => ({
        probes: [failingProbe("zhipu-coding-plan", new UsageProbeError("无套餐", "unavailable", "no_plan"))],
        http: (async () => jsonResponse({})) as never,
        now: () => FIXED_NOW,
        oauthCredential: (async () => ({ access: "t" })) as never,
      }),
      (snap) => broadcasted.push(snap),
    );
    const p = baseProvider();
    // 余额查询写穿到统一快照
    const bal = store.recordBalance(p, 88.5, '{"balance":88.5}', "CNY");
    expect(bal.status).toBe("ok");
    expect(bal.reading?.amounts).toEqual([{ kind: "currency", balance: 88.5, currencyCode: "CNY" }]);
    expect(broadcasted.at(-1)?.reading?.amounts[0]?.balance).toBe(88.5);

    // 随后用户在套餐区点查窗口轴（no_plan）：调用方收到 unavailable，但共享快照里的钱包余额完好无损
    const winRes = await store.refresh(p, { axis: "windows", force: true });
    expect(winRes.status).toBe("unavailable");
    expect(winRes.failure?.code).toBe("no_plan");
    expect(store.get(p.id).status).toBe("ok");
    expect(store.get(p.id).reading?.amounts).toEqual([{ kind: "currency", balance: 88.5, currencyCode: "CNY" }]);
  });

  test("providerUsageConfigChanged: 仅在用量/鉴权/端点字段变化时返回 true", () => {
    const a = baseProvider();
    expect(providerUsageConfigChanged(a, { ...a, name: "改名", models: [] })).toBe(false);
    expect(providerUsageConfigChanged(a, { ...a, balanceApiKey: "sk-mgmt" })).toBe(true);
    expect(providerUsageConfigChanged(a, { ...a, usageOption: { adapter: "zhipu-coding-plan-team" } })).toBe(true);
  });
});
