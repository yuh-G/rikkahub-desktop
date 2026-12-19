/**
 * StreamFrameCoordinator — 每 Document 单一 rAF 三相调度时钟（Read → Simulate → Write）。
 *
 * 将流式字符缓释、CSS.highlights 墨水晕开、Virtuoso 阻尼追底收敛进同一个 requestAnimationFrame，
 * 避免多路 rAF 竞态与布局读写交叉引发的 Forced Reflow。
 */

export const REVEAL_MAX_GROWTH_MS = 32;
const MAX_FRAME_DELTA_MS = 100;
const NOMINAL_COLD_WAKE_DT_MS = 16;
const FPS_EMA_ALPHA = 0.08;
const FPS_LOW_THRESHOLD = 34;
const FPS_RECOVER_THRESHOLD = 48;
const FPS_HYSTERESIS_FRAMES = 12;

export interface FrameTask {
  /** 同相执行优先级（升序，默认 0）：文本流推进（<0）先于滚动跟随（0），确保同帧读取最新字符前馈。 */
  readonly order?: number;
  /** Phase 1: 仅当本帧有任务标记 layoutDirty 时执行，集中只读 DOM 几何。 */
  read?: (now: number) => void;
  /** Phase 2: 纯数值积分（字符步进、阻尼追底、高亮分桶）。返回 true 表示下一帧仍需继续调度。 */
  simulate?: (dtMs: number, growthDtMs: number, now: number) => boolean;
  /** Phase 3: 集中提交 DOM / React 写操作。 */
  write?: (now: number) => void;
  /** 标签页进入后台隐藏态时的回调（立即收尾对齐并释放帧循环，保证后台 0% CPU）。 */
  onVisibilityHidden?: () => void;
}

export interface StreamFrameCoordinator {
  /** 订阅一个帧任务并立刻唤醒时钟，返回退订函数。 */
  subscribe(task: FrameTask): () => void;
  /** 唤醒时钟；若 markDirty 为 true 则下帧顶部触发 Phase 1 read。 */
  wake(markDirty?: boolean): void;
  /** 声明已有影响布局的写操作，下帧顶部须重新读取几何。 */
  markLayoutDirty(): void;
  readonly isLowFps: boolean;
  readonly fpsEma: number;
  readonly active: boolean;
  readonly taskCount: number;
  /** 仅用于测试隔离或文档销毁时彻底停表。 */
  shutdown(): void;
}

export interface FrameCoordinatorEnv {
  requestAnimationFrame: (cb: (now: number) => void) => number;
  cancelAnimationFrame: (id: number) => void;
  isHidden?: () => boolean;
  onVisibilityChange?: (listener: () => void) => () => void;
}

class DocumentFrameCoordinator implements StreamFrameCoordinator {
  private readonly tasks = new Set<FrameTask>();
  private sortedTasksCache: FrameTask[] | null = null;
  private readonly env: FrameCoordinatorEnv;
  private rafId: number | null = null;
  private lastFrameTime: number | null = null;
  private layoutDirty = false;
  private _fpsEma = 60;
  private _isLowFps = false;
  private lowFpsStreak = 0;
  private highFpsStreak = 0;
  private detachVisibility: (() => void) | null = null;

  constructor(env: FrameCoordinatorEnv) {
    this.env = env;
    if (env.onVisibilityChange) {
      this.detachVisibility = env.onVisibilityChange(() => {
        if (this.env.isHidden?.()) {
          this.handleHidden();
        } else if (this.tasks.size > 0) {
          this.lastFrameTime = null;
          this.ensureLoop();
        }
      });
    }
  }

  get isLowFps(): boolean {
    return this._isLowFps;
  }

  get fpsEma(): number {
    return this._fpsEma;
  }

  get active(): boolean {
    return this.rafId !== null && (this.tasks.size > 0 || this.layoutDirty);
  }

  get taskCount(): number {
    return this.tasks.size;
  }

  subscribe(task: FrameTask): () => void {
    this.tasks.add(task);
    this.sortedTasksCache = null;
    this.ensureLoop();
    return () => {
      if (this.tasks.delete(task)) {
        this.sortedTasksCache = null;
      }
      if (this.tasks.size === 0 && !this.layoutDirty) {
        this.stopLoop();
      }
    };
  }

  markLayoutDirty(): void {
    this.layoutDirty = true;
    this.ensureLoop();
  }

  wake(markDirty = false): void {
    if (markDirty) this.layoutDirty = true;
    if (this.tasks.size > 0 || this.layoutDirty) {
      this.ensureLoop();
    }
  }

  shutdown(): void {
    this.tasks.clear();
    this.sortedTasksCache = null;
    this.layoutDirty = false;
    this.stopLoop();
    this.detachVisibility?.();
    this.detachVisibility = null;
  }

  private getOrderedTasks(): FrameTask[] {
    if (!this.sortedTasksCache) {
      this.sortedTasksCache = [...this.tasks].sort(
        (a, b) => (a.order ?? 0) - (b.order ?? 0),
      );
    }
    return this.sortedTasksCache;
  }

  private handleHidden(): void {
    this.stopLoop();
    for (const task of this.getOrderedTasks()) {
      if (this.tasks.has(task)) task.onVisibilityHidden?.();
    }
  }

  private ensureLoop(): void {
    if (this.rafId !== null) return;
    if (this.env.isHidden?.()) return;
    this.rafId = this.env.requestAnimationFrame(this.tick);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      this.env.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.lastFrameTime = null;
  }

  private updateFpsGuard(rawDt: number): void {
    if (rawDt <= 0 || rawDt >= 120) return;
    const instantFps = Math.min(240, 1000 / rawDt);
    this._fpsEma = this._fpsEma * (1 - FPS_EMA_ALPHA) + instantFps * FPS_EMA_ALPHA;
    if (!this._isLowFps) {
      if (this._fpsEma < FPS_LOW_THRESHOLD) {
        this.lowFpsStreak += 1;
        if (this.lowFpsStreak >= FPS_HYSTERESIS_FRAMES) {
          this._isLowFps = true;
          this.lowFpsStreak = 0;
        }
      } else {
        this.lowFpsStreak = 0;
      }
    } else if (this._fpsEma > FPS_RECOVER_THRESHOLD) {
      this.highFpsStreak += 1;
      if (this.highFpsStreak >= FPS_HYSTERESIS_FRAMES) {
        this._isLowFps = false;
        this.highFpsStreak = 0;
      }
    } else {
      this.highFpsStreak = 0;
    }
  }

  private readonly tick = (now: number): void => {
    this.rafId = null;
    if (this.env.isHidden?.()) {
      this.lastFrameTime = null;
      return;
    }

    // 冷唤醒首帧以标准 16ms 作为步长，避免把空闲休眠整段时间计入 dt 导致首帧瞬移。
    const isColdWake = this.lastFrameTime === null;
    const rawDt = isColdWake ? NOMINAL_COLD_WAKE_DT_MS : Math.max(0, now - this.lastFrameTime!);
    const dtMs = Math.max(1, Math.min(rawDt, MAX_FRAME_DELTA_MS));
    const growthDtMs = Math.min(dtMs, REVEAL_MAX_GROWTH_MS);
    this.lastFrameTime = now;

    if (!isColdWake) {
      this.updateFpsGuard(rawDt);
    }

    const snapshot = this.getOrderedTasks();

    // Phase 1: Read (按需执行)
    if (this.layoutDirty) {
      this.layoutDirty = false;
      for (const task of snapshot) {
        if (this.tasks.has(task)) task.read?.(now);
      }
    }

    // Phase 2: Simulate
    let anyActive = false;
    for (const task of snapshot) {
      if (this.tasks.has(task) && task.simulate?.(dtMs, growthDtMs, now) === true) {
        anyActive = true;
      }
    }

    // Phase 3: Write
    for (const task of snapshot) {
      if (this.tasks.has(task)) task.write?.(now);
    }

    if (((this.tasks.size > 0 && anyActive) || this.layoutDirty) && this.rafId === null && !this.env.isHidden?.()) {
      this.ensureLoop();
    } else if (this.tasks.size === 0 || (!anyActive && !this.layoutDirty)) {
      this.lastFrameTime = null;
    }
  };
}

const documentCoordinators = new WeakMap<Document, StreamFrameCoordinator>();
let fallbackCoordinator: StreamFrameCoordinator | null = null;

/** 允许测试注入假 rAF 与隐藏态控制器构造独立调度器实例。 */
export function createStreamFrameCoordinator(env: FrameCoordinatorEnv): StreamFrameCoordinator {
  return new DocumentFrameCoordinator(env);
}

/** 获取指定 Document 唯一的全局流式帧调度器（SSR 环境下返回静默空实现）。 */
export function getStreamFrameCoordinator(doc?: Document | null): StreamFrameCoordinator {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (!targetDoc) {
    if (!fallbackCoordinator) {
      fallbackCoordinator = createStreamFrameCoordinator({
        requestAnimationFrame: () => 0,
        cancelAnimationFrame: () => {},
        isHidden: () => true,
      });
    }
    return fallbackCoordinator;
  }

  let coordinator = documentCoordinators.get(targetDoc);
  if (!coordinator) {
    const win = targetDoc.defaultView ?? (typeof window !== "undefined" ? window : null);
    coordinator = createStreamFrameCoordinator({
      requestAnimationFrame: (cb) => (win ? win.requestAnimationFrame(cb) : 0),
      cancelAnimationFrame: (id) => {
        win?.cancelAnimationFrame(id);
      },
      isHidden: () => targetDoc.visibilityState === "hidden",
      onVisibilityChange: (listener) => {
        targetDoc.addEventListener("visibilitychange", listener);
        return () => targetDoc.removeEventListener("visibilitychange", listener);
      },
    });
    documentCoordinators.set(targetDoc, coordinator);
  }
  return coordinator;
}
