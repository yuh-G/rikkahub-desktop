import * as React from "react";

import { useActiveWallpaperMode } from "~/components/theme-provider";

/**
 * 全窗口自定义壁纸底壳（预烘焙高清柔焦层 + OKLCH 色相微透纱层）：
 * 主对话界面与图像创作工作室同源复用，保持跨路由 1:1 空间连续性。
 */
export const AppShellWallpaperUnderlay = React.memo(function AppShellWallpaperUnderlay() {
  const activeWallpaperMode = useActiveWallpaperMode();
  if (!activeWallpaperMode) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-clip"
    >
      <div
        className="absolute inset-0 bg-cover bg-center bg-no-repeat"
        style={{ backgroundImage: "var(--ds-wallpaper-underlay-image)" }}
      />
      <div
        className="absolute inset-0"
        style={{ background: "var(--ds-wallpaper-underlay-wash)" }}
      />
    </div>
  );
});

export interface WallpaperPaneStageUnderlayProps {
  /** 是否处于英雄欢迎态（新对话或空创作流），使用轻柔径向缓冲垫替代整面阅读纱层。 */
  readonly isHero: boolean;
  /** 当卡片级气泡自备缎光玻璃背板（如开启「显示助手气泡」）时关闭整列阅读纱层露出 100% 清晰原图。 */
  readonly clearStage?: boolean;
}

/**
 * 「通透画境」主卡高清背景层：
 * 通过 ResizeObserver 直接同步 DOM 几何坐标，使主浮卡内的清晰原图与外层全窗口毛玻璃底壳严格 1:1 像素对齐（零 React 重渲染、零顶边白雾漏光）。
 */
export const WallpaperPaneStageUnderlay = React.memo(function WallpaperPaneStageUnderlay({
  isHero,
  clearStage = false,
}: WallpaperPaneStageUnderlayProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const sharpImgRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const box = containerRef.current;
    const img = sharpImgRef.current;
    if (!box || !img) return;

    const shell = box.closest("[data-app-shell]") as HTMLElement | null;
    const syncGeometry = () => {
      const boxRect = box.getBoundingClientRect();
      const shellRect = shell
        ? shell.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      if (shellRect.width <= 0 || shellRect.height <= 0) return;
      img.style.width = `${shellRect.width.toFixed(2)}px`;
      img.style.height = `${shellRect.height.toFixed(2)}px`;
      img.style.left = `${(shellRect.left - boxRect.left).toFixed(2)}px`;
      img.style.top = `${(shellRect.top - boxRect.top).toFixed(2)}px`;
    };

    syncGeometry();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncGeometry) : null;
    ro?.observe(box);
    if (shell) ro?.observe(shell);
    window.addEventListener("resize", syncGeometry);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncGeometry);
    };
  }, []);

  const overlayBg = isHero
    ? "var(--ds-wallpaper-hero-cushion)"
    : clearStage
      ? "transparent"
      : "var(--ds-wallpaper-reading-scrim)";

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-clip"
    >
      <div
        ref={sharpImgRef}
        className="absolute inset-0 bg-cover bg-center bg-no-repeat"
        style={{ backgroundImage: "var(--ds-wallpaper-pane-image)" }}
      />
      <div
        className="absolute inset-0"
        style={{ background: overlayBg }}
      />
    </div>
  );
});
