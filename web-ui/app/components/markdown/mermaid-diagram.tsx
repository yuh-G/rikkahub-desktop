import * as React from "react";
import { Check, Copy, Minus, Plus, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useResolvedThemeMode, useTheme } from "~/components/theme-provider";
import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";

// 本地离线、明暗与多主题自适应的 Mermaid 矢量图表渲染器:
// 1. 动态懒加载本地 mermaid 包,零在线 esm.sh CDN 依赖(离线/内网桌面端 100% 可用),首屏包体积零膨胀;
// 2. securityLevel 锁死 "strict",内联 SVG 零脚本注入风险;
// 3. 单次离屏批量采样 + 1x1 Canvas 2D 归一化当前主题的 --ds-* 变量(兼容 oklch / color-mix / 自定义主题)
//    为标准 #rrggbb 十六进制色值,消除暗色模式下刺眼的 #ffffff 白底 iframe;
// 4. 串行队列执行 initialize + render,配合 64 条有界 LRU 同步 SVG 缓存,使流式封口晋升、虚拟列表滚动
//    与右侧工作台全屏检视重挂载均在 0ms 同步命中直出、零加载闪烁。

let mermaidRenderQueue: Promise<unknown> = Promise.resolve();
let colorProbeCanvasCtx: CanvasRenderingContext2D | null = null;
let mermaidUidCounter = 0;

const MERMAID_SVG_CACHE_LIMIT = 64;
const MERMAID_HEIGHT_CACHE_LIMIT = 256;
const mermaidSvgCache = new Map<string, string>();
const mermaidHeightCache = new Map<string, number>();
const lastPaletteSignatureByTheme = new Map<string, string>();
const cachedPaletteByTheme = new Map<string, MermaidPalette>();

function rememberMermaidHeight(source: string, heightPx: number): void {
  if (!source || !(heightPx > 0)) return;
  const clamped = Math.min(420, Math.max(200, Math.round(heightPx)));
  if (mermaidHeightCache.has(source)) {
    mermaidHeightCache.delete(source);
  } else if (mermaidHeightCache.size >= MERMAID_HEIGHT_CACHE_LIMIT) {
    const oldest = mermaidHeightCache.keys().next().value;
    if (typeof oldest === "string") {
      mermaidHeightCache.delete(oldest);
    }
  }
  mermaidHeightCache.set(source, clamped);
}

function readMermaidSvgCache(key: string): string | null {
  const cached = mermaidSvgCache.get(key);
  if (!cached) return null;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, cached);
  return cached;
}

function writeMermaidSvgCache(key: string, svg: string): void {
  if (mermaidSvgCache.has(key)) {
    mermaidSvgCache.delete(key);
  } else if (mermaidSvgCache.size >= MERMAID_SVG_CACHE_LIMIT) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (typeof oldest === "string") {
      mermaidSvgCache.delete(oldest);
    }
  }
  mermaidSvgCache.set(key, svg);
}

function toHexColor(computed: string, fallbackHex: string): string {
  if (!computed) return fallbackHex;
  if (!colorProbeCanvasCtx && typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    colorProbeCanvasCtx = canvas.getContext("2d");
  }
  const ctx = colorProbeCanvasCtx;
  if (!ctx) return fallbackHex;
  try {
    ctx.fillStyle = fallbackHex;
    ctx.fillStyle = computed;
    const normalized = ctx.fillStyle;
    if (/^#[0-9a-fA-F]{6}$/.test(normalized)) {
      return normalized;
    }
    const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(normalized);
    if (match) {
      const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
      return `#${toHex(Number(match[1]))}${toHex(Number(match[2]))}${toHex(Number(match[3]))}`;
    }
  } catch {
    // ignore invalid color expression
  }
  return fallbackHex;
}

interface MermaidPalette {
  isDark: boolean;
  bg: string;
  nodeBg: string;
  clusterBg: string;
  textPrimary: string;
  textSecondary: string;
  brand: string;
  border: string;
  fontFamily: string;
}

function paletteSignatureOf(palette: MermaidPalette): string {
  return [
    palette.isDark ? "1" : "0",
    palette.bg,
    palette.nodeBg,
    palette.clusterBg,
    palette.textPrimary,
    palette.textSecondary,
    palette.brand,
    palette.border,
  ].join("|");
}

function readDomThemeSignature(fallbackDark: boolean, fallbackTheme: string): string {
  if (typeof document === "undefined") {
    return `${fallbackDark ? "dark" : "light"}:${fallbackTheme}`;
  }
  const root = document.documentElement;
  return `${root.classList.contains("dark") ? "dark" : "light"}:${root.dataset.theme ?? "default"}`;
}

/** 单次离屏容器批量采样 7 个 CSS 变量,把原先 7 次独立 DOM 插入 + getComputedStyle 强制回流压为 1 次。 */
function readActiveMermaidPalette(isDark: boolean): MermaidPalette {
  const specs: Array<[string, string]> = [
    ["var(--ds-code-bg)", isDark ? "#191c1b" : "#f2efe8"],
    [isDark ? "var(--ds-surface-300)" : "var(--ds-surface-100)", isDark ? "#262a28" : "#ffffff"],
    ["var(--ds-surface-200)", isDark ? "#1e211f" : "#faf9f5"],
    ["var(--ds-text-primary)", isDark ? "#ebedea" : "#1c1e1d"],
    ["var(--ds-text-secondary)", isDark ? "#9da7a0" : "#5e6861"],
    ["var(--ds-brand-primary)", isDark ? "#78ba98" : "#2d4739"],
    [
      isDark
        ? "color-mix(in srgb, var(--ds-text-primary) 24%, var(--ds-surface-300))"
        : "color-mix(in srgb, var(--ds-text-primary) 20%, var(--ds-surface-100))",
      isDark ? "#4a534e" : "#c7c5bd",
    ],
  ];

  if (typeof window === "undefined" || typeof document === "undefined") {
    return {
      isDark,
      bg: specs[0]![1],
      nodeBg: specs[1]![1],
      clusterBg: specs[2]![1],
      textPrimary: specs[3]![1],
      textSecondary: specs[4]![1],
      brand: specs[5]![1],
      border: specs[6]![1],
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
    };
  }

  let resolvedHex = specs.map(([, fallback]) => fallback);
  let fontFamily = "ui-sans-serif, system-ui, sans-serif";
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;contain:strict;";
  try {
    const probes = specs.map(([expr]) => {
      const span = document.createElement("span");
      span.style.color = expr;
      host.appendChild(span);
      return span;
    });
    document.body.appendChild(host);
    const computedColors = probes.map((span) => window.getComputedStyle(span).color);
    fontFamily =
      window.getComputedStyle(document.documentElement).fontFamily ||
      "ui-sans-serif, system-ui, sans-serif";
    resolvedHex = computedColors.map((color, idx) => toHexColor(color, specs[idx]![1]));
  } catch {
    // keep fallbacks
  } finally {
    host.remove();
  }

  return {
    isDark,
    bg: resolvedHex[0]!,
    nodeBg: resolvedHex[1]!,
    clusterBg: resolvedHex[2]!,
    textPrimary: resolvedHex[3]!,
    textSecondary: resolvedHex[4]!,
    brand: resolvedHex[5]!,
    border: resolvedHex[6]!,
    fontFamily,
  };
}

async function renderMermaidSvgQueued(source: string, palette: MermaidPalette): Promise<string> {
  const job = mermaidRenderQueue.then(async () => {
    const mod = await import("mermaid");
    const mermaid = mod.default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: "base",
      fontFamily: palette.fontFamily,
      themeVariables: {
        darkMode: palette.isDark,
        background: palette.bg,
        primaryColor: palette.nodeBg,
        primaryTextColor: palette.textPrimary,
        primaryBorderColor: palette.brand,
        secondaryColor: palette.clusterBg,
        secondaryTextColor: palette.textPrimary,
        secondaryBorderColor: palette.border,
        tertiaryColor: palette.clusterBg,
        tertiaryTextColor: palette.textPrimary,
        tertiaryBorderColor: palette.border,
        lineColor: palette.textSecondary,
        textColor: palette.textPrimary,
        mainBkg: palette.nodeBg,
        nodeBorder: palette.brand,
        clusterBkg: palette.clusterBg,
        clusterBorder: palette.border,
        titleColor: palette.textPrimary,
        edgeLabelBackground: palette.bg,
        actorBkg: palette.nodeBg,
        actorBorder: palette.brand,
        actorTextColor: palette.textPrimary,
        actorLineColor: palette.textSecondary,
        signalColor: palette.textPrimary,
        signalTextColor: palette.textPrimary,
        labelBoxBkgColor: palette.nodeBg,
        labelBoxBorderColor: palette.border,
        labelTextColor: palette.textPrimary,
        loopTextColor: palette.textSecondary,
        noteBkgColor: palette.clusterBg,
        noteTextColor: palette.textPrimary,
        noteBorderColor: palette.border,
      },
    });

    const renderId = `rk-mermaid-${++mermaidUidCounter}`;
    const host =
      typeof document !== "undefined"
        ? (() => {
            const el = document.createElement("div");
            el.style.cssText =
              "position:fixed;left:-9999px;top:0;width:1024px;height:768px;visibility:hidden;pointer-events:none;overflow:hidden;";
            document.body.appendChild(el);
            return el;
          })()
        : undefined;
    try {
      const result = await mermaid.render(renderId, source.trim(), host);
      return result.svg;
    } finally {
      host?.remove();
      if (typeof document !== "undefined") {
        document.getElementById(`d${renderId}`)?.remove();
        document.getElementById(`i${renderId}`)?.remove();
        document.getElementById(renderId)?.remove();
        // Mermaid 内部 createTooltip() 会在 body 末尾残留 position:absolute 的 .mermaidTooltip，
        // drawSimpleText() 在 getBBox 抛错时还会在 body 末尾泄漏无 id 的临时 <svg>，统一清理不污染文档流。
        document
          .querySelectorAll("body > .mermaidTooltip, body > #cy, body > svg:not([id]):not([class])")
          .forEach((node) => node.remove());
      }
    }
  });

  mermaidRenderQueue = job.catch(() => undefined);
  return job;
}

export interface MermaidDiagramProps {
  code: string;
  /** fullHeight: 右侧工作台全高检视模式(默认直接支持滚轮缩放与自由拖拽平移)。 */
  fullHeight?: boolean;
  /** 内联卡片是否已被点击激活交互(未激活时不挂非被动 wheel 监听器，保持外层卡片合成线程顺滑滚动)。 */
  interactive?: boolean;
  className?: string;
}

export function MermaidDiagram({
  code,
  fullHeight = false,
  interactive = false,
  className,
}: MermaidDiagramProps) {
  const { t } = useTranslation("markdown");
  const { colorTheme } = useTheme();
  const resolvedMode = useResolvedThemeMode();
  const trimmedCode = code.trim();

  const lookupSyncCachedSvg = React.useCallback(
    (source: string): string | null => {
      if (!source) return null;
      const domSig = readDomThemeSignature(resolvedMode === "dark", colorTheme);
      const palSig = lastPaletteSignatureByTheme.get(domSig);
      if (!palSig) return null;
      return readMermaidSvgCache(`${palSig}\0${source}`);
    },
    [colorTheme, resolvedMode],
  );

  const [svg, setSvg] = React.useState<string | null>(() => lookupSyncCachedSvg(trimmedCode));
  const [error, setError] = React.useState<string | null>(null);
  const [scale, setScale] = React.useState(1);
  const [offset, setOffset] = React.useState({ x: 0, y: 0 });
  const [dragging, setDragging] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const viewportRef = React.useRef<HTMLDivElement | null>(null);
  const copyTimerRef = React.useRef<number>(0);
  const dragOriginRef = React.useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  // 监听 <html class="light|dark" data-theme="..."> 的真实主题签名变化:
  // 忽略 .rk-theme-switching 瞬态过渡类的增删,杜绝每次切主题触发两轮 mermaid.render()。
  const [domThemeEpoch, setDomThemeEpoch] = React.useState(0);
  React.useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    let prevSig = `${root.classList.contains("dark")}:${root.dataset.theme ?? ""}`;
    const observer = new MutationObserver(() => {
      const nextSig = `${root.classList.contains("dark")}:${root.dataset.theme ?? ""}`;
      if (nextSig !== prevSig) {
        prevSig = nextSig;
        cachedPaletteByTheme.clear();
        setDomThemeEpoch((n) => n + 1);
      }
    });
    observer.observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    return () => {
      window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  React.useEffect(() => {
    if (!trimmedCode) {
      setSvg(null);
      setError(null);
      return;
    }

    const syncHit = lookupSyncCachedSvg(trimmedCode);
    if (syncHit) {
      setSvg(syncHit);
      setError(null);
    }

    let cancelled = false;
    let timerId = 0;
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      const isDarkNow =
        typeof document !== "undefined"
          ? document.documentElement.classList.contains("dark")
          : resolvedMode === "dark";
      const domSig = readDomThemeSignature(isDarkNow, colorTheme);
      let palette = cachedPaletteByTheme.get(domSig);
      if (!palette) {
        palette = readActiveMermaidPalette(isDarkNow);
        cachedPaletteByTheme.set(domSig, palette);
      }
      const palSig = paletteSignatureOf(palette);
      lastPaletteSignatureByTheme.set(domSig, palSig);
      const cacheKey = `${palSig}\0${trimmedCode}`;
      const exactCached = readMermaidSvgCache(cacheKey);
      if (exactCached) {
        setSvg(exactCached);
        setError(null);
        return;
      }

      // 将 Mermaid 语法解析与 Dagre 排版让出当前 rAF 绘制帧，保证正文中块封口即时渲染时不挤占下方文字的 120Hz 吐字预算
      const activePalette = palette;
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        void renderMermaidSvgQueued(trimmedCode, activePalette)
          .then((renderedSvg) => {
            writeMermaidSvgCache(cacheKey, renderedSvg);
            if (cancelled) return;
            setSvg(renderedSvg);
            setError(null);
          })
          .catch((err) => {
            if (cancelled) return;
            setError(err instanceof Error ? err.message : String(err));
          });
      }, 0);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (timerId) window.clearTimeout(timerId);
    };
    // domThemeEpoch 由 MutationObserver 在根 DOM 主题类真正落盘后驱动,避免子组件先于 ThemeProvider 采样旧色板
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmedCode, domThemeEpoch]);

  const clampScale = React.useCallback(
    (next: number) => Math.min(3, Math.max(0.4, Number(next.toFixed(2)))),
    [],
  );

  // React 合成 onWheel 默认是 passive 监听器,调用 preventDefault() 既报错又无法阻止外层会话滚动。
  // 内联未点击激活时绝不挂载 passive:false 监听器，确保鼠标掠过图表滚轮滑动外层思维链/会话 100% 走合成线程。
  React.useEffect(() => {
    const el = viewportRef.current;
    if (!el || !svg || error || (!fullHeight && !interactive)) return;
    const onWheel = (event: WheelEvent) => {
      if (!fullHeight && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.12 : -0.12;
      setScale((prev) => clampScale(prev + delta));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [clampScale, error, fullHeight, interactive, svg]);

  const resetView = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("[data-mermaid-toolbar]")) return;
    dragOriginRef.current = {
      x: event.clientX,
      y: event.clientY,
      ox: offset.x,
      oy: offset.y,
    };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag) return;
    setOffset({
      x: drag.ox + (event.clientX - drag.x),
      y: drag.oy + (event.clientY - drag.y),
    });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragOriginRef.current) return;
    dragOriginRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleCopySvg = () => {
    if (!svg) return;
    void copyTextToClipboard(svg).then(() => {
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    });
  };

  React.useLayoutEffect(() => {
    if (fullHeight || !svg || error) return;
    const el = viewportRef.current;
    if (el && el.offsetHeight > 0) {
      rememberMermaidHeight(trimmedCode, el.offsetHeight);
    }
  }, [error, fullHeight, svg, trimmedCode]);

  if (error) {
    return (
      <div className={cn("space-y-2 p-4", className)}>
        <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-danger-bg)] px-3 py-2 text-xs text-[var(--ds-danger)]">
          <div className="font-medium">{t("mermaid.render_failed")}</div>
          <div className="mt-0.5 break-words opacity-85">{error}</div>
        </div>
        <pre className="overflow-x-auto rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3 font-mono text-xs leading-5 text-[var(--ds-text-secondary)]">
          {code}
        </pre>
      </div>
    );
  }

  if (!svg) {
    const rememberedHeight = !fullHeight ? mermaidHeightCache.get(trimmedCode) : undefined;
    return (
      <div
        style={rememberedHeight ? { minHeight: `${rememberedHeight}px` } : undefined}
        className={cn(
          "flex items-center justify-center p-8 text-xs text-[var(--ds-text-tertiary)]",
          fullHeight ? "h-full" : "min-h-[200px]",
          className,
        )}
      >
        {t("code_block.preview_loading")}
      </div>
    );
  }

  return (
    <div
      ref={viewportRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={cn(
        "group/mermaid relative overflow-hidden select-none [contain:content]",
        fullHeight ? "h-full w-full" : "min-h-[200px] max-h-[420px] w-full",
        dragging ? "cursor-grabbing" : "cursor-grab",
        className,
      )}
    >
      <div
        data-mermaid-toolbar=""
        className="absolute top-2.5 right-2.5 z-10 flex items-center gap-0.5 rounded-full bg-[var(--ds-surface-elevated)]/92 p-0.5 shadow-[var(--ds-elevation-100)] opacity-0 backdrop-blur-xs transition-opacity duration-150 group-hover/mermaid:opacity-100 focus-within:opacity-100"
      >
        <button
          type="button"
          aria-label={t("mermaid.zoom_out")}
          onClick={() => setScale((s) => clampScale(s - 0.15))}
          className="inline-flex size-6 items-center justify-center rounded-full text-[var(--ds-icon)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
        >
          <Minus className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label={t("mermaid.reset_view")}
          onClick={resetView}
          className="inline-flex h-6 items-center gap-1 rounded-full px-1.5 text-mini font-medium tabular-nums text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
        >
          <span>{Math.round(scale * 100)}%</span>
          {(scale !== 1 || offset.x !== 0 || offset.y !== 0) ? <RotateCcw className="size-3" /> : null}
        </button>
        <button
          type="button"
          aria-label={t("mermaid.zoom_in")}
          onClick={() => setScale((s) => clampScale(s + 0.15))}
          className="inline-flex size-6 items-center justify-center rounded-full text-[var(--ds-icon)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
        >
          <Plus className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label={t("mermaid.copy_svg")}
          onClick={handleCopySvg}
          className="inline-flex size-6 items-center justify-center rounded-full text-[var(--ds-icon)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
        >
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </button>
      </div>

      <div
        className={cn(
          "flex items-center justify-center p-5 [&_svg]:max-w-full [&_svg]:h-auto",
          fullHeight ? "min-h-full" : "min-h-[200px]",
        )}
        style={{
          transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
          transformOrigin: "center center",
        }}
        // Mermaid securityLevel="strict" 下由本地引擎生成的纯矢量 SVG
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  );
}
