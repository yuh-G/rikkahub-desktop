import * as React from "react";
import { Scissors } from "lucide-react";
import { useTranslation } from "react-i18next";

import { formatTokenCount, useCurrentContextLimit } from "~/components/message/chat-message";
import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { isCompactionBoundaryMessage } from "~/lib/compaction";
import { cn } from "~/lib/utils";
import { useConversationStore } from "~/stores/conversation-store";
import type { MessageNodeDto } from "~/types";

export interface LatestContextUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  snapLimit: number | null;
}

/**
 * 从会话消息节点树逆序提取最新一条有效回复的上下文 Token 快照。
 * 若先触达压缩分界消息(compaction_boundary,分割线画在该消息下方,其自身及更早消息携带的均是压缩前旧窗口体积),
 * 说明压缩后尚未产生新回复,立即返回 null 清零旧高水位告警。
 */
export function extractLatestContextUsage(
  nodes: MessageNodeDto[] | undefined,
): LatestContextUsage | null {
  if (!nodes || nodes.length === 0) return null;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    const message = node.messages[node.selectIndex] ?? node.messages[0];
    if (!message) continue;
    if (isCompactionBoundaryMessage(message)) return null;
    const usage = message.usage;
    if (!usage) continue;
    const promptTokens = Number(usage.promptTokens ?? 0) || 0;
    const completionTokens = Number(usage.completionTokens ?? 0) || 0;
    if (promptTokens + completionTokens <= 0) continue;
    const cachedTokens = Number(usage.cachedTokens ?? 0) || 0;
    const snapLimit =
      typeof usage.contextLimit === "number" && usage.contextLimit > 0
        ? usage.contextLimit
        : null;
    return { promptTokens, completionTokens, cachedTokens, snapLimit };
  }
  return null;
}

export function parseEncodedUsage(encoded: string | null): LatestContextUsage | null {
  if (!encoded) return null;
  const [p, c, cache, limit] = encoded.split(":");
  const promptTokens = Number(p) || 0;
  const completionTokens = Number(c) || 0;
  if (promptTokens + completionTokens <= 0) return null;
  return {
    promptTokens,
    completionTokens,
    cachedTokens: Number(cache) || 0,
    snapLimit: limit ? Number(limit) || null : null,
  };
}

export interface ConversationContextPillProps {
  conversationId?: string | null;
  canCompress?: boolean;
  onCompress?: () => void;
}

export const ConversationContextPill = React.memo(function ConversationContextPill({
  conversationId,
  canCompress = false,
  onCompress,
}: ConversationContextPillProps) {
  const { t } = useTranslation("input");
  const [open, setOpen] = React.useState(false);
  const liveLimit = useCurrentContextLimit();

  // 返回基础字符串签名，确保流式纯文本 delta 期间按 Object.is 零重渲染。
  const usageKey = useConversationStore(
    React.useCallback(
      (state) => {
        if (!conversationId) return null;
        const latest = extractLatestContextUsage(state.entries[conversationId]?.detail?.messages);
        if (!latest) return null;
        return `${latest.promptTokens}:${latest.completionTokens}:${latest.cachedTokens}:${latest.snapLimit ?? ""}`;
      },
      [conversationId],
    ),
  );

  const usage = React.useMemo(() => parseEncodedUsage(usageKey), [usageKey]);
  if (!usage) return null;

  const usedTokens = usage.promptTokens + usage.completionTokens;
  const limitTokens =
    liveLimit != null && liveLimit > 0 ? liveLimit : usage.snapLimit;
  const rawPercent = limitTokens ? Math.min(100, (usedTokens / limitTokens) * 100) : null;
  const displayPercent =
    rawPercent != null ? Math.min(100, Math.max(rawPercent > 0 ? 1 : 0, Math.round(rawPercent))) : null;

  const toneColor =
    rawPercent == null
      ? "text-[var(--ds-icon)]"
      : rawPercent >= 88
        ? "text-[var(--ds-danger)]"
        : rawPercent >= 70
          ? "text-[var(--ds-warning)]"
          : "text-[var(--ds-icon)]";

  const barBg =
    rawPercent != null && rawPercent >= 88
      ? "bg-[var(--ds-danger)]"
      : rawPercent != null && rawPercent >= 70
        ? "bg-[var(--ds-warning)]"
        : "bg-[var(--ds-brand-primary)]";

  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const arcFraction = rawPercent != null ? rawPercent / 100 : 0.25;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="conversation-context-pill"
          aria-label={
            displayPercent != null
              ? `${t("context_pill.title")} ${displayPercent}%`
              : `${t("context_pill.title")} ${formatTokenCount(usedTokens)}`
          }
          className={cn(
            "toolbar-btn size-7 shrink-0 rounded-full hover:text-[var(--ds-text-primary)]",
            toneColor,
          )}
        >
          <svg className="size-4 -rotate-90" viewBox="0 0 16 16">
            <circle
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth="1.85"
            />
            <circle
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.85"
              strokeDasharray={`${circumference * arcFraction} ${circumference}`}
              strokeLinecap="round"
              className="transition-[stroke-dasharray] duration-(--ds-duration-base) ease-(--ds-ease-soft)"
            />
          </svg>
        </Button>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" sideOffset={8} className="w-[236px] p-2">
        <div className="space-y-2 px-1.5 py-1">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-[var(--ds-text-primary)]">
              {t("context_pill.title")}
            </span>
            <span className="font-medium tabular-nums text-[var(--ds-text-secondary)]">
              {displayPercent != null ? `${displayPercent}%` : formatTokenCount(usedTokens)}
            </span>
          </div>

          {rawPercent != null ? (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ds-on-surface)]">
              <div
                className={cn("h-full rounded-full transition-[width] duration-(--ds-duration-base) ease-(--ds-ease-soft)", barBg)}
                style={{ width: `${Math.max(3, rawPercent)}%` }}
              />
            </div>
          ) : null}

          <div className="space-y-1 text-mini tabular-nums text-[var(--ds-text-secondary)]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ds-text-tertiary)]">{t("context_pill.used_label")}</span>
              <span>
                {limitTokens
                  ? `${formatTokenCount(usedTokens)} / ${formatTokenCount(limitTokens)}`
                  : `${formatTokenCount(usedTokens)} · ${t("context_pill.unknown_limit")}`}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ds-text-tertiary)]">{t("context_pill.turn_io_label")}</span>
              <span>
                {formatTokenCount(usage.promptTokens)} / {formatTokenCount(usage.completionTokens)}
              </span>
            </div>
            {usage.cachedTokens > 0 ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--ds-text-tertiary)]">{t("context_pill.cached_label")}</span>
                <span>{formatTokenCount(usage.cachedTokens)}</span>
              </div>
            ) : null}
          </div>
        </div>

        {onCompress ? (
          <>
            <div className="ds-menu-divider" />
            <button
              type="button"
              disabled={!canCompress}
              data-disabled={!canCompress ? "" : undefined}
              onClick={() => {
                if (!canCompress) return;
                setOpen(false);
                onCompress();
              }}
              className="ds-menu-item text-xs"
            >
              <Scissors className="size-3.5" strokeWidth={1.75} />
              <span className="truncate">{t("context_pill.compact_action")}</span>
            </button>
          </>
        ) : null}
      </PopoverContent>
    </Popover>
  );
});
