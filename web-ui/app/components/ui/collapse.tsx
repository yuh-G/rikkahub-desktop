// 高度展开/收起的统一实现:grid-template-rows 0fr↔1fr 插值(无需测量高度、可中途反向)。
// 展开 base、收起 fast,同一条 soft 曲线;与 chevron 用同一组时长。
//
// 收起后默认卸载内容(终端输出、长译文这类大子树收起时不该留在 DOM 里),所以挂载节奏是:
// 展开 = 先以 0fr 挂上 → 下一帧切 1fr;收起 = 先过渡到 0fr → transitionend 再卸载。
// 首次挂载就是展开态时不播动画(历史消息滚回视口重挂载,不能每次都"长出来")。

import * as React from "react";

import { cn } from "~/lib/utils";

const COLLAPSE_FALLBACK_MS = 400;

export function Collapse({
  open,
  children,
  className,
  innerClassName,
  keepMounted = false,
}: {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  innerClassName?: string;
  /** 收起后保留 DOM(内容很小、或需要保留内部状态时)。 */
  keepMounted?: boolean;
}) {
  const [mounted, setMounted] = React.useState(open);
  const [expanded, setExpanded] = React.useState(open);
  const fallbackRef = React.useRef<number>(0);
  // 首次挂载什么都不排:长会话滚动时每个代码块/工具卡都会挂载一次,不能各自排两帧 rAF。
  const prevOpenRef = React.useRef(open);

  React.useLayoutEffect(() => {
    if (prevOpenRef.current === open) return undefined;
    prevOpenRef.current = open;
    window.clearTimeout(fallbackRef.current);
    if (open) {
      setMounted(true);
      // 等 0fr 那一帧真的画出来再切 1fr,否则浏览器会把两次样式合并,直接跳到展开态。
      const frame = requestAnimationFrame(() => {
        requestAnimationFrame(() => setExpanded(true));
      });
      return () => cancelAnimationFrame(frame);
    }
    setExpanded(false);
    if (!keepMounted) {
      // transitionend 不来(元素不可见、被虚拟列表回收)时的兜底,防止一直挂着。
      fallbackRef.current = window.setTimeout(() => setMounted(false), COLLAPSE_FALLBACK_MS);
    }
    return undefined;
  }, [open, keepMounted]);

  React.useEffect(() => () => window.clearTimeout(fallbackRef.current), []);

  if (!mounted && !keepMounted) return null;

  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] ease-(--ds-ease-soft)",
        expanded ? "duration-(--ds-duration-base)" : "duration-(--ds-duration-fast)",
        className,
      )}
      style={{ gridTemplateRows: expanded ? "1fr" : "0fr" }}
      inert={!open || undefined}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget || open || keepMounted) return;
        window.clearTimeout(fallbackRef.current);
        setMounted(false);
      }}
    >
      <div className={cn("min-h-0 overflow-hidden", innerClassName)}>{children}</div>
    </div>
  );
}
