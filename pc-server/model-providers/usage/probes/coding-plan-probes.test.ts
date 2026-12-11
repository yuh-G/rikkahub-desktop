// model-providers/usage/probes/coding-plan-probes.test.ts — API-key 套餐探针行为锁。
// 智谱:unit 编码分类(3=5h/6=周/TIME_LIMIT 伪装一分钟=MCP 月度)、百分比双口径
// (percentage 直读 / currentValue÷usage 换算)、裸 Key 鉴权、无套餐业务错误引导金额轴、
// 域名白名单。团队版:?type=2 + 组织/项目头、缺凭据 unavailable、matches 恒 false。
// MiniMax:general 过滤、剩余%反转、weekly_status 三态(3=无周限额跳过)、1004 过期、
// api.minimax.cn 走国内旧域查询。执行器:必填凭据总闸。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../../../foundation/types";
import { MINIMAX_PROVIDER_ID, ZHIPU_PROVIDER_ID } from "../../index";
import { fetchProviderUsageIn } from "../executor";
import type { UsageHttpInit, UsageHttpResponse } from "../http";
import { zhipuCodingPlanProbe, zhipuQuotaOriginOf } from "./zhipu-coding-plan";
import { zhipuCodingPlanTeamProbe } from "./zhipu-coding-plan-team";
import { minimaxCodingPlanProbe } from "./minimax-coding-plan";
import { UsageProbeError } from "../types";

const provider = (extra: Record<string, unknown>): Provider =>
  ({
    type: "openai",
    id: "p",
    enabled: true,
    name: "测试",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "sk-zhipu-key",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...extra,
  }) as unknown as Provider;

const jsonResponse = (body: unknown, status = 200): UsageHttpResponse => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, headers: new Headers(), text, json: status === 200 ? body : null };
};

const ctxOf = (
  handler: (url: string, init?: UsageHttpInit) => UsageHttpResponse | Promise<UsageHttpResponse>,
  now = () => 1_733_333_333_000,
) => ({
  http: (async (url: string, init?: UsageHttpInit) => await handler(url, init)) as never,
  now,
  oauthCredential: (async () => ({ access: "fake-token" })) as never,
});

const zhipuQuota = (limits: unknown[], level = "Lite") => ({
  success: true, code: 0, msg: "", data: { level, limits },
});

describe("智谱套餐探针(zhipu-coding-plan)", () => {
  test("unit 编码分类:unit3=5h session、unit6=7天 weekly、TIME_LIMIT+unit5+number1=MCP 月度", async () => {
    const payload = zhipuQuota([
      { type: "TOKENS_LIMIT", unit: 3, number: 5, usage: 100, currentValue: 40, percentage: 40, nextResetTime: 1_733_333_333_000 },
      { type: "TOKENS_LIMIT", unit: 6, number: 7, usage: 100, currentValue: 65, percentage: 65, nextResetTime: 1_733_339_000_000 },
      { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, currentValue: 10, percentage: 10, nextResetTime: 1_735_000_000_000 },
    ]);
    const result = await zhipuCodingPlanProbe.fetch(provider({}), ctxOf(() => jsonResponse(payload)));
    expect(result.planType).toBe("Lite");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 40, windowMinutes: 300, resetsAt: 1_733_333_333_000 },
      { kind: "weekly", usedPercent: 65, windowMinutes: 10080, resetsAt: 1_733_339_000_000 },
      { kind: "monthly", usedPercent: 10, windowMinutes: 43200, label: "MCP", resetsAt: 1_735_000_000_000 },
    ]);
  });

  test("percentage 缺失时按 currentValue/usage 换算;无 nextResetTime 的窗口省略 resetsAt", async () => {
    const payload = zhipuQuota([
      { type: "TOKENS_LIMIT", unit: 3, number: 5, usage: 200, currentValue: 50 },
    ]);
    const result = await zhipuCodingPlanProbe.fetch(provider({}), ctxOf(() => jsonResponse(payload)));
    expect(result.windows).toEqual([{ kind: "session", usedPercent: 25, windowMinutes: 300 }]);
  });

  test("鉴权是裸 Key(无 Bearer 前缀),端点走 baseUrl 的 origin", async () => {
    let sawUrl = "";
    let sawAuth = "";
    const result = await zhipuCodingPlanProbe.fetch(
      provider({}),
      ctxOf((url, init) => {
        sawUrl = url;
        sawAuth = init?.headers?.Authorization ?? "";
        return jsonResponse(zhipuQuota([{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 1 }]));
      }),
    );
    expect(sawUrl).toBe("https://open.bigmodel.cn/api/monitor/usage/quota/limit");
    expect(sawAuth).toBe("sk-zhipu-key");
    expect(result.windows?.length).toBe(1);
  });

  test("无套餐业务错误(HTTP 200 + success:false + coding plan 文案)→ unavailable 引导金额轴", async () => {
    await expect(
      zhipuCodingPlanProbe.fetch(provider({}), ctxOf(() => jsonResponse({ code: 500, msg: "当前用户不存在coding plan", success: false }))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("余额查询") });
  });

  test("matches:预置族命中;z.ai 自定义域名命中;无关域名不命中", () => {
    expect(zhipuCodingPlanProbe.matches(provider({ id: ZHIPU_PROVIDER_ID }))).toBe(true);
    expect(zhipuCodingPlanProbe.matches(provider({ baseUrl: "https://api.z.ai/api/paas/v4" }))).toBe(true);
    expect(zhipuCodingPlanProbe.matches(provider({ baseUrl: "https://api.deepseek.com/v1" }))).toBe(false);
    expect(zhipuQuotaOriginOf("https://dev.bigmodel.cn/api/paas/v4")).toBe("https://dev.bigmodel.cn");
    expect(zhipuQuotaOriginOf("https://evil.example.com/api/paas/v4")).toBeNull();
  });

  test("未知时长(unit1 天×3=4320 分)落 scoped 保留,不丢读数", async () => {
    const payload = zhipuQuota([
      { type: "TOKENS_LIMIT", unit: 1, number: 3, percentage: 30 },
    ]);
    const result = await zhipuCodingPlanProbe.fetch(provider({}), ctxOf(() => jsonResponse(payload)));
    expect(result.windows).toEqual([{ kind: "scoped", usedPercent: 30, windowMinutes: 4320 }]);
  });
});

describe("智谱团队版探针(zhipu-coding-plan-team)", () => {
  test("固定国内站 + ?type=2 + 组织/项目头;matches 恒 false(仅手动指定)", async () => {
    let sawUrl = "";
    let sawHeaders: Record<string, string> = {};
    const row = provider({
      usageOption: { adapter: "zhipu-coding-plan-team", credentials: { zhipu_organization_id: "org-1", zhipu_project_id: "prj-9" } },
    });
    const result = await zhipuCodingPlanTeamProbe.fetch(
      row,
      ctxOf((url, init) => {
        sawUrl = url;
        sawHeaders = init?.headers ?? {};
        return jsonResponse(zhipuQuota([{ type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: 80 }]));
      }),
    );
    expect(sawUrl).toBe("https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2");
    expect(sawHeaders["bigmodel-organization"]).toBe("org-1");
    expect(sawHeaders["bigmodel-project"]).toBe("prj-9");
    expect(sawHeaders.Authorization).toBe("sk-zhipu-key");
    expect(result.windows?.[0]).toMatchObject({ kind: "weekly", usedPercent: 80 });
    expect(zhipuCodingPlanTeamProbe.matches(provider({}))).toBe(false);
  });

  test("缺组织/项目凭据 → unavailable(探针自兜 + 执行器总闸)", async () => {
    await expect(
      zhipuCodingPlanTeamProbe.fetch(provider({ usageOption: { adapter: "zhipu-coding-plan-team" } }), ctxOf(() => jsonResponse({}))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("组织 ID") });
    await expect(
      fetchProviderUsageIn(provider({ usageOption: { adapter: "zhipu-coding-plan-team" } }), {
        probes: [zhipuCodingPlanTeamProbe],
        http: (async () => jsonResponse({})) as never,
        now: () => 0,
        oauthCredential: (async () => ({ access: "tok" })) as never,
      }),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("zhipu_organization_id") });
  });
});

describe("MiniMax 套餐探针(minimax-coding-plan)", () => {
  const remains = (general: Record<string, unknown>) => ({
    base_resp: { status_code: 0, status_msg: "" },
    model_remains: [{ model_name: "video", current_interval_remaining_percent: 90, current_weekly_status: 1 }, { model_name: "general", ...general }],
  });

  test("只取 general;剩余%反转成已用;status=1 周窗照常;api.minimax.cn 走国内旧域查询", async () => {
    let sawUrl = "";
    const result = await minimaxCodingPlanProbe.fetch(
      provider({ baseUrl: "https://api.minimax.cn/anthropic/v1", type: "claude" }),
      ctxOf((url) => {
        sawUrl = url;
        return jsonResponse(remains({
          current_interval_remaining_percent: 77,
          end_time: 1_733_333_333_000,
          current_weekly_status: 1,
          current_weekly_remaining_percent: 40,
          weekly_end_time: 1_733_390_000_000,
        }));
      }),
    );
    expect(sawUrl).toBe("https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains");
    expect(result.windows).toEqual([
      { kind: "session", usedPercent: 23, windowMinutes: 300, resetsAt: 1_733_333_333_000 },
      { kind: "weekly", usedPercent: 60, windowMinutes: 10080, resetsAt: 1_733_390_000_000 },
    ]);
  });

  test("weekly_status=2(耗尽)照常展示剩余 0=已用 100;=3(无周限额)跳过", async () => {
    const exhausted = await minimaxCodingPlanProbe.fetch(
      provider({ id: MINIMAX_PROVIDER_ID }),
      ctxOf(() => jsonResponse(remains({ current_interval_remaining_percent: 50, current_weekly_status: 2, current_weekly_remaining_percent: 0 }))),
    );
    expect(exhausted.windows?.map((w) => [w.kind, w.usedPercent])).toEqual([["session", 50], ["weekly", 100]]);
    const noWeekly = await minimaxCodingPlanProbe.fetch(
      provider({ id: MINIMAX_PROVIDER_ID }),
      ctxOf(() => jsonResponse(remains({ current_interval_remaining_percent: 50, current_weekly_status: 3, current_weekly_remaining_percent: 100 }))),
    );
    expect(noWeekly.windows?.map((w) => w.kind)).toEqual(["session"]);
  });

  test("base_resp 1004 = 凭据过期;无 general 条目 = 未订阅", async () => {
    await expect(
      minimaxCodingPlanProbe.fetch(provider({ id: MINIMAX_PROVIDER_ID }), ctxOf(() => jsonResponse({ base_resp: { status_code: 1004, status_msg: "invalid token" }, model_remains: [] }))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("更新 API Key") });
    await expect(
      minimaxCodingPlanProbe.fetch(provider({ id: MINIMAX_PROVIDER_ID }), ctxOf(() => jsonResponse({ base_resp: { status_code: 0 }, model_remains: [{ model_name: "video" }] }))),
    ).rejects.toMatchObject({ failureKind: "unavailable", message: expect.stringContaining("Coding Plan") });
  });

  test("matches:预置族/三个推理域名命中,海外站查海外站", async () => {
    expect(minimaxCodingPlanProbe.matches(provider({ id: MINIMAX_PROVIDER_ID }))).toBe(true);
    expect(minimaxCodingPlanProbe.matches(provider({ baseUrl: "https://api.minimax.io/v1" }))).toBe(true);
    expect(minimaxCodingPlanProbe.matches(provider({ baseUrl: "https://api.deepseek.com/v1" }))).toBe(false);
    let sawUrl = "";
    await minimaxCodingPlanProbe.fetch(
      provider({ baseUrl: "https://api.minimax.io/v1" }),
      ctxOf((url) => {
        sawUrl = url;
        return jsonResponse(remains({ current_interval_remaining_percent: 10 }));
      }),
    );
    expect(sawUrl).toBe("https://api.minimax.io/v1/api/openplatform/coding_plan/remains");
  });
});

// 挡 ts(6133):UsageProbeError 仅在类型位被引用时的显式锚点。
void UsageProbeError;
