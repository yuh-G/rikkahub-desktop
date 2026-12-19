import * as React from "react";
import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";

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
  /** 当前视口顶部消息的下标(由虚拟列表的 rangeChanged 提供)。虚拟化后无法用 DOM anchor
   * 精确算"滚动线上方最后一条",用视口顶部 startIndex 近似,语义足够定位。 */
  activeIndex: number;
  /** 点击某条时跳转;由父组件桥接到虚拟列表的 scrollToIndex。 */
  onItemClick: (index: number) => void;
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
  isActive,
  roleLabels,
  onItemClick,
  onHover,
  onLeave,
}: {
  item: ConversationQuickJumpItem;
  index: number;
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
      className="group/tick flex w-8 items-center justify-start gap-1 transition-colors active:opacity-70 active:duration-0"
      aria-label={roleLabels.jumpTemplate(index + 1, roleLabel)}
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
  onItemClick,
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
  const listRef = React.useRef<HTMLDivElement>(null);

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

  if (!canQuickJump) {
    return null;
  }

  const hoveredItem = hovered ? items[hovered.index] : undefined;

  return (
    // 轨道悬在消息列(max-w-3xl=48rem)右侧外沿。只有容器比消息列宽出足够 gutter 时才
    // 显示:52rem 阈值 = 48rem 消息列 + 4rem 让位空间。窄于此(分栏/小窗)整条隐藏,
    // 而非压在正文上——判据取容器宽度(@container/timeline 由消息区声明),视口断点在
    // 分栏下判不出单个窗格的真实宽度。
    <div className="pointer-events-none absolute inset-y-0 left-1/2 z-20 hidden w-full max-w-3xl -translate-x-1/2 @min-[52rem]/timeline:block">
      <div className="pointer-events-auto absolute inset-y-4 -right-5 flex flex-col justify-center">
        <div
          ref={listRef}
          className="flex min-h-0 flex-col items-start gap-1 overflow-y-auto"
          onMouseLeave={clearHover}
        >
          {items.map((item, index) => (
            <QuickJumpRow
              key={`quick-jump-${item.id}`}
              item={item}
              index={index}
              isActive={index === safeActiveIndex}
              roleLabels={roleLabels}
              onItemClick={onItemClick}
              onHover={handleHover}
              onLeave={clearHover}
            />
          ))}
          <div className="mt-1 w-5 text-center text-micro text-muted-foreground/80 tabular-nums">
            {safeActiveIndex + 1}/{items.length}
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
              {hovered.index + 1}/{items.length} · {getRoleLabelFromMap(hoveredItem.role, roleLabels)}
            </div>
            <div>{hoveredItem.preview?.trim() || t("quick_jump.no_preview")}</div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
