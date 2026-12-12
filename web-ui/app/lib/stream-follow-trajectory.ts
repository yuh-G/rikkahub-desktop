/**
 * Stream Follow Trajectory — 滚动域提词器恒速跟随控制器。
 *
 * 核心算法 ported from dsh-smooth-stream teleprompterGlide.ts：
 * 1. FollowRevealPhaseTracker：字符域相位前馈，自学习每行字数与行高，将阶梯式 DOM 折行转为连续斜坡目标；
 * 2. computeFollowTrajectoryStep：加速度受限的恒速巡航轨迹积分器，在安全滞后带 [minLag, maxLag] 内平滑推进；
 * 3. computeFollowStep：4 子步过阻尼二阶弹簧（k=130, c=24, m=1），承接大块突发插入与流结束自然落底；
 * 4. computeFollowRevealScale：滞后带闭环背压（0.55x ~ 1.0x），防止高速文本撑爆可视跑道；
 * 5. FollowTrajectoryController：无 DOM 依赖的纯状态机，所有滚动几何读写留在 Hook 层。
 */

export const FOLLOW_RUNWAY_PX = 72;
export const FOLLOW_RUNWAY_GUARD_PX = 12;
export const FOLLOW_MAX_LAG_PX = FOLLOW_RUNWAY_PX - FOLLOW_RUNWAY_GUARD_PX;
export const FOLLOW_MIN_LAG_FLOOR_PX = 20;
export const FOLLOW_MAX_FRAME_MS = 32;
export const FOLLOW_TRAJECTORY_ACCELERATION = 0.00022;
export const FOLLOW_TRAJECTORY_CENTERING_MS = 120;
export const FOLLOW_GROWTH_BLEND_MS = 240;
export const FOLLOW_SPRING_STIFFNESS = 130;
export const FOLLOW_SPRING_DAMPING = 24;
export const FOLLOW_SPRING_MASS = 1;
export const FOLLOW_SPRING_SUBSTEPS = 4;
export const FOLLOW_SPRING_HANDOFF_LAG_PX = FOLLOW_MAX_LAG_PX + 24;
export const FOLLOW_BACKPRESSURE_MIN_SCALE = 0.55;
export const FOLLOW_BACKPRESSURE_START_RATIO = 0.1;
export const FOLLOW_BACKPRESSURE_FULL_RATIO = 0.75;
export const FOLLOW_BACKPRESSURE_RELEASE_MS = 240;
export const FOLLOW_SETTLE_EPSILON_PX = 0.25;

export interface FollowRevealPhaseOptions {
  readonly seedCharsPerLine?: number;
  readonly seedLineHeightPx?: number;
}

export interface FollowRevealPhase {
  readonly targetPx: number;
  readonly phase: number;
  readonly charsPerLine: number;
  readonly lineHeightPx: number;
}

/**
 * 字符域相位前馈追踪器（ported from dsh-smooth-stream teleprompterGlide.ts）。
 * 根据已提交字符数与真实 floor 变化自学习列宽字数与行高，在折行发生前提前给出连续目标位置。
 */
export class FollowRevealPhaseTracker {
  private charsPerLine: number;
  private lineHeightPx: number;
  private floorPx: number | null = null;
  private wrapRevealCount = 0;
  private lastRevealCount = 0;

  constructor({
    seedCharsPerLine = 50,
    seedLineHeightPx = 26,
  }: FollowRevealPhaseOptions = {}) {
    this.charsPerLine = Math.max(1, seedCharsPerLine);
    this.lineHeightPx = Math.max(1, seedLineHeightPx);
  }

  get currentLineHeightPx(): number {
    return this.lineHeightPx;
  }

  advance(floorPx: number, revealedUnits: number): FollowRevealPhase {
    const nextFloor = Math.max(0, floorPx);
    const nextRevealCount = Math.max(0, revealedUnits);
    if (this.floorPx === null || nextRevealCount < this.lastRevealCount) {
      this.floorPx = nextFloor;
      this.wrapRevealCount = nextRevealCount;
      this.lastRevealCount = nextRevealCount;
      return this.snapshot(nextFloor, 0);
    }

    const floorDelta = nextFloor - this.floorPx;
    const lineStepThreshold = Math.max(4, this.lineHeightPx * 0.5);
    if (floorDelta >= lineStepThreshold) {
      const wrappedLines = Math.max(1, Math.round(floorDelta / this.lineHeightPx));
      const sampledLineHeight = floorDelta / wrappedLines;
      const revealedSinceWrap = nextRevealCount - this.wrapRevealCount;
      if (revealedSinceWrap >= this.charsPerLine * 0.5) {
        const sampledCharsPerLine = revealedSinceWrap / wrappedLines;
        const alpha = 0.25;
        this.charsPerLine += (sampledCharsPerLine - this.charsPerLine) * alpha;
        this.lineHeightPx += (sampledLineHeight - this.lineHeightPx) * alpha;
        this.wrapRevealCount = nextRevealCount;
      } else {
        this.wrapRevealCount = nextRevealCount;
      }
    } else if (floorDelta <= -lineStepThreshold) {
      this.wrapRevealCount = nextRevealCount;
    }

    this.floorPx = nextFloor;
    this.lastRevealCount = nextRevealCount;
    const phase = Math.min(
      1,
      Math.max(0, (nextRevealCount - this.wrapRevealCount) / this.charsPerLine),
    );
    return this.snapshot(nextFloor, phase);
  }

  private snapshot(floorPx: number, phase: number): FollowRevealPhase {
    return {
      targetPx: floorPx + this.lineHeightPx * phase,
      phase,
      charsPerLine: this.charsPerLine,
      lineHeightPx: this.lineHeightPx,
    };
  }
}

export interface FollowTrajectoryInput {
  readonly positionPx: number;
  readonly velocityPxPerMs: number;
  readonly targetPx: number;
  readonly targetVelocityPxPerMs: number;
  readonly minLagPx: number;
  readonly maxLagPx: number;
  readonly paintFloorPx?: number;
}

export interface FollowTrajectoryStep {
  readonly positionPx: number;
  readonly shiftPx: number;
  readonly velocityPxPerMs: number;
}

/**
 * 加速度受限的连续恒速轨迹推进器（ported from dsh-smooth-stream teleprompterGlide.ts）。
 */
export function computeFollowTrajectoryStep(
  dtMs: number,
  input: FollowTrajectoryInput,
): FollowTrajectoryStep {
  if (dtMs <= 0) {
    return {
      positionPx: input.positionPx,
      shiftPx: Math.max(0, (input.paintFloorPx ?? input.targetPx) - input.positionPx),
      velocityPxPerMs: input.velocityPxPerMs,
    };
  }
  const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs);
  const currentLagPx = input.targetPx - input.positionPx;
  const maxLagPx = Math.max(0, input.maxLagPx);
  const minLagPx = Math.min(Math.max(0, input.minLagPx), maxLagPx);
  const centerLagPx = (minLagPx + maxLagPx) / 2;
  const desiredVelocity = Math.max(
    0,
    input.targetVelocityPxPerMs + (currentLagPx - centerLagPx) / FOLLOW_TRAJECTORY_CENTERING_MS,
  );
  const maxVelocityChange = FOLLOW_TRAJECTORY_ACCELERATION * elapsedMs;
  const velocityPxPerMs =
    desiredVelocity >= input.velocityPxPerMs
      ? Math.min(desiredVelocity, input.velocityPxPerMs + maxVelocityChange)
      : Math.max(desiredVelocity, input.velocityPxPerMs - maxVelocityChange);
  const minPosition = input.targetPx - maxLagPx;
  const maxPosition = input.targetPx - minLagPx;
  const frameAdvancePx = velocityPxPerMs * elapsedMs;
  const boundedPositionPx = Math.min(
    maxPosition,
    Math.max(minPosition, input.positionPx + frameAdvancePx),
  );
  const positionPx = Math.max(input.positionPx, boundedPositionPx);
  return {
    positionPx,
    shiftPx: Math.max(0, (input.paintFloorPx ?? input.targetPx) - positionPx),
    velocityPxPerMs,
  };
}

export interface FollowSpringInput {
  readonly lagPx: number;
  readonly velocityPxPerSec?: number;
}

export interface FollowSpringStep {
  readonly advancePx: number;
  readonly velocityPxPerSec: number;
}

/**
 * 4 子步半隐式过阻尼二阶弹簧（ported from dsh-smooth-stream teleprompterGlide.ts）。
 * 参数 k=130, c=24, m=1（ζ ≈ 1.052 > 1），零过冲、单步时间钳位 ≤ 32ms。
 */
export function computeFollowStep(
  dtMs: number,
  input: FollowSpringInput,
): FollowSpringStep {
  if (input.lagPx <= 0.1 || dtMs <= 0) {
    return { advancePx: 0, velocityPxPerSec: 0 };
  }
  let lag = input.lagPx;
  let velocity = Math.max(0, input.velocityPxPerSec ?? 0);
  const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs);
  const subDt = elapsedMs / 1000 / FOLLOW_SPRING_SUBSTEPS;
  for (let substep = 0; substep < FOLLOW_SPRING_SUBSTEPS; substep += 1) {
    const acceleration =
      (FOLLOW_SPRING_STIFFNESS * lag - FOLLOW_SPRING_DAMPING * velocity) / FOLLOW_SPRING_MASS;
    velocity = Math.max(0, velocity + acceleration * subDt);
    const advance = velocity * subDt;
    if (advance >= lag) {
      return { advancePx: input.lagPx, velocityPxPerSec: 0 };
    }
    lag -= advance;
  }
  return { advancePx: input.lagPx - lag, velocityPxPerSec: velocity };
}

/**
 * 闭环背压缩放系数（ported from dsh-smooth-stream teleprompterGlide.ts）。
 * 当滞后接近安全上限时平滑下调吐字倍率（1.0 → 0.55），防止文本增速跑赢视口轨迹。
 */
export function computeFollowRevealScale(pressureLagPx: number, capacityPx: number): number {
  if (!Number.isFinite(capacityPx)) return 1;
  if (capacityPx <= 0) return pressureLagPx > 0 ? FOLLOW_BACKPRESSURE_MIN_SCALE : 1;
  const ratio = Math.min(1, Math.max(0, pressureLagPx / capacityPx));
  if (ratio >= FOLLOW_BACKPRESSURE_FULL_RATIO) return FOLLOW_BACKPRESSURE_MIN_SCALE;
  const progress = Math.min(
    1,
    Math.max(
      0,
      (ratio - FOLLOW_BACKPRESSURE_START_RATIO) /
        (FOLLOW_BACKPRESSURE_FULL_RATIO - FOLLOW_BACKPRESSURE_START_RATIO),
    ),
  );
  const eased = progress * progress * (3 - 2 * progress);
  return 1 - (1 - FOLLOW_BACKPRESSURE_MIN_SCALE) * eased;
}

/**
 * 计算轨迹模式最小滞后下界：保证 targetPx - minLag <= floorPx，避免被浏览器原生 scrollTop 夹紧。
 */
export function computeFollowMinLag(lineHeightPx: number): number {
  return Math.max(FOLLOW_MIN_LAG_FLOOR_PX, lineHeightPx + 4);
}

export type FollowTrajectoryMode = "trajectory" | "spring" | "settled";

export interface FollowFrameInput {
  readonly dtMs: number;
  readonly floorPx: number;
  readonly scrollTopPx: number;
  readonly revealedUnits: number | null;
  readonly speedCps: number;
  readonly terminal: boolean;
  readonly reducedMotion: boolean;
}

export interface FollowFrameOutput {
  readonly scrollTopPx: number;
  readonly revealScale: number;
  readonly mode: FollowTrajectoryMode;
  readonly lagPx: number;
}

/**
 * 纯逻辑滚动域提词器控制器（零 DOM 依赖）。
 */
export class FollowTrajectoryController {
  private initialized = false;
  private positionPx = 0;
  private velocityPxPerMs = 0;
  private targetVelocityPxPerMs = 0;
  private lastFloorPx = 0;
  private lastWrittenPx = 0;
  private msSinceLastGrowth = 0;
  private accumulatedGrowthPx = 0;
  private accumulatedGrowthMs = 0;
  private growthSamples = 0;
  private mode: FollowTrajectoryMode = "trajectory";
  private revealScale = 1;
  private tracker = new FollowRevealPhaseTracker();

  reset(scrollTopPx: number, floorPx: number): void {
    const safeFloor = Math.max(0, floorPx);
    const safeTop = Math.min(safeFloor, Math.max(0, scrollTopPx));
    this.initialized = true;
    this.positionPx = safeTop;
    this.velocityPxPerMs = 0;
    this.targetVelocityPxPerMs = 0;
    this.lastFloorPx = safeFloor;
    this.lastWrittenPx = safeTop;
    this.msSinceLastGrowth = 0;
    this.accumulatedGrowthPx = 0;
    this.accumulatedGrowthMs = 0;
    this.growthSamples = 0;
    this.mode = "trajectory";
    this.revealScale = 1;
    this.tracker = new FollowRevealPhaseTracker();
  }

  private resetGrowthState(seedSpeedCps: number): void {
    this.targetVelocityPxPerMs = (Math.max(0, seedSpeedCps) * 0.4) / 1000;
    this.msSinceLastGrowth = 0;
    this.accumulatedGrowthPx = 0;
    this.accumulatedGrowthMs = 0;
    this.growthSamples = 0;
  }

  private updateRevealScale(targetScale: number, dtMs: number): void {
    const clampedTarget = Math.min(1, Math.max(FOLLOW_BACKPRESSURE_MIN_SCALE, targetScale));
    if (clampedTarget < this.revealScale) {
      this.revealScale = clampedTarget;
      return;
    }
    const elapsedMs = Math.max(0, dtMs);
    const releaseStep = 1 - Math.exp(-elapsedMs / FOLLOW_BACKPRESSURE_RELEASE_MS);
    this.revealScale = this.revealScale + (clampedTarget - this.revealScale) * releaseStep;
  }

  step(input: FollowFrameInput): FollowFrameOutput {
    const dtMs = Math.max(0, input.dtMs);
    const floorPx = Math.max(0, input.floorPx);
    const scrollTopPx = Math.max(0, input.scrollTopPx);

    const externalWrite =
      this.initialized &&
      Math.abs(scrollTopPx - this.lastWrittenPx) > 2 &&
      !(floorPx < this.lastWrittenPx && Math.abs(scrollTopPx - floorPx) <= 2);

    if (!this.initialized || externalWrite) {
      this.reset(scrollTopPx, floorPx);
      this.resetGrowthState(input.speedCps);
    }

    if (input.reducedMotion) {
      this.positionPx = floorPx;
      this.velocityPxPerMs = 0;
      this.lastFloorPx = floorPx;
      this.lastWrittenPx = floorPx;
      this.revealScale = 1;
      this.mode = "settled";
      return {
        scrollTopPx: floorPx,
        revealScale: 1,
        mode: "settled",
        lagPx: 0,
      };
    }

    // 高度收缩时钳位 position 并重置生长采样，防止历史速率污染后续轨迹
    if (floorPx < this.positionPx) {
      this.positionPx = floorPx;
    }
    if (floorPx < this.lastFloorPx - 0.5) {
      this.resetGrowthState(input.speedCps);
      this.velocityPxPerMs = 0;
    } else {
      this.msSinceLastGrowth += dtMs;
      if (floorPx > this.lastFloorPx + 0.5) {
        const intervalMs = Math.max(1, this.msSinceLastGrowth);
        if (this.growthSamples > 0) {
          this.accumulatedGrowthPx += floorPx - this.lastFloorPx;
          this.accumulatedGrowthMs += intervalMs;
          const measuredVelocity = this.accumulatedGrowthPx / this.accumulatedGrowthMs;
          const targetBlend = 1 - Math.exp(-intervalMs / FOLLOW_GROWTH_BLEND_MS);
          this.targetVelocityPxPerMs +=
            (measuredVelocity - this.targetVelocityPxPerMs) * targetBlend;
        } else if (this.targetVelocityPxPerMs <= 0) {
          this.targetVelocityPxPerMs = (Math.max(0, input.speedCps) * 0.4) / 1000;
        }
        this.growthSamples += 1;
        this.msSinceLastGrowth = 0;
      } else if (this.growthSamples === 0 && this.targetVelocityPxPerMs <= 0 && input.speedCps > 0) {
        this.targetVelocityPxPerMs = (input.speedCps * 0.4) / 1000;
      }
    }
    this.lastFloorPx = floorPx;

    const lagBefore = Math.max(0, floorPx - this.positionPx);
    const minLagPx = Math.min(
      FOLLOW_MAX_LAG_PX,
      computeFollowMinLag(this.tracker.currentLineHeightPx),
    );
    const maxLagPx = FOLLOW_MAX_LAG_PX;
    const centerLagPx = (minLagPx + maxLagPx) / 2;

    if (input.terminal) {
      if (lagBefore <= FOLLOW_SETTLE_EPSILON_PX) {
        this.positionPx = floorPx;
        this.velocityPxPerMs = 0;
        this.mode = "settled";
      } else {
        const springStep = computeFollowStep(dtMs, {
          lagPx: lagBefore,
          velocityPxPerSec: this.velocityPxPerMs * 1000,
        });
        this.positionPx = Math.min(floorPx, this.positionPx + springStep.advancePx);
        this.velocityPxPerMs = springStep.velocityPxPerSec / 1000;
        const remainingAfter = Math.max(0, floorPx - this.positionPx);
        if (remainingAfter <= FOLLOW_SETTLE_EPSILON_PX) {
          this.positionPx = floorPx;
          this.velocityPxPerMs = 0;
          this.mode = "settled";
        } else {
          this.mode = "spring";
        }
      }
      this.updateRevealScale(1, dtMs);
    } else if (
      lagBefore > FOLLOW_SPRING_HANDOFF_LAG_PX ||
      (this.mode === "spring" && lagBefore > FOLLOW_MAX_LAG_PX)
    ) {
      // 突发大块插入（代码块/表格/工具卡）：由过阻尼二阶弹簧平滑追回滞后带中线，交接时保留速度连续性
      const springLag = Math.max(0, lagBefore - centerLagPx);
      const springStep = computeFollowStep(dtMs, {
        lagPx: springLag,
        velocityPxPerSec: this.velocityPxPerMs * 1000,
      });
      this.positionPx = Math.min(floorPx, this.positionPx + springStep.advancePx);
      this.velocityPxPerMs = springStep.velocityPxPerSec / 1000;
      const lagAfter = Math.max(0, floorPx - this.positionPx);
      this.mode = lagAfter <= FOLLOW_MAX_LAG_PX ? "trajectory" : "spring";
      this.updateRevealScale(1, dtMs);
    } else {
      const phaseInfo =
        input.revealedUnits === null
          ? null
          : this.tracker.advance(floorPx, input.revealedUnits);
      const phaseTarget = phaseInfo ? phaseInfo.targetPx : floorPx;
      const trajMinLag = Math.min(
        maxLagPx,
        computeFollowMinLag(phaseInfo ? phaseInfo.lineHeightPx : this.tracker.currentLineHeightPx),
      );
      const trajCenter = (trajMinLag + maxLagPx) / 2;

      const step = computeFollowTrajectoryStep(dtMs, {
        positionPx: this.positionPx,
        velocityPxPerMs: this.velocityPxPerMs,
        targetPx: phaseTarget,
        targetVelocityPxPerMs: this.targetVelocityPxPerMs,
        minLagPx: trajMinLag,
        maxLagPx,
        paintFloorPx: floorPx,
      });
      this.positionPx = Math.min(floorPx, step.positionPx);
      this.velocityPxPerMs = step.velocityPxPerMs;
      this.mode = "trajectory";

      const pressureLag = Math.max(0, phaseTarget - this.positionPx - trajCenter);
      const capacity = Math.max(1, maxLagPx - trajCenter);
      const targetScale = computeFollowRevealScale(pressureLag, capacity);
      this.updateRevealScale(targetScale, dtMs);
    }

    const outScrollTop = Math.min(floorPx, Math.max(0, this.positionPx));
    this.lastWrittenPx = outScrollTop;
    const outLag = Math.max(0, floorPx - outScrollTop);

    return {
      scrollTopPx: outScrollTop,
      revealScale: this.revealScale,
      mode: this.mode,
      lagPx: outLag,
    };
  }
}
