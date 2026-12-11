// app/tests/usage-option.test.ts — 套餐额度(窗口轴)前端辅助的行为锁:
// usageOptionOf 的缺省形态(enabled 缺省 true、credentials 容错)、重置倒计时格式、
// NewAPI 快填常量与后端端点形状对齐(路径/换算系数不许漂移)。

import { describe, expect, test } from "bun:test";
import type { ProviderProfile } from "~/types";
import { formatResetIn, NEWAPI_BALANCE_QUICK_FILL, usageOptionOf } from "~/components/settings/providers/common";

const profile = (usageOption: unknown): ProviderProfile =>
  ({ id: "p", balanceOption: { enabled: false, apiPath: "", resultPath: "" }, usageOption }) as unknown as ProviderProfile;

describe("usageOptionOf — 安全视图", () => {
  test("缺省/未配置 = 启用 + 自动探测 + 空凭据", () => {
    expect(usageOptionOf(profile(undefined))).toEqual({ enabled: true, adapter: "", credentials: {} });
    expect(usageOptionOf(profile(null))).toEqual({ enabled: true, adapter: "", credentials: {} });
    expect(usageOptionOf(profile("junk"))).toEqual({ enabled: true, adapter: "", credentials: {} });
  });
  test("enabled:false / adapter / credentials 原样读出,credentials 非对象回落空", () => {
    expect(
      usageOptionOf(profile({ enabled: false, adapter: "zhipu-coding-plan-team", credentials: { zhipu_organization_id: "org" } })),
    ).toEqual({ enabled: false, adapter: "zhipu-coding-plan-team", credentials: { zhipu_organization_id: "org" } });
    expect(usageOptionOf(profile({ credentials: ["bad"] } as unknown)).credentials).toEqual({});
  });
});

describe("formatResetIn — 重置倒计时", () => {
  const now = 1_700_000_000_000;
  test("按剩余时长折 天/时:分/分;过期与无值返回 null", () => {
    expect(formatResetIn(now + 3 * 86_400_000 + 5 * 3_600_000, now)).toBe("3d 5h");
    expect(formatResetIn(now + 5 * 3_600_000 + 12 * 60_000, now)).toBe("5h 12m");
    expect(formatResetIn(now + 7 * 60_000, now)).toBe("7m");
    expect(formatResetIn(now - 1, now)).toBeNull();
    expect(formatResetIn(undefined, now)).toBeNull();
    expect(formatResetIn(Number.NaN, now)).toBeNull();
  });
});

describe("NEWAPI_BALANCE_QUICK_FILL — 快填常量与端点口径对齐", () => {
  test("端点路径与换算系数:500,000 配额 = 1 美元(NewAPI 默认口径,实测旁证)", () => {
    expect(NEWAPI_BALANCE_QUICK_FILL.apiPath).toBe("/api/usage/token/");
    expect(NEWAPI_BALANCE_QUICK_FILL.resultPath).toBe("data.user_quota.total_available / 500000");
  });
});
