// model-providers/usage/types.test.ts — 归一化辅助的行为锁:百分比 clamp/非有限不合成、
// 剩余%反转、重置时刻的秒/毫秒/数字串/ISO/哨兵分辨、读数判龄边界。

import { describe, expect, test } from "bun:test";
import {
  normalizeUsageWindows,
  parseUsageResetTimestamp,
  pruneExpiredWindows,
  remainingToUsedPercent,
  rollingWindowResetTimestamp,
  usagePercent,
  usageReadingFresh,
  UsageProbeError,
} from "./types";
import { resolveUsageCapability } from "./probe-meta";
import { MINIMAX_PROVIDER_ID, MOONSHOT_PROVIDER_ID, VOLCENGINE_PROVIDER_ID } from "../catalog";

describe("usagePercent — 百分比归一(非有限不合成)", () => {
  test("有限值 clamp 到 0–100", () => {
    expect(usagePercent(-5)).toBe(0);
    expect(usagePercent(0)).toBe(0);
    expect(usagePercent(42.5)).toBe(42.5);
    expect(usagePercent(100)).toBe(100);
    expect(usagePercent(105)).toBe(100);
  });
  test("NaN/Infinity → null(调用方跳过该窗口,不合成 0%)", () => {
    expect(usagePercent(Number.NaN)).toBeNull();
    expect(usagePercent(Number.POSITIVE_INFINITY)).toBeNull();
    expect(usagePercent(Number.NEGATIVE_INFINITY)).toBeNull();
  });
});

describe("remainingToUsedPercent — 剩余%反转为已用%", () => {
  test("100−remaining 再 clamp", () => {
    expect(remainingToUsedPercent(100)).toBe(0);
    expect(remainingToUsedPercent(77)).toBe(23);
    expect(remainingToUsedPercent(0)).toBe(100);
    expect(remainingToUsedPercent(-3)).toBe(100);
  });
  test("非有限剩余 → null", () => {
    expect(remainingToUsedPercent(Number.NaN)).toBeNull();
  });
});

describe("parseUsageResetTimestamp — 重置时刻归一", () => {
  test("秒级数值 ×1000,毫秒级原样(1e10 分界)", () => {
    expect(parseUsageResetTimestamp(1_733_333_333)).toBe(1_733_333_333_000);
    expect(parseUsageResetTimestamp(1_733_333_333_000)).toBe(1_733_333_333_000);
    // 分界两侧:秒级最晚 2286 / 毫秒级最早 2001,中间不会误判成有意义的另一侧。
    expect(parseUsageResetTimestamp(10_000_000_000)).toBe(10_000_000_000_000);
    expect(parseUsageResetTimestamp(10_000_000_001)).toBe(10_000_000_001);
  });
  test("数字串按数值同规则,ISO 串直接解析", () => {
    expect(parseUsageResetTimestamp("1733333333")).toBe(1_733_333_333_000);
    expect(parseUsageResetTimestamp("1733333333000")).toBe(1_733_333_333_000);
    expect(parseUsageResetTimestamp("2030-01-01T05:00:00Z")).toBe(Date.parse("2030-01-01T05:00:00Z"));
  });
  test("零/负哨兵与不可解析值 → null", () => {
    expect(parseUsageResetTimestamp(0)).toBeNull();
    expect(parseUsageResetTimestamp(-1)).toBeNull();
    expect(parseUsageResetTimestamp("")).toBeNull();
    expect(parseUsageResetTimestamp("  ")).toBeNull();
    expect(parseUsageResetTimestamp("next tuesday")).toBeNull();
    expect(parseUsageResetTimestamp(null)).toBeNull();
    expect(parseUsageResetTimestamp(undefined)).toBeNull();
    expect(parseUsageResetTimestamp({})).toBeNull();
  });

  test("rollingWindowResetTimestamp & normalizeUsageWindows：滚动窗 0% 剥除占位 resetsAt，固定账期 pool 保留", () => {
    const ts = 1_733_333_333_000;
    expect(rollingWindowResetTimestamp(0, ts)).toBeNull();
    expect(rollingWindowResetTimestamp(1, ts)).toBe(ts);
    expect(rollingWindowResetTimestamp(Number.NaN, ts)).toBeNull();

    expect(
      normalizeUsageWindows([
        { kind: "session", usedPercent: 0, windowMinutes: 300, resetsAt: ts },
        { kind: "weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: ts },
        { kind: "monthly", usedPercent: 0, windowMinutes: 43200, resetsAt: ts },
        { kind: "scoped", usedPercent: 0, resetsAt: ts },
        { kind: "pool", usedPercent: 0, labelKey: "token_plan", resetsAt: ts },
        { kind: "session", usedPercent: 12, windowMinutes: 300, resetsAt: ts },
      ]),
    ).toEqual([
      { kind: "session", usedPercent: 0, windowMinutes: 300 },
      { kind: "weekly", usedPercent: 0, windowMinutes: 10080 },
      { kind: "monthly", usedPercent: 0, windowMinutes: 43200 },
      { kind: "scoped", usedPercent: 0 },
      { kind: "pool", usedPercent: 0, labelKey: "token_plan", resetsAt: ts },
      { kind: "session", usedPercent: 12, windowMinutes: 300, resetsAt: ts },
    ]);
  });
});

describe("usageReadingFresh — 读数判龄", () => {
  const now = 1_700_000_000_000;
  test("maxAge 内新鲜(严格小于),到界即过期", () => {
    expect(usageReadingFresh({ fetchedAt: now - 59_999 }, 60_000, now)).toBe(true);
    expect(usageReadingFresh({ fetchedAt: now - 60_000 }, 60_000, now)).toBe(false);
    expect(usageReadingFresh({ fetchedAt: now - 60_001 }, 60_000, now)).toBe(false);
    expect(usageReadingFresh({ fetchedAt: now }, 0, now)).toBe(false);
  });
});

describe("UsageProbeError — 失败通道携带类别、机器码与重试门槛", () => {
  test("transient/unavailable、code、missingField 与 retryAfterMs 原样保留", () => {
    const transient = new UsageProbeError("网络超时", "transient", "rate_limited", { retryAfterMs: 123_456 });
    expect(transient.failureKind).toBe("transient");
    expect(transient.code).toBe("rate_limited");
    expect(transient.retryAfterMs).toBe(123_456);
    expect(transient.message).toBe("网络超时");
    const unavailable = new UsageProbeError("缺少凭据", "unavailable", "missing_credentials", {
      missingField: "volcengine_access_key_id",
    });
    expect(unavailable.failureKind).toBe("unavailable");
    expect(unavailable.code).toBe("missing_credentials");
    expect(unavailable.missingField).toBe("volcengine_access_key_id");
    expect(unavailable.retryAfterMs).toBeUndefined();
  });
});

describe("pruneExpiredWindows — 瞬时保旧时剔除过期窗口", () => {
  const now = 1_700_000_000_000;
  test("剔除 resetsAt <= now 的窗口，保留未过期与无 resetsAt 的窗口；全空返回 null", () => {
    const reading = {
      probeId: "claude-oauth-usage",
      fetchedAt: now - 60_000,
      windows: [
        { kind: "session" as const, usedPercent: 100, resetsAt: now - 1 },
        { kind: "weekly" as const, usedPercent: 45, resetsAt: now + 60_000 },
        { kind: "monthly" as const, usedPercent: 20 },
      ],
      amounts: [],
    };
    const pruned = pruneExpiredWindows(reading, now);
    expect(pruned?.windows).toEqual([
      { kind: "weekly", usedPercent: 45, resetsAt: now + 60_000 },
      { kind: "monthly", usedPercent: 20 },
    ]);
    const allExpired = pruneExpiredWindows(
      { ...reading, windows: [{ kind: "session", usedPercent: 100, resetsAt: now }] },
      now,
    );
    expect(allExpired).toBeNull();
    // 窗口全过期但仍有金额行时保留
    const withAmount = pruneExpiredWindows(
      {
        ...reading,
        windows: [{ kind: "session", usedPercent: 100, resetsAt: now }],
        amounts: [{ kind: "credits", balance: 10 }],
      },
      now,
    );
    expect(withAmount?.windows).toEqual([]);
    expect(withAmount?.amounts).toEqual([{ kind: "credits", balance: 10 }]);
  });
});

describe("resolveUsageCapability — 前后端同源能力预解析", () => {
  test("火山引擎自动探测即暴露 AK/SK credentialFields，无需手动切下拉", () => {
    const cap = resolveUsageCapability({
      id: VOLCENGINE_PROVIDER_ID,
      type: "openai",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    });
    expect(cap.autoWindowProbe?.id).toBe("volcengine-coding-plan");
    expect(cap.activeWindowProbe?.id).toBe("volcengine-coding-plan");
    expect(cap.activeWindowProbe?.credentialFields?.map((f) => f.key)).toEqual([
      "volcengine_access_key_id",
      "volcengine_secret_access_key",
    ]);
  });

  test("OAuth 不支持金额轴；Claude/Google API-Key 全协议支持金额轴；预置目录带出准确币种", () => {
    const claudeSub = resolveUsageCapability({
      id: "sub-1",
      type: "claude",
      authMode: "oauth",
      oauthStatus: { flow: "anthropic", signedIn: true },
    });
    expect(claudeSub.balanceAxisSupported).toBe(false);
    expect(claudeSub.advancedProfile).toBe("none");
    expect(claudeSub.activeWindowProbe?.id).toBe("claude-oauth-usage");

    const deepseek = resolveUsageCapability({
      id: "f099ad5b-ef03-446d-8e78-7e36787f780b",
      type: "claude",
      baseUrl: "https://api.deepseek.com/anthropic",
      balanceOption: { enabled: true, apiPath: "/user/balance", resultPath: "balance_infos[0].total_balance" },
    });
    expect(deepseek.usageMode).toBe("auto");
    expect(deepseek.balanceAxisSupported).toBe(true);
    expect(deepseek.balanceAxisEnabled).toBe(true);
    expect(deepseek.firstPartyBalanceProbeId).toBe("deepseek-balance");
    expect(deepseek.defaultCurrencyCode).toBe("CNY");

    const custom = resolveUsageCapability({
      id: "custom-1",
      type: "google",
      baseUrl: "https://my-relay.example.org/v1beta",
      balanceOption: { enabled: true, apiPath: "/credits", resultPath: "balance" },
    });
    expect(custom.usageMode).toBe("custom");
    expect(custom.balanceAxisSupported).toBe(true);
    expect(custom.defaultCurrencyCode).toBeUndefined();
  });

  test("月之暗面 Anthropic 端点路由：标准 Key 走第一方余额，sk-kimi- 走 Kimi 套餐；历史 usageOption.enabled=false 不屏蔽第一方余额也不误落中转探测", () => {
    const moonshotStandard = resolveUsageCapability({
      id: MOONSHOT_PROVIDER_ID,
      type: "claude",
      baseUrl: "https://api.moonshot.cn/anthropic",
      apiKey: "sk-standard-key",
      usageOption: { enabled: false },
      balanceOption: { enabled: true, apiPath: "{{baseUrl}}/users/me/balance", resultPath: "data.available_balance" },
    });
    expect(moonshotStandard.usageMode).toBe("auto");
    expect(moonshotStandard.routeKind).toBe("first-party");
    expect(moonshotStandard.firstPartyBalanceProbeId).toBe("moonshot-balance");
    expect(moonshotStandard.autoQueryable).toBe(true);

    const moonshotKimiKey = resolveUsageCapability({
      id: MOONSHOT_PROVIDER_ID,
      type: "claude",
      baseUrl: "https://api.moonshot.cn/anthropic",
      apiKey: "sk-kimi-coding-key",
    });
    expect(moonshotKimiKey.usageMode).toBe("auto");
    expect(moonshotKimiKey.routeKind).toBe("first-party");
    expect(moonshotKimiKey.activeWindowProbe?.id).toBe("kimi-coding-usage");
    expect(moonshotKimiKey.firstPartyBalanceProbeId).toBeNull();

    const minimaxDisabledWindow = resolveUsageCapability({
      id: MINIMAX_PROVIDER_ID,
      type: "claude",
      baseUrl: "https://api.minimax.io/anthropic",
      apiKey: "sk-minimax",
      usageOption: { enabled: false },
    });
    expect(minimaxDisabledWindow.routeKind).toBe("off");
    expect(minimaxDisabledWindow.autoQueryable).toBe(false);
  });
});
