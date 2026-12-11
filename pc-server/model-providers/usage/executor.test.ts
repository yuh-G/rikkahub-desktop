// model-providers/usage/executor.test.ts — 执行器与解析的行为锁:
// ① 解析顺序:手动 adapter 优先于 matches,未知 id 兜底 null;② 两轴独立合并
// (窗口探针 + 金额表达式探针同读数);③ 部分失败挂 failures 不整体失败,全失败才
// throw 且窗口轴错误优先;④ 无可执行轴 = unavailable;⑤ enabled:false 只关窗口轴,
// 金额轴照跑;⑥ 盖戳 probeId/fetchedAt 与 preview 截断。
// 全部经 *In 注入假探针/假 HTTP,不碰模块级注册表与全局 fetch。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../../foundation/types";
import type { UsageHttpInit, UsageHttpResponse } from "./http";
import { resolveWindowProbeIn, usageEnabledFor, type UsageProbe } from "./registry";
import { expressionBalanceApplicable, expressionBalanceProbe } from "./probes/expression-balance";
import { fetchProviderUsageIn } from "./executor";
import { UsageProbeError, type UsageProbeResult } from "./types";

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
      { probeId: "zhipu-coding-plan", message: "该账户没有 Coding Plan", failureKind: "unavailable" },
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
    expect(result.amounts).toEqual([{ kind: "currency", balance: 12.34 }]);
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

  test("expressionBalanceApplicable 只认 openai 型 + 开关开 + apiPath 非空", () => {
    const on = baseProvider({ balanceOption: { enabled: true, apiPath: "/credits", resultPath: "x" } });
    expect(expressionBalanceApplicable(on)).toBe(true);
    expect(expressionBalanceApplicable(baseProvider({ balanceOption: { enabled: false, apiPath: "/credits", resultPath: "x" } }))).toBe(false);
    expect(expressionBalanceApplicable(baseProvider({ balanceOption: { enabled: true, apiPath: "  ", resultPath: "x" } }))).toBe(false);
    expect(
      expressionBalanceApplicable(baseProvider({ type: "claude", balanceOption: { enabled: true, apiPath: "/x", resultPath: "x" } })),
    ).toBe(false);
  });
});
