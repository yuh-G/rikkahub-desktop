import { describe, expect, test } from "bun:test";
import {
  createStreamFrameCoordinator,
  REVEAL_MAX_GROWTH_MS,
  type FrameCoordinatorEnv,
} from "../lib/stream-frame-coordinator";

function createFakeEnv() {
  let nextId = 1;
  let hidden = false;
  const callbacks = new Map<number, (now: number) => void>();
  const visibilityListeners = new Set<() => void>();

  const env: FrameCoordinatorEnv = {
    requestAnimationFrame: (cb) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      callbacks.delete(id);
    },
    isHidden: () => hidden,
    onVisibilityChange: (listener) => {
      visibilityListeners.add(listener);
      return () => visibilityListeners.delete(listener);
    },
  };

  return {
    env,
    pendingCount: () => callbacks.size,
    flushFrame: (now: number) => {
      const entries = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of entries) cb(now);
    },
    setHidden: (next: boolean) => {
      hidden = next;
      for (const l of [...visibilityListeners]) l();
    },
  };
}

describe("StreamFrameCoordinator", () => {
  test("按 Read → Simulate → Write 严格三相序执行，且无 dirty 时跳过 Read", () => {
    const fake = createFakeEnv();
    const coord = createStreamFrameCoordinator(fake.env);
    const order: string[] = [];

    const unsubA = coord.subscribe({
      read: () => order.push("A:read"),
      simulate: () => {
        order.push("A:simulate");
        return true;
      },
      write: () => order.push("A:write"),
    });
    const unsubB = coord.subscribe({
      read: () => order.push("B:read"),
      simulate: () => {
        order.push("B:simulate");
        return false;
      },
      write: () => order.push("B:write"),
    });

    // 首帧未标 layoutDirty，不触发 Read
    fake.flushFrame(100);
    expect(order).toEqual(["A:simulate", "B:simulate", "A:write", "B:write"]);

    // 标记 layoutDirty 后，下帧严格先 Read，再 Simulate，最后 Write
    order.length = 0;
    coord.markLayoutDirty();
    fake.flushFrame(116);
    expect(order).toEqual([
      "A:read",
      "B:read",
      "A:simulate",
      "B:simulate",
      "A:write",
      "B:write",
    ]);

    unsubA();
    unsubB();
    expect(fake.pendingCount()).toBe(0);
    expect(coord.active).toBe(false);
    coord.shutdown();
  });

  test("冷唤醒首帧使用 16ms 基准步长，卡顿长帧钳位 growthDtMs <= 32ms", () => {
    const fake = createFakeEnv();
    const coord = createStreamFrameCoordinator(fake.env);
    const recorded: Array<{ dt: number; growthDt: number }> = [];

    coord.subscribe({
      simulate: (dt, growthDt) => {
        recorded.push({ dt, growthDt });
        return true;
      },
    });

    // 冷唤醒首帧即使时间戳很大也只给 16ms
    fake.flushFrame(5000);
    // 下一帧模拟 250ms 主线程卡顿
    fake.flushFrame(5250);
    // 正常 120Hz 帧（8ms）
    fake.flushFrame(5258);

    expect(recorded).toEqual([
      { dt: 16, growthDt: 16 },
      { dt: 100, growthDt: REVEAL_MAX_GROWTH_MS },
      { dt: 8, growthDt: 8 },
    ]);
    coord.shutdown();
  });

  test("页面进入后台隐藏态立刻停表并通知 onVisibilityHidden，切回前景自动恢复", () => {
    const fake = createFakeEnv();
    const coord = createStreamFrameCoordinator(fake.env);
    let hiddenCalls = 0;
    let ticks = 0;

    coord.subscribe({
      simulate: () => {
        ticks += 1;
        return true;
      },
      onVisibilityHidden: () => {
        hiddenCalls += 1;
      },
    });

    expect(fake.pendingCount()).toBe(1);
    fake.setHidden(true);
    expect(hiddenCalls).toBe(1);
    expect(fake.pendingCount()).toBe(0);

    // 隐藏态 wake 不重新排帧
    coord.wake();
    expect(fake.pendingCount()).toBe(0);

    // 回到前景后自动恢复调度
    fake.setHidden(false);
    expect(fake.pendingCount()).toBe(1);
    fake.flushFrame(200);
    expect(ticks).toBe(1);
    coord.shutdown();
  });

  test("所有任务均返回 false 后自动停表，0 空转", () => {
    const fake = createFakeEnv();
    const coord = createStreamFrameCoordinator(fake.env);
    let active = true;

    coord.subscribe({
      simulate: () => active,
    });

    fake.flushFrame(16);
    expect(fake.pendingCount()).toBe(1);

    active = false;
    fake.flushFrame(32);
    expect(fake.pendingCount()).toBe(0);
    expect(coord.active).toBe(false);
    coord.shutdown();
  });

  test("FPS EMA 迟滞守护：持续低帧触发 isLowFps，持续高帧恢复", () => {
    const fake = createFakeEnv();
    const coord = createStreamFrameCoordinator(fake.env);
    coord.subscribe({ simulate: () => true });

    let now = 1000;
    fake.flushFrame(now); // 冷唤醒
    // 连续 45 帧 @ 20fps (50ms)
    for (let i = 0; i < 45; i += 1) {
      now += 50;
      fake.flushFrame(now);
    }
    expect(coord.isLowFps).toBe(true);

    // 连续 60 帧 @ 60fps (16ms)
    for (let i = 0; i < 60; i += 1) {
      now += 16;
      fake.flushFrame(now);
    }
    expect(coord.isLowFps).toBe(false);
    coord.shutdown();
  });

  test("按 order 升序执行同相任务：晚订阅的文本流（order=-10）仍先于早订阅的滚动跟随（order=0）步进", () => {
    const fake = createFakeEnv();
    const coord = createStreamFrameCoordinator(fake.env);
    const trace: string[] = [];

    coord.subscribe({
      order: 0,
      simulate: () => {
        trace.push("follower:simulate");
        return false;
      },
      write: () => trace.push("follower:write"),
    });
    coord.subscribe({
      order: -10,
      simulate: () => {
        trace.push("reveal:simulate");
        return false;
      },
      write: () => trace.push("reveal:write"),
    });

    fake.flushFrame(16);
    expect(trace).toEqual([
      "reveal:simulate",
      "follower:simulate",
      "reveal:write",
      "follower:write",
    ]);
    coord.shutdown();
  });
});
