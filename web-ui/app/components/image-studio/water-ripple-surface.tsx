import * as React from "react";
import { Sparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import type { ImageAspectRatio } from "~/components/image-studio/types";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { useTimelineActive } from "~/contexts/timeline-activity-context";
import { useElapsedSeconds } from "~/hooks/use-elapsed-since";
import { cn } from "~/lib/utils";

interface PointerWave {
  x: number;
  y: number;
  bornAt: number;
  strength: number;
}

const BUFFER_SIZE = 84;
// ~30fps:水波缓流视觉无异,高刷屏上大幅减少逐帧像素求解与纹理上传开销。
const MIN_RIPPLE_FRAME_INTERVAL_MS = 32;

function parseCssRgbTuple(raw: string, fallback: [number, number, number]): [number, number, number] {
  const m = raw.match(/rgba?\(\s*([0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
  if (m) {
    return [
      Math.min(255, Math.max(0, Math.round(Number(m[1])))),
      Math.min(255, Math.max(0, Math.round(Number(m[2])))),
      Math.min(255, Math.max(0, Math.round(Number(m[3])))),
    ];
  }
  const hex = raw.trim().replace(/^#/, "");
  if (hex.length === 6) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }
  return fallback;
}

/**
 * 谷歌 Gemini / Imagen 风格流体水波纹焦散渲染层：
 * - 以 84×84 低开销类型化像素缓冲实时求解多源同心水波干涉场 h(x,y,t) 与表面法线高光折射，
 *   由 GPU 双线性插值放大为丝滑的流体水面光影（单帧计算 < 0.2ms，零 WebGL 上下文丢失隐患）；
 * - 自动融合当前 RikkaHub 主题品牌色与柔和棱镜焦散色带，并支持鼠标划过水面时激起真实交互涟漪；
 * - 严格兼容 prefers-reduced-motion 与无头单测环境。
 */
export function WaterRippleCanvas({ className }: { className?: string }) {
  const timelineActive = useTimelineActive();
  const timelineActiveRef = React.useRef(timelineActive);
  timelineActiveRef.current = timelineActive;
  const ensureLoopRef = React.useRef<(() => void) | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const startMsRef = React.useRef<number>(0);
  const pointerWavesRef = React.useRef<PointerWave[]>([]);
  const lastSpawnRef = React.useRef<number>(0);

  React.useEffect(() => {
    ensureLoopRef.current?.();
  }, [timelineActive]);

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let ctx: CanvasRenderingContext2D | null;
    try {
      ctx = canvas.getContext("2d", { alpha: false });
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const checkReducedMotion = () =>
      document.documentElement.getAttribute("data-reduce-motion") === "true" ||
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    let reducedMotion = checkReducedMotion();
    let isIntersecting = true;
    let isDocVisible = typeof document === "undefined" || !document.hidden;

    canvas.width = BUFFER_SIZE;
    canvas.height = BUFFER_SIZE;
    const imageData = ctx.createImageData(BUFFER_SIZE, BUFFER_SIZE);
    const pixels = imageData.data;
    const heights = new Float32Array(BUFFER_SIZE * BUFFER_SIZE);

    const readThemePalette = () => {
      const root = document.documentElement;
      const isDark = root.classList.contains("dark");
      const probe = document.createElement("span");
      probe.style.color = "var(--ds-brand-primary)";
      probe.style.backgroundColor = "var(--ds-surface-300)";
      probe.style.display = "none";
      document.body.appendChild(probe);
      const computed = window.getComputedStyle(probe);
      const brand = parseCssRgbTuple(
        computed.color,
        isDark ? [118, 178, 152] : [45, 71, 57],
      );
      const base = parseCssRgbTuple(
        computed.backgroundColor,
        isDark ? [26, 30, 34] : [240, 237, 230],
      );
      probe.remove();

      const iris: [number, number, number] = isDark ? [130, 142, 238] : [132, 148, 236];
      const aqua: [number, number, number] = isDark ? [86, 194, 224] : [98, 196, 226];
      return { isDark, base, brand, iris, aqua };
    };

    let palette = readThemePalette();
    let rafId = 0;
    let lastDrawMs = -Infinity;
    const startMs = performance.now();
    startMsRef.current = startMs;

    const shouldAnimate = () =>
      !reducedMotion && isIntersecting && isDocVisible && timelineActiveRef.current;
    const ensureLoopState = () => {
      if (shouldAnimate()) {
        if (!rafId) rafId = window.requestAnimationFrame(renderFrame);
      } else if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    ensureLoopRef.current = ensureLoopState;

    const themeObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            palette = readThemePalette();
            const nextReduced = checkReducedMotion();
            if (nextReduced !== reducedMotion) {
              reducedMotion = nextReduced;
              ensureLoopState();
            }
          })
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-reduce-motion", "style"],
    });

    const intersectionObserver =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            isIntersecting = entry.isIntersecting;
            ensureLoopState();
          })
        : null;
    intersectionObserver?.observe(canvas);

    const handleVisibilityChange = () => {
      isDocVisible = !document.hidden;
      ensureLoopState();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const renderFrame = (nowMs: number) => {
      if (nowMs - lastDrawMs < MIN_RIPPLE_FRAME_INTERVAL_MS) {
        rafId = shouldAnimate() ? window.requestAnimationFrame(renderFrame) : 0;
        return;
      }
      lastDrawMs = nowMs;
      const t = (nowMs - startMs) * 0.001;
      const activePointerWaves = pointerWavesRef.current.filter(
        (w) => t - w.bornAt >= 0 && t - w.bornAt < 2.6,
      );
      pointerWavesRef.current = activePointerWaves;

      const s0x = 0.5 + 0.16 * Math.cos(t * 0.42);
      const s0y = 0.5 + 0.16 * Math.sin(t * 0.37);
      const s1x = 0.28 + 0.18 * Math.sin(t * 0.53 + 1.2);
      const s1y = 0.34 + 0.17 * Math.cos(t * 0.46 + 0.5);
      const s2x = 0.72 + 0.17 * Math.cos(t * 0.48 + 2.4);
      const s2y = 0.68 + 0.16 * Math.sin(t * 0.55 + 1.9);

      const inv = 1 / (BUFFER_SIZE - 1);
      for (let y = 0; y < BUFFER_SIZE; y++) {
        const ny = y * inv;
        const rowOffset = y * BUFFER_SIZE;
        for (let x = 0; x < BUFFER_SIZE; x++) {
          const nx = x * inv;

          const d0 = Math.hypot(nx - s0x, ny - s0y);
          const d1 = Math.hypot(nx - s1x, ny - s1y);
          const d2 = Math.hypot(nx - s2x, ny - s2y);

          let h =
            Math.cos(d0 * 24.0 - t * 3.8) * Math.exp(-d0 * 2.5) * 0.52 +
            Math.cos(d1 * 19.0 - t * 3.1 + 1.1) * Math.exp(-d1 * 2.8) * 0.36 +
            Math.cos(d2 * 21.0 - t * 3.4 + 2.3) * Math.exp(-d2 * 2.8) * 0.34;

          for (let i = 0; i < activePointerWaves.length; i++) {
            const pw = activePointerWaves[i]!;
            const age = t - pw.bornAt;
            const dist = Math.hypot(nx - pw.x, ny - pw.y);
            const waveFront = age * 0.42;
            const envelope = Math.exp(-Math.abs(dist - waveFront) * 9.5) * Math.exp(-age * 1.15);
            h += Math.cos((dist - waveFront) * 34.0) * envelope * pw.strength;
          }

          heights[rowOffset + x] = h;
        }
      }

      const { isDark, base, brand, iris, aqua } = palette;
      const specBoost = isDark ? 48 : 38;
      const tintStrength = isDark ? 0.32 : 0.22;

      for (let y = 0; y < BUFFER_SIZE; y++) {
        const ny = y * inv;
        const row = y * BUFFER_SIZE;
        const rowUp = Math.max(0, y - 1) * BUFFER_SIZE;
        const rowDown = Math.min(BUFFER_SIZE - 1, y + 1) * BUFFER_SIZE;

        for (let x = 0; x < BUFFER_SIZE; x++) {
          const nx = x * inv;
          const xLeft = Math.max(0, x - 1);
          const xRight = Math.min(BUFFER_SIZE - 1, x + 1);

          const h = heights[row + x]!;
          const dx = heights[row + xRight]! - heights[row + xLeft]!;
          const dy = heights[rowDown + x]! - heights[rowUp + x]!;

          const normalLight = dx * -0.68 + dy * -0.73;
          const caustic = Math.max(0, normalLight);
          const specular = Math.pow(Math.min(1, caustic * 1.45), 2.1) * specBoost;

          const wBrand = 0.5 + 0.5 * Math.sin(nx * 3.1 + ny * 2.2 + t * 0.7 + dx * 1.6);
          const wAqua = 0.5 + 0.5 * Math.cos(nx * 2.6 - ny * 3.0 - t * 0.62 + dy * 1.6);
          const wIris = 0.5 + 0.5 * Math.sin((nx + ny) * 2.8 - t * 0.52 + h * 0.8);
          const wSum = wBrand + wAqua + wIris + 0.001;

          const prismR = (brand[0] * wBrand + aqua[0] * wAqua + iris[0] * wIris) / wSum;
          const prismG = (brand[1] * wBrand + aqua[1] * wAqua + iris[1] * wIris) / wSum;
          const prismB = (brand[2] * wBrand + aqua[2] * wAqua + iris[2] * wIris) / wSum;

          const waveMix = Math.min(0.55, Math.max(0.05, tintStrength + h * 0.14 + caustic * 0.18));
          const shade = h * (isDark ? 12 : 10);

          const r = base[0] * (1 - waveMix) + prismR * waveMix + specular + shade;
          const g = base[1] * (1 - waveMix) + prismG * waveMix + specular + shade;
          const b = base[2] * (1 - waveMix) + prismB * waveMix + specular + shade;

          const pIdx = (row + x) * 4;
          pixels[pIdx] = r < 0 ? 0 : r > 255 ? 255 : r;
          pixels[pIdx + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
          pixels[pIdx + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
          pixels[pIdx + 3] = 255;
        }
      }

      ctx!.putImageData(imageData, 0, 0);
      rafId = 0;
      if (shouldAnimate()) {
        rafId = window.requestAnimationFrame(renderFrame);
      }
    };

    renderFrame(startMs);
    return () => {
      ensureLoopRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      themeObserver?.disconnect();
      intersectionObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const handlePointerMove = React.useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!startMsRef.current) return;
    const elapsedSec = (performance.now() - startMsRef.current) * 0.001;
    if (elapsedSec - lastSpawnRef.current < 0.085) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    lastSpawnRef.current = elapsedSec;
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    pointerWavesRef.current = [
      ...pointerWavesRef.current.slice(-5),
      { x, y, bornAt: elapsedSec, strength: 0.44 },
    ];
  }, []);

  return (
    <canvas
      ref={canvasRef}
      data-testid="google-water-ripple-canvas"
      onPointerMove={handlePointerMove}
      className={cn("block size-full object-cover", className)}
    />
  );
}

/**
 * 主画板生图等待图框：
 * - 锁定目标宽高比，底层流淌谷歌风格流体水波纹与同心矢量波环；
 * - 中央悬浮轻透磨砂信息胶囊（模型徽标、实时秒表、生成张数与一键取消）。
 */
export function WaterRippleWaitingFrame({
  aspectRatioNum,
  aspectRatioLabel,
  modelLabel,
  providerName,
  prompt,
  count = 1,
  startedAtIso,
  onCancel,
  className,
}: {
  aspectRatioNum: number;
  aspectRatioLabel?: ImageAspectRatio;
  modelLabel: string;
  providerName?: string;
  prompt: string;
  count?: number;
  startedAtIso?: string;
  onCancel?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const elapsedSeconds = useElapsedSeconds(startedAtIso, undefined);

  return (
    <div
      data-testid="water-ripple-waiting-frame"
      style={{ aspectRatio: `${aspectRatioNum}` }}
      className={cn(
        "relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-300)] shadow-[var(--ds-elevation-200)] select-none",
        className,
      )}
    >
      {/* 1. 底层流体水波焦散场（包含无头/降级纯 CSS 柔光底垫） */}
      <div
        aria-hidden="true"
        className="rk-water-caustic pointer-events-none absolute -inset-6 bg-[radial-gradient(circle_at_30%_28%,color-mix(in_srgb,var(--ds-brand-primary)_26%,transparent),transparent_58%),radial-gradient(circle_at_72%_68%,rgba(98,196,226,0.22),transparent_56%)]"
      />
      <WaterRippleCanvas className="absolute inset-0 opacity-95" />

      {/* 2. 三层高解析同心扩散水环（赋予 2K/4K 视网膜屏纤毫毕现的波峰边缘） */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        <span
          className="rk-water-ring absolute top-1/2 left-1/2 aspect-square w-[64%] rounded-full border border-white/35 dark:border-white/22"
          style={{ animationDelay: "0s" }}
        />
        <span
          className="rk-water-ring absolute top-1/2 left-1/2 aspect-square w-[64%] rounded-full border border-white/28 dark:border-white/18"
          style={{ animationDelay: "1.2s" }}
        />
        <span
          className="rk-water-ring absolute top-1/2 left-1/2 aspect-square w-[64%] rounded-full border border-white/22 dark:border-white/14"
          style={{ animationDelay: "2.4s" }}
        />
      </div>

      {/* 3. 中央温润高透状态卡片（零 font-mono，零动态画布顶层 backdrop-blur 每帧双重 Kawase 模糊开销） */}
      <div className="relative z-10 mx-4 flex max-w-sm flex-col items-center gap-2 rounded-[var(--ds-radius-lg)] bg-[var(--ds-canvas-status-surface)] px-5 py-4 text-center shadow-[var(--ds-elevation-200)]">
        <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs tabular-nums text-[var(--ds-text-secondary)]">
          <AIIcon name={modelLabel || providerName || "auto"} role="model" size={15} />
          <span className="max-w-44 truncate font-medium text-[var(--ds-text-primary)]">
            {modelLabel}
          </span>
          {aspectRatioLabel ? (
            <>
              <span aria-hidden="true" className="text-[var(--ds-text-tertiary)]">
                ·
              </span>
              <span className="inline-flex items-center gap-1">
                <AspectRatioGlyph ratio={aspectRatioLabel} className="size-3" />
                {aspectRatioLabel === "auto"
                  ? t("common:image_page.ratio_auto")
                  : aspectRatioLabel}
              </span>
            </>
          ) : null}
          {count > 1 ? (
            <>
              <span aria-hidden="true" className="text-[var(--ds-text-tertiary)]">
                ·
              </span>
              <span>{count}×</span>
            </>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5 text-compact font-medium tabular-nums text-[var(--ds-text-primary)]">
          <Sparkles className="size-3.5 animate-pulse text-[var(--ds-brand-primary)]" />
          <span>{t("common:image_page.generating_status")}</span>
          {elapsedSeconds !== null ? (
            <span className="text-xs font-normal text-[var(--ds-text-secondary)]">
              · {elapsedSeconds}s
            </span>
          ) : null}
        </div>

        {prompt ? (
          <p className="line-clamp-2 max-w-xs text-xs leading-relaxed text-[var(--ds-text-secondary)]">
            {prompt}
          </p>
        ) : null}

        {onCancel ? (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            onClick={onCancel}
            className="mt-0.5"
          >
            <X className="size-3" />
            <span>{t("common:image_page.cancel")}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 胶片缩略条 (56×56) 专用的零 JS 循环轻量水波纹指示块。
 */
export function WaterRippleMiniThumb({ className }: { className?: string }) {
  return (
    <div
      data-testid="water-ripple-mini-thumb"
      aria-hidden="true"
      className={cn(
        "relative size-full overflow-hidden bg-[var(--ds-surface-300)]",
        className,
      )}
    >
      <div className="rk-water-caustic absolute -inset-2 bg-[radial-gradient(circle_at_35%_35%,color-mix(in_srgb,var(--ds-brand-primary)_38%,transparent),transparent_62%),radial-gradient(circle_at_70%_70%,rgba(98,196,226,0.34),transparent_60%)]" />
      <span
        className="rk-water-ring absolute top-1/2 left-1/2 aspect-square w-[80%] rounded-full border border-white/45 dark:border-white/28"
        style={{ animationDuration: "2.4s" }}
      />
      <span
        className="rk-water-ring absolute top-1/2 left-1/2 aspect-square w-[80%] rounded-full border border-white/30 dark:border-white/18"
        style={{ animationDuration: "2.4s", animationDelay: "1.2s" }}
      />
    </div>
  );
}
