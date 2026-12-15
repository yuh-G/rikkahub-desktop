import * as React from "react";
import { Check, Copy, Minus, Plus, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useResolvedThemeMode, useTheme } from "~/components/theme-provider";
import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";

// 本地离线、明暗与多主题自适应的 Mermaid 矢量图表渲染器:
// 1. 动态懒加载本地 mermaid 包,零在线 esm.sh CDN 依赖(离线/内网桌面端 100% 可用),首屏包体积零膨胀;
// 2. securityLevel 锁死 "strict",内联 SVG 零脚本注入风险;
// 3. 经浏览器计算样式 + 1x1 Canvas 2D 归一化当前主题的 --ds-* 变量(兼容 oklch / color-mix / 自定义主题)
//    为标准 #rrggbb 十六进制色值,消除暗色模式下刺眼的 #ffffff 白底 iframe;
// 4. 串行队列执行 initialize + render,防止同页多张图并发篡改 Mermaid 单例配置与临时 DOM 节点。

let mermaidRenderQueue: Promise<unknown> = Promise.resolve();
let colorProbeCanvasCtx: CanvasRenderingContext2D | null = null;
let mermaidUidCounter = 0;

function normalizeCssColorToHex(cssExpr: string, fallbackHex: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return fallbackHex;
  }
  try {
    const probe = document.createElement("span");
    probe.style.color = cssExpr;
    probe.style.display = "none";
    document.body.appendChild(probe);
    const computed = window.getComputedStyle(probe).color;
    probe.remove();

    if (!colorProbeCanvasCtx) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      colorProbeCanvasCtx = canvas.getContext("2d");
    }
    const ctx = colorProbeCanvasCtx;
    if (!ctx || !computed) return fallbackHex;
    ctx.fillStyle = fallbackHex;
    ctx.fillStyle = computed;
    const normalized = ctx.fillStyle;
    if (/^#[0-9a-fA-F]{6}$/.test(normalized)) {
      return normalized;
    }
    // rgba(...) -> 用 1x1 像素叠在黑/白底上采样回不透明 #rrggbb
    const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(normalized);
    if (match) {
      const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
      return `#${toHex(Number(match[1]))}${toHex(Number(match[2]))}${toHex(Number(match[3]))}`;
    }
    return fallbackHex;
  } catch {
    return fallbackHex;
  }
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

function readActiveMermaidPalette(isDark: boolean): MermaidPalette {
  const bg = normalizeCssColorToHex("var(--ds-code-bg)", isDark ? "#191c1b" : "#f2efe8");
  const nodeBg = normalizeCssColorToHex(
    isDark ? "var(--ds-surface-300)" : "var(--ds-surface-100)",
    isDark ? "#262a28" : "#ffffff",
  );
  const clusterBg = normalizeCssColorToHex(
    "var(--ds-surface-200)",
    isDark ? "#1e211f" : "#faf9f5",
  );
  const textPrimary = normalizeCssColorToHex(
    "var(--ds-text-primary)",
    isDark ? "#ebedea" : "#1c1e1d",
  );
  const textSecondary = normalizeCssColorToHex(
    "var(--ds-text-secondary)",
    isDark ? "#9da7a0" : "#5e6861",
  );
  const brand = normalizeCssColorToHex(
    "var(--ds-brand-primary)",
    isDark ? "#78ba98" : "#2d4739",
  );
  const border = normalizeCssColorToHex(
    isDark ? "color-mix(in srgb, var(--ds-text-primary) 24%, var(--ds-surface-300))" : "color-mix(in srgb, var(--ds-text-primary) 20%, var(--ds-surface-100))",
    isDark ? "#4a534e" : "#c7c5bd",
  );
  const fontFamily =
    typeof window !== "undefined"
      ? window.getComputedStyle(document.documentElement).fontFamily || "ui-sans-serif, system-ui, sans-serif"
      : "ui-sans-serif, system-ui, sans-serif";

  return {
    isDark,
    bg,
    nodeBg,
    clusterBg,
    textPrimary,
    textSecondary,
    brand,
    border,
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
    try {
      const result = await mermaid.render(renderId, source.trim());
      return result.svg;
    } finally {
      if (typeof document !== "undefined") {
        document.getElementById(`d${renderId}`)?.remove();
        document.getElementById(renderId)?.remove();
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
  className?: string;
}

export function MermaidDiagram({ code, fullHeight = false, className }: MermaidDiagramProps) {
  const { t } = useTranslation("markdown");
  const { colorTheme } = useTheme();
  const resolvedMode = useResolvedThemeMode();

  const [svg, setSvg] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [scale, setScale] = React.useState(1);
  const [offset, setOffset] = React.useState({ x: 0, y: 0 });
  const [dragging, setDragging] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const dragOriginRef = React.useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  // 监听 <html class="light|dark" data-theme="..."> 的真实 DOM 属性提交(而非仅依赖子组件 useEffect):
  // React 子组件 useEffect 早于父级 ThemeProvider 的 useEffect 执行,同步读取计算样式会拿到切换前的旧类;
  // 用 MutationObserver + rAF 确保一定在新主题/明暗类已落到 html 根元素后再采样 --ds-* 色板并重绘 SVG。
  const [domThemeEpoch, setDomThemeEpoch] = React.useState(0);
  React.useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      setDomThemeEpoch((n) => n + 1);
    });
    observer.observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    const trimmed = code.trim();
    if (!trimmed) {
      setSvg(null);
      setError(null);
      return;
    }

    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      const isDarkNow =
        typeof document !== "undefined"
          ? document.documentElement.classList.contains("dark")
          : resolvedMode === "dark";
      const palette = readActiveMermaidPalette(isDarkNow);

      void renderMermaidSvgQueued(trimmed, palette)
        .then((renderedSvg) => {
          if (cancelled) return;
          setSvg(renderedSvg);
          setError(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : String(err));
        });
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [code, colorTheme, resolvedMode, domThemeEpoch]);

  const clampScale = (next: number) => Math.min(3, Math.max(0.4, Number(next.toFixed(2))));

  const resetView = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (!fullHeight && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.12 : -0.12;
    setScale((prev) => clampScale(prev + delta));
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
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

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
    return (
      <div
        className={cn(
          "flex items-center justify-center p-8 text-xs text-[var(--ds-text-tertiary)]",
          fullHeight ? "h-full" : "min-h-[180px]",
          className,
        )}
      >
        {t("code_block.preview_loading")}
      </div>
    );
  }

  return (
    <div
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={cn(
        "group/mermaid relative overflow-hidden select-none",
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
          className="inline-flex h-6 items-center gap-1 rounded-full px-1.5 text-[0.6875rem] font-medium tabular-nums text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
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
