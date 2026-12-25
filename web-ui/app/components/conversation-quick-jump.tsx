import * as React from "react";
import { useTranslation } from "react-i18next";

import {
  DEFAULT_WIDE_LAYOUT_MARGIN,
  QUICK_JUMP_MIN_OUTER_GUTTER_PX,
  parseWideLayoutMargin,
} from "@server/foundation/chat-layout";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores/app-store";

export function getConversationMessageAnchorId(messageId: string): string {
  return `message-anchor-${messageId}`;
}

export interface ConversationQuickJumpItem {
  id: string;
  role: string;
  preview?: string;
}

interface ConversationQuickJumpProps {
  items: ConversationQuickJumpItem[];
  /** 当前视口阅读线命中的已加载窗口内消息下标。 */
  activeIndex: number;
  /** I-2 窗口化快照下首个已加载节点的全局绝对偏移（默认 0）；用于保证分页未拉全量前序号仍显示真实全局轮次。 */
  indexOffset?: number;
  /** 会话全局总消息节点数（默认等于 indexOffset + items.length）。 */
  totalCount?: number;
  /** 点击某条时跳转（传入已加载窗口内本地下标）。 */
  onItemClick: (index: number) => void;
  /** I-2 分页窗口存在未加载前缀（indexOffset > 0）时，点击轨道顶端一键补齐更早历史并直达首条。 */
  onLoadOlderAndJumpFirst?: () => void;
  /** 可选覆盖宽布局状态（默认读取 settings store）。 */
  wideLayout?: boolean;
  /** 可选覆盖宽布局单侧边距（默认读取 settings store）。 */
  wideLayoutMargin?: string;
}

function getRoleLineClass(role: string): string {
  const normalizedRole = role.toUpperCase();
  if (normalizedRole === "USER") {
    return "bg-primary/35 hover:bg-primary/60";
  }

  if (normalizedRole === "ASSISTANT") {
    return "bg-foreground/25 hover:bg-foreground/50";
  }

  return "bg-muted hover:bg-foreground/40";
}

function getRoleDotClass(role: string): string {
  const normalizedRole = role.toUpperCase();
  if (normalizedRole === "USER") {
    return "bg-primary";
  }

  if (normalizedRole === "ASSISTANT") {
    return "bg-foreground";
  }

  return "bg-foreground/80";
}

interface QuickJumpRoleLabels {
  readonly user: string;
  readonly assistant: string;
  readonly message: string;
  readonly jumpTemplate: (index: number, roleLabel: string) => string;
}

function getRoleLabelFromMap(role: string, labels: QuickJumpRoleLabels): string {
  const normalizedRole = role.toUpperCase();
  if (normalizedRole === "USER") return labels.user;
  if (normalizedRole === "ASSISTANT") return labels.assistant;
  return labels.message;
}

// C 族闪动/大会话性能修复:行组件 memo 化且零内部 useTranslation() 订阅。
// 百轮长会话（200~400 行刻度）挂载与重渲染不在逐行挂 i18n context,active 变化只重画新旧两行。
const QuickJumpRow = React.memo(function QuickJumpRow({
  item,
  index,
  displayNumber,
  isActive,
  roleLabels,
  onItemClick,
  onHover,
  onLeave,
}: {
  item: ConversationQuickJumpItem;
  index: number;
  displayNumber: number;
  isActive: boolean;
  roleLabels: QuickJumpRoleLabels;
  onItemClick: (index: number) => void;
  onHover: (index: number, el: HTMLElement) => void;
  onLeave: () => void;
}) {
  const roleLabel = getRoleLabelFromMap(item.role, roleLabels);

  return (
    <button
      type="button"
      data-jump-index={index}
      className="group/tick flex w-8 items-center justify-start gap-1 py-0.5 transition-colors active:opacity-70 active:duration-0"
      aria-label={roleLabels.jumpTemplate(displayNumber, roleLabel)}
      onClick={() => {
        onItemClick(index);
      }}
      onMouseEnter={(event) => onHover(index, event.currentTarget)}
      onFocus={(event) => onHover(index, event.currentTarget)}
      onMouseLeave={onLeave}
      onBlur={onLeave}
    >
      <span
        className={cn(
          "h-1.5 w-5 origin-right rounded-full transition-[background-color,scale] duration-(--ds-duration-micro) ease-(--ds-ease-swift) group-hover/tick:scale-x-125",
          getRoleLineClass(item.role),
          isActive && "scale-x-110 bg-foreground/80",
        )}
      />
      <span
        className={cn(
          "size-1.5 rounded-full transition-opacity",
          getRoleDotClass(item.role),
          // 当前位置是静态信息,不闪:宽屏下跳转条常驻,常亮的呼吸点会一直抢眼。
          isActive ? "opacity-100" : "opacity-0",
        )}
      />
    </button>
  );
});

export const ConversationQuickJump = React.memo(function ConversationQuickJump({
  items,
  activeIndex,
  indexOffset = 0,
  totalCount,
  onItemClick,
  onLoadOlderAndJumpFirst,
  wideLayout: wideLayoutProp,
  wideLayoutMargin: wideLayoutMarginProp,
}: ConversationQuickJumpProps) {
  const { t } = useTranslation();
  const roleLabels = React.useMemo<QuickJumpRoleLabels>(
    () => ({
      user: t("quick_jump.role_user"),
      assistant: t("quick_jump.role_assistant"),
      message: t("quick_jump.role_message"),
      jumpTemplate: (index: number, role: string) =>
        t("quick_jump.jump_to_message", { index, role }),
    }),
    [t],
  );
  const canQuickJump = items.length > 1;
  const safeActiveIndex = Math.max(0, Math.min(activeIndex, items.length - 1));
  const safeOffset = Math.max(0, indexOffset);
  const resolvedTotalCount = Math.max(safeOffset + items.length, totalCount ?? 0);
  const hostRef = React.useRef<HTMLDivElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);

  const storeWideLayout = useSettingsStore((s) => s.settings?.displaySetting.wideLayout === true);
  const storeWideLayoutMargin = useSettingsStore((s) => s.settings?.displaySetting.wideLayoutMargin);
  const wideLayout = wideLayoutProp ?? storeWideLayout;
  const wideLayoutMargin = wideLayoutMarginProp ?? storeWideLayoutMargin;
  const parsedWideMargin = React.useMemo(
    () =>
      wideLayout
        ? (parseWideLayoutMargin(wideLayoutMargin) ??
          parseWideLayoutMargin(DEFAULT_WIDE_LAYOUT_MARGIN))
        : null,
    [wideLayout, wideLayoutMargin],
  );
  // 开发接口若将单侧边距调至 < 28px(或 0%),右侧不足以容纳 -right-5 刻度轨与滚动条,整条隐藏避免压正文或被裁切。
  const marginAlwaysTooTight =
    parsedWideMargin !== null &&
    ((parsedWideMargin.unit === "px" &&
      parsedWideMargin.value < QUICK_JUMP_MIN_OUTER_GUTTER_PX) ||
      (parsedWideMargin.unit === "percent" && parsedWideMargin.value <= 0));
  // 百分比边距在 >= 3.5%(含默认 8%)时,@min-[52rem]/timeline(>=832px)已保证单侧外边距 >= 29px,零观察器开销;
  // 仅当开发调参设入 (0%, 3.5%) 极小百分比区间时按需观测父容器真实宽度。
  const needsPercentGutterCheck =
    parsedWideMargin !== null &&
    parsedWideMargin.unit === "percent" &&
    parsedWideMargin.value > 0 &&
    parsedWideMargin.value < 3.5;
  const [percentGutterReady, setPercentGutterReady] = React.useState(true);
  React.useEffect(() => {
    if (!needsPercentGutterCheck || !parsedWideMargin) {
      setPercentGutterReady(true);
      return;
    }
    const parent = hostRef.current?.parentElement;
    if (!parent) return;
    const minWidthPx = (QUICK_JUMP_MIN_OUTER_GUTTER_PX * 100) / parsedWideMargin.value;
    const sync = () => {
      setPercentGutterReady(parent.clientWidth >= minWidthPx);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [needsPercentGutterCheck, parsedWideMargin]);

  // 单例悬停预览面板(替代逐行 Radix Tooltip):记录悬停行下标与锚点坐标,渲染一个
  // fixed 定位的浮层。视觉样式对齐 ui/tooltip.tsx 的 TooltipContent(去箭头)。
  const [hovered, setHovered] = React.useState<{
    index: number;
    left: number;
    top: number;
    tracked: boolean;
  } | null>(null);

  const handleHover = React.useCallback((index: number, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    setHovered((prev) => ({
      index,
      left: rect.left - 8,
      top: rect.top + rect.height / 2,
      // 首次悬停立即就位(不从 y=0 飞来);在相邻刻度间滑动时丝滑纵向跟随。
      tracked: prev !== null,
    }));
  }, []);

  const clearHover = React.useCallback(() => setHovered(null), []);

  // 条目区是一个独立可滚动列表(滚轮在其上自由浏览任意轮次)。active-follow 用 nearest 语义:
  // 当前轮次已可见就不动,只有要滑出可见区时才贴边滚入,绝不强居中。因此"滚轮自由浏览段数条"
  // (不改 active)完全不被打扰——可一路滚到第一条;"会话滚动让 active 变化"时贴边跟随,
  // 当前轮次始终可见。只动 list.scrollTop,不触发会话主区滚动。
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const activeEl = list.querySelector<HTMLElement>(`[data-jump-index="${safeActiveIndex}"]`);
    if (!activeEl) return;
    const listRect = list.getBoundingClientRect();
    const activeRect = activeEl.getBoundingClientRect();
    const activeTop = activeRect.top - listRect.top;
    const activeBottom = activeTop + activeRect.height;
    if (activeTop < 0) {
      list.scrollTop += activeTop;
    } else if (activeBottom > list.clientHeight) {
      list.scrollTop += activeBottom - list.clientHeight;
    }
  }, [safeActiveIndex]);

  if (!canQuickJump || marginAlwaysTooTight) {
    return null;
  }

  const hoveredItem = hovered ? items[hovered.index] : undefined;

  return (
    // 轨道悬在消息列(--rk-chat-max-width,默认 48rem)右侧外沿。只有容器比消息列宽出足够 gutter 时才
    // 显示:52rem 阈值 = 48rem 最小消息列 + 4rem 让位空间。窄于此(分栏/小窗或极窄边距)整条隐藏,
    // 而非压在正文上——判据取容器宽度(@container/timeline 由消息区声明),视口断点在
    // 分栏下判不出单个窗格的真实宽度。
    <div
      ref={hostRef}
      className={cn(
        "pointer-events-none absolute inset-y-0 left-1/2 z-20 hidden w-full max-w-[var(--rk-chat-max-width,48rem)] -translate-x-1/2",
        percentGutterReady && "@min-[52rem]/timeline:block",
      )}
    >
      <div className="pointer-events-auto absolute inset-y-4 -right-5 flex flex-col justify-center">
        <div
          ref={listRef}
          className="flex min-h-0 flex-col items-start overflow-y-auto"
          onMouseLeave={clearHover}
        >
          {safeOffset > 0 && onLoadOlderAndJumpFirst ? (
            <button
              type="button"
              data-jump-load-older=""
              onClick={onLoadOlderAndJumpFirst}
              title={`1–${safeOffset}`}
              className="mb-0.5 w-6 rounded-full py-0.5 text-center text-micro text-muted-foreground/75 tabular-nums transition-colors hover:bg-muted hover:text-foreground"
            >
              ↑{safeOffset}
            </button>
          ) : null}
          {items.map((item, index) => (
            <QuickJumpRow
              key={`quick-jump-${item.id}`}
              item={item}
              index={index}
              displayNumber={safeOffset + index + 1}
              isActive={index === safeActiveIndex}
              roleLabels={roleLabels}
              onItemClick={onItemClick}
              onHover={handleHover}
              onLeave={clearHover}
            />
          ))}
          <div className="mt-1 w-5 text-center text-micro text-muted-foreground/80 tabular-nums">
            {safeOffset + safeActiveIndex + 1}/{resolvedTotalCount}
          </div>
        </div>
      </div>
      {hovered && hoveredItem ? (
        <div
          className={cn(
            "pointer-events-none fixed top-0 left-0 z-50 max-w-64 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-elevated)] px-3 py-2 text-left text-xs text-balance text-[var(--ds-text-primary)] shadow-[var(--ds-elevation-200)]",
            hovered.tracked && "transition-transform duration-(--ds-duration-micro) ease-(--ds-ease-swift)",
          )}
          style={{
            transform: `translate3d(${hovered.left}px, ${hovered.top}px, 0) translate(-100%, -50%)`,
          }}
        >
          <div className="rikkahub-animate-fade-in space-y-0.5">
            <div className="text-mini tabular-nums text-[var(--ds-text-tertiary)]">
              {safeOffset + hovered.index + 1}/{resolvedTotalCount} · {getRoleLabelFromMap(hoveredItem.role, roleLabels)}
            </div>
            <div>{hoveredItem.preview?.trim() || t("quick_jump.no_preview")}</div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
