import { describe, expect, test } from "bun:test";
import {
  computeFollowRevealScale,
  computeFollowStep,
  computeFollowTrajectoryStep,
  FOLLOW_BACKPRESSURE_FULL_RATIO,
  FOLLOW_BACKPRESSURE_MIN_SCALE,
  FOLLOW_MAX_LAG_PX,
  FOLLOW_SETTLE_EPSILON_PX,
  FOLLOW_TRAJECTORY_ACCELERATION,
  FollowRevealPhaseTracker,
  FollowTrajectoryController,
} from "../lib/stream-follow-trajectory";

describe("stream-follow-trajectory (dsh-smooth-stream 滚动域提词器轨迹)", () => {
  test("FollowRevealPhaseTracker 折行前馈连续性：自学习后折行帧 targetPx 突变 < 3px", () => {
    const tracker = new FollowRevealPhaseTracker();
    const charsPerLine = 42;
    const lineHeight = 26;
    let floor = 1000;
    let revealed = 0;

    // 预热 8 次折行，让自学习收敛到 42 字/行、26px/行
    for (let line = 0; line < 8; line += 1) {
      for (let c = 1; c < charsPerLine; c += 1) {
        revealed += 1;
        tracker.advance(floor, revealed);
      }
      revealed += 1;
      floor += lineHeight;
      tracker.advance(floor, revealed);
    }

    // 第 9 行逐字推进到折行前一字，再跨过折行点
    let beforeWrapTarget = 0;
    for (let c = 1; c < charsPerLine; c += 1) {
      revealed += 1;
      beforeWrapTarget = tracker.advance(floor, revealed).targetPx;
    }
    revealed += 1;
    floor += lineHeight;
    const afterWrap = tracker.advance(floor, revealed);

    expect(Math.abs(afterWrap.targetPx - beforeWrapTarget)).toBeLessThan(3);
  });

  test("恒定流式输出 6s（70 字/秒、42 字/行、26px 行高）：预热后全程匀速滑行无停顿跳变", () => {
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    const speedCps = 70;
    const charsPerLine = 42;
    const lineHeight = 26;
    let floor = 1000;
    let scrollTop = 1000;
    let revealedFloat = 0;
    let wrappedLines = 0;
    controller.reset(scrollTop, floor);

    const deltasAfterWarmup: number[] = [];
    const totalFrames = Math.round(6000 / dtMs);
    const warmupFrames = Math.round(1200 / dtMs);

    for (let f = 1; f <= totalFrames; f += 1) {
      revealedFloat += (speedCps * dtMs) / 1000;
      const revealedUnits = Math.floor(revealedFloat);
      const nextLines = Math.floor(revealedUnits / charsPerLine);
      if (nextLines > wrappedLines) {
        floor += (nextLines - wrappedLines) * lineHeight;
        wrappedLines = nextLines;
      }

      const prevTop = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits,
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;

      if (f >= warmupFrames) {
        const lag = floor - scrollTop;
        expect(lag).toBeGreaterThanOrEqual(0);
        expect(lag).toBeLessThanOrEqual(FOLLOW_MAX_LAG_PX + 1e-6);
        deltasAfterWarmup.push(scrollTop - prevTop);
      }
    }

    const maxDelta = Math.max(...deltasAfterWarmup);
    const stopGoFrames = deltasAfterWarmup.filter((d) => d < 0.05).length;
    const mean = deltasAfterWarmup.reduce((a, b) => a + b, 0) / deltasAfterWarmup.length;
    const variance =
      deltasAfterWarmup.reduce((acc, d) => acc + (d - mean) * (d - mean), 0) /
      deltasAfterWarmup.length;
    const stddev = Math.sqrt(variance);

    expect(maxDelta).toBeLessThanOrEqual(1.5);
    expect(stopGoFrames).toBe(0);
    expect(stddev).toBeLessThan(0.3);
  });

  test("computeFollowTrajectoryStep 每帧速度变化严格受加速度上限约束", () => {
    let positionPx = 960;
    let velocityPxPerMs = 0.01;
    const dtSamples = [8, 16.67, 24, 32, 80];

    for (let i = 0; i < 40; i += 1) {
      const dtMs = dtSamples[i % dtSamples.length]!;
      const targetPx = 1000 + i * 2.5;
      const prevVel = velocityPxPerMs;
      const step = computeFollowTrajectoryStep(dtMs, {
        positionPx,
        velocityPxPerMs,
        targetPx,
        targetVelocityPxPerMs: 0.08,
        minLagPx: 30,
        maxLagPx: 60,
        paintFloorPx: targetPx,
      });
      const maxDeltaV = FOLLOW_TRAJECTORY_ACCELERATION * Math.min(dtMs, 32) + 1e-9;
      expect(Math.abs(step.velocityPxPerMs - prevVel)).toBeLessThanOrEqual(maxDeltaV);
      positionPx = step.positionPx;
      velocityPxPerMs = step.velocityPxPerMs;
    }
  });

  test("大块内容单帧突增 +400px：由弹簧平滑接管，单帧 ≤32px、不过冲、1.2s 内回滞后带", () => {
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    let floor = 1000;
    let scrollTop = 1000;
    controller.reset(scrollTop, floor);

    floor += 400;
    const framesIn1200ms = Math.round(1200 / dtMs);
    let maxFrameDelta = 0;

    for (let f = 1; f <= framesIn1200ms; f += 1) {
      const prevTop = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: null,
        speedCps: 60,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
      const delta = scrollTop - prevTop;
      if (delta > maxFrameDelta) maxFrameDelta = delta;
      expect(scrollTop).toBeLessThanOrEqual(floor + 1e-6);
    }

    expect(maxFrameDelta).toBeLessThanOrEqual(32);
    expect(floor - scrollTop).toBeLessThanOrEqual(FOLLOW_MAX_LAG_PX + 1e-6);
  });

  test("流结束 terminal 收尾：从 lag=46px 单调无过冲落地，1100ms 内收敛至 ≤0.25px", () => {
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    const floor = 1046;
    let scrollTop = 1000;
    controller.reset(scrollTop, floor);

    const framesIn1100ms = Math.round(1100 / dtMs);
    for (let f = 1; f <= framesIn1100ms; f += 1) {
      const prevTop = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: null,
        speedCps: 60,
        terminal: true,
        reducedMotion: false,
      });
      expect(out.scrollTopPx).toBeGreaterThanOrEqual(prevTop - 1e-6);
      expect(out.scrollTopPx).toBeLessThanOrEqual(floor + 1e-6);
      scrollTop = out.scrollTopPx;
    }

    expect(floor - scrollTop).toBeLessThanOrEqual(FOLLOW_SETTLE_EPSILON_PX);
  });

  test("主线程卡顿钳位：单帧 dt=250ms 的推进不超过 dt=32ms", () => {
    const step250 = computeFollowStep(250, { lagPx: 120, velocityPxPerSec: 40 });
    const step32 = computeFollowStep(32, { lagPx: 120, velocityPxPerSec: 40 });
    expect(step250.advancePx).toBeCloseTo(step32.advancePx, 6);

    const traj250 = computeFollowTrajectoryStep(250, {
      positionPx: 950,
      velocityPxPerMs: 0.04,
      targetPx: 1000,
      targetVelocityPxPerMs: 0.05,
      minLagPx: 30,
      maxLagPx: 60,
    });
    const traj32 = computeFollowTrajectoryStep(32, {
      positionPx: 950,
      velocityPxPerMs: 0.04,
      targetPx: 1000,
      targetVelocityPxPerMs: 0.05,
      minLagPx: 30,
      maxLagPx: 60,
    });
    expect(traj250.positionPx).toBeCloseTo(traj32.positionPx, 6);
  });

  test("computeFollowRevealScale 滞后背压曲线：0 压为 1、满压为 0.55 且单调非增", () => {
    const capacity = 20;
    expect(computeFollowRevealScale(0, capacity)).toBe(1);
    expect(
      computeFollowRevealScale(capacity * FOLLOW_BACKPRESSURE_FULL_RATIO, capacity),
    ).toBe(FOLLOW_BACKPRESSURE_MIN_SCALE);
    expect(computeFollowRevealScale(capacity * 1.2, capacity)).toBe(
      FOLLOW_BACKPRESSURE_MIN_SCALE,
    );

    let prev = 1.01;
    for (let i = 0; i <= 20; i += 1) {
      const scale = computeFollowRevealScale((capacity * i) / 20, capacity);
      expect(scale).toBeLessThanOrEqual(prev + 1e-9);
      prev = scale;
    }
  });
});
