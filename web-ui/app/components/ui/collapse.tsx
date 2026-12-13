// 高度展开/收起的统一实现:grid-template-rows 0fr↔1fr 插值(无需测量高度、可中途反向)。
// 展开 200ms (--ds-duration-expand)、收起 160ms (--ds-duration-collapse),走 --ds-ease-expand 首帧零迟滞曲线。
//
// 收起后默认卸载内容(终端输出、长译文、历史思考这类大子树收起时不该留在 DOM 里),挂载节奏是:
// 展开 = 先以 0fr 挂上 → 下一帧切 1fr;收起 = 先过渡到 0fr → transitionend 再卸载。
// 首次挂载不播动画也不排任何帧(长会话滚动时每个代码块/工具卡都会挂载一次)。
// 完全展开后放开 overflow,贴边按钮的焦点环、阴影不被裁掉;动起来时再收回。

import * as React from "react";

import { MOTION_DURATION_MS, prefersReducedMotion } from "~/lib/motion";
import { cn } from "~/lib/utils";

const COLLAPSE_FALLBACK_MS = MOTION_DURATION_MS.collapse + 120;

export function Collapse({
  open,
  children,
  className,
  innerClassName,
  keepMounted = false,
  animateOnMount = false,
}: {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  innerClassName?: string;
  /** 收起后保留 DOM(内容很小、或需要保留内部状态时)。 */
  keepMounted?: boolean;
  /** 流式动态新插入且初始 open=true 时，从 0fr 平滑过渡至 1fr 而非首帧硬撑开；静态历史挂载保持默认 false 0ms 直出。 */
  animateOnMount?: boolean;
}) {
  const shouldAnimateInitialOpen =
    open && animateOnMount && typeof window !== "undefined" && !prefersReducedMotion();
  const [mounted, setMounted] = React.useState(open);
  const [expanded, setExpanded] = React.useState(() => (shouldAnimateInitialOpen ? false : open));
  // 停在完全展开态(过渡已结束):此时才放开 overflow。
  const [settled, setSettled] = React.useState(() => (shouldAnimateInitialOpen ? false : open));
  const fallbackRef = React.useRef<number>(0);
  const prevOpenRef = React.useRef(open);
  const mountedRef = React.useRef(mounted);
  mountedRef.current = mounted;
  const expandedRef = React.useRef(expanded);
  expandedRef.current = expanded;
  const didScheduleMountAnimRef = React.useRef(false);

  React.useLayoutEffect(() => {
    if (prevOpenRef.current === open) {
      if (!didScheduleMountAnimRef.current && open && !expandedRef.current) {
        didScheduleMountAnimRef.current = true;
        if (prefersReducedMotion()) {
          setExpanded(true);
          setSettled(true);
          return undefined;
        }
        let inner = 0;
        const outer = requestAnimationFrame(() => {
          inner = requestAnimationFrame(() => setExpanded(true));
        });
        return () => {
          cancelAnimationFrame(outer);
          cancelAnimationFrame(inner);
        };
      }
      return undefined;
    }
    prevOpenRef.current = open;
    window.clearTimeout(fallbackRef.current);
    setSettled(false);
    if (open) {
      if (prefersReducedMotion()) {
        setMounted(true);
        setExpanded(true);
        setSettled(true);
        return undefined;
      }
      // 收起途中又点开:元素还在,直接反向,从当前高度接上。
      if (mountedRef.current || keepMounted) {
        setExpanded(true);
        return undefined;
      }
      setMounted(true);
      // 等 0fr 那一帧真的画出来再切 1fr,否则浏览器会把两次样式合并,直接跳到展开态。
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    if (prefersReducedMotion() || !expandedRef.current) {
      setExpanded(false);
      if (!keepMounted) setMounted(false);
      return undefined;
    }
    setExpanded(false);
    if (!keepMounted) {
      // transitionend 不来(元素不可见、被虚拟列表回收、或双帧未启动时就被快速关掉)时的兜底。
      fallbackRef.current = window.setTimeout(() => setMounted(false), COLLAPSE_FALLBACK_MS);
    }
    return undefined;
  }, [open, keepMounted]);

  React.useEffect(() => () => window.clearTimeout(fallbackRef.current), []);

  if (!mounted && !keepMounted) return null;

  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] ease-(--ds-ease-expand)",
        expanded ? "duration-(--ds-duration-expand)" : "duration-(--ds-duration-collapse)",
        className,
      )}
      style={{ gridTemplateRows: expanded ? "1fr" : "0fr" }}
      inert={!open || undefined}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget) return;
        if (open) {
          setSettled(true);
          return;
        }
        if (keepMounted) return;
        window.clearTimeout(fallbackRef.current);
        setMounted(false);
      }}
    >
      <div
        className={cn(
          "min-h-0 transition-opacity ease-(--ds-ease-soft)",
          expanded ? "opacity-100 duration-(--ds-duration-base)" : "opacity-0 duration-(--ds-duration-micro)",
          open && settled ? "overflow-visible" : "overflow-hidden",
          innerClassName,
        )}
      >
        {children}
      </div>
    </div>
  );
}
