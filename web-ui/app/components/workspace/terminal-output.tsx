import * as React from "react";
import { useTranslation } from "react-i18next";

import { CopyButton } from "~/components/ui/copy-button";
import { useClickActivatedScroll } from "~/hooks/use-click-activated-scroll";
import { useSmoothContainerFollow } from "~/hooks/use-smooth-container-follow";
import { cn } from "~/lib/utils";

// 终端输出块(工作区 M2-3,方案 §4.3/§4.5):bash 动作卡的流式输出区。
// 有界渲染纪律:流式期间只 slice 尾部 MAX_VISIBLE_LINES 行进普通 <pre>——
// 不进 Markdown/shiki 管线(终端输出无语法可言),每帧渲染成本与累计输出解耦。
// 限高+内滚动由通用提词器引擎平滑跟底(用户上滚/划选立即解钉且不误伤外层对话,回底自动恢复);全量看详情抽屉。
// 域4-5:hover 出复制按钮,复制全量原始输出(非截断后的 200 行窗口)。

const MAX_VISIBLE_LINES = 200;
const TERMINAL_TRAJECTORY_CONFIG = {
  runwayPx: 24,
  runwayGuardPx: 4,
  minLagFloorPx: 14,
  seedCharsPerLine: 64,
  seedLineHeightPx: 20,
} as const;

export function TerminalOutput({
  text,
  running,
  className,
}: {
  text: string;
  running?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("message");
  const [scrollerEl, setScrollerEl] = React.useState<HTMLElement | null>(null);
  const { scrollActive, containerProps, bodyActivateProps } = useClickActivatedScroll();

  const { visible, hiddenLines } = React.useMemo(() => {
    const lines = text.split("\n");
    if (lines.length <= MAX_VISIBLE_LINES) return { visible: text, hiddenLines: 0 };
    return {
      visible: lines.slice(lines.length - MAX_VISIBLE_LINES).join("\n"),
      hiddenLines: lines.length - MAX_VISIBLE_LINES,
    };
  }, [text]);

  useSmoothContainerFollow({
    scrollerEl,
    streaming: Boolean(running),
    enabled: true,
    userGestureEnabled: scrollActive,
    seedAtBottomOnMount: true,
    repinTolerancePx: 24,
    settleQuietMs: 450,
    trajectoryConfig: TERMINAL_TRAJECTORY_CONFIG,
  });

  return (
    <div {...containerProps} className={cn("group/terminal relative min-w-0 max-w-full", className)}>
      {hiddenLines > 0 ? (
        <div className="border-b border-border/40 bg-muted/30 px-3 py-1 text-mini text-muted-foreground">
          {t("workspace_tool.terminal_hidden_lines", { count: hiddenLines })}
        </div>
      ) : null}
      <div
        ref={setScrollerEl}
        {...bodyActivateProps}
        className={cn(
          "styled-scrollbar max-h-64 px-3 pt-2 pb-5 [scrollbar-gutter:stable]",
          scrollActive ? "overflow-auto overscroll-contain" : "overflow-hidden",
        )}
      >
        <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-5 text-foreground/90">
          {visible}
          {running ? <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-foreground/70 align-middle" /> : null}
        </pre>
      </div>
      {text ? (
        <CopyButton
          text={text}
          label={t("workspace_tool.copy_output")}
          copiedLabel={t("workspace_tool.copied")}
          className="absolute right-1.5 top-1.5 bg-background/80 opacity-0 shadow-sm backdrop-blur transition-opacity group-hover/terminal:opacity-100"
        />
      ) : null}
    </div>
  );
}
