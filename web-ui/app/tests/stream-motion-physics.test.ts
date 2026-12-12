import { describe, expect, test } from "bun:test";
import { stepTeleprompterSpring } from "../hooks/use-smooth-virtuoso-follow";
import { reverseLogFadeProgress } from "../lib/stream-logarithmic-fade";

describe("stream-motion-physics (凹型墨水显影与过阻尼二阶提词器弹簧)", () => {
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

  test("stepTeleprompterSpring 单行 24px 换行：首帧位移 <1px 零冲击、零过冲、平滑落位", () => {
    let lag = 24;
    let vel = 0;
    let totalMoved = 0;
    let peakVel = 0;
    let firstFrameAdvance = 0;

    for (let frame = 1; frame <= 60; frame += 1) {
      const step = stepTeleprompterSpring(lag, vel, 16.67);
      if (frame === 1) firstFrameAdvance = step.advancePx;
      expect(step.advancePx).toBeGreaterThanOrEqual(0);
      expect(step.advancePx).toBeLessThanOrEqual(lag + 1e-6);
      lag -= step.advancePx;
      totalMoved += step.advancePx;
      vel = step.velocityPxPerSec;
      if (vel > peakVel) peakVel = vel;
    }

    // 首帧位移极轻（<1px），彻底消除“换行瞬间上跳一行”的冲击感
    expect(firstFrameAdvance).toBeGreaterThan(0.1);
    expect(firstFrameAdvance).toBeLessThan(1.0);
    // 峰值速度克制柔和（<110 px/s），且严格零过冲
    expect(peakVel).toBeLessThan(110);
    expect(totalMoved).toBeLessThanOrEqual(24.0001);
    expect(totalMoved).toBeGreaterThan(23.5);
  });

  test("stepTeleprompterSpring 连续换行间速度自然衔接，不会清零再踢跳", () => {
    let lag = 24;
    let vel = 0;
    // 运行 8 帧（约 133ms）正处于平滑上滑中，此时新一行 24px 折行到来
    for (let f = 0; f < 8; f += 1) {
      const step = stepTeleprompterSpring(lag, vel, 16.67);
      lag -= step.advancePx;
      vel = step.velocityPxPerSec;
    }
    const velBeforeNextWrap = vel;
    expect(velBeforeNextWrap).toBeGreaterThan(50);

    lag += 24;
    const afterWrap = stepTeleprompterSpring(lag, vel, 16.67);
    // 速度从已有巡航速度平滑续接，不归零也不瞬爆
    expect(afterWrap.velocityPxPerSec).toBeGreaterThan(velBeforeNextWrap);
    expect(afterWrap.velocityPxPerSec - velBeforeNextWrap).toBeLessThan(80);
  });

  test("stepTeleprompterSpring 在 1x DPI 整数截断下配合亚像素残差守恒无丢步", () => {
    let realScrollTop = 300;
    const maxScrollTop = 324; // 24px wrap
    let carry = 0;
    let vel = 0;

    for (let f = 0; f < 60; f += 1) {
      const rawRemaining = maxScrollTop - realScrollTop;
      const logicalRemaining = Math.max(0, rawRemaining - carry);
      const step = stepTeleprompterSpring(logicalRemaining, vel, 16.67);
      vel = step.velocityPxPerSec;
      const desiredDelta = carry + step.advancePx;
      const targetTop = Math.min(maxScrollTop, realScrollTop + desiredDelta);
      // 模拟 1x DPI 下 Chromium 将 scrollTop 向下取整
      const actualTop = Math.floor(targetTop);
      const actualMoved = actualTop - realScrollTop;
      realScrollTop = actualTop;
      carry = targetTop >= maxScrollTop - 0.05 ? 0 : Math.max(0, Math.min(2, desiredDelta - actualMoved));
    }

    expect(realScrollTop).toBeGreaterThanOrEqual(323);
  });
});
