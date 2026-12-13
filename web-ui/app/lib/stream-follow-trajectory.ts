/**
 * Stream Follow Trajectory — 滚动域提词器恒速跟随控制器。
 *
 * 核心算法（滚动域提词器轨迹与零冷启动字符前馈）：
 * 1. FollowRevealPhaseTracker：字符域相位前馈，带首屏未溢出守卫与块级突增隔离，
 *    自学习列宽字数（钳位 [10, 140]）与行高（钳位 [12, 56]），将阶梯式折行转为连续斜坡目标；
 * 2. computeFollowTrajectoryStep：加速度受限的恒速巡航轨迹积分器，采用非对称居中调节
 *    （落后 120ms 积极追赶、领先 320ms 柔和放松 + 0.65x 巡航保底），消除冷启动两行僵死；
 * 3. computeFollowStep：4 子步过阻尼二阶弹簧（k=130, c=24, m=1），承接大块突发插入与流结束自然落底；
 * 4. computeFollowRevealScale：滞后带闭环背压（0.55x ~ 1.0x），防止高速文本撑爆可视跑道；
 * 5. FollowTrajectoryController：可配置容器规格的纯状态机（复用至主时间线、思维链预览窗、终端输出窗）。
 */

export const FOLLOW_RUNWAY_PX = 56;
export const FOLLOW_MAX_ADAPTIVE_RUNWAY_PX = 96;
const FOLLOW_ADAPTIVE_RUNWAY_START_CPS = 180;
const FOLLOW_ADAPTIVE_RUNWAY_FULL_CPS = 1200;
const FOLLOW_RUNWAY_GUARD_PX = 4;
export const FOLLOW_MAX_LAG_PX = FOLLOW_RUNWAY_PX - FOLLOW_RUNWAY_GUARD_PX;
const FOLLOW_MIN_LAG_FLOOR_PX = 18;
const FOLLOW_MAX_FRAME_MS = 32;
export const FOLLOW_TRAJECTORY_ACCELERATION = 0.00022;
const FOLLOW_HIGH_SPEED_SPINUP_MS = 180;
const FOLLOW_HIGH_SPEED_VEL_THRESHOLD_PX_PER_MS = 0.09;
const FOLLOW_TRAJECTORY_CENTERING_MS = 120;
const FOLLOW_TRAJECTORY_RELAX_MS = 320;
const FOLLOW_GROWTH_BLEND_MS = 240;
const FOLLOW_SPRING_STIFFNESS = 130;
const FOLLOW_SPRING_DAMPING = 24;
const FOLLOW_SPRING_MASS = 1;
const FOLLOW_SPRING_SUBSTEPS = 4;
export const FOLLOW_BACKPRESSURE_MIN_SCALE = 0.55;
const FOLLOW_BACKPRESSURE_START_RATIO = 0.1;
export const FOLLOW_BACKPRESSURE_FULL_RATIO = 0.75;
const FOLLOW_BACKPRESSURE_RELEASE_MS = 240;
export const FOLLOW_SETTLE_EPSILON_PX = 0.25;

const MIN_SAMPLED_CHARS_PER_LINE = 10;
const MAX_SAMPLED_CHARS_PER_LINE = 140;
const MIN_SAMPLED_LINE_HEIGHT_PX = 12;
const MAX_SAMPLED_LINE_HEIGHT_PX = 56;
const MAX_WRAP_LINES_FOR_SAMPLE = 3.5;
const MAX_WRAP_INTERVAL_MS = 2000;
const WRAP_EMA_FRESH_MS = 1500;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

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
 * 字符域相位前馈追踪器。
 * 根据已提交字符数与真实 floor 变化自学习列宽字数与行高，在折行发生前提前给出连续目标位置；
 * 在首屏未溢出（floorPx <= 0）及跨块突增（>3.5 行）期间严禁采样，防止列宽模型被污染。
 */
export class FollowRevealPhaseTracker {
  private charsPerLine: number;
  private lineHeightPx: number;
  private floorPx: number | null = null;
  private wrapRevealCount = 0;
  private lastRevealCount = 0;

  constructor({
    seedCharsPerLine = 48,
    seedLineHeightPx = 24,
  }: FollowRevealPhaseOptions = {}) {
    this.charsPerLine = clamp(seedCharsPerLine, MIN_SAMPLED_CHARS_PER_LINE, MAX_SAMPLED_CHARS_PER_LINE);
    this.lineHeightPx = clamp(seedLineHeightPx, MIN_SAMPLED_LINE_HEIGHT_PX, MAX_SAMPLED_LINE_HEIGHT_PX);
  }

  get currentLineHeightPx(): number {
    return this.lineHeightPx;
  }

  get currentCharsPerLine(): number {
    return this.charsPerLine;
  }

  /** 底线平移（如跑道开合）不是折行：仅在已进入溢出态时同步平移参考底线，不污染列宽/行高样本。 */
  rebase(deltaPx: number): void {
    if (this.floorPx !== null && this.floorPx > 0) {
      this.floorPx = Math.max(0, this.floorPx + deltaPx);
    }
  }

  /** 横向分栏/工作台开合引发列宽跳变时，按新旧列宽比即时缩放列宽字数模型并重锚折行基点，免去多行滞后收敛。 */
  scaleColumnWidth(widthRatio: number, nextFloorPx?: number): void {
    if (!Number.isFinite(widthRatio) || widthRatio <= 0) return;
    this.charsPerLine = clamp(
      this.charsPerLine * widthRatio,
      MIN_SAMPLED_CHARS_PER_LINE,
      MAX_SAMPLED_CHARS_PER_LINE,
    );
    if (nextFloorPx !== undefined && this.floorPx !== null) {
      this.floorPx = Math.max(0, nextFloorPx);
      this.wrapRevealCount = this.lastRevealCount;
    }
  }

  /**
   * 非散文块（围栏代码/表格）生长期间同步重锚底线与字符游标：
   * 代码硬换行（短行 `}` / 空行）与 420px 内滚封顶期绝不写入散文列宽字数或行高模型，
   * 保证块结束后散文首行立刻沿用块前的精准列宽模型丝滑巡航。
   */
  anchorNonProse(floorPx: number, revealedUnits: number): void {
    this.floorPx = Math.max(0, floorPx);
    const safeUnits = Math.max(0, revealedUnits);
    this.wrapRevealCount = safeUnits;
    this.lastRevealCount = safeUnits;
  }

  advance(floorPx: number, revealedUnits: number): FollowRevealPhase {
    const nextFloor = Math.max(0, floorPx);
    const nextRevealCount = Math.max(0, revealedUnits);

    // 首屏未溢出（floor <= 0）或首次溢出过渡帧（0 → >0）绝不累积跨屏字数进列宽模型
    if (
      this.floorPx === null ||
      this.floorPx <= 0 ||
      nextFloor <= 0 ||
      nextRevealCount < this.lastRevealCount
    ) {
      this.floorPx = nextFloor;
      this.wrapRevealCount = nextRevealCount;
      this.lastRevealCount = nextRevealCount;
      return this.snapshot(nextFloor, 0);
    }

    const floorDelta = nextFloor - this.floorPx;
    const lineStepThreshold = Math.max(4, this.lineHeightPx * 0.5);
    if (floorDelta >= lineStepThreshold) {
      const rawLines = floorDelta / this.lineHeightPx;
      const revealedSinceWrap = nextRevealCount - this.wrapRevealCount;
      const wrappedLines = Math.max(1, Math.round(rawLines));
      // 多倍行高突增（如代码块后紧跟 h2 标题上下边距 +64px，仅约 10 字）必须满足对应行数的字数下限，
      // 防止将标题/块外边距误采样为“10 字/行”把散文列宽模型拖垮。
      const minCharsForSample =
        wrappedLines === 1
          ? Math.min(8, this.charsPerLine * 0.35)
          : wrappedLines * Math.max(10, Math.min(20, this.charsPerLine * 0.45));
      if (
        rawLines <= MAX_WRAP_LINES_FOR_SAMPLE &&
        revealedSinceWrap >= minCharsForSample
      ) {
        const sampledLineHeight = clamp(
          floorDelta / wrappedLines,
          MIN_SAMPLED_LINE_HEIGHT_PX,
          MAX_SAMPLED_LINE_HEIGHT_PX,
        );
        const sampledCharsPerLine = clamp(
          revealedSinceWrap / wrappedLines,
          MIN_SAMPLED_CHARS_PER_LINE,
          MAX_SAMPLED_CHARS_PER_LINE,
        );
        const alpha = 0.25;
        this.charsPerLine += (sampledCharsPerLine - this.charsPerLine) * alpha;
        this.lineHeightPx += (sampledLineHeight - this.lineHeightPx) * alpha;
      }
      this.wrapRevealCount = nextRevealCount;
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
  /** 真实内容滚动底线（px）：用于约束下界钳位，避免超前相位 targetPx 造成单帧硬拉。 */
  readonly floorPx?: number;
}

export interface FollowTrajectoryStep {
  readonly positionPx: number;
  readonly velocityPxPerMs: number;
}

/**
 * 速度自适应轨迹加速度预算：
 * - 常规流（<= ~90 px/s，约 <=160 chars/s）严格保持基准 0.00022 px/ms² 轻柔起步；
 * - 超高速流（>200~600+ tokens/s）按目标巡航速度线性放大加速度，确保 ~180ms 内跟上高速折行而不撑爆滞后走廊。
 */
export function computeFollowTrajectoryAcceleration(targetVelocityPxPerMs: number): number {
  const safeTarget = Number.isFinite(targetVelocityPxPerMs)
    ? Math.max(0, targetVelocityPxPerMs)
    : 0;
  const excessVel = Math.max(0, safeTarget - FOLLOW_HIGH_SPEED_VEL_THRESHOLD_PX_PER_MS);
  return Math.max(
    FOLLOW_TRAJECTORY_ACCELERATION,
    excessVel / FOLLOW_HIGH_SPEED_SPINUP_MS,
  );
}

/**
 * 速度与视口双重自适应临时跑道高度：
 * - <=180 chars/s 维持基准 baseRunwayPx；
 * - >180..1200 chars/s 按 baseRunwayPx 等比例平滑扩容（主时间线 56→96px，思维链紧凑小窗按比例并受 35% 视口高度封顶），
 *   既容纳高速折行余量，又绝不在 96px 紧凑预览窗中撑出大块留白或超出短静默窗收尾预算。
 */
export function computeAdaptiveFollowRunwayPx(
  speedCps: number,
  baseRunwayPx = FOLLOW_RUNWAY_PX,
  viewportHeightPx?: number,
): number {
  const safeBase = Math.max(12, baseRunwayPx);
  if (!Number.isFinite(speedCps) || speedCps <= FOLLOW_ADAPTIVE_RUNWAY_START_CPS) {
    return safeBase;
  }
  const scaledCap = Math.round(
    safeBase * (FOLLOW_MAX_ADAPTIVE_RUNWAY_PX / FOLLOW_RUNWAY_PX),
  );
  const viewportCap =
    viewportHeightPx !== undefined &&
    Number.isFinite(viewportHeightPx) &&
    viewportHeightPx > 0
      ? Math.max(safeBase, Math.floor(viewportHeightPx * 0.35))
      : scaledCap;
  const maxRunway = Math.max(safeBase, Math.min(scaledCap, viewportCap));
  const ratio = clamp(
    (speedCps - FOLLOW_ADAPTIVE_RUNWAY_START_CPS) /
      (FOLLOW_ADAPTIVE_RUNWAY_FULL_CPS - FOLLOW_ADAPTIVE_RUNWAY_START_CPS),
    0,
    1,
  );
  return Math.round(safeBase + (maxRunway - safeBase) * ratio);
}

/**
 * 加速度受限的连续恒速轨迹推进器。
 * 非对称居中调节：落后中线时 120ms 积极追赶，领先中线且已过 minLagPx 时 320ms 温和回中并保底
 * 0.65x 巡航速度，确保首次折行当帧即可丝滑起步而不陷入两行死区。
 */
export function computeFollowTrajectoryStep(
  dtMs: number,
  input: FollowTrajectoryInput,
): FollowTrajectoryStep {
  if (dtMs <= 0) {
    return {
      positionPx: input.positionPx,
      velocityPxPerMs: input.velocityPxPerMs,
    };
  }
  const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs);
  const currentLagPx = input.targetPx - input.positionPx;
  const maxLagPx = Math.max(0, input.maxLagPx);
  const minLagPx = Math.min(Math.max(0, input.minLagPx), maxLagPx);
  const centerLagPx = (minLagPx + maxLagPx) / 2;

  let desiredVelocity: number;
  if (currentLagPx >= centerLagPx) {
    desiredVelocity = Math.max(
      0,
      input.targetVelocityPxPerMs + (currentLagPx - centerLagPx) / FOLLOW_TRAJECTORY_CENTERING_MS,
    );
  } else {
    const relaxed =
      input.targetVelocityPxPerMs + (currentLagPx - centerLagPx) / FOLLOW_TRAJECTORY_RELAX_MS;
    const cruiseFloor =
      currentLagPx >= minLagPx ? Math.max(0, input.targetVelocityPxPerMs) * 0.65 : 0;
    desiredVelocity = Math.max(cruiseFloor, relaxed);
  }

  const accel = computeFollowTrajectoryAcceleration(input.targetVelocityPxPerMs);
  const maxVelocityChange = accel * elapsedMs;
  const velocityPxPerMs =
    desiredVelocity >= input.velocityPxPerMs
      ? Math.min(desiredVelocity, input.velocityPxPerMs + maxVelocityChange)
      : Math.max(desiredVelocity, input.velocityPxPerMs - maxVelocityChange);
  const minPosition = (input.floorPx ?? input.targetPx) - maxLagPx;
  const maxPosition = input.targetPx - minLagPx;
  const frameAdvancePx = velocityPxPerMs * elapsedMs;
  const boundedPositionPx = Math.min(
    maxPosition,
    Math.max(minPosition, input.positionPx + frameAdvancePx),
  );
  const positionPx = Math.max(input.positionPx, boundedPositionPx);
  return {
    positionPx,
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
 * 4 子步半隐式过阻尼二阶弹簧（k=130, c=24, m=1，ζ ≈ 1.052 > 1），零过冲、单步时间钳位 ≤ 32ms。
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
 * 闭环背压缩放系数：当滞后接近安全上限时平滑下调吐字倍率（1.0 → 0.55），防止文本增速跑赢视口轨迹。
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
 * 计算轨迹模式最小滞后下界：因 phase ∈ [0, 1]，phaseTarget - lineHeight <= floorPx 恒成立，
 * 既避免被浏览器原生 scrollTop 夹紧，又保证第 1 次折行当帧立即解锁滑行。
 */
function computeFollowMinLag(
  lineHeightPx: number,
  minLagFloorPx = FOLLOW_MIN_LAG_FLOOR_PX,
): number {
  return Math.max(minLagFloorPx, lineHeightPx);
}

export type FollowTrajectoryMode = "trajectory" | "spring" | "settled";

export interface FollowTrajectoryConfig {
  readonly runwayPx?: number;
  readonly runwayGuardPx?: number;
  readonly minLagFloorPx?: number;
  readonly seedCharsPerLine?: number;
  readonly seedLineHeightPx?: number;
}

export interface FollowFrameInput {
  readonly dtMs: number;
  readonly floorPx: number;
  readonly scrollTopPx: number;
  readonly revealedUnits: number | null;
  readonly speedCps: number;
  readonly terminal: boolean;
  readonly reducedMotion: boolean;
  /** 可选容器列宽（px）：工作区分栏/工作台开合导致横向重排时即时缩放列宽模型并隔离虚假折行速度尖峰。 */
  readonly columnWidthPx?: number;
  /** 当前生长末尾是否为围栏代码块/表格等离散行高组件（走过阻尼弹簧跟随，保护散文列宽模型与吐字流速）。 */
  readonly inNonProseBlock?: boolean;
}

export interface FollowFrameOutput {
  readonly scrollTopPx: number;
  readonly revealScale: number;
  readonly mode: FollowTrajectoryMode;
  readonly lagPx: number;
}

/**
 * 纯逻辑滚动域提词器控制器（零 DOM 依赖，支持主时间线与紧凑内层卡片复用）。
 */
export class FollowTrajectoryController {
  private readonly guardPx: number;
  private maxLagPx: number;
  private springHandoffLagPx: number;
  private readonly minLagFloorPx: number;
  private readonly seedCharsPerLine: number;
  private readonly seedLineHeightPx: number;

  private initialized = false;
  private positionPx = 0;
  private velocityPxPerMs = 0;
  private lastActualVelocityPxPerMs = 0;
  private targetVelocityPxPerMs = 0;
  private wrapVelocityEma = 0;
  private lastFloorPx = 0;
  private lastWrittenPx = 0;
  private lastColumnWidthPx = 0;
  private msSinceLastGrowth = 0;
  private growthSamples = 0;
  private validWrapCount = 0;
  private wasInNonProseBlock = false;
  private postNonProseGraceMs = 0;
  private structuralJumpRelief = false;
  private mode: FollowTrajectoryMode = "trajectory";
  private revealScale = 1;
  private tracker: FollowRevealPhaseTracker;

  constructor(config: FollowTrajectoryConfig = {}) {
    const runwayPx = Math.max(12, config.runwayPx ?? FOLLOW_RUNWAY_PX);
    this.guardPx = Math.max(0, config.runwayGuardPx ?? FOLLOW_RUNWAY_GUARD_PX);
    this.maxLagPx = Math.max(10, runwayPx - this.guardPx);
    this.springHandoffLagPx = this.maxLagPx;
    this.minLagFloorPx = Math.min(
      this.maxLagPx,
      Math.max(8, config.minLagFloorPx ?? FOLLOW_MIN_LAG_FLOOR_PX),
    );
    this.seedCharsPerLine = config.seedCharsPerLine ?? 48;
    this.seedLineHeightPx = config.seedLineHeightPx ?? 24;
    this.tracker = this.createTracker();
  }

  /** 同步动态临时跑道容量（高速流按需扩容、收尾平滑收回），保持控制器滞后走廊与实际跑道一致。 */
  setRunwayPx(runwayPx: number): void {
    const safeRunway = Math.max(12, runwayPx);
    this.maxLagPx = Math.max(10, safeRunway - this.guardPx);
    this.springHandoffLagPx = this.maxLagPx;
  }

  private createTracker(): FollowRevealPhaseTracker {
    return new FollowRevealPhaseTracker({
      seedCharsPerLine: this.seedCharsPerLine,
      seedLineHeightPx: this.seedLineHeightPx,
    });
  }

  private computeFeedForwardVelocity(speedCps: number, hasRevealSource: boolean): number {
    const safeCps = Math.max(0, speedCps);
    if (safeCps <= 0) return 0;
    if (hasRevealSource) {
      return (
        (safeCps * this.tracker.currentLineHeightPx) /
        (Math.max(MIN_SAMPLED_CHARS_PER_LINE, this.tracker.currentCharsPerLine) * 1000)
      );
    }
    return (safeCps * 0.4) / 1000;
  }

  reset(scrollTopPx: number, floorPx: number): void {
    const safeFloor = Math.max(0, floorPx);
    const safeTop = Math.min(safeFloor, Math.max(0, scrollTopPx));
    this.initialized = true;
    this.positionPx = safeTop;
    this.velocityPxPerMs = 0;
    this.lastActualVelocityPxPerMs = 0;
    this.targetVelocityPxPerMs = 0;
    this.wrapVelocityEma = 0;
    this.lastFloorPx = safeFloor;
    this.lastWrittenPx = safeTop;
    this.lastColumnWidthPx = 0;
    this.msSinceLastGrowth = 0;
    this.growthSamples = 0;
    this.validWrapCount = 0;
    this.wasInNonProseBlock = false;
    this.postNonProseGraceMs = 0;
    this.structuralJumpRelief = false;
    this.mode = "trajectory";
    this.revealScale = 1;
    this.tracker = this.createTracker();
  }

  /**
   * 底线由调用方自身的布局写入平移（底部跑道开合），而非内容生长：参考底线同步平移、虚拟位置不动，
   * 因此屏幕上的内容纹丝不动，也不会被当成折行或增长速度样本。底线下移至当前位置之下时位置随之夹紧。
   */
  rebaseFloor(deltaPx: number): void {
    if (!this.initialized || deltaPx === 0) return;
    this.lastFloorPx = Math.max(0, this.lastFloorPx + deltaPx);
    this.tracker.rebase(deltaPx);
    if (this.positionPx > this.lastFloorPx) {
      this.positionPx = this.lastFloorPx;
      this.velocityPxPerMs = 0;
    }
    this.lastWrittenPx = Math.min(this.lastWrittenPx, this.lastFloorPx);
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
    const hasRevealSource = input.revealedUnits !== null;

    const externalWrite =
      this.initialized &&
      Math.abs(scrollTopPx - this.lastWrittenPx) > 2 &&
      !(floorPx < this.lastWrittenPx && Math.abs(scrollTopPx - floorPx) <= 2);

    if (!this.initialized) {
      this.reset(scrollTopPx, floorPx);
    } else if (externalWrite) {
      // 非本引擎的滚动位移（虚拟列表尺寸校正、折叠补偿等，用户手势早已先行解钉）：只重新锚定位置，
      // 保留巡航速度、列宽模型与增长速度样本，避免每次校正都从静止重新起步造成顿挫。
      this.positionPx = Math.min(floorPx, scrollTopPx);
      this.lastWrittenPx = this.positionPx;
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

    const nextWidthPx =
      input.columnWidthPx !== undefined &&
      Number.isFinite(input.columnWidthPx) &&
      input.columnWidthPx > 0
        ? input.columnWidthPx
        : 0;
    const columnWidthChanged =
      nextWidthPx > 0 &&
      this.lastColumnWidthPx > 0 &&
      Math.abs(nextWidthPx - this.lastColumnWidthPx) > 4;
    if (columnWidthChanged) {
      this.tracker.scaleColumnWidth(nextWidthPx / this.lastColumnWidthPx, floorPx);
    }
    if (nextWidthPx > 0) {
      this.lastColumnWidthPx = nextWidthPx;
    }

    const feedForwardVel = this.computeFeedForwardVelocity(input.speedCps, hasRevealSource);
    const inNonProse = !input.terminal && Boolean(input.inNonProseBlock);
    const exitingNonProse = !inNonProse && this.wasInNonProseBlock;
    this.wasInNonProseBlock = inNonProse;
    const prevFloorBeforeStep = this.lastFloorPx;
    const floorJumpDelta = floorPx - prevFloorBeforeStep;
    if (inNonProse) {
      this.postNonProseGraceMs = 0;
      this.structuralJumpRelief = false;
    } else if (exitingNonProse) {
      // 代码块/表格刚封口切回散文后的短衔接窗（480ms）：后续首段 <p> (+36px) 或 <h2> (+64px) 挂载时
      // 均走柔和弹簧吸收，绝不在闭合空行帧提前自清零而使下一段首帧误触发 0.55x 吐字降速。
      this.postNonProseGraceMs = 480;
    } else if (this.postNonProseGraceMs > 0) {
      this.postNonProseGraceMs = Math.max(0, this.postNonProseGraceMs - dtMs);
    }

    if (input.speedCps >= 360) {
      this.postNonProseGraceMs = 0;
      this.structuralJumpRelief = false;
    } else if (
      !inNonProse &&
      ((this.postNonProseGraceMs > 0 && floorJumpDelta > 0.5) ||
        (floorJumpDelta > this.tracker.currentLineHeightPx * 1.8 && input.speedCps < 260))
    ) {
      this.structuralJumpRelief = true;
    }

    if (inNonProse || exitingNonProse) {
      if (floorPx < this.positionPx) {
        this.positionPx = floorPx;
      }
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.wrapVelocityEma = feedForwardVel;
      this.targetVelocityPxPerMs = feedForwardVel;
      if (input.revealedUnits !== null) {
        this.tracker.anchorNonProse(floorPx, input.revealedUnits);
      }
    } else if (columnWidthChanged) {
      // 横向开合工作台/分栏造成的高度重排不是流式吐字折行：清空折行间隔样本，防止重排高度差污染 wrapVelocityEma
      if (floorPx < this.positionPx) {
        this.positionPx = floorPx;
      }
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.wrapVelocityEma = feedForwardVel;
      this.targetVelocityPxPerMs = feedForwardVel;
    } else if (floorPx < this.lastFloorPx - 0.5) {
      // 高度收缩（如思维链自动收起）：仅在触底夹紧时清零速度，未触底时保留巡航速度与字符前馈
      if (floorPx <= this.positionPx) {
        this.positionPx = floorPx;
        this.velocityPxPerMs = 0;
      }
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.wrapVelocityEma = feedForwardVel;
      this.targetVelocityPxPerMs = feedForwardVel;
    } else if (floorPx <= 0) {
      this.positionPx = 0;
      this.velocityPxPerMs = 0;
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.targetVelocityPxPerMs = feedForwardVel;
    } else {
      if (floorPx < this.positionPx) {
        this.positionPx = floorPx;
      }
      this.msSinceLastGrowth += dtMs;
      if (floorPx > this.lastFloorPx + 0.5) {
        const deltaPx = floorPx - this.lastFloorPx;
        const intervalMs = Math.max(16, this.msSinceLastGrowth);
        if (
          this.growthSamples > 0 &&
          this.msSinceLastGrowth <= MAX_WRAP_INTERVAL_MS &&
          deltaPx <= this.tracker.currentLineHeightPx * 4
        ) {
          const instantVel = deltaPx / intervalMs;
          if (this.validWrapCount === 0) {
            this.wrapVelocityEma = instantVel;
          } else {
            const blend = 1 - Math.exp(-intervalMs / FOLLOW_GROWTH_BLEND_MS);
            this.wrapVelocityEma += (instantVel - this.wrapVelocityEma) * blend;
          }
          this.validWrapCount += 1;
        }
        this.growthSamples += 1;
        this.msSinceLastGrowth = 0;
      }

      if (hasRevealSource) {
        this.targetVelocityPxPerMs =
          this.validWrapCount >= 2 && this.msSinceLastGrowth <= WRAP_EMA_FRESH_MS
            ? feedForwardVel * 0.65 + this.wrapVelocityEma * 0.35
            : feedForwardVel;
      } else {
        this.targetVelocityPxPerMs =
          this.validWrapCount >= 1 && this.msSinceLastGrowth <= WRAP_EMA_FRESH_MS
            ? this.wrapVelocityEma
            : feedForwardVel;
      }
    }
    this.lastFloorPx = floorPx;

    const lagBefore = Math.max(0, floorPx - this.positionPx);
    const maxLagPx = this.maxLagPx;
    const phaseInfo =
      !input.terminal && !inNonProse && input.revealedUnits !== null
        ? this.tracker.advance(floorPx, input.revealedUnits)
        : null;
    const minLagPx = phaseInfo
      ? Math.min(
          maxLagPx * 0.72,
          computeFollowMinLag(phaseInfo.lineHeightPx, this.minLagFloorPx),
        )
      : hasRevealSource && !inNonProse
        ? Math.min(
            maxLagPx * 0.72,
            computeFollowMinLag(this.tracker.currentLineHeightPx, this.minLagFloorPx),
          )
        : 0;
    const centerLagPx = (minLagPx + maxLagPx) / 2;

    const prevPositionPx = this.positionPx;
    if (input.terminal || !hasRevealSource || inNonProse) {
      // 流结束收尾，或无字符相位信源的离散行增长（如终端 <pre>）：统一由 4 子步过阻尼二阶弹簧平滑吸收，
      // 既消除离散 +20px 行突增被轨迹下界硬夹紧成 1 帧跳变，又保证零过冲自然贴底。
      // 从轨迹模式刚切入弹簧时以上一帧真实位移速度封顶，防止轨迹已贴停 minLagPx 后仍把虚高残余速度带入弹簧产生前冲。
      const handoffVelocityPxPerMs =
        this.mode === "trajectory"
          ? Math.min(this.velocityPxPerMs, this.lastActualVelocityPxPerMs)
          : this.velocityPxPerMs;
      if (lagBefore <= FOLLOW_SETTLE_EPSILON_PX) {
        this.positionPx = floorPx;
        this.velocityPxPerMs = 0;
        this.mode = input.terminal ? "settled" : "spring";
      } else {
        const springStep = computeFollowStep(dtMs, {
          lagPx: lagBefore,
          velocityPxPerSec: handoffVelocityPxPerMs * 1000,
        });
        this.positionPx = Math.min(floorPx, this.positionPx + springStep.advancePx);
        this.velocityPxPerMs = springStep.velocityPxPerSec / 1000;
        const remainingAfter = Math.max(0, floorPx - this.positionPx);
        if (remainingAfter <= FOLLOW_SETTLE_EPSILON_PX) {
          this.positionPx = floorPx;
          this.velocityPxPerMs = 0;
          this.mode = input.terminal ? "settled" : "spring";
        } else {
          this.mode = "spring";
        }
      }
      this.updateRevealScale(1, dtMs);
    } else if (
      lagBefore > this.springHandoffLagPx ||
      (this.mode === "spring" && lagBefore > maxLagPx)
    ) {
      // 突发大块插入、工作台开合重排或高速连续折行：在流式目标移动参考系下叠加过阻尼二阶弹簧追回滞后带中线，
      // 消除阻尼器对抗稳态巡航速度造成的 (c/k)*v 稳态滞后误差，交接回轨迹模式时速度无缝衔接
      const carrierVelPxPerMs = Math.max(0, this.targetVelocityPxPerMs);
      const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs);
      const springLag = Math.max(0, lagBefore - centerLagPx);
      const relVelocityPxPerSec = Math.max(0, (this.velocityPxPerMs - carrierVelPxPerMs) * 1000);
      const springStep = computeFollowStep(dtMs, {
        lagPx: springLag,
        velocityPxPerSec: relVelocityPxPerSec,
      });
      const maxAllowedAdvance = Math.max(0, lagBefore - minLagPx);
      const totalAdvancePx = Math.min(
        maxAllowedAdvance,
        carrierVelPxPerMs * elapsedMs + springStep.advancePx,
      );
      this.positionPx = Math.min(floorPx, this.positionPx + totalAdvancePx);
      this.velocityPxPerMs = carrierVelPxPerMs + springStep.velocityPxPerSec / 1000;
      const lagAfter = Math.max(0, floorPx - this.positionPx);
      this.mode = lagAfter <= maxLagPx ? "trajectory" : "spring";
      const phaseTarget = phaseInfo ? phaseInfo.targetPx : floorPx;
      const pressureLag = Math.max(0, phaseTarget - this.positionPx - centerLagPx);
      if (pressureLag <= 2 && this.postNonProseGraceMs <= 0) {
        this.structuralJumpRelief = false;
      }
      if (this.structuralJumpRelief || this.postNonProseGraceMs > 0) {
        this.updateRevealScale(1, dtMs);
      } else {
        const capacity = Math.max(1, maxLagPx - centerLagPx);
        this.updateRevealScale(computeFollowRevealScale(pressureLag, capacity), dtMs);
      }
    } else {
      const phaseTarget = phaseInfo ? phaseInfo.targetPx : floorPx;
      const step = computeFollowTrajectoryStep(dtMs, {
        positionPx: this.positionPx,
        velocityPxPerMs: this.velocityPxPerMs,
        targetPx: phaseTarget,
        targetVelocityPxPerMs: this.targetVelocityPxPerMs,
        minLagPx,
        maxLagPx,
        floorPx,
      });
      this.positionPx = Math.min(floorPx, step.positionPx);
      this.velocityPxPerMs = step.velocityPxPerMs;
      this.mode = "trajectory";

      const pressureLag = Math.max(0, phaseTarget - this.positionPx - centerLagPx);
      if (pressureLag <= 2 && this.postNonProseGraceMs <= 0) {
        this.structuralJumpRelief = false;
      }
      if (this.structuralJumpRelief || this.postNonProseGraceMs > 0) {
        this.updateRevealScale(1, dtMs);
      } else {
        const capacity = Math.max(1, maxLagPx - centerLagPx);
        const targetScale = computeFollowRevealScale(pressureLag, capacity);
        this.updateRevealScale(targetScale, dtMs);
      }
    }

    const elapsedForActual = Math.min(FOLLOW_MAX_FRAME_MS, dtMs);
    this.lastActualVelocityPxPerMs =
      elapsedForActual > 0
        ? Math.max(0, (this.positionPx - prevPositionPx) / elapsedForActual)
        : 0;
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
