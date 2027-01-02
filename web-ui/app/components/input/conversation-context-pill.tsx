import * as React from "react";
import { Scissors } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { useCurrentModel } from "~/hooks/use-current-model";
import { clearSharedModelSpecCache, fetchModelSpecShared } from "~/hooks/use-model-reasoning-spec";
import { isCompactionBoundaryMessage } from "~/lib/compaction";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores";
import { useConversationStore } from "~/stores/conversation-store";
import type { MessageNodeDto, ProviderProfile } from "~/types";

/** token 数简写:36k / 1M(整数位去掉 .0)。 */
export function formatTokenCount(value: number): string {
  const trim = (s: string) => s.replace(/\.0$/, "");
  if (value >= 1_000_000) return `${trim((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${trim((value / 1000).toFixed(1))}k`;
  return String(value);
}

// 当前选中模型的 context limit。以单一 module 状态 + useSyncExternalStore 订阅:
// 切换模型时复用 fetchModelSpecShared(/api/model-spec 单源缓存),避免与推理挡位滑杆重复往返。
type ContextLimitState = {
  modelKey: string;
  limit: number | null | undefined;
};
let sharedContextLimit: ContextLimitState = { modelKey: "", limit: undefined };
let lastProvidersSpecFingerprint = "";
const contextLimitListeners = new Set<() => void>();
function notifyContextLimit() {
  for (const listener of contextLimitListeners) listener();
}

function buildProvidersSpecFingerprint(providers: ProviderProfile[] | undefined): string {
  if (!Array.isArray(providers) || providers.length === 0) return "";
  const parts: string[] = [];
  for (const p of providers) {
    for (const m of p.models ?? []) {
      parts.push(
        `${p.id}\u0001${p.type}\u0001${p.baseUrl ?? ""}\u0001${m.id}\u0001${m.modelId}\u0001${m.contextLength ?? ""}\u0001${(m.abilities ?? []).join(",")}\u0001${JSON.stringify(m.reasoningOverride ?? null)}`,
      );
    }
  }
  return parts.join("\u0002");
}

function ensureContextLimit(modelKey: string, providers: ProviderProfile[] | undefined) {
  const nextFingerprint = buildProvidersSpecFingerprint(providers);
  const providersChanged = nextFingerprint !== lastProvidersSpecFingerprint;
  if (providersChanged) {
    lastProvidersSpecFingerprint = nextFingerprint;
    clearSharedModelSpecCache();
  }
  if (!providersChanged && sharedContextLimit.modelKey === modelKey) {
    return;
  }
  let matchedProviderId: string | undefined;
  // 若当前模型有用户显式配置的 contextLength,0ms 直接采用(免往返请求)。
  if (modelKey && Array.isArray(providers)) {
    for (const p of providers) {
      const m = p.models?.find((item) => item.id === modelKey || item.modelId === modelKey);
      if (m) {
        matchedProviderId = p.id;
        if (typeof m.contextLength === "number" && Number.isFinite(m.contextLength) && Math.round(m.contextLength) > 0) {
          sharedContextLimit = { modelKey, limit: Math.round(m.contextLength) };
          notifyContextLimit();
          return;
        }
        break;
      }
    }
  }
  // 切到新模型:分母先回退到 undefined(调用方回退到 usage.contextLimit 快照),避免短暂显示上一个模型的 live 值。
  sharedContextLimit = { modelKey, limit: undefined };
  notifyContextLimit();
  if (!modelKey) return;
  void fetchModelSpecShared(modelKey, matchedProviderId)
    .then((res) => res.contextLimit ?? null)
    .catch(() => null)
    .then((v) => {
      if (sharedContextLimit.modelKey === modelKey) {
        sharedContextLimit = { ...sharedContextLimit, limit: v };
        notifyContextLimit();
      }
    });
}
export function useCurrentContextLimit(): number | null | undefined {
  const { currentModelId } = useCurrentModel();
  const providers = useSettingsStore((state) => state.settings?.providers);
  const modelKey = currentModelId ?? "";
  React.useEffect(() => {
    ensureContextLimit(modelKey, providers);
  }, [modelKey, providers]);
  return React.useSyncExternalStore(
    (onStoreChange) => {
      contextLimitListeners.add(onStoreChange);
      return () => {
        contextLimitListeners.delete(onStoreChange);
      };
    },
    () => sharedContextLimit.limit,
  );
}

export interface LatestContextUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  snapLimit: number | null;
}

/**
 * 从会话消息节点树逆序提取最新一条有效回复的上下文 Token 快照（对齐 Android Conversation.lastContextTokens）：
 * - 优先读取单步真实占用 `message.lastUsage ?? message.usage`（避免多步工具循环累加 promptTokens 虚高）；
 * - 若先触达工作区压缩分界消息（`compaction_boundary`）或检查点节点（`isContextCheckpoint`），
 *   或会话中最新一枚 `isContextCheckpoint` 的创建时间晚于该回复（刚执行非破坏性 `/compact` 插在保留消息之前），
 *   说明压缩后尚未产生新回复，立即返回 null 清零旧高水位告警。
 */
export function extractLatestContextUsage(
  nodes: MessageNodeDto[] | undefined,
): LatestContextUsage | null {
  if (!nodes || nodes.length === 0) return null;

  let latestCheckpointIdx = -1;
  let latestCheckpointTime = NaN;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    const msg = node.messages[node.selectIndex] ?? node.messages[0];
    if (msg?.isContextCheckpoint) {
      latestCheckpointIdx = i;
      latestCheckpointTime = Date.parse(msg.createdAt);
      break;
    }
  }

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    const message = node.messages[node.selectIndex] ?? node.messages[0];
    if (!message) continue;
    if (message.isContextCheckpoint || isCompactionBoundaryMessage(message)) return null;
    if (latestCheckpointIdx >= 0 && i < latestCheckpointIdx) return null;

    const usage = message.lastUsage ?? message.usage;
    if (!usage) continue;
    if (latestCheckpointIdx >= 0 && Number.isFinite(latestCheckpointTime)) {
      const msgTime = Date.parse(message.createdAt);
      if (Number.isFinite(msgTime) && latestCheckpointTime > msgTime) {
        return null;
      }
    }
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

      <PopoverContent side="top" align="end" sideOffset={8} className="w-[244px] p-2 text-xs">
        <div className="space-y-2.5 px-1.5 py-1">
          <div className="flex items-center justify-between gap-2 text-xs leading-4">
            <span className="font-medium text-[var(--ds-text-primary)]">
              {t("context_pill.title")}
            </span>
            <span className="font-medium text-[var(--ds-text-primary)]">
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

          <div className="space-y-1.5 text-xs leading-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-normal text-[var(--ds-text-secondary)]">{t("context_pill.used_label")}</span>
              <span className="font-medium text-[var(--ds-text-primary)]">
                {limitTokens
                  ? `${formatTokenCount(usedTokens)} / ${formatTokenCount(limitTokens)}`
                  : `${formatTokenCount(usedTokens)} · ${t("context_pill.unknown_limit")}`}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-normal text-[var(--ds-text-secondary)]">{t("context_pill.turn_io_label")}</span>
              <span className="font-normal text-[var(--ds-text-secondary)]">
                {formatTokenCount(usage.promptTokens)} / {formatTokenCount(usage.completionTokens)}
              </span>
            </div>
            {usage.cachedTokens > 0 ? (
              <div className="flex items-center justify-between gap-2">
                <span className="font-normal text-[var(--ds-text-secondary)]">{t("context_pill.cached_label")}</span>
                <span className="font-normal text-[var(--ds-text-secondary)]">{formatTokenCount(usage.cachedTokens)}</span>
              </div>
            ) : null}
            {!limitTokens ? (
              <div className="pt-0.5 font-normal text-[var(--ds-text-secondary)]">
                {t("context_pill.unknown_limit_hint")}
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
              className="ds-menu-item text-xs font-medium"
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
