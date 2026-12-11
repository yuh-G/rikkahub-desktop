// model-providers/usage/types.test.ts — 归一化辅助的行为锁:百分比 clamp/非有限不合成、
// 剩余%反转、重置时刻的秒/毫秒/数字串/ISO/哨兵分辨、读数判龄边界。

import { describe, expect, test } from "bun:test";
import {
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  usagePercent,
  usageReadingFresh,
  UsageProbeError,
} from "./types";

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

describe("UsageProbeError — 失败通道携带类别与重试门槛", () => {
  test("transient/unavailable 与 retryAfterMs 原样保留", () => {
    const transient = new UsageProbeError("网络超时", "transient", 123_456);
    expect(transient.failureKind).toBe("transient");
    expect(transient.retryAfterMs).toBe(123_456);
    expect(transient.message).toBe("网络超时");
    const unavailable = new UsageProbeError("该账户没有 Coding Plan", "unavailable");
    expect(unavailable.failureKind).toBe("unavailable");
    expect(unavailable.retryAfterMs).toBeUndefined();
  });
});
