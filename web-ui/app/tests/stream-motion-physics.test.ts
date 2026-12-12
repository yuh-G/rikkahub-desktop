import { describe, expect, test } from "bun:test";
import { reverseLogFadeProgress } from "../lib/stream-logarithmic-fade";

describe("stream-motion-physics (凹型墨水显影)", () => {
  test("reverseLogFadeProgress 为严格递增的凹型 ease-out 曲线（前半快起笔、后半柔和无末帧突跳）", () => {
    expect(reverseLogFadeProgress(0)).toBe(0);
    expect(reverseLogFadeProgress(1)).toBe(1);

    let prev = -1;
    for (let i = 0; i <= 20; i += 1) {
      const v = reverseLogFadeProgress(i / 20);
      expect(v).toBeGreaterThan(prev);
      prev = v;
    }

    const mid = reverseLogFadeProgress(0.5);
    // 凹型 ease-out: 50% 时间已完成 >65% 显影，前半增幅大于后半增幅的 2 倍
    expect(mid).toBeGreaterThan(0.65);
    expect(mid).toBeGreaterThan((1 - mid) * 2);
  });
});
