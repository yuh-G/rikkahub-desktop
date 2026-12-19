/**
 * Stream Follow Trajectory — 统一连续过阻尼巡航伺服跟随引擎。
 *
 * 核心架构：
 * 1. FollowRevealPhaseTracker：抗短行污染的字符域相位前馈追踪器。
 *    仅从真实单行自然折行采样列宽字数与行高，显式软换行（<br>）、短列表项、段间外边距与标题跳变
 *    绝不拖垮散文列宽模型；超长中英混排/行内代码行采用 C¹ 连续渐近饱和曲线，消除行中相位撞顶死停。
 * 2. computeFollowServoStep：单一方程 4 子步半隐式过阻尼速度前馈巡航伺服（ζ ≈ 1.15 > 1）。
 *    在移动参考系下同时跟踪连续相位平衡垫层与平滑前馈速度（稳态滞后误差 ≡ 0），当富 Markdown
 *    连续标题/列表瞬间推高底线越过跑道时，刚度按 C¹ smoothstep 连续渐进抬升，彻底消灭双模态切换顿挫与中段 0px/帧死停。
 * 3. computeFollowRevealScale：仅在极端突发超出跑道安全裕度后才平滑介入闭环背压（1.0 → 0.55），
 *    常规散文、多级标题、列表、代码块与 >200 tok/s 高速流全程保持 1.0x 原速丝滑揭示。
 */

export const FOLLOW_RUNWAY_PX = 72;
export const FOLLOW_MAX_ADAPTIVE_RUNWAY_PX = 112;
const FOLLOW_ADAPTIVE_RUNWAY_START_CPS = 180;
const FOLLOW_ADAPTIVE_RUNWAY_FULL_CPS = 1200;
const FOLLOW_RUNWAY_GUARD_PX = 4;
export const FOLLOW_MAX_LAG_PX = FOLLOW_RUNWAY_PX - FOLLOW_RUNWAY_GUARD_PX;
const FOLLOW_MIN_LAG_FLOOR_PX = 18;
const FOLLOW_MAX_FRAME_MS = 32;
const FOLLOW_GROWTH_BLEND_MS = 240;

const FOLLOW_SERVO_BASE_STIFFNESS = 34;
const FOLLOW_SERVO_OVERFLOW_STIFFNESS = 130;
const FOLLOW_SERVO_SETTLE_STIFFNESS = 115;
const FOLLOW_SERVO_CRUISE_ZETA = 1.15;
const FOLLOW_SERVO_SETTLE_ZETA = 1.08;
const FOLLOW_SERVO_VEL_UP_TAU_MS = 48;
const FOLLOW_SERVO_VEL_DOWN_TAU_MS = 115;
const FOLLOW_SERVO_VEL_STOP_TAU_MS = 36;
const FOLLOW_SPRING_SUBSTEPS = 4;
const FOLLOW_STEP_RESIDUAL_BASE_TAU_MS = 110;
const FOLLOW_STEP_RESIDUAL_FAST_TAU_MS = 45;
export const FOLLOW_BACKPRESSURE_MIN_SCALE = 0.55;
const FOLLOW_BACKPRESSURE_START_RATIO = 0.38;
export const FOLLOW_BACKPRESSURE_FULL_RATIO = 0.75;
const FOLLOW_BACKPRESSURE_RELEASE_MS = 200;
export const FOLLOW_SETTLE_EPSILON_PX = 0.25;

const MIN_SAMPLED_CHARS_PER_LINE = 10;
const MAX_SAMPLED_CHARS_PER_LINE = 140;
const MIN_SAMPLED_LINE_HEIGHT_PX = 12;
const MAX_SAMPLED_LINE_HEIGHT_PX = 56;
const MAX_WRAP_INTERVAL_MS = 2000;
const WRAP_EMA_FRESH_MS = 1500;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * C¹ 连续渐近行内相位映射：
 * - [0, 0.85] 严格线性推进；
 * - >0.85 平滑渐近趋近 1.0（在 u=0.85 处一阶导数连续为 1），既保证常规折行帧相位跳变 < 2px，
 *   又使含大量 ASCII / 行内代码的 70+ 字长行全程保持连续正向推进而不提前撞上 1.0 死墙。
 */
/**
 * C¹ 连续渐近行内相位映射及其精确导数 d(phase)/du：
 * - [0, 0.75] 严格斜率 1 线性推进；
 * - >0.75 平滑渐近趋近 maxPhase（u=0.75 处函数值与一阶导数均连续），同时导出精确斜率 phaseSlope
 *   使伺服速度前馈 v_ff * phaseSlope 与目标位置时间导数 dT/dt 严格一致，杜绝超长行过冲撞上 floor 死停。
 */
function computeSoftLinePhase(
  rawRatio: number,
  maxPhase = 1,
): { phase: number; phaseSlope: number } {
  const u = Math.max(0, rawRatio);
  const pivot = 0.75;
  const ceiling = Math.max(1, maxPhase);
  if (u <= pivot) {
    return { phase: u, phaseSlope: 1 };
  }
  const span = Math.max(0.2, ceiling - pivot);
  const expTerm = Math.exp(-(u - pivot) / span);
  return {
    phase: pivot + span * (1 - expTerm),
    phaseSlope: expTerm,
  };
}

export interface FollowRevealPhaseOptions {
  readonly seedCharsPerLine?: number;
  readonly seedLineHeightPx?: number;
}

export interface FollowRevealPhase {
  readonly targetPx: number;
  readonly phase: number;
  readonly phaseSlope: number;
  readonly charsPerLine: number;
  readonly lineHeightPx: number;
}

/**
 * 抗短行污染的字符域相位前馈追踪器。
 * - 首屏未溢出（floorPx <= 0）及块级外边距跳变（>1.32 倍行高，如 <p> +36px / <h3> +42px）严禁写入行高与列宽样本；
 * - 单次显式软换行（<br>）或短列表项（字数 < 当前列宽模型 72%）不拉低列宽字数，仅当连续 >=3 次真实单行短折行
 *   （如初始即挂载在窄分栏内）时才自适应收敛，彻底杜绝富 Markdown 短行把列宽模型毒化至 20 字/行。
 */
export class FollowRevealPhaseTracker {
  private charsPerLine: number;
  private minNaturalCharsPerLine: number;
  private lineHeightPx: number;
  private floorPx: number | null = null;
  private wrapRevealCount = 0;
  private lastRevealCount = 0;

  constructor({
    seedCharsPerLine = 48,
    seedLineHeightPx = 24,
  }: FollowRevealPhaseOptions = {}) {
    this.charsPerLine = clamp(seedCharsPerLine, MIN_SAMPLED_CHARS_PER_LINE, MAX_SAMPLED_CHARS_PER_LINE);
    this.minNaturalCharsPerLine = clamp(
      this.charsPerLine * 0.72,
      MIN_SAMPLED_CHARS_PER_LINE,
      MAX_SAMPLED_CHARS_PER_LINE,
    );
    this.lineHeightPx = clamp(seedLineHeightPx, MIN_SAMPLED_LINE_HEIGHT_PX, MAX_SAMPLED_LINE_HEIGHT_PX);
  }

  get currentLineHeightPx(): number {
    return this.lineHeightPx;
  }

  get currentCharsPerLine(): number {
    return this.charsPerLine;
  }

  /** 底线平移（如跑道开合）不是折行：同步平移参考底线，不污染列宽/行高样本。 */
  rebase(deltaPx: number): void {
    if (this.floorPx !== null && (this.floorPx > 0 || deltaPx > 0)) {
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
    this.minNaturalCharsPerLine = clamp(
      this.minNaturalCharsPerLine * widthRatio,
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
   * 代码硬换行与内滚封顶期绝不写入散文列宽字数或行高模型，保证块结束后散文首行立刻沿用精准列宽模型丝滑巡航。
   */
  anchorNonProse(floorPx: number, revealedUnits: number): void {
    this.floorPx = Math.max(0, floorPx);
    const safeUnits = Math.max(0, revealedUnits);
    this.wrapRevealCount = safeUnits;
    this.lastRevealCount = safeUnits;
  }

  advance(floorPx: number, revealedUnits: number, maxPhase = 1): FollowRevealPhase {
    const nextFloor = Math.max(0, floorPx);
    const nextRevealCount = Math.max(0, revealedUnits);

    if (
      this.floorPx === null ||
      this.floorPx <= 0 ||
      nextFloor <= 0 ||
      nextRevealCount < this.lastRevealCount
    ) {
      this.floorPx = nextFloor;
      this.wrapRevealCount = nextRevealCount;
      this.lastRevealCount = nextRevealCount;
      return this.snapshot(nextFloor, 0, 1);
    }

    const floorDelta = nextFloor - this.floorPx;
    const lineStepThreshold = Math.max(4, this.lineHeightPx * 0.5);
    if (floorDelta >= lineStepThreshold) {
      const revealedSinceWrap = nextRevealCount - this.wrapRevealCount;
      // 仅采样纯单行自然满宽折行：排除带块外边距跳变（<p> +36px / <h3> +42px）及显式短换行/短列表项（< minNaturalCharsPerLine）
      const isSingleNaturalLineStep =
        floorDelta >= this.lineHeightPx * 0.72 &&
        floorDelta <= Math.max(30, this.lineHeightPx * 1.3);
      if (isSingleNaturalLineStep && revealedSinceWrap >= this.minNaturalCharsPerLine) {
        const sampledLineHeight = clamp(
          floorDelta,
          MIN_SAMPLED_LINE_HEIGHT_PX,
          MAX_SAMPLED_LINE_HEIGHT_PX,
        );
        const sampledCharsPerLine = clamp(
          revealedSinceWrap,
          this.minNaturalCharsPerLine,
          MAX_SAMPLED_CHARS_PER_LINE,
        );
        this.lineHeightPx += (sampledLineHeight - this.lineHeightPx) * 0.25;
        this.charsPerLine += (sampledCharsPerLine - this.charsPerLine) * 0.25;
      }
      this.wrapRevealCount = nextRevealCount;
    } else if (floorDelta <= -lineStepThreshold) {
      this.wrapRevealCount = nextRevealCount;
    }

    this.floorPx = nextFloor;
    this.lastRevealCount = nextRevealCount;
    const rawRatio = (nextRevealCount - this.wrapRevealCount) / this.charsPerLine;
    const { phase, phaseSlope } = computeSoftLinePhase(rawRatio, maxPhase);
    return this.snapshot(nextFloor, phase, phaseSlope);
  }

  private snapshot(floorPx: number, phase: number, phaseSlope: number): FollowRevealPhase {
    return {
      targetPx: floorPx + this.lineHeightPx * phase,
      phase,
      phaseSlope,
      charsPerLine: this.charsPerLine,
      lineHeightPx: this.lineHeightPx,
    };
  }
}

/**
 * 速度与视口双重自适应临时跑道高度：
 * - <=180 chars/s 维持基准 baseRunwayPx；
 * - >180..1200 chars/s 按 baseRunwayPx 等比例平滑扩容（主时间线 72→112px，思维链紧凑小窗受 35% 视口高度封顶）。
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

export interface FollowServoInput {
  readonly positionPx: number;
  readonly velocityPxPerSec: number;
  readonly targetPx: number;
  readonly floorPx: number;
  /** 用于计算越界刚度抬升的平滑参考底线（扣除未消化的离散跳变残差，防止段落/标题挂载首帧刚度突刺）。 */
  readonly stiffnessFloorPx?: number;
  readonly feedForwardVelocityPxPerSec: number;
  readonly maxLagPx: number;
  readonly settleMode: boolean;
}

export interface FollowServoStep {
  readonly positionPx: number;
  readonly velocityPxPerSec: number;
}

/**
 * 统一单模态 4 子步半隐式过阻尼速度前馈巡航伺服：
 * a = k_eff * (target - x) + c_eff * (v_ff - v), c_eff = 2 * ζ * sqrt(k_eff), ζ >= 1.08。
 * - 在移动参考系下稳态跟踪误差恒为 0，无传统阻尼器对抗巡航速度造成的滞后发散；
 * - 跑道内维持轻柔刚度 k=34（~220ms 丝滑响应），越过跑道边界时按 C¹ smoothstep 连续渐进增刚度，
 *   无任何双模态切换阶跃或 maxPosition 撞墙死停。
 */
export function computeFollowServoStep(
  dtMs: number,
  input: FollowServoInput,
): FollowServoStep {
  const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, Math.max(0, dtMs));
  if (elapsedMs <= 0) {
    return {
      positionPx: input.positionPx,
      velocityPxPerSec: input.velocityPxPerSec,
    };
  }

  let pos = input.positionPx;
  let vel = Math.max(0, input.velocityPxPerSec);
  const floor = Math.max(0, input.floorPx);
  const target = Math.min(floor, Math.max(0, input.targetPx));
  const stiffnessFloor = Math.min(
    floor,
    Math.max(target, input.stiffnessFloorPx ?? floor),
  );
  const vff = Math.max(0, input.feedForwardVelocityPxPerSec);
  const maxLag = Math.max(10, input.maxLagPx);
  const rampSpan = Math.max(14, maxLag * 0.5);
  const subDt = elapsedMs / 1000 / FOLLOW_SPRING_SUBSTEPS;

  for (let substep = 0; substep < FOLLOW_SPRING_SUBSTEPS; substep += 1) {
    const floorLag = Math.max(0, stiffnessFloor - pos);
    let stiffness: number;
    let zeta: number;
    if (input.settleMode) {
      stiffness = FOLLOW_SERVO_SETTLE_STIFFNESS;
      zeta = FOLLOW_SERVO_SETTLE_ZETA;
    } else {
      const overflowPx = Math.max(0, floorLag - maxLag);
      const t = smoothstep(0, rampSpan, overflowPx);
      stiffness =
        FOLLOW_SERVO_BASE_STIFFNESS +
        (FOLLOW_SERVO_OVERFLOW_STIFFNESS - FOLLOW_SERVO_BASE_STIFFNESS) * t;
      zeta = FOLLOW_SERVO_CRUISE_ZETA - 0.05 * t;
    }
    const damping = 2 * zeta * Math.sqrt(stiffness);
    const accel = stiffness * (target - pos) + damping * (vff - vel);
    vel = Math.max(0, vel + accel * subDt);
    const nextPos = pos + vel * subDt;
    if (nextPos >= floor) {
      pos = floor;
      vel = 0;
      break;
    }
    pos = Math.max(input.positionPx, nextPos);
  }

  return {
    positionPx: pos,
    velocityPxPerSec: vel,
  };
}

/**
 * 闭环背压缩放系数：当滞后超出安全容量时平滑下调吐字倍率（1.0 → 0.55），防止极端增速跑赢视口。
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
  readonly columnWidthPx?: number;
  readonly inNonProseBlock?: boolean;
}

export interface FollowFrameOutput {
  readonly scrollTopPx: number;
  readonly revealScale: number;
  readonly mode: FollowTrajectoryMode;
  readonly lagPx: number;
}

/**
 * 纯逻辑滚动域统一巡航伺服控制器（零 DOM 依赖，支持主时间线、思维链小窗与终端输出复用）。
 */
export class FollowTrajectoryController {
  private readonly guardPx: number;
  private maxLagPx: number;
  private readonly minLagFloorPx: number;
  private readonly seedCharsPerLine: number;
  private readonly seedLineHeightPx: number;

  private initialized = false;
  private positionPx = 0;
  private velocityPxPerSec = 0;
  private lastActualVelocityPxPerSec = 0;
  private smoothedFeedForwardPxPerSec = 0;
  private wrapVelocityEmaPxPerSec = 0;
  private lastFloorPx = 0;
  private lastWrittenPx = 0;
  private lastColumnWidthPx = 0;
  private msSinceLastGrowth = 0;
  private growthSamples = 0;
  private validWrapCount = 0;
  private wasInNonProseBlock = false;
  private postNonProseGraceMs = 0;
  private structuralJumpReliefMs = 0;
  private stepResidualPx = 0;
  private prevRawServoTargetPx: number | null = null;
  private mode: FollowTrajectoryMode = "trajectory";
  private revealScale = 1;
  private tracker: FollowRevealPhaseTracker;

  constructor(config: FollowTrajectoryConfig = {}) {
    const runwayPx = Math.max(12, config.runwayPx ?? FOLLOW_RUNWAY_PX);
    this.guardPx = Math.max(0, config.runwayGuardPx ?? FOLLOW_RUNWAY_GUARD_PX);
    this.maxLagPx = Math.max(10, runwayPx - this.guardPx);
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
  }

  private createTracker(): FollowRevealPhaseTracker {
    return new FollowRevealPhaseTracker({
      seedCharsPerLine: this.seedCharsPerLine,
      seedLineHeightPx: this.seedLineHeightPx,
    });
  }

  private computeFeedForwardVelocityPxPerSec(
    speedCps: number,
    hasRevealSource: boolean,
  ): number {
    const safeCps = Math.max(0, speedCps);
    if (safeCps <= 0) return 0;
    if (hasRevealSource) {
      return (
        (safeCps * this.tracker.currentLineHeightPx) /
        Math.max(MIN_SAMPLED_CHARS_PER_LINE, this.tracker.currentCharsPerLine)
      );
    }
    return safeCps * 0.4;
  }

  reset(scrollTopPx: number, floorPx: number): void {
    const safeFloor = Math.max(0, floorPx);
    const safeTop = Math.min(safeFloor, Math.max(0, scrollTopPx));
    this.initialized = true;
    this.positionPx = safeTop;
    this.velocityPxPerSec = 0;
    this.lastActualVelocityPxPerSec = 0;
    this.smoothedFeedForwardPxPerSec = 0;
    this.wrapVelocityEmaPxPerSec = 0;
    this.lastFloorPx = safeFloor;
    this.lastWrittenPx = safeTop;
    this.lastColumnWidthPx = 0;
    this.msSinceLastGrowth = 0;
    this.growthSamples = 0;
    this.validWrapCount = 0;
    this.wasInNonProseBlock = false;
    this.postNonProseGraceMs = 0;
    this.structuralJumpReliefMs = 0;
    this.stepResidualPx = 0;
    this.prevRawServoTargetPx = null;
    this.mode = "trajectory";
    this.revealScale = 1;
    this.tracker = this.createTracker();
  }

  /**
   * 底线由调用方自身的布局写入平移（底部跑道开合），而非内容生长：参考底线同步平移、虚拟位置不动，
   * 屏幕上的内容纹丝不动，也不会被当成折行或增长速度样本。
   */
  rebaseFloor(deltaPx: number): void {
    if (!this.initialized || deltaPx === 0) return;
    this.lastFloorPx = Math.max(0, this.lastFloorPx + deltaPx);
    this.tracker.rebase(deltaPx);
    if (this.positionPx > this.lastFloorPx) {
      this.positionPx = this.lastFloorPx;
      this.velocityPxPerSec = 0;
      this.lastActualVelocityPxPerSec = 0;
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
    this.revealScale += (clampedTarget - this.revealScale) * releaseStep;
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
      this.positionPx = Math.min(floorPx, scrollTopPx);
      this.lastWrittenPx = this.positionPx;
    }

    if (input.reducedMotion) {
      this.positionPx = floorPx;
      this.velocityPxPerSec = 0;
      this.lastActualVelocityPxPerSec = 0;
      this.smoothedFeedForwardPxPerSec = 0;
      this.stepResidualPx = 0;
      this.prevRawServoTargetPx = null;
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

    const charFeedForwardPxPerSec = this.computeFeedForwardVelocityPxPerSec(
      input.speedCps,
      hasRevealSource,
    );
    const inNonProse = !input.terminal && Boolean(input.inNonProseBlock);
    const exitingNonProse = !inNonProse && this.wasInNonProseBlock;
    this.wasInNonProseBlock = inNonProse;
    const floorJumpDelta = floorPx - this.lastFloorPx;
    if (inNonProse) {
      this.postNonProseGraceMs = 0;
      this.structuralJumpReliefMs = 0;
    } else if (exitingNonProse) {
      this.postNonProseGraceMs = 520;
    } else {
      if (this.postNonProseGraceMs > 0) {
        this.postNonProseGraceMs = Math.max(0, this.postNonProseGraceMs - dtMs);
      }
      if (this.structuralJumpReliefMs > 0) {
        this.structuralJumpReliefMs = Math.max(0, this.structuralJumpReliefMs - dtMs);
      }
    }
    if (input.speedCps >= 960) {
      this.postNonProseGraceMs = 0;
      this.structuralJumpReliefMs = 0;
    } else if (
      !inNonProse &&
      ((this.postNonProseGraceMs > 0 && floorJumpDelta > 0.5) ||
        (floorJumpDelta > this.tracker.currentLineHeightPx * 1.45 &&
          floorJumpDelta <= this.tracker.currentLineHeightPx * 14))
    ) {
      this.structuralJumpReliefMs = 360;
    }

    let desiredFeedForwardPxPerSec = charFeedForwardPxPerSec;

    if (inNonProse || exitingNonProse || columnWidthChanged) {
      if (floorPx < this.positionPx) {
        this.positionPx = floorPx;
      }
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.stepResidualPx = 0;
      this.prevRawServoTargetPx = null;
      this.wrapVelocityEmaPxPerSec = charFeedForwardPxPerSec;
      if ((inNonProse || exitingNonProse) && input.revealedUnits !== null) {
        this.tracker.anchorNonProse(floorPx, input.revealedUnits);
      }
    } else if (floorPx < this.lastFloorPx - 0.5) {
      if (floorPx <= this.positionPx) {
        this.positionPx = floorPx;
        this.velocityPxPerSec = 0;
        this.lastActualVelocityPxPerSec = 0;
      }
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.stepResidualPx = 0;
      this.prevRawServoTargetPx = null;
      this.wrapVelocityEmaPxPerSec = charFeedForwardPxPerSec;
    } else if (floorPx <= 0) {
      this.positionPx = 0;
      this.velocityPxPerSec = 0;
      this.lastActualVelocityPxPerSec = 0;
      this.msSinceLastGrowth = 0;
      this.growthSamples = 0;
      this.validWrapCount = 0;
      this.stepResidualPx = 0;
      this.prevRawServoTargetPx = 0;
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
          const instantVelPxPerSec = (deltaPx * 1000) / intervalMs;
          if (this.validWrapCount === 0) {
            this.wrapVelocityEmaPxPerSec = instantVelPxPerSec;
          } else {
            const blend = 1 - Math.exp(-intervalMs / FOLLOW_GROWTH_BLEND_MS);
            this.wrapVelocityEmaPxPerSec +=
              (instantVelPxPerSec - this.wrapVelocityEmaPxPerSec) * blend;
          }
          this.validWrapCount += 1;
        }
        this.growthSamples += 1;
        this.msSinceLastGrowth = 0;
      }

      if (hasRevealSource && charFeedForwardPxPerSec > 0) {
        if (this.validWrapCount >= 2 && this.msSinceLastGrowth <= WRAP_EMA_FRESH_MS) {
          // 当距上次折行已超过 ~0.75 个标准散文行周期（说明已离开连续短列表进入常规/超长单行），
          // 平滑褪去短行高折行率加成，避免在 70+ 字 ASCII 代码长行上超前贴顶后失速。
          const expectedLineMs = clamp(
            (this.tracker.currentCharsPerLine / Math.max(20, input.speedCps)) * 1000,
            80,
            1200,
          );
          const wrapWeight =
            0.38 *
            (1 - smoothstep(expectedLineMs * 0.65, expectedLineMs * 1.2, this.msSinceLastGrowth));
          const boundedWrapVel = Math.min(
            this.wrapVelocityEmaPxPerSec,
            charFeedForwardPxPerSec * 2.5,
          );
          desiredFeedForwardPxPerSec =
            charFeedForwardPxPerSec * (1 - wrapWeight) + boundedWrapVel * wrapWeight;
        }
      }
    }
    this.lastFloorPx = floorPx;

    const elapsedMs = Math.min(FOLLOW_MAX_FRAME_MS, dtMs);
    if (input.terminal || !hasRevealSource || inNonProse || floorPx <= 0) {
      this.smoothedFeedForwardPxPerSec = 0;
    } else if (elapsedMs > 0) {
      const tauMs =
        desiredFeedForwardPxPerSec <= 0.5
          ? FOLLOW_SERVO_VEL_STOP_TAU_MS
          : desiredFeedForwardPxPerSec >= this.smoothedFeedForwardPxPerSec
            ? desiredFeedForwardPxPerSec > 120
              ? 20
              : FOLLOW_SERVO_VEL_UP_TAU_MS
            : FOLLOW_SERVO_VEL_DOWN_TAU_MS;
      const alpha = 1 - Math.exp(-elapsedMs / tauMs);
      this.smoothedFeedForwardPxPerSec +=
        (desiredFeedForwardPxPerSec - this.smoothedFeedForwardPxPerSec) * alpha;
    }

    const maxLagPx = this.maxLagPx;
    const estLineHeightPx = this.tracker.currentLineHeightPx;
    const estMinLagPx = Math.min(
      maxLagPx * 0.78,
      computeFollowMinLag(estLineHeightPx, this.minLagFloorPx),
    );
    const estCruiseLagPx = estMinLagPx + (maxLagPx - estMinLagPx) * 0.35;
    const maxSoftPhase = clamp(
      (estCruiseLagPx * 0.82) / Math.max(12, estLineHeightPx),
      1,
      1.3,
    );
    const phaseInfo =
      !input.terminal && !inNonProse && input.revealedUnits !== null
        ? this.tracker.advance(floorPx, input.revealedUnits, maxSoftPhase)
        : null;

    const prevPositionPx = this.positionPx;
    const settleMode = input.terminal || !hasRevealSource || inNonProse;

    if (settleMode) {
      this.stepResidualPx = 0;
      this.prevRawServoTargetPx = null;
      // 从巡航刚切入收尾/离散模式时按上一帧真实位移速度交接，防止上游已停顿贴界后带入虚高残速
      const handoffVelocityPxPerSec =
        this.mode === "trajectory"
          ? Math.min(this.velocityPxPerSec, this.lastActualVelocityPxPerSec)
          : this.velocityPxPerSec;
      // 非散文块（代码卡/表格）在大跑道下保留适度底部呼吸垫层，块结束切回散文时零死停无缝接续
      const nonProseCushionPx =
        inNonProse && maxLagPx >= 40 ? Math.min(floorPx, this.minLagFloorPx) : 0;
      const settleTargetPx = Math.max(0, floorPx - nonProseCushionPx);
      const remainingToTarget = Math.max(0, settleTargetPx - this.positionPx);

      if (remainingToTarget <= FOLLOW_SETTLE_EPSILON_PX) {
        this.positionPx = settleTargetPx;
        this.velocityPxPerSec = 0;
        this.mode = input.terminal ? "settled" : "spring";
      } else {
        const servoStep = computeFollowServoStep(dtMs, {
          positionPx: this.positionPx,
          velocityPxPerSec: handoffVelocityPxPerSec,
          targetPx: settleTargetPx,
          floorPx,
          feedForwardVelocityPxPerSec: 0,
          maxLagPx,
          settleMode: true,
        });
        this.positionPx = Math.min(floorPx, servoStep.positionPx);
        this.velocityPxPerSec = servoStep.velocityPxPerSec;
        const afterTargetLag = Math.max(0, settleTargetPx - this.positionPx);
        if (afterTargetLag <= FOLLOW_SETTLE_EPSILON_PX) {
          this.positionPx = settleTargetPx;
          this.velocityPxPerSec = 0;
          this.mode = input.terminal ? "settled" : "spring";
        } else {
          this.mode = "spring";
        }
      }
      this.updateRevealScale(1, dtMs);
    } else {
      const lineHeightPx = phaseInfo
        ? phaseInfo.lineHeightPx
        : this.tracker.currentLineHeightPx;
      const minLagPx = Math.min(
        maxLagPx * 0.78,
        computeFollowMinLag(lineHeightPx, this.minLagFloorPx),
      );
      const cruiseLagPx = minLagPx + (maxLagPx - minLagPx) * 0.35;
      const effectiveCruiseLagPx = Math.min(cruiseLagPx, floorPx);
      const phaseTargetPx = phaseInfo ? phaseInfo.targetPx : floorPx;
      const rawServoTargetPx = Math.min(
        floorPx,
        Math.max(0, phaseTargetPx - effectiveCruiseLagPx),
      );

      // C⁰ 连续阶跃残差吸收器：将标题/段距/短列表折行/跑道扩容在单帧产生的离散目标阶跃转化为指数平滑曲线，
      // 纯满宽自然折行（rawDelta <= expectedAdvancePx）残差恒为 0，不增加任何稳态延迟。
      if (elapsedMs > 0) {
        if (this.prevRawServoTargetPx !== null) {
          const rawDelta = rawServoTargetPx - this.prevRawServoTargetPx;
          const refVelPxPerSec = Math.max(
            40,
            this.smoothedFeedForwardPxPerSec,
            charFeedForwardPxPerSec,
          );
          const expectedAdvancePx = Math.max(
            2.2,
            ((refVelPxPerSec * elapsedMs) / 1000) * 1.55,
          );
          if (rawDelta > expectedAdvancePx) {
            this.stepResidualPx = Math.min(
              360,
              this.stepResidualPx + (rawDelta - expectedAdvancePx),
            );
          } else if (rawDelta < -0.5) {
            this.stepResidualPx = Math.max(0, this.stepResidualPx + rawDelta);
          }
        }
        const speedRatio = clamp((input.speedCps - 200) / 800, 0, 1);
        const baseTauMs =
          FOLLOW_STEP_RESIDUAL_BASE_TAU_MS -
          (FOLLOW_STEP_RESIDUAL_BASE_TAU_MS - FOLLOW_STEP_RESIDUAL_FAST_TAU_MS) * speedRatio;
        const residualTauMs =
          this.stepResidualPx > maxLagPx ? Math.min(baseTauMs, 85) : baseTauMs;
        this.stepResidualPx *= Math.exp(-elapsedMs / residualTauMs);
        if (this.stepResidualPx < 0.05) {
          this.stepResidualPx = 0;
        }
      }
      this.prevRawServoTargetPx = rawServoTargetPx;
      const smoothedServoTargetPx = Math.max(0, rawServoTargetPx - this.stepResidualPx);

      // 上游吐字暂停（speedCps=0）且当前已处于跑道舒适带内时，28ms 指数柔和消速驻留，不再向上空滑或把高速残速带入 terminal
      const isPausedInRunway =
        desiredFeedForwardPxPerSec <= 0.5 && floorPx - this.positionPx <= maxLagPx * 1.35;
      if (isPausedInRunway) {
        const brakeDecay = Math.exp(-elapsedMs / 18);
        this.velocityPxPerSec *= brakeDecay;
        this.positionPx = Math.min(
          floorPx,
          this.positionPx + (this.velocityPxPerSec * elapsedMs) / 1000,
        );
      } else {
        const effectiveFeedForwardPxPerSec =
          this.smoothedFeedForwardPxPerSec * (phaseInfo ? phaseInfo.phaseSlope : 1);
        const servoStep = computeFollowServoStep(dtMs, {
          positionPx: this.positionPx,
          velocityPxPerSec: this.velocityPxPerSec,
          targetPx: smoothedServoTargetPx,
          floorPx,
          stiffnessFloorPx: Math.max(smoothedServoTargetPx, floorPx - this.stepResidualPx),
          feedForwardVelocityPxPerSec: effectiveFeedForwardPxPerSec,
          maxLagPx,
          settleMode: false,
        });
        this.positionPx = Math.min(floorPx, servoStep.positionPx);
        this.velocityPxPerSec = servoStep.velocityPxPerSec;
      }

      const lagAfter = Math.max(0, floorPx - this.positionPx);
      this.mode = lagAfter > maxLagPx || columnWidthChanged ? "spring" : "trajectory";

      // 仅当真实滞后越出跑道上界（且非普通段落/标题外边距跳变吸收期）才渐进施加吐字背压
      const overflowLag = Math.max(0, lagAfter - maxLagPx);
      if (overflowLag <= 2 && this.postNonProseGraceMs <= 0) {
        this.structuralJumpReliefMs = 0;
      }
      if (this.structuralJumpReliefMs > 0 || this.postNonProseGraceMs > 0) {
        this.updateRevealScale(1, dtMs);
      } else {
        const overflowCapacity = Math.max(36, maxLagPx * 0.85);
        this.updateRevealScale(
          computeFollowRevealScale(overflowLag, overflowCapacity),
          dtMs,
        );
      }
    }

    this.lastActualVelocityPxPerSec =
      elapsedMs > 0 ? Math.max(0, ((this.positionPx - prevPositionPx) * 1000) / elapsedMs) : 0;
    this.lastWrittenPx = this.positionPx;
    const lagPx = Math.max(0, floorPx - this.positionPx);
    return {
      scrollTopPx: this.positionPx,
      revealScale: this.revealScale,
      mode: this.mode,
      lagPx,
    };
  }
}
