// app/tests/usage-option.test.ts — 套餐额度(窗口轴)前端辅助的行为锁:
// usageOptionOf 的缺省形态(enabled 缺省 true、credentials 容错)、重置倒计时格式、
// NewAPI 快填常量与后端端点形状对齐(路径/换算系数不许漂移)。

import { describe, expect, test } from "bun:test";
import type { ProviderProfile } from "~/types";
import {
  NEWAPI_BALANCE_QUICK_FILL,
  resetDurationParts,
  usageOptionOf,
} from "~/components/settings/providers/common";
import { resolveUsageCapability } from "~/services/usage-api";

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

describe("resetDurationParts — 重置倒计时拆解", () => {
  const now = 1_700_000_000_000;
  test("按剩余时长拆为天/时/分；过期与无值返回 null", () => {
    expect(resetDurationParts(now + 3 * 86_400_000 + 5 * 3_600_000, now)).toEqual({ days: 3, hours: 5, minutes: 0 });
    expect(resetDurationParts(now + 5 * 3_600_000 + 12 * 60_000, now)).toEqual({ days: 0, hours: 5, minutes: 12 });
    expect(resetDurationParts(now + 7 * 60_000, now)).toEqual({ days: 0, hours: 0, minutes: 7 });
    expect(resetDurationParts(now - 1, now)).toBeNull();
    expect(resetDurationParts(undefined, now)).toBeNull();
    expect(resetDurationParts(Number.NaN, now)).toBeNull();
  });
});

describe("resolveUsageCapability — 前端能力预解析（火山自动探测凭据框 + OAuth 隐藏金额轴）", () => {
  test("火山引擎在自动识别模式下直接暴露 AK/SK 凭据字段", () => {
    const cap = resolveUsageCapability({
      id: "3dfd6f9b-f9d9-417f-80c1-ff8d77184191",
      type: "openai",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    });
    expect(cap.autoWindowProbe?.id).toBe("volcengine-coding-plan");
    expect(cap.activeWindowProbe?.credentialFields?.map((f) => f.key)).toEqual([
      "volcengine_access_key_id",
      "volcengine_secret_access_key",
    ]);
  });

  test("OAuth 订阅不展示余额查询轴，自动识别对应 OAuth 探针", () => {
    const cap = resolveUsageCapability({
      id: "d4f86913-80d5-45e4-84ea-3e652ac63cda",
      type: "claude",
      authMode: "oauth",
      oauthStatus: { flow: "anthropic", signedIn: true },
    });
    expect(cap.balanceAxisSupported).toBe(false);
    expect(cap.activeWindowProbe?.id).toBe("claude-oauth-usage");
  });
});

describe("NEWAPI_BALANCE_QUICK_FILL — 快填常量与端点口径对齐", () => {
  test("端点路径与换算系数:500,000 配额 = 1 美元(NewAPI 默认口径,实测旁证)", () => {
    expect(NEWAPI_BALANCE_QUICK_FILL.apiPath).toBe("/api/usage/token/");
    expect(NEWAPI_BALANCE_QUICK_FILL.resultPath).toBe("data.user_quota.total_available / 500000");
  });
});
