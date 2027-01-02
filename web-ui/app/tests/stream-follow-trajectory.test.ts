import { describe, expect, test } from "bun:test";
import { collectShallowFollowObserveTargets } from "../hooks/use-smooth-container-follow";
import {
  createStreamFollowSignal,
  pickStreamFollowSource,
  registerStreamFollowScroller,
  registerStreamFollowSource,
} from "../lib/stream-follow-signal";
import {
  computeAdaptiveFollowRunwayPx,
  computeFollowRevealScale,
  computeFollowServoStep,
  FOLLOW_BACKPRESSURE_FULL_RATIO,
  FOLLOW_BACKPRESSURE_MIN_SCALE,
  FOLLOW_MAX_ADAPTIVE_RUNWAY_PX,
  FOLLOW_MAX_LAG_PX,
  FOLLOW_RUNWAY_PX,
  FOLLOW_SETTLE_EPSILON_PX,
  FollowRevealPhaseTracker,
  FollowTrajectoryController,
} from "../lib/stream-follow-trajectory";

describe("stream-follow-trajectory (滚动域提词器轨迹)", () => {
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

  test("computeFollowServoStep 过阻尼单调推进且无过冲回退", () => {
    let positionPx = 960;
    let velocityPxPerSec = 10;
    const dtSamples = [8, 16.67, 24, 32, 80];

    for (let i = 0; i < 40; i += 1) {
      const dtMs = dtSamples[i % dtSamples.length]!;
      const floorPx = 1000 + i * 2.5;
      const targetPx = floorPx - 36;
      const step = computeFollowServoStep(dtMs, {
        positionPx,
        velocityPxPerSec,
        targetPx,
        floorPx,
        feedForwardVelocityPxPerSec: 80,
        maxLagPx: 68,
        settleMode: false,
      });
      expect(step.positionPx).toBeGreaterThanOrEqual(positionPx);
      expect(step.positionPx).toBeLessThanOrEqual(floorPx);
      positionPx = step.positionPx;
      velocityPxPerSec = step.velocityPxPerSec;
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

  test("主线程卡顿钳位：单帧 dt=250ms 的推进严格等于 dt=32ms 钳位上限", () => {
    const settle250 = computeFollowServoStep(250, {
      positionPx: 880,
      velocityPxPerSec: 40,
      targetPx: 1000,
      floorPx: 1000,
      feedForwardVelocityPxPerSec: 0,
      maxLagPx: 68,
      settleMode: true,
    });
    const settle32 = computeFollowServoStep(32, {
      positionPx: 880,
      velocityPxPerSec: 40,
      targetPx: 1000,
      floorPx: 1000,
      feedForwardVelocityPxPerSec: 0,
      maxLagPx: 68,
      settleMode: true,
    });
    expect(settle250.positionPx).toBeCloseTo(settle32.positionPx, 6);

    const cruise250 = computeFollowServoStep(250, {
      positionPx: 950,
      velocityPxPerSec: 40,
      targetPx: 980,
      floorPx: 1016,
      feedForwardVelocityPxPerSec: 50,
      maxLagPx: 68,
      settleMode: false,
    });
    const cruise32 = computeFollowServoStep(32, {
      positionPx: 950,
      velocityPxPerSec: 40,
      targetPx: 980,
      floorPx: 1016,
      feedForwardVelocityPxPerSec: 50,
      maxLagPx: 68,
      settleMode: false,
    });
    expect(cruise250.positionPx).toBeCloseTo(cruise32.positionPx, 6);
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

  test("首屏 1000 字未溢出 → 首次溢出折行：列宽模型不被污染且首行即开始平滑滑行", () => {
    const tracker = new FollowRevealPhaseTracker();
    // 首屏未溢出（floor=0）期间累积 1000 字
    for (let u = 10; u <= 1000; u += 10) {
      const snap = tracker.advance(0, u);
      expect(snap.phase).toBe(0);
    }
    // 首次溢出到 floor=18，随后继续正常 44 字/行、24px/行折行
    tracker.advance(18, 1005);
    expect(tracker.currentCharsPerLine).toBeLessThan(65);
    expect(tracker.currentCharsPerLine).toBeGreaterThanOrEqual(30);

    // 端到端冷启动测试：floor=0 持续 1000 字，溢出后第 1 个完整折行起 15 帧内即连续平滑推进
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    const speedCps = 72;
    const charsPerLine = 44;
    const lineHeight = 24;
    let floor = 0;
    let scrollTop = 0;
    let revealedFloat = 0;
    controller.reset(0, 0);

    // 先在首屏（floor=0）吐 900 字
    while (revealedFloat < 900) {
      revealedFloat += (speedCps * dtMs) / 1000;
      const out = controller.step({
        dtMs,
        floorPx: 0,
        scrollTopPx: scrollTop,
        revealedUnits: Math.floor(revealedFloat),
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
    }
    expect(scrollTop).toBe(0);

    // 触发首次溢出 + 第一行完整折行
    let overflowBase = Math.floor(revealedFloat);
    let wrappedAfterOverflow = 0;
    floor = lineHeight;
    const deltasFirst15Frames: number[] = [];
    for (let f = 1; f <= 15; f += 1) {
      revealedFloat += (speedCps * dtMs) / 1000;
      const units = Math.floor(revealedFloat);
      const nextWrapped = Math.floor((units - overflowBase) / charsPerLine);
      if (nextWrapped > wrappedAfterOverflow) {
        floor += (nextWrapped - wrappedAfterOverflow) * lineHeight;
        wrappedAfterOverflow = nextWrapped;
      }
      const prevTop = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: units,
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
      deltasFirst15Frames.push(scrollTop - prevTop);
    }

    const totalMoved = deltasFirst15Frames.reduce((a, b) => a + b, 0);
    expect(totalMoved).toBeGreaterThan(4);
    expect(Math.max(...deltasFirst15Frames)).toBeLessThanOrEqual(2);
  });

  test("15 秒思维链静默 + -96px 折叠收缩 + 正文首段流出：不触发速度清零与断流", () => {
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    const speedCps = 75;
    const charsPerLine = 44;
    const lineHeight = 24;
    let floor = 600;
    let scrollTop = 600;
    controller.reset(scrollTop, floor);

    // 模拟思维链在 max-h-24 内停留 15 秒，外层 floor 保持 600 不变
    for (let t = 0; t < 15000; t += 100) {
      const out = controller.step({
        dtMs: 32,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: null,
        speedCps: 0,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
    }

    // 正文首字到达同时思维链 10 帧线性折叠 -96px
    let revealedFloat = 0;
    for (let f = 1; f <= 10; f += 1) {
      floor -= 9.6;
      revealedFloat += (speedCps * dtMs) / 1000;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: Math.floor(revealedFloat),
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
    }

    // 折叠结束后的正文连续折行 2s：立刻恢复丝滑恒速推进
    const baseUnits = Math.floor(revealedFloat);
    let wrapped = 0;
    const deltas: number[] = [];
    for (let f = 1; f <= 120; f += 1) {
      revealedFloat += (speedCps * dtMs) / 1000;
      const units = Math.floor(revealedFloat);
      const nextWrapped = Math.floor((units - baseUnits) / charsPerLine);
      if (nextWrapped > wrapped) {
        floor += (nextWrapped - wrapped) * lineHeight;
        wrapped = nextWrapped;
      }
      const prevTop = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: units,
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
      if (f >= 45) deltas.push(scrollTop - prevTop);
    }

    expect(deltas.every((d) => d > 0.1)).toBe(true);
    expect(Math.max(...deltas)).toBeLessThanOrEqual(1.6);
  });

  test("内层紧凑容器配置（思维链 96px 预览窗 runwayPx=24, lineHeight=16.5）：恒速滑行且滞后受限", () => {
    const controller = new FollowTrajectoryController({
      runwayPx: 24,
      runwayGuardPx: 2,
      minLagFloorPx: 12,
      seedCharsPerLine: 46,
      seedLineHeightPx: 16.5,
    });
    const dtMs = 16.67;
    const speedCps = 65;
    const charsPerLine = 46;
    const lineHeight = 16.5;
    let floor = 120;
    let scrollTop = 120;
    let revealedFloat = 0;
    let wrapped = 0;
    controller.reset(scrollTop, floor);

    const deltas: number[] = [];
    for (let f = 1; f <= 180; f += 1) {
      revealedFloat += (speedCps * dtMs) / 1000;
      const units = Math.floor(revealedFloat);
      const nextWrapped = Math.floor(units / charsPerLine);
      if (nextWrapped > wrapped) {
        floor += (nextWrapped - wrapped) * lineHeight;
        wrapped = nextWrapped;
      }
      const prevTop = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: units,
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
      expect(floor - scrollTop).toBeLessThanOrEqual(22 + 1e-6);
      if (f >= 45) deltas.push(scrollTop - prevTop);
    }

    expect(deltas.filter((d) => d < 0.05).length).toBe(0);
    expect(Math.max(...deltas)).toBeLessThanOrEqual(1.2);
  });

  test("stream-follow-signal 最近溢出容器归属：内层未溢出由外层拾取，内层溢出后自动交接内层独占", () => {
    const makeEl = (opts: {
      scrollHeight: number;
      clientHeight: number;
      children?: Set<unknown>;
    }) => {
      const el = {
        scrollHeight: opts.scrollHeight,
        clientHeight: opts.clientHeight,
        contains(other: unknown) {
          return other === el || Boolean(opts.children?.has(other));
        },
      };
      return el as unknown as HTMLElement;
    };

    const leaf = makeEl({ scrollHeight: 40, clientHeight: 40 });
    const inner = makeEl({
      scrollHeight: 80,
      clientHeight: 96,
      children: new Set([leaf]),
    });
    const outer = makeEl({
      scrollHeight: 1200,
      clientHeight: 800,
      children: new Set([inner, leaf]),
    });

    const signal = createStreamFollowSignal();
    signal.active = true;
    signal.lastAdvanceAt = 100;

    const unsubOuter = registerStreamFollowScroller(outer);
    const unsubInner = registerStreamFollowScroller(inner);
    const unsubSource = registerStreamFollowSource(leaf, signal);
    try {
      // 阶段 1：内层预览框尚未溢出（80 <= 96），由外层主时间线独占信源，内层绝不覆写其背压倍率
      expect(pickStreamFollowSource(outer)).toBe(signal);
      expect(pickStreamFollowSource(inner)).toBeNull();

      // 阶段 2：内层预览框已溢出（160 > 96），内层独占信源，外层自动让出
      (inner as unknown as { scrollHeight: number }).scrollHeight = 160;
      expect(pickStreamFollowSource(inner)).toBe(signal);
      expect(pickStreamFollowSource(outer)).toBeNull();
    } finally {
      unsubSource();
      unsubInner();
      unsubOuter();
    }
  });

  test("终端输出模式（revealedUnits=null, runwayPx=24, lineHeight=20）：保留完整 [0,20] 滑行走廊，不单帧 +20px 硬跳", () => {
    const controller = new FollowTrajectoryController({
      runwayPx: 24,
      runwayGuardPx: 4,
      minLagFloorPx: 14,
      seedCharsPerLine: 64,
      seedLineHeightPx: 20,
    });
    const dtMs = 16.67;
    let floor = 200;
    let scrollTop = 200;
    controller.reset(scrollTop, floor);

    // 模拟每 160ms 新增一行 20px 日志（无字符信源）
    let maxFrameDelta = 0;
    let movedFrames = 0;
    for (let f = 1; f <= 60; f += 1) {
      if (f === 1 || f % 10 === 0) {
        floor += 20;
      }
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
      if (delta > 0.1) movedFrames += 1;
      expect(scrollTop).toBeLessThanOrEqual(floor + 1e-6);
    }

    expect(maxFrameDelta).toBeLessThan(6);
    expect(movedFrames).toBeGreaterThan(30);

    // 输出暂停后 30 帧（~500ms）内由过阻尼弹簧自然无过冲落底
    for (let f = 1; f <= 30; f += 1) {
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: null,
        speedCps: 60,
        terminal: false,
        reducedMotion: false,
      });
      expect(out.scrollTopPx).toBeLessThanOrEqual(floor + 1e-6);
      scrollTop = out.scrollTopPx;
    }
    expect(floor - scrollTop).toBeLessThan(1.5);
  });

  test("rebaseFloor：跑道打开时底线平移不动虚拟位置、不当作增长；收回低于当前位置时随之夹紧", () => {
    const controller = new FollowTrajectoryController();
    const input = (floorPx: number, scrollTopPx: number) => ({
      dtMs: 16.67,
      floorPx,
      scrollTopPx,
      revealedUnits: 100,
      speedCps: 60,
      terminal: false,
      reducedMotion: false,
    });
    controller.reset(500, 500);
    controller.step(input(500, 500));

    // 打开 +32px 跑道：虚拟位置保持 500，滞后变为 32，下一帧不会产生跳变
    controller.rebaseFloor(32);
    const opened = controller.step(input(532, 500));
    expect(opened.scrollTopPx).toBeGreaterThanOrEqual(500);
    expect(opened.scrollTopPx - 500).toBeLessThan(1);
    expect(opened.lagPx).toBeGreaterThan(30);

    // 收回底线低于当前位置：位置夹紧到新底线，写入位置不被误判为外部滚动
    controller.rebaseFloor(-40);
    const retired = controller.step(input(492, 492));
    expect(retired.scrollTopPx).toBeLessThanOrEqual(492 + 1e-6);
    expect(492 - retired.scrollTopPx).toBeLessThan(1);
  });

  test("多个活跃信源重叠时固定取文档序最靠后者，不随推进时间戳来回翻转", () => {
    const later = new Set<unknown>();
    const makeLeaf = (isBefore: (other: unknown) => boolean) =>
      ({
        scrollHeight: 20,
        clientHeight: 20,
        contains: (other: unknown) => other === undefined,
        compareDocumentPosition: (other: unknown) =>
          isBefore(other) ? 4 /* DOCUMENT_POSITION_FOLLOWING */ : 2 /* PRECEDING */,
      }) as unknown as HTMLElement;
    const reasoningLeaf = makeLeaf((other) => later.has(other));
    const textLeaf = makeLeaf(() => false);
    later.add(textLeaf);
    const scroller = {
      scrollHeight: 2000,
      clientHeight: 800,
      contains: (other: unknown) => other === reasoningLeaf || other === textLeaf,
    } as unknown as HTMLElement;

    const reasoning = createStreamFollowSignal();
    const text = createStreamFollowSignal();
    reasoning.active = true;
    text.active = true;
    const unsubs = [
      registerStreamFollowScroller(scroller),
      registerStreamFollowSource(textLeaf, text),
      registerStreamFollowSource(reasoningLeaf, reasoning),
    ];
    const globalWithNode = globalThis as { Node?: unknown };
    const hadNode = "Node" in globalWithNode;
    if (!hadNode) globalWithNode.Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
    try {
      for (let frame = 0; frame < 6; frame += 1) {
        // 推进时间戳交替领先，归属仍稳定在文档序靠后的正文信源
        reasoning.lastAdvanceAt = frame % 2 === 0 ? 1000 + frame : 0;
        text.lastAdvanceAt = frame % 2 === 0 ? 0 : 1000 + frame;
        expect(pickStreamFollowSource(scroller)).toBe(text);
      }
    } finally {
      if (!hadNode) delete globalWithNode.Node;
      for (const unsub of unsubs) unsub();
    }
  });

  test("中等标题/段距跳变（+56px 跨越 maxLagPx）：无 (maxLagPx, handoff] 单帧硬拉死区，单步平滑推进 <6px", () => {
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    let floor = 1000;
    let scrollTop = 980;
    controller.reset(scrollTop, floor);

    // 先走一帧进入常规巡航，再注入 +44px 段距/小标题折行，使总滞后 64px 越过 maxLagPx(52px)
    scrollTop = controller.step({
      dtMs,
      floorPx: floor,
      scrollTopPx: scrollTop,
      revealedUnits: 20,
      speedCps: 80,
      terminal: false,
      reducedMotion: false,
    }).scrollTopPx;

    floor += 44;
    let maxDelta = 0;
    for (let f = 0; f < 24; f += 1) {
      const prev = scrollTop;
      const out = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: 25 + f,
        speedCps: 80,
        terminal: false,
        reducedMotion: false,
      });
      scrollTop = out.scrollTopPx;
      maxDelta = Math.max(maxDelta, scrollTop - prev);
    }
    expect(maxDelta).toBeLessThan(6);
    expect(floor - scrollTop).toBeLessThanOrEqual(FOLLOW_MAX_LAG_PX);
  });

  test("虚拟列表外部微调 scrollTop（externalWrite）：仅重锚位置，不抹零巡航速度而陷入静止起步", () => {
    const controller = new FollowTrajectoryController();
    const dtMs = 16.67;
    let floor = 1000;
    let scrollTop = 1000;
    let units = 0;
    controller.reset(scrollTop, floor);

    for (let f = 1; f <= 60; f += 1) {
      units += 2;
      if (units % 44 <= 1) floor += 24;
      scrollTop = controller.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: scrollTop,
        revealedUnits: units,
        speedCps: 120,
        terminal: false,
        reducedMotion: false,
      }).scrollTopPx;
    }

    // 模拟虚拟列表尺寸补偿导致 scrollTop 被外部调整 -12px，下一帧应立即延续既有巡航速度平滑前进
    const externallyAdjustedTop = scrollTop - 12;
    const next = controller.step({
      dtMs,
      floorPx: floor,
      scrollTopPx: externallyAdjustedTop,
      revealedUnits: units + 2,
      speedCps: 120,
      terminal: false,
      reducedMotion: false,
    });
    expect(next.scrollTopPx - externallyAdjustedTop).toBeGreaterThan(0.5);
  });

  test(">200~450 tokens/s 超高速连续折行（1400 chars/s + 自适应 96px 跑道）：~200ms 快速建立恒速滑行，无 52px 边界锯齿与停顿", () => {
    expect(computeAdaptiveFollowRunwayPx(80)).toBe(FOLLOW_RUNWAY_PX);
    expect(computeAdaptiveFollowRunwayPx(1400)).toBe(FOLLOW_MAX_ADAPTIVE_RUNWAY_PX);

    const speedCps = 1400; // ~350 tokens/s 英文极速流
    const adaptiveRunway = computeAdaptiveFollowRunwayPx(speedCps);
    const controller = new FollowTrajectoryController({ runwayPx: FOLLOW_RUNWAY_PX });
    controller.setRunwayPx(adaptiveRunway);

    const dtMs = 16.67;
    const charsPerLine = 64;
    const lineHeight = 24;
    let floor = 1000;
    let scrollTop = 1000;
    let revealedFloat = 0;
    let wrappedLines = 0;
    controller.reset(scrollTop, floor);

    const deltasAfterSpinup: number[] = [];
    const scalesAfterSpinup: number[] = [];
    for (let f = 1; f <= 180; f += 1) {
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

      // 300ms 起步完成后进入稳态高速滑行：无停顿帧、滞后严格位于自适应跑道内、背压不锁死在 0.55
      if (f >= 20) {
        deltasAfterSpinup.push(scrollTop - prevTop);
        scalesAfterSpinup.push(out.revealScale);
        expect(floor - scrollTop).toBeLessThanOrEqual(adaptiveRunway - 4 + 1e-6);
      }
    }

    const stopFrames = deltasAfterSpinup.filter((d) => d < 1).length;
    const meanScale =
      scalesAfterSpinup.reduce((a, b) => a + b, 0) / scalesAfterSpinup.length;
    expect(stopFrames).toBe(0);
    expect(meanScale).toBeGreaterThan(0.8);
  });

  test("紧凑视口跑道封顶与上界撞墙消速：96px 思维链预览窗高速跑道不撑满视口，高速骤停接收尾不产生虚高速度前冲", () => {
    // 96px 思维链预览框（baseRunway=26, viewport=96）：即使 1400 cps 高速思考，跑道也严格封顶 <=33px（<=35% 视口）
    const compactRunway = computeAdaptiveFollowRunwayPx(1400, 26, 96);
    expect(compactRunway).toBeGreaterThanOrEqual(26);
    expect(compactRunway).toBeLessThanOrEqual(33);
    // 主时间线大视口（baseRunway=FOLLOW_RUNWAY_PX, viewport=800）：正常扩容至 FOLLOW_MAX_ADAPTIVE_RUNWAY_PX
    expect(computeAdaptiveFollowRunwayPx(1400, FOLLOW_RUNWAY_PX, 800)).toBe(
      FOLLOW_MAX_ADAPTIVE_RUNWAY_PX,
    );

    // 模拟控制器高速巡航后突然停顿撞上 minLagPx 上界静止 2 帧，随后立即转入 terminal：首帧弹簧推进不得因虚高残速猛冲
    const ctrl = new FollowTrajectoryController({ runwayPx: 96 });
    ctrl.reset(1000, 1000);
    let top = 1000;
    let flr = 1000;
    for (let f = 1; f <= 30; f += 1) {
      flr += 10;
      top = ctrl.step({
        dtMs: 16,
        floorPx: flr,
        scrollTopPx: top,
        revealedUnits: f * 25,
        speedCps: 1500,
        terminal: false,
        reducedMotion: false,
      }).scrollTopPx;
    }
    // 上游停顿使位置贴停在 minLagPx 上界静止
    for (let f = 0; f < 8; f += 1) {
      top = ctrl.step({
        dtMs: 16,
        floorPx: flr,
        scrollTopPx: top,
        revealedUnits: 750,
        speedCps: 0,
        terminal: false,
        reducedMotion: false,
      }).scrollTopPx;
    }
    const beforeTerminalTop = top;
    const terminalStep1 = ctrl.step({
      dtMs: 16,
      floorPx: flr,
      scrollTopPx: top,
      revealedUnits: null,
      speedCps: 0,
      terminal: true,
      reducedMotion: false,
    });
    // 从静止贴界态转入弹簧落底的首帧起步应当从 0 初速轻柔加速（<2px），而非带着 ~600px/s 残速单帧猛冲 >8px
    expect(terminalStep1.scrollTopPx - beforeTerminalTop).toBeLessThan(2);
  });

  test("工作区分栏 / 右侧工作台流式中途开合（列宽 720px → 360px）：1 帧即时缩放列宽模型且隔离重排高度跳变", () => {
    const tracker = new FollowRevealPhaseTracker({ seedCharsPerLine: 48, seedLineHeightPx: 24 });
    tracker.advance(200, 100);
    tracker.scaleColumnWidth(360 / 720, 420);
    expect(tracker.currentCharsPerLine).toBe(24);

    const ctrl = new FollowTrajectoryController();
    ctrl.reset(300, 300);
    // 先在 720px 宽列下稳定流式推进
    let top = 300;
    let flr = 300;
    for (let f = 1; f <= 10; f += 1) {
      if (f % 5 === 0) flr += 24;
      top = ctrl.step({
        dtMs: 16,
        floorPx: flr,
        scrollTopPx: top,
        revealedUnits: f * 10,
        speedCps: 120,
        terminal: false,
        reducedMotion: false,
        columnWidthPx: 720,
      }).scrollTopPx;
    }

    // 工作台突然打开导致列宽缩半（720 → 360），既有段落横向重排使 floor 单帧暴增 +84px（<4 行阈值，若不隔离会污染 wrapVelocityEma）
    flr += 84;
    const afterOpen = ctrl.step({
      dtMs: 16,
      floorPx: flr,
      scrollTopPx: top,
      revealedUnits: 110,
      speedCps: 120,
      terminal: false,
      reducedMotion: false,
      columnWidthPx: 360,
    });
    expect(afterOpen.mode).toBe("spring");
    expect(afterOpen.scrollTopPx).toBeGreaterThan(top);
    expect(afterOpen.scrollTopPx - top).toBeLessThan(12);
    // 重排帧之后继续正常 120 cps 流式推进，不被虚假的 84px/16ms=5250px/s 重排速度污染，~1s 内平滑收敛回滞后走廊
    top = afterOpen.scrollTopPx;
    for (let f = 1; f <= 60; f += 1) {
      if (f % 12 === 0) flr += 24;
      const out = ctrl.step({
        dtMs: 16,
        floorPx: flr,
        scrollTopPx: top,
        revealedUnits: 110 + f * 2,
        speedCps: 120,
        terminal: false,
        reducedMotion: false,
        columnWidthPx: 360,
      });
      top = out.scrollTopPx;
    }
    expect(flr - top).toBeLessThanOrEqual(FOLLOW_MAX_LAG_PX + 1e-6);
  });

  test("代码块（短硬换行与 420px 内滚封顶）衔接 h2 标题与散文：不污染列宽模型，不误触发 0.55x 吐字降速", () => {
    const tracker = new FollowRevealPhaseTracker({ seedCharsPerLine: 48, seedLineHeightPx: 24 });
    // 代码块内重锚 + 紧跟 12 字 h2 标题跳变 +68px：散文列宽模型保持 48 不被拖垮至 10
    tracker.anchorNonProse(1000, 500);
    tracker.advance(1068, 512);
    expect(tracker.currentCharsPerLine).toBe(48);

    const ctrl = new FollowTrajectoryController();
    const dtMs = 16.67;
    const speedCps = 110;
    let floor = 800;
    let top = 800;
    let units = 0;
    ctrl.reset(top, floor);

    const runChars = (
      totalChars: number,
      wrapEvery: number,
      lineHeight: number,
      mountJumpPx: number,
      inNonProseBlock: boolean,
    ) => {
      floor += mountJumpPx;
      let lineAcc = 0;
      let rem = totalChars;
      let carry = 0;
      const deltas: number[] = [];
      const scales: number[] = [];
      while (rem > 0) {
        carry += (speedCps * dtMs) / 1000;
        const adv = Math.min(rem, Math.floor(carry));
        carry -= adv;
        rem -= adv;
        units += adv;
        lineAcc += adv;
        while (wrapEvery > 0 && lineAcc >= wrapEvery) {
          floor += lineHeight;
          lineAcc -= wrapEvery;
        }
        const prev = top;
        const out = ctrl.step({
          dtMs,
          floorPx: floor,
          scrollTopPx: top,
          revealedUnits: units,
          speedCps,
          terminal: false,
          reducedMotion: false,
          inNonProseBlock,
        });
        top = out.scrollTopPx;
        deltas.push(top - prev);
        scales.push(out.revealScale);
      }
      return { deltas, scales };
    };

    // 阶段 1：块前散文稳定巡航
    runChars(360, 48, 24, 0, false);

    // 阶段 2：16 行短硬换行代码块 + 触顶 420px 后继续追加 600 字内滚代码
    const codeLines = [18, 21, 52, 4, 1, 36, 30, 12, 4, 1, 28, 42, 3];
    for (let i = 0; i < codeLines.length; i += 1) {
      const r = runChars(codeLines[i]!, 0, 0, i === 0 ? 78 : 22.75, true);
      expect(Math.min(...r.scales)).toBeGreaterThanOrEqual(0.99);
    }
    const capped = runChars(600, 0, 0, 0, true);
    expect(Math.min(...capped.scales)).toBeGreaterThanOrEqual(0.99);

    // 阶段 3：模拟闭合空行过渡帧（0px 增长、残余滞后 ~14px）后再挂载普通段落 <p> (+36px) 及 <h2> (+64px)：
    // 衔接宽限窗内不提前自清零，后续首段与标题全程保持 revealScale >= 0.99 且零停顿帧
    const blankTransition = runChars(6, 0, 0, 0, false);
    expect(Math.min(...blankTransition.scales)).toBeGreaterThanOrEqual(0.99);
    const firstPara = runChars(60, 48, 24, 36, false);
    expect(Math.min(...firstPara.scales)).toBeGreaterThanOrEqual(0.99);
    const post = runChars(260, 48, 24, 64, false);
    expect(Math.min(...post.scales)).toBeGreaterThanOrEqual(0.99);
    expect(post.deltas.filter((d) => d < 0.1).length).toBe(0);
  });

  test("富 Markdown 混合流（h3 标题 + 短软换行 + 连续短列表项 + 76 字 ASCII 代码长行 + 分包空隙）：列宽模型零毒化、全程连续推进零死停", () => {
    const ctrl = new FollowTrajectoryController();
    const dtMs = 16.67;
    const speedCps = 125;
    let floor = 600 + 56;
    let top = 600;
    ctrl.reset(top, floor);

    const blocks = [
      { chars: 14, jumpPx: 42 }, // ### 小标题
      { chars: 20, jumpPx: 36 }, // 短段落
      { chars: 16, jumpPx: 30 }, // - 列表项 1
      { chars: 18, jumpPx: 24 }, // - 列表项 2
      { chars: 15, jumpPx: 24 }, // - 列表项 3
      { chars: 17, jumpPx: 24 }, // - 列表项 4
      { chars: 76, jumpPx: 24 }, // 中英混排+行内代码超长单行
      { chars: 16, jumpPx: 44 }, // ### 第二节标题
      { chars: 48, jumpPx: 36 }, // 标准散文段首行
      { chars: 48, jumpPx: 24 }, // 标准散文第 2 行
      { chars: 48, jumpPx: 24 }, // 标准散文第 3 行
    ];

    let unitsFloat = 0;
    let lineChars = 0;
    let blockIdx = 0;
    const deltas: number[] = [];
    const scales: number[] = [];

    for (let f = 1; f <= 165 && blockIdx < blocks.length; f += 1) {
      const cur = blocks[blockIdx]!;
      const packetGap = f % 12 === 0;
      const stepChars = packetGap ? 0 : (speedCps * dtMs) / 1000;
      unitsFloat += stepChars;
      lineChars += stepChars;
      if (lineChars >= cur.chars) {
        floor += cur.jumpPx;
        lineChars -= cur.chars;
        blockIdx += 1;
      }
      const prev = top;
      const out = ctrl.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: top,
        revealedUnits: Math.floor(unitsFloat),
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      top = out.scrollTopPx;
      if (f >= 6) {
        deltas.push(top - prev);
        scales.push(out.revealScale);
      }
    }

    expect(deltas.filter((d) => d < 0.12).length).toBe(0);
    for (let i = 1; i < deltas.length; i += 1) {
      expect(Math.abs(deltas[i]! - deltas[i - 1]!)).toBeLessThan(1.15);
    }
    expect(Math.min(...scales)).toBeGreaterThanOrEqual(0.95);
  });

  test("C⁰ 阶跃残差吸收与大块图表展开（Mermaid +200px / 首次溢出跑道张开 +56px）：零首帧加速度猛踹、零 0.55x 假背压断流", () => {
    const ctrl = new FollowTrajectoryController();
    const dtMs = 16.67;
    const speedCps = 220; // >100 tok/s 高速流
    let floor = 0;
    let top = 0;
    let units = 0;
    ctrl.reset(0, 0);

    // 1. 首屏 floor=0 持续 10 帧，第 11 帧发生 10px 真实溢出并同步张开 +56px 跑道
    for (let f = 0; f < 10; f += 1) {
      units += 4;
      top = ctrl.step({
        dtMs,
        floorPx: 0,
        scrollTopPx: top,
        revealedUnits: units,
        speedCps,
        terminal: false,
        reducedMotion: false,
      }).scrollTopPx;
    }
    expect(top).toBe(0);

    ctrl.rebaseFloor(56);
    floor = 56 + 10;
    units += 4;
    const firstOverflowOut = ctrl.step({
      dtMs,
      floorPx: floor,
      scrollTopPx: top,
      revealedUnits: units,
      speedCps,
      terminal: false,
      reducedMotion: false,
    });
    // 跑道张开首帧绝不猛跳 >3px
    expect(firstOverflowOut.scrollTopPx).toBeLessThan(3);
    top = firstOverflowOut.scrollTopPx;

    // 2. 稳定巡航 30 帧后，正文内 Mermaid/HTML 块突然挂载展开 +200px（> 4.8 * lineHeight）
    for (let f = 1; f <= 30; f += 1) {
      units += 4;
      if (f % 10 === 0) floor += 24;
      top = ctrl.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: top,
        revealedUnits: units,
        speedCps,
        terminal: false,
        reducedMotion: false,
      }).scrollTopPx;
    }

    const beforeJumpDelta =
      top -
      (top -
        (speedCps * 24 * dtMs) / (48 * 1000));
    expect(beforeJumpDelta).toBeGreaterThan(0);

    floor += 200;
    const postBlockDeltas: number[] = [];
    for (let f = 1; f <= 20; f += 1) {
      units += 4;
      const prev = top;
      const out = ctrl.step({
        dtMs,
        floorPx: floor,
        scrollTopPx: top,
        revealedUnits: units,
        speedCps,
        terminal: false,
        reducedMotion: false,
      });
      top = out.scrollTopPx;
      postBlockDeltas.push(top - prev);
      // 大块展开缓冲期内绝不误触发 0.55x 吐字降速扼流
      expect(out.revealScale).toBeGreaterThanOrEqual(0.98);
    }

    // 首帧由 C⁰ 残差平滑吸收，绝不单帧猛蹿 >8px，而是呈平滑渐升曲线
    expect(postBlockDeltas[0]!).toBeLessThan(6);
    expect(postBlockDeltas[4]!).toBeGreaterThan(postBlockDeltas[0]!);
  });

  test("Issue #103 减少动态效果契约：reducedMotion 逐帧同步落底，且浅层观察器精确纳入 Virtuoso 三段式 virtuoso-item-list 并保持 O(1) 上限", () => {
    const ctrl = new FollowTrajectoryController();
    for (const floor of [0, 320, 960, 2400]) {
      const out = ctrl.step({
        dtMs: 16.67,
        floorPx: floor,
        scrollTopPx: Math.max(0, floor - 320),
        revealedUnits: null,
        speedCps: 180,
        terminal: false,
        reducedMotion: true,
      });
      expect(out.scrollTopPx).toBe(floor);
      expect(out.lagPx).toBe(0);
      expect(out.mode).toBe("settled");
      expect(out.revealScale).toBe(1);
    }

    const makeFakeEl = (
      attrs: Record<string, string> = {},
      children: unknown[] = [],
    ): HTMLElement => {
      const el = {
        nodeType: 1,
        children,
        firstElementChild: children[0] ?? null,
        getAttribute: (name: string) => attrs[name] ?? null,
      };
      return el as unknown as HTMLElement;
    };

    const manyRows = Array.from({ length: 120 }, (_, idx) =>
      makeFakeEl({ "data-index": String(idx) }),
    );
    const header = makeFakeEl({ class: "h-4" });
    const virtuosoList = makeFakeEl({ "data-testid": "virtuoso-item-list" }, manyRows);
    const runway = makeFakeEl({ class: "h-4" });
    const footer = makeFakeEl({}, [runway]);
    const viewportWrapper = makeFakeEl({ style: "height: 100%; position: absolute;" }, [
      header,
      virtuosoList,
      footer,
    ]);
    const scroller = makeFakeEl({ "data-virtuoso-scroller": "true" }, [viewportWrapper]);

    const targets = collectShallowFollowObserveTargets(scroller, runway);
    expect(targets).toContain(scroller);
    expect(targets).toContain(viewportWrapper);
    expect(targets).toContain(header);
    expect(targets).toContain(virtuosoList);
    expect(targets).toContain(runway);
    // 严格保持 O(1) 浅层观察：即使内部挂载了 120 行消息，观察节点总数绝不超过 5
    expect(targets.length).toBe(5);
  });
});
