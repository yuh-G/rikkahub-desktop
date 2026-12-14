import * as React from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, Copy, Ellipsis, Gauge, GitFork, Languages, Pencil, RefreshCw, Share2, Volume2, VolumeX, Trash2, Zap } from "lucide-react";
import { useSettingsStore } from "~/stores";
import { isNoticeOnly, type AssistantProfile, type MessageDto, type MessageNodeDto, type NoticePart, type ProviderProfile, type ProviderModel, type TokenUsage, type UIMessageAnnotation, type UIMessagePart } from "~/types";

import { copyTextToClipboard } from "~/lib/clipboard";
import { openExternal } from "~/lib/external-link";
import { useStableMap } from "~/lib/stable-map";
import { cn } from "~/lib/utils";
import { getAudioPlaybackKey, stopAudio, useAudioPlaybackKey } from "~/lib/global-audio";
import { ttsController, useIsTtsActiveForKey } from "~/lib/tts/tts-controller";
import { prepareSpeechText } from "~/lib/tts/text-filter";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import { IconSwap } from "~/components/ui/motion";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import api from "~/services/api";
import { useCurrentModel } from "~/hooks/use-current-model";
import { useSmoothStreamText } from "~/hooks/use-smooth-stream-text";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { ChatMessageAnnotationsRow } from "./chat-message-annotations";
import { ChatMessageAvatarRow } from "./chat-message-avatar-row";
import { MessageParts } from "./message-part";
import { NoticeCard } from "./parts/notice-part";
import { ModelCallErrorCard } from "./model-call-error-card";
import Markdown from "~/components/markdown/markdown";
import { toast } from "sonner";
import { confirmDialog } from "~/stores/confirm-store";

interface ChatMessageProps {
  node: MessageNodeDto;
  message: MessageDto;
  loading?: boolean;
  /** 会话级"审批等待仍在挂起"(engineStatus awaiting_approval)——pending 工具卡的
   *  计时存活信号,见 ToolPartProps.awaitingApproval。 */
  awaitingApproval?: boolean;
  isLastMessage?: boolean;
  assistant?: AssistantProfile | null;
  model?: ProviderModel | null;
  onEdit?: (message: MessageDto) => void | Promise<void>;
  onRegenerate?: (messageId: string) => void | Promise<void>;
  onSelectBranch?: (nodeId: string, selectIndex: number) => void | Promise<void>;
  onDelete?: (messageId: string) => void | Promise<void>;
  onFork?: (messageId: string) => void | Promise<void>;
  onTranslate?: (messageId: string) => void | Promise<void>;
  onToolApproval?: (
    toolCallId: string,
    approved: boolean,
    reason: string,
    answer?: string,
    alwaysAllowInSession?: boolean,
  ) => void | Promise<void>;
  onShare?: (messageId: string) => void;
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: (messageId: string) => void;
}

function hasRenderablePart(part: UIMessagePart): boolean {
  switch (part.type) {
    case "text":
      return part.text.trim().length > 0;
    case "image":
    case "video":
    case "audio":
      return part.url.trim().length > 0;
    case "document":
      return part.url.trim().length > 0 || part.fileName.trim().length > 0;
    case "reasoning":
      return part.reasoning.trim().length > 0;
    case "tool":
      return true;
    case "notice":
    case "loading":
      return false;
  }
}

// R7-2:错误态由服务端落在消息上的结构化标记驱动(orchestrator 失败时写入
// model_call_error 注释),不再对正文做关键词正则——正常讨论 HTTP 状态码/超时/
// 报错文案的回答(如"500 错误怎么排查")不会再误挂横幅。
function messageHasModelCallError(message: MessageDto): boolean {
  if (message.role !== "ASSISTANT") return false;
  return (message.annotations ?? []).some((annotation) => annotation.type === "model_call_error");
}

function providerIdForMessageModel(
  modelId: string | null | undefined,
  providers: ProviderProfile[] | undefined,
): string | null {
  if (!modelId || !providers) return null;
  const provider = providers.find((item) =>
    item.models?.some((modelItem) => modelItem.id === modelId || modelItem.modelId === modelId),
  );
  return provider?.id ?? null;
}

function providerModelIdForMessageModel(
  modelId: string | null | undefined,
  providers: ProviderProfile[] | undefined,
): string | null {
  if (!modelId || !providers) return null;
  const model = providers
    .flatMap((provider) => provider.models ?? [])
    .find((modelItem) => modelItem.id === modelId || modelItem.modelId === modelId);
  return model?.modelId ?? null;
}

function formatPartForCopy(part: UIMessagePart, t: TFunction): string | null {
  switch (part.type) {
    case "text":
      return stripThinkTags(part.text);
    case "image":
      return `[${t("chat_message.copy_image")}] ${part.url}`;
    // Media references are kept in copy output because the user may want the URL/filename
    // to paste into a doc; speech output skips them via buildSpeechText.
    case "video":
      return `[${t("chat_message.copy_video")}] ${part.url}`;
    case "audio":
      return `[${t("chat_message.copy_audio")}] ${part.url}`;
    case "document":
      return `[${t("chat_message.copy_document")}] ${part.fileName}`;
    case "reasoning":
      // Thinking chain is the model's internal scratchpad — never useful in a copy/paste.
      // Returning null means buildCopyText.filter drops it.
      return null;
    case "tool":
      // Tool calls (web search, calculator, etc.) are conversation machinery, not body
      // content. The model's answer that follows is what the user wants to copy.
      return null;
    case "notice":
    case "loading":
      return null;
  }
}

/**
 * Some upstream models stream inline `<think>...</think>` reasoning instead of using a
 * separate `reasoning` part. The PC `ThinkTagTransformer` should normally extract those
 * before they reach a text part, but stale conversations may still contain raw think
 * tags. Strip them here so they never leak into copy or speech output.
 */
function stripThinkTags(text: string): string {
  return (
    text
      .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "")
      // Open tag with no close (truncated stream): drop everything from the open onward.
      .replace(/<think\b[^>]*>[\s\S]*$/i, "")
      .trim()
  );
}

function buildCopyText(parts: UIMessagePart[], t: TFunction): string {
  return parts
    .map((part) => formatPartForCopy(part, t))
    .filter((value): value is string => Boolean(value && value.trim().length > 0))
    .join("\n\n")
    .trim();
}

/**
 * Like `buildCopyText`, but stricter — only `text` parts, no media references. Tailored
 * for TTS playback. Skips:
 *   - `reasoning` (思维链): users want the answer, not the model's internal scratchpad.
 *   - `tool` (网络搜索 / 工具调用): tool-name placeholders aren't useful spoken aloud.
 *   - Media references (`image` / `video` / `audio` / `document`): URLs are noise when
 *     read aloud (TTS engines turn "https://..." into a string of letters).
 *   - Inline `<think>` blocks: defense in depth in case a model streamed thinking inline.
 *
 * Matches Android's `message.toText()` behavior used by the chat-screen TTS button.
 */
function buildSpeechText(parts: UIMessagePart[]): string {
  return parts
    .map((part) => (part.type === "text" ? stripThinkTags(part.text) : null))
    .filter((value): value is string => Boolean(value && value.trim().length > 0))
    .join("\n\n")
    .trim();
}

function hasEditableContent(parts: UIMessagePart[]): boolean {
  return parts.some(
    (part) =>
      part.type === "text" ||
      part.type === "image" ||
      part.type === "video" ||
      part.type === "audio" ||
      part.type === "document",
  );
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value);
}

// 当前选中模型的 context limit。提升为 module 级共享状态(useSyncExternalStore):
// 原实现每条消息各自 useState + useEffect,切模型时 N 条消息 = N 个 effect 重跑 + 2N 次
// setState(undefined→v)抖动。改为单一 module 状态 + 订阅:切模型只在第一个消费者触发时
// 算一次,结果广播给所有 NerdLineRow,避免 N 条消息各自抖动。
// 传的是模型的**本地 UUID**(不是上游 modelId):后端按 findModel 解析出生效 provider,
// 再按其 baseUrl 主机查目录 —— 同一个上游模型名在不同服务商下窗口不同,必须能区分,
// 且 providerOverwrite(按模型改服务商)也只有走 findModel 才展开得到。
const contextLimitCache = new Map<string, Promise<number | null>>();
type ContextLimitState = {
  modelKey: string;
  limit: number | null | undefined;
};
let sharedContextLimit: ContextLimitState = { modelKey: "", limit: undefined };
let lastProvidersRef: ProviderProfile[] | undefined;
const contextLimitListeners = new Set<() => void>();
function notifyContextLimit() {
  for (const listener of contextLimitListeners) listener();
}
function ensureContextLimit(modelKey: string, providers: ProviderProfile[] | undefined) {
  const providersChanged = providers !== lastProvidersRef;
  if (providersChanged) {
    lastProvidersRef = providers;
    contextLimitCache.clear();
  }
  if (!providersChanged && sharedContextLimit.modelKey === modelKey) {
    return;
  }
  // 若当前模型有用户显式配置的 contextLength，0ms 直接采用（免往返请求）。
  if (modelKey && Array.isArray(providers)) {
    for (const p of providers) {
      const m = p.models?.find((item) => item.id === modelKey || item.modelId === modelKey);
      if (m) {
        if (typeof m.contextLength === "number" && Number.isFinite(m.contextLength) && Math.round(m.contextLength) > 0) {
          sharedContextLimit = { modelKey, limit: Math.round(m.contextLength) };
          notifyContextLimit();
          return;
        }
        break;
      }
    }
  }
  // 切到新模型:分母先回退到 undefined(getNerdStats 回退到 usage.contextLimit 快照),避免
  // 短暂显示上一个模型的 live 值。然后异步取新模型的 limit。
  sharedContextLimit = { modelKey, limit: undefined };
  notifyContextLimit();
  if (!modelKey) return;
  // 首次查才发请求,后续(含同 tick 其他消息)复用同一 Promise。settings.providers 变更时
  // 已清空缓存(用户编辑 contextLength / baseUrl / providerOverwrite 后立即生效)。
  let p = contextLimitCache.get(modelKey);
  if (!p) {
    p = api
      .get<{ contextLimit: number | null }>(`context-limit?modelId=${encodeURIComponent(modelKey)}`)
      .then((res) => res.contextLimit ?? null)
      .catch(() => null);
    contextLimitCache.set(modelKey, p);
  }
  void p.then((v) => {
    // 结果到达时仍要确认没再切模型,否则会覆盖更新的查询。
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

// finishedAt 缺失时只有 live(消息正在生成)才允许以"现在"为终点;孤儿消息(进程被杀
// 遗留的 finishedAt=null)时长未知,返回 null——时长/速度项随之不显示,不对墙钟走表。
function getDurationMs(createdAt: string, finishedAt?: string | null, live = true): number | null {
  const start = Date.parse(createdAt);
  if (Number.isNaN(start)) return null;

  const end = finishedAt ? Date.parse(finishedAt) : live ? Date.now() : null;
  if (end == null || Number.isNaN(end) || end <= start) return null;

  return end - start;
}

interface NerdStatItem {
  key: string;
  icon: React.ReactNode;
  label: string;
}

// Context window 占用单独返回(渲染时推到行尾右对齐),与 token / 速度 / 时长那组左对齐分开。
// H6:改为结构化数据,由 ContextGauge 渲染成进度环 + 悬停详情卡(参考项目对位)。
interface NerdStats {
  items: NerdStatItem[];
  context: { usedTokens: number; limitTokens: number | null } | null;
}

function getNerdStats(
  usage: TokenUsage,
  createdAt: string,
  finishedAt: string | null | undefined,
  t: TFunction,
  liveContextLimit?: number | null,
  live = true,
): NerdStats {
  const items: NerdStatItem[] = [];

  items.push({
    key: "prompt",
    icon: <ArrowUp className="size-3" />,
    label:
      usage.cachedTokens > 0
        ? t("chat_message.prompt_tokens_with_cache", {
            promptTokens: formatNumber(usage.promptTokens),
            cachedTokens: formatNumber(usage.cachedTokens),
          })
        : t("chat_message.prompt_tokens", {
            promptTokens: formatNumber(usage.promptTokens),
          }),
  });

  items.push({
    key: "completion",
    icon: <ArrowDown className="size-3" />,
    label: t("chat_message.completion_tokens", {
      completionTokens: formatNumber(usage.completionTokens),
    }),
  });

  const durationMs = getDurationMs(createdAt, finishedAt, live);
  if (durationMs && usage.completionTokens > 0) {
    const durationSeconds = durationMs / 1000;
    // 速度分母 = 纯生成耗时(服务端骨架累计,不含轮间工具执行/审批等待)。工具调用
    // 回合用全程墙钟会把速度稀释到失真(内测反馈)。旧数据/工作区 pi 路径无该字段,
    // 回退全程。时长指标仍显示全程(用户等待感知),两者语义不同属有意设计。
    const speedMs = usage.generationMs && usage.generationMs > 0 ? usage.generationMs : durationMs;
    const tps = usage.completionTokens / (speedMs / 1000);

    items.push({
      key: "speed",
      icon: <Zap className="size-3" />,
      label: t("chat_message.tokens_per_second", {
        value: tps.toFixed(1),
      }),
    });

    items.push({
      key: "duration",
      icon: <Clock3 className="size-3" />,
      label: t("chat_message.duration_seconds", {
        value: durationSeconds.toFixed(1),
      }),
    });
  }

  // Context window 占用:分子 = 累积上下文 = promptTokens(本轮输入,含全部历史 + 系统提示)
  // + completionTokens(本轮输出)。这是"这条消息之后,对话窗口里一共有多少 token"——下一轮
  // 发送时 prompt 会包含的总量。单看 promptTokens 会漏掉刚生成的回复,显得偏小(例如 17 而非
  // 771)。分母 = 模型最大上下文(来自 models.dev 目录,后端按 modelId 匹配);匹配不到则只显示
  // 分子。分母优先用当前选中模型的 contextLimit(切模型即更新),loading / 查不到时回退到该消息
  // 生成时的快照(usage.contextLimit),避免切换瞬间分母闪烁/消失。
  const contextTokens = usage.promptTokens + usage.completionTokens;
  let context: NerdStats["context"] = null;
  if (contextTokens > 0) {
    const liveValue = liveContextLimit != null && liveContextLimit > 0 ? liveContextLimit : null;
    const snapValue = usage.contextLimit && usage.contextLimit > 0 ? usage.contextLimit : null;
    context = { usedTokens: contextTokens, limitTokens: liveValue ?? snapValue };
  }

  return { items, context };
}

/** token 数简写:36k / 1M(参考项目悬停卡口径,整数位去掉 .0)。 */
export function formatTokenCount(value: number): string {
  const trim = (s: string) => s.replace(/\.0$/, "");
  if (value >= 1_000_000) return `${trim((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${trim((value / 1000).toFixed(1))}k`;
  return String(value);
}

/** 上下文占用进度环(H6,参考项目对位):环体填充 used/limit,悬停出详情卡;
    模型上限未知时无法算百分比,退回 Gauge 图标 + 数字文本,悬停引导在模型设置里配置。 */
function ContextGauge({ usedTokens, limitTokens }: { usedTokens: number; limitTokens: number | null }) {
  const { t } = useTranslation("message");
  if (limitTokens == null) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex cursor-default items-center gap-1">
            <Gauge className="size-3" />
            <span>{formatTokenCount(usedTokens)}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" align="end" className="text-center">
          <div>{t("chat_message.context_window_unknown_title")}</div>
          <div className="mt-0.5 font-normal text-[var(--ds-text-secondary)]">
            {t("chat_message.context_window_unknown_hint")}
          </div>
        </TooltipContent>
      </Tooltip>
    );
  }
  const percent = Math.min(100, (usedTokens / limitTokens) * 100);
  const usedPct = Math.min(100, Math.max(percent > 0 ? 1 : 0, Math.round(percent)));
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-default items-center">
          <svg className="size-3.5 shrink-0 -rotate-90" viewBox="0 0 14 14">
            <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeDasharray={`${(circumference * percent) / 100} ${circumference}`}
              strokeLinecap="round"
              className="transition-[stroke-dasharray] duration-(--ds-duration-base) ease-(--ds-ease-soft)"
            />
          </svg>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" className="text-center">
        <div>{t("chat_message.context_window_title")}</div>
        <div className="mt-0.5">
          {t("chat_message.context_window_usage", { used: usedPct, left: 100 - usedPct })}
        </div>
        <div className="mt-0.5 font-normal text-[var(--ds-text-secondary)]">
          {formatTokenCount(usedTokens)} / {formatTokenCount(limitTokens)} tokens
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

function parseToolOutputJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Some models wrap JSON in fenced blocks.
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (!fenced) return null;
    try {
      return JSON.parse(fenced[1]);
    } catch {
      return null;
    }
  }
}

function addCitationUrlAlias(map: Map<string, string>, id: string, url: string) {
  const normalized = id.trim();
  if (!normalized || !url) return;
  const aliases = new Set([
    normalized,
    normalized.replace(/^s/i, ""),
    normalized.replace(/^#/, ""),
    normalized.replace(/^\[/, "").replace(/\]$/, ""),
  ]);
  const numeric = normalized.match(/\d+/)?.[0];
  if (numeric) {
    aliases.add(numeric);
    aliases.add(`s${numeric}`);
  }
  aliases.forEach((alias) => {
    if (alias && !map.has(alias)) map.set(alias, url);
  });
}

function buildCitationUrlMap(
  parts: UIMessagePart[],
  annotations?: UIMessageAnnotation[],
): Map<string, string> {
  const map = new Map<string, string>();

  annotations
    ?.filter((annotation) => annotation.type === "url_citation")
    .forEach((annotation, index) => {
      addCitationUrlAlias(map, `${index + 1}`, annotation.url);
      if (annotation.title) addCitationUrlAlias(map, annotation.title, annotation.url);
    });

  parts.forEach((part) => {
    if (part.type !== "tool" || part.toolName !== "search_web") return;
    const outputText = part.output
      .filter(
        (outputPart): outputPart is { type: "text"; text: string } => outputPart.type === "text",
      )
      .map((outputPart) => outputPart.text)
      .join("\n");
    const parsed = parseToolOutputJson(outputText);
    if (!parsed || typeof parsed !== "object") return;
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) return;

    items.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const id = String((item as { id?: unknown }).id ?? "").trim();
      const url = String((item as { url?: unknown }).url ?? "").trim();
      if (!url) return;
      if (id) addCitationUrlAlias(map, id, url);
      addCitationUrlAlias(map, `${index + 1}`, url);
      const title = String((item as { title?: unknown }).title ?? "").trim();
      if (title) addCitationUrlAlias(map, title, url);
    });
  });

  return map;
}

function extractHostname(url: string): string {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, "");
    if (hostname.length > 0) return hostname;
  } catch {
    /* ignore malformed URL */
  }
  return "";
}

/**
 * Maps citation identifiers to a compact primitive preview payload `${hostname}\t${title}`
 * so `useStableMap<string, string>` can preserve referential stability across streaming text
 * deltas while `Markdown` renders a rich hover preview card on citation pills.
 */
export function buildCitationInfoMap(
  parts: UIMessagePart[],
  annotations?: UIMessageAnnotation[],
): Map<string, string> {
  const map = new Map<string, string>();

  annotations
    ?.filter((annotation) => annotation.type === "url_citation")
    .forEach((annotation, index) => {
      const hostname = extractHostname(annotation.url);
      const title = (annotation.title ?? "").replace(/\s+/g, " ").trim();
      const encoded = `${hostname}\t${title}`;
      if (!hostname && !title) return;
      addCitationUrlAlias(map, `${index + 1}`, encoded);
      if (title) addCitationUrlAlias(map, title, encoded);
    });

  parts.forEach((part) => {
    if (part.type !== "tool" || part.toolName !== "search_web") return;
    const outputText = part.output
      .filter(
        (outputPart): outputPart is { type: "text"; text: string } => outputPart.type === "text",
      )
      .map((outputPart) => outputPart.text)
      .join("\n");
    const parsed = parseToolOutputJson(outputText);
    if (!parsed || typeof parsed !== "object") return;
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) return;

    items.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const id = String((item as { id?: unknown }).id ?? "").trim();
      const url = String((item as { url?: unknown }).url ?? "").trim();
      const title = String((item as { title?: unknown }).title ?? "").replace(/\s+/g, " ").trim();
      const hostname = url ? extractHostname(url) : "";
      if (!hostname && !title) return;
      const encoded = `${hostname}\t${title}`;
      if (id) addCitationUrlAlias(map, id, encoded);
      addCitationUrlAlias(map, `${index + 1}`, encoded);
      if (title) addCitationUrlAlias(map, title, encoded);
    });
  });

  return map;
}

/**
 * Maps citation identifiers (the value inside `[citation,domain](id)` Markdown links) to a
 * 1-based display ordinal. Both Android's search tool and PC's `search_web` tool tag each
 * source with an opaque id (Android uses a 6-char hex prefix; PC uses index-or-id). The
 * raw id is meaningless to users — they expect "[1] [2] [3]" — so the Markdown renderer
 * uses this map to substitute the badge label.
 *
 * Built in two passes (annotations first, then tool outputs) so an explicit
 * `url_citation` annotation takes precedence over the same source appearing inside a tool
 * result. A single ordinal is reused if the same id shows up multiple times.
 */
function buildCitationOrdinalMap(
  parts: UIMessagePart[],
  annotations?: UIMessageAnnotation[],
): Map<string, number> {
  const map = new Map<string, number>();
  let nextOrdinal = 1;
  const assign = (key: string) => {
    const trimmed = key.trim();
    if (!trimmed || map.has(trimmed)) return;
    map.set(trimmed, nextOrdinal++);
  };

  annotations
    ?.filter((annotation) => annotation.type === "url_citation")
    .forEach((annotation) => {
      // Annotations themselves don't carry an id on either platform — they're addressed by
      // position. We still register the numeric ordinal so `[citation,domain](1)` markers
      // (the format PC's preProcess emits) resolve to themselves.
      const idx = nextOrdinal;
      assign(`${idx}`);
      if (annotation.title) assign(annotation.title);
    });

  parts.forEach((part) => {
    if (part.type !== "tool" || part.toolName !== "search_web") return;
    const outputText = part.output
      .filter(
        (outputPart): outputPart is { type: "text"; text: string } => outputPart.type === "text",
      )
      .map((outputPart) => outputPart.text)
      .join("\n");
    const parsed = parseToolOutputJson(outputText);
    if (!parsed || typeof parsed !== "object") return;
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) return;

    items.forEach((item) => {
      if (!item || typeof item !== "object") return;
      const id = String((item as { id?: unknown }).id ?? "").trim();
      const title = String((item as { title?: unknown }).title ?? "").trim();
      // The ordinal is assigned by registration order: each new item bumps the counter
      // once via the first `assign` call; subsequent assigns for the same item's aliases
      // (numeric position, title) hit the same ordinal because map.has gates the bump.
      const ordinalForThisItem = nextOrdinal;
      if (id) assign(id);
      // Numeric alias so `[citation,domain](2)` (PC's preProcess format) still resolves.
      assign(`${ordinalForThisItem}`);
      if (title) assign(title);
    });
  });

  return map;
}

const ChatMessageActionsRow = React.memo(
  ({
    node,
    message,
    loading,
    alignRight,
    onEdit,
    onRegenerate,
    onSelectBranch,
    onDelete,
    onFork,
    onTranslate,
    onShare,
    hasLaterMessages = false,
  }: {
    node: MessageNodeDto;
    message: MessageDto;
    loading: boolean;
    alignRight: boolean;
    /** 下方还有消息:重新生成会把它们清掉,需要先说清楚。 */
    hasLaterMessages?: boolean;
    onEdit?: (message: MessageDto) => void | Promise<void>;
    onRegenerate?: (messageId: string) => void | Promise<void>;
    onSelectBranch?: (nodeId: string, selectIndex: number) => void | Promise<void>;
    onDelete?: (messageId: string) => void | Promise<void>;
    onFork?: (messageId: string) => void | Promise<void>;
    onTranslate?: (messageId: string) => void | Promise<void>;
    onShare?: (messageId: string) => void;
  }) => {
    const { t } = useTranslation("message");
    const [regenerating, setRegenerating] = React.useState(false);
    const [translating, setTranslating] = React.useState(false);
    // `speaking` is now driven by the chunked TtsController (Android-parity, per-chunk billing).
    // The legacy `useAudioPlaybackKey()` is retained as a fallback for unrelated one-shot
    // audio plays (e.g. TTS-settings test sample) so their stop/play icons still toggle.
    const playingKey = useAudioPlaybackKey();
    const ttsActiveForThis = useIsTtsActiveForKey(message.id);
    const speaking = ttsActiveForThis || playingKey === message.id;
    // 朗读过滤开关(台账 §4.1):displaySetting 驱动,语音页配置。
    const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
    const [switchingBranch, setSwitchingBranch] = React.useState(false);
    const [deleting, setDeleting] = React.useState(false);
    const [forking, setForking] = React.useState(false);
    const [copied, setCopied] = React.useState(false);
    const copyTimerRef = React.useRef<number | null>(null);

    const handleCopy = React.useCallback(async () => {
      const text = buildCopyText(message.parts, t);
      if (!text) return;

      try {
        await copyTextToClipboard(text);
        setCopied(true);
        if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
      } catch {
        toast.error(t("chat_message.copy_failed"));
      }
    }, [message.parts, t]);

    React.useEffect(
      () => () => {
        if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      },
      [],
    );

    const handleRegenerate = React.useCallback(async () => {
      if (!onRegenerate) return;

      // 服务端重新生成会截掉这条之后的所有轮次(不可撤回):USER 一律确认;ASSISTANT 只有不是
      // 最后一条时才确认——最后一条的重新生成是高频操作,而且旧回复作为分支保留。
      if (message.role === "USER") {
        const confirmed = await confirmDialog({ title: t("chat_message.regenerate_from_user_confirm"), danger: true });
        if (!confirmed) return;
      } else if (hasLaterMessages) {
        const confirmed = await confirmDialog({
          title: t("chat_message.regenerate_truncate_confirm"),
          danger: true,
        });
        if (!confirmed) return;
      }

      setRegenerating(true);
      try {
        await onRegenerate(message.id);
      } catch {
        // 7-3:后端不可达/报错时此前静默复原,用户以为点了没反应
        toast.error(t("chat_message.action_failed"));
      } finally {
        setRegenerating(false);
      }
    }, [hasLaterMessages, message.id, message.role, onRegenerate, t]);

    const handleSwitchBranch = React.useCallback(
      async (selectIndex: number) => {
        if (!onSelectBranch) return;
        if (selectIndex < 0 || selectIndex > node.messages.length - 1) return;
        if (selectIndex === node.selectIndex) return;

        setSwitchingBranch(true);
        try {
          await onSelectBranch(node.id, selectIndex);
        } catch {
          toast.error(t("chat_message.action_failed"));
        } finally {
          setSwitchingBranch(false);
        }
      },
      [node.id, node.messages.length, node.selectIndex, onSelectBranch, t],
    );

    const handleDelete = React.useCallback(async () => {
      if (!onDelete) return;

      const confirmed = await confirmDialog({ title: t("chat_message.delete_confirm"), danger: true, action: "delete" });
      if (!confirmed) return;

      setDeleting(true);
      try {
        await onDelete(message.id);
      } catch {
        toast.error(t("chat_message.action_failed"));
      } finally {
        setDeleting(false);
      }
    }, [message.id, onDelete, t]);

    const handleFork = React.useCallback(async () => {
      if (!onFork) return;

      setForking(true);
      try {
        await onFork(message.id);
      } catch {
        toast.error(t("chat_message.action_failed"));
      } finally {
        setForking(false);
      }
    }, [message.id, onFork, t]);

    // When THIS row unmounts, only stop playback if WE were the active speaker. With a
    // virtualized list this fires whenever the message scrolls out of view; calling
    // stopAudio() unconditionally would interrupt unrelated playback (e.g. user scrolled
    // away while message A is being read aloud). We read the latest playback key via
    // getAudioPlaybackKey() at cleanup time rather than relying on the captured
    // `playingKey` — the captured value is stale (set when the effect was created, not
    // when the cleanup fires).
    React.useEffect(() => {
      return () => {
        // Stop the legacy single-blob playback (browser SpeechSynthesis / one-shot Audio)
        // because that path can't survive a re-render anyway.
        if (getAudioPlaybackKey() === message.id) stopAudio();
        // INTENTIONALLY do NOT tear down ttsController here. The chunked playback singleton
        // lives at app scope and the floating TtsPlayBar is the user's "stop" control.
        // Tearing it down on row unmount caused two user-visible bugs:
        //   - the last chunk of a long message would get cut off when the virtualized list
        //     scrolled the row off-screen mid-playback
        //   - switching to another conversation killed playback the user wanted to keep
        // The bar stays visible regardless of which row is mounted; users explicitly stop
        // via its ✕ button.
      };
    }, [message.id]);

    const handleSpeak = React.useCallback(async () => {
      // Toggle: if THIS message is currently playing, stop the chunked controller and bail.
      if (speaking) {
        ttsController.stop();
        // Also kill any legacy single-blob playback that might be live for this message
        // (e.g. SpeechSynthesis fallback from a previous failed attempt).
        stopAudio();
        return;
      }
      // buildSpeechText (not buildCopyText) so the reasoning chain is skipped — users want to
      // hear the answer, not the model's internal scratchpad.
      const raw = buildSpeechText(message.parts);
      if (!raw) return;
      // 朗读过滤(台账 §4.1):抠引号 → 删括号 → stripMarkdown,滤空退回原文。
      const text = prepareSpeechText(raw, {
        onlyReadQuoted: displaySetting?.ttsOnlyReadQuoted === true,
        readOutsideBrackets: displaySetting?.ttsOnlyReadOutsideBrackets === true,
      });
      if (!text) return;
      // Hand off to the chunked controller. It will:
      //   1. split the text via TextChunker (≤160 chars, paragraph/punctuation aware)
      //   2. prefetch up to 4 chunks ahead via /api/tts/speech (one HTTP call per chunk)
      //   3. play them in order through HTMLAudioElement, surface state via the play-bar
      // If the user pauses or stops mid-stream, only the chunks already in flight are billed.
      // Per-chunk cache keeps re-plays free.
      ttsController.speak(text, message.id, true);
      // Note: we no longer fall back to window.speechSynthesis here. A synthesis failure
      // surfaces via ttsController's PlaybackState.errorMessage which the play-bar reads;
      // forcing a parallel SpeechSynthesis stream on failure would just talk over the
      // controller-driven retry.
    }, [message.id, message.parts, speaking, displaySetting]);

    const handleTranslate = React.useCallback(async () => {
      if (!onTranslate || translating) return;
      setTranslating(true);
      try {
        await onTranslate(message.id);
      } finally {
        setTranslating(false);
      }
    }, [message.id, onTranslate, translating]);

    const canSwitchBranch = Boolean(onSelectBranch) && node.messages.length > 1;
    const canEdit =
      Boolean(onEdit) &&
      (message.role === "USER" || message.role === "ASSISTANT") &&
      hasEditableContent(message.parts);
    const actionDisabled = loading || switchingBranch || regenerating || deleting || forking;

    return (
      <div
        className={cn(
          "flex w-full items-center gap-1 px-1",
          alignRight ? "justify-end" : "justify-start",
        )}
      >
        <Button
          aria-label={t("chat_message.copy_message")}
          disabled={actionDisabled}
          onClick={() => {
            void handleCopy();
          }}
          size="icon-xs"
          title={copied ? t("chat_message.copied", "已复制") : t("chat_message.copy")}
          type="button"
          variant="ghost"
        >
          <IconSwap activeKey={copied ? "done" : "idle"}>
            {copied ? (
              <Check className="size-3.5 text-success" />
            ) : (
              <Copy className="size-3.5" />
            )}
          </IconSwap>
        </Button>

        {canEdit && (
          <Button
            aria-label={t("chat_message.edit_message")}
            disabled={actionDisabled}
            onClick={() => {
              void onEdit?.(message);
            }}
            size="icon-xs"
            title={t("chat_message.edit")}
            type="button"
            variant="ghost"
          >
            <Pencil className="size-3.5" />
          </Button>
        )}

        {onRegenerate && (
          <Button
            aria-label={t("chat_message.regenerate")}
            disabled={actionDisabled}
            onClick={() => {
              void handleRegenerate();
            }}
            size="icon-xs"
            title={t("chat_message.regenerate")}
            type="button"
            variant="ghost"
          >
            <RefreshCw className={cn("size-3.5", regenerating && "animate-spin")} />
          </Button>
        )}

        {message.role === "ASSISTANT" && (
          <>
            <Button
              aria-label={speaking ? t("chat_message.stop_reading") : t("chat_message.read_aloud")}
              disabled={actionDisabled}
              onClick={handleSpeak}
              size="icon-xs"
              title={speaking ? t("chat_message.stop_reading") : t("chat_message.read_aloud")}
              type="button"
              variant="ghost"
            >
              <IconSwap activeKey={speaking ? "stop" : "speak"}>
                {speaking ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
              </IconSwap>
            </Button>
            <Button
              aria-label={t("chat_message.translate")}
              disabled={actionDisabled || translating}
              onClick={() => {
                void handleTranslate();
              }}
              size="icon-xs"
              title={translating ? t("chat_message.translating") : t("chat_message.translate")}
              type="button"
              variant="ghost"
            >
              <Languages className={cn("size-3.5", translating && "animate-pulse")} />
            </Button>
          </>
        )}

        {canSwitchBranch && (
          <>
            <Button
              aria-label={t("chat_message.previous_branch")}
              disabled={actionDisabled || node.selectIndex <= 0}
              onClick={() => {
                void handleSwitchBranch(node.selectIndex - 1);
              }}
              size="icon-xs"
              title={t("chat_message.previous_branch")}
              type="button"
              variant="ghost"
            >
              <ChevronLeft className="size-3.5" />
            </Button>
            <span className="text-mini tabular-nums text-muted-foreground">
              {node.selectIndex + 1}/{node.messages.length}
            </span>
            <Button
              aria-label={t("chat_message.next_branch")}
              disabled={actionDisabled || node.selectIndex >= node.messages.length - 1}
              onClick={() => {
                void handleSwitchBranch(node.selectIndex + 1);
              }}
              size="icon-xs"
              title={t("chat_message.next_branch")}
              type="button"
              variant="ghost"
            >
              <ChevronRight className="size-3.5" />
            </Button>
          </>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label={t("chat_message.more_actions")}
              disabled={actionDisabled}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <Ellipsis className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align={alignRight ? "end" : "start"}>
            {onShare && (
              <DropdownMenuItem onSelect={() => onShare(message.id)}>
                <Share2 className="size-3.5" />
                {t("chat_message.share")}
              </DropdownMenuItem>
            )}
            {onFork && (
              <DropdownMenuItem
                disabled={actionDisabled}
                onSelect={() => {
                  void handleFork();
                }}
              >
                <GitFork className="size-3.5" />
                {t("chat_message.create_fork")}
              </DropdownMenuItem>
            )}
            {onDelete && (
              <>
                {(onShare || onFork) ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem
                  variant="destructive"
                  disabled={actionDisabled}
                  onSelect={() => {
                    void handleDelete();
                  }}
                >
                  <Trash2 className="size-3.5" />
                  {t("chat_message.delete")}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  },
);

const ChatMessageNerdLineRow = React.memo(
  ({ message, alignRight, live = true }: { message: MessageDto; alignRight: boolean; live?: boolean }) => {
    const { t } = useTranslation("message");
    const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
    // 分母跟随当前选中模型:切模型时这条统计行的分母立即更新(产品意图是"当下决策依据",
    // 而非"生成时的历史快照")。loading/查不到时 getNerdStats 内部回退到 usage.contextLimit。
    const liveContextLimit = useCurrentContextLimit();

    if (!displaySetting?.showTokenUsage || !message.usage) {
      return null;
    }

    const { items, context } = getNerdStats(
      message.usage,
      message.createdAt,
      message.finishedAt,
      t,
      liveContextLimit,
      live,
    );
    if (items.length === 0 && !context) return null;

    const renderStat = (item: { key: string; icon: React.ReactNode; label: string }) => (
      <div key={item.key} className="inline-flex items-center gap-1">
        {item.icon}
        <span>{item.label}</span>
      </div>
    );

    // 上下文占用单独推到行尾右对齐,与 token / 速度 / 时长那组左对齐分开 —— 更易扫读"还剩多少额度"。
    // 无上下文项时(items 有但 context 为空)退化为单组,保持 alignRight 的左右贴边行为。
    if (!context) {
      return (
        <div
          className={cn(
            "flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-1 text-mini tabular-nums text-muted-foreground/50",
            alignRight ? "justify-end" : "justify-start",
          )}
        >
          {items.map(renderStat)}
        </div>
      );
    }

    return (
      <div className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-mini tabular-nums text-muted-foreground/50">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {items.map(renderStat)}
        </div>
        <ContextGauge usedTokens={context.usedTokens} limitTokens={context.limitTokens} />
      </div>
    );
  },
);

/** 只有 notice 的用户消息(APP 空闲时收到运行时通知开的那一轮)。重试 = 从这条重新生成。 */
function NoticeMessage({
  message,
  onRetry,
  onDelete,
}: {
  message: MessageDto;
  onRetry?: () => void | Promise<void>;
  onDelete?: (messageId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("message");
  const notices = React.useMemo(
    () => message.parts.filter((part): part is NoticePart => part.type === "notice"),
    [message.parts],
  );
  const run = (action: () => void | Promise<void>) => {
    void Promise.resolve()
      .then(action)
      .catch(() => toast.error(t("chat_message.action_failed")));
  };
  const handleDelete = onDelete
    ? async () => {
        const confirmed = await confirmDialog({ title: t("chat_message.delete_confirm"), danger: true, action: "delete" });
        if (confirmed) await onDelete(message.id);
      }
    : undefined;
  return (
    <div className="flex w-full" data-message-role="notice">
      <NoticeCard
        notices={notices}
        onRetry={onRetry ? () => run(onRetry) : undefined}
        onDelete={handleDelete ? () => run(handleDelete) : undefined}
      />
    </div>
  );
}

export const ChatMessage = React.memo(
  ({
    node,
    message,
    loading = false,
    awaitingApproval,
    isLastMessage = false,
    assistant,
    model,
    onEdit,
    onRegenerate,
    onSelectBranch,
    onDelete,
    onFork,
    onTranslate,
    onToolApproval,
    onShare,
    selecting = false,
    selected = false,
    onToggleSelect,
  }: ChatMessageProps) => {
    const isUser = message.role === "USER";
    const providers = useSettingsStore((state) => state.settings?.providers);
    const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
    const hasMessageContent = message.parts.some(hasRenderablePart);
    const hasModelCallError = messageHasModelCallError(message);
    const modelProviderId = providerIdForMessageModel(message.modelId, providers);
    const providerModelId = providerModelIdForMessageModel(message.modelId, providers);
    const modelSettingsSearch = modelProviderId
      ? `?section=models&sub=providers&providerId=${encodeURIComponent(modelProviderId)}${providerModelId ? `&modelId=${encodeURIComponent(providerModelId)}` : ""}`
      : "?section=models&sub=providers";
    const showActions = selecting ? false : isLastMessage ? !loading : hasMessageContent;
    const showAssistantBubble = !isUser && displaySetting?.showAssistantBubble === true;
    // 值稳定化(代码块流式重挂载根修):流式期间 message.parts 每个 delta 都是新数组,
    // 若 Map 每帧换新引用,会沿 Markdown 的 components useMemo 一路把 components.code
    // 变成新函数身份 → React 每帧整棵重挂载代码块(实测 45ms/次:高亮闪烁、滚动清零、
    // 完成后观察不到 isAnimating 转换)。Map 内容只随 annotations/工具输出变,按内容
    // 比较复用旧引用,引用链在纯文本流式期间保持稳定。
    const citationUrlMap = useStableMap(
      React.useMemo(
        () => buildCitationUrlMap(message.parts, message.annotations),
        [message.annotations, message.parts],
      ),
    );
    const citationOrdinalMap = useStableMap(
      React.useMemo(
        () => buildCitationOrdinalMap(message.parts, message.annotations),
        [message.annotations, message.parts],
      ),
    );
    const citationInfoMap = useStableMap(
      React.useMemo(
        () => buildCitationInfoMap(message.parts, message.annotations),
        [message.annotations, message.parts],
      ),
    );
    const handleClickCitation = React.useCallback(
      (citationId: string) => {
        const normalized = citationId.trim();
        const url =
          citationUrlMap.get(normalized) ??
          citationUrlMap.get(normalized.replace(/^s/i, "")) ??
          citationUrlMap.get(normalized.match(/\d+/)?.[0] ?? "");
        if (!url || typeof window === "undefined") return;
        void openExternal(url);
      },
      [citationUrlMap],
    );

    if (isUser && isNoticeOnly(message.parts)) {
      return (
        <NoticeMessage
          message={message}
          onRetry={isLastMessage && !loading && onRegenerate ? () => onRegenerate(message.id) : undefined}
          onDelete={onDelete}
        />
      );
    }

    return (
      <div
        className={cn(
          "group/message relative flex flex-col gap-4",
          isUser ? "items-end" : "items-start",
          selecting && "cursor-pointer rounded-2xl transition-colors",
          selecting && selected && "ring-2 ring-primary/50",
        )}
        data-message-role={message.role.toLowerCase()}
        data-message-loading={loading || undefined}
        onClick={
          selecting && onToggleSelect ? () => onToggleSelect(message.id) : undefined
        }
      >
        {selecting ? (
          <div
            data-export-ignore="true"
            className={cn(
              "absolute -left-9 top-0 flex size-6 items-center justify-center rounded-full border-2 transition-[background-color,border-color,opacity,scale] duration-(--ds-duration-fast) ease-(--ds-ease-soft) starting:scale-75 starting:opacity-0",
              selected
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background",
            )}
          >
            {selected ? <Check className="rikkahub-icon-in size-4" /> : null}
          </div>
        ) : null}
        <div className="flex w-full flex-col gap-2">
          <ChatMessageAvatarRow
            message={message}
            hasMessageContent={hasMessageContent}
            loading={loading}
            assistant={assistant}
            model={model}
          />

          <div className={cn("flex w-full", isUser ? "justify-end" : "justify-start")}>
            <div
              data-message-bubble
              className={cn(
                "flex flex-col gap-2 text-sm leading-[1.72]",
                isUser
                  ? "max-w-[85%] rounded-[var(--ds-radius-lg)] bg-[var(--ds-user-bubble)] px-4 py-2.5 text-[var(--ds-text-primary)]"
                  : showAssistantBubble
                    ? "w-fit max-w-[92%] rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-300)] px-3.5 py-2.5 shadow-[var(--ds-tool-card-shadow)]"
                    : "w-full",
              )}
            >
              <MessageParts
                parts={message.parts}
                messageId={message.id}
                messageCreatedAt={message.createdAt}
                messageFinishedAt={message.finishedAt}
                awaitingApproval={awaitingApproval}
                loading={loading}
                assistant={assistant}
                role={message.role as "USER" | "ASSISTANT" | "SYSTEM" | "TOOL"}
                onToolApproval={onToolApproval}
                onClickCitation={handleClickCitation}
                citationOrdinalMap={citationOrdinalMap}
                citationInfoMap={citationInfoMap}
              />
            </div>
          </div>
        </div>

        {showActions && (
          <div
            data-message-actions
            className="rk-message-actions-reveal"
          >
            <ChatMessageActionsRow
              node={node}
              message={message}
              loading={loading}
              alignRight={isUser}
              onEdit={onEdit}
              onRegenerate={onRegenerate}
              onSelectBranch={onSelectBranch}
              onDelete={onDelete}
              onFork={onFork}
              onTranslate={onTranslate}
              onShare={onShare}
              hasLaterMessages={!isLastMessage}
            />
          </div>
        )}

        {hasModelCallError ? (
          <ModelCallErrorCard
            annotations={message.annotations}
            settingsSearch={modelSettingsSearch}
            onRetry={isLastMessage && !loading && onRegenerate ? () => void onRegenerate(message.id) : undefined}
          />
        ) : null}

        <ChatMessageAnnotationsRow annotations={message.annotations} alignRight={isUser} />

        {message.translation ? (
          <TranslationBlock
            content={message.translation}
            alignRight={isUser}
            onClickCitation={handleClickCitation}
            citationOrdinalMap={citationOrdinalMap}
          />
        ) : null}

        <ChatMessageNerdLineRow message={message} alignRight={isUser} live={loading} />
      </div>
    );
  },
);

// 后端在翻译流式期间往 msg.translation 写的占位哨兵值(conversations.ts),属数据协议,不随 UI 语言变。
const TRANSLATING_SENTINEL = "正在翻译...";

const TranslationBlock = React.memo(
  ({
    content,
    alignRight,
    onClickCitation,
    citationOrdinalMap,
  }: {
    content: string;
    alignRight: boolean;
    onClickCitation: (citationId: string) => void;
    citationOrdinalMap?: Map<string, number>;
  }) => {
    const { t } = useTranslation("message");
    const [collapsed, setCollapsed] = React.useState(false);
    const isLoading = content.trim() === "" || content.trim() === TRANSLATING_SENTINEL;
    const realContent = isLoading ? "" : content;

    // 只有经历过“正在翻译...”哨兵态的新翻译流才启用缓释；历史已有翻译首帧 0ms 静态直出。
    const sawSentinelRef = React.useRef(isLoading);
    if (isLoading) sawSentinelRef.current = true;
    const [isLiveTranslating, setIsLiveTranslating] = React.useState(isLoading);
    const prevContentRef = React.useRef(realContent);

    React.useEffect(() => {
      if (isLoading) {
        setIsLiveTranslating(true);
        prevContentRef.current = "";
        return;
      }
      if (!sawSentinelRef.current) return;
      if (realContent !== prevContentRef.current) {
        prevContentRef.current = realContent;
        setIsLiveTranslating(true);
      }
      const timer = window.setTimeout(() => {
        setIsLiveTranslating(false);
      }, 600);
      return () => window.clearTimeout(timer);
    }, [isLoading, realContent]);

    const smooth = useSmoothStreamText(realContent, {
      streaming: isLiveTranslating,
      enabled: sawSentinelRef.current,
    });

    return (
      <div className={cn("w-full px-1", alignRight ? "text-right" : "text-left")}>
        <div className="my-1 h-px w-full bg-border/70" />
        <div
          className={cn(
            "flex items-center gap-2 py-1",
            alignRight ? "justify-end" : "justify-start",
          )}
        >
          <Languages className="size-4 text-primary" />
          <button
            type="button"
            className="text-sm font-medium text-primary"
            onClick={() => setCollapsed((current) => !current)}
          >
            {t("chat_message.translation")}
          </button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            onClick={() => setCollapsed((current) => !current)}
            aria-label={collapsed ? t("chat_message.expand_translation") : t("chat_message.collapse_translation")}
            title={collapsed ? t("chat_message.expand_translation") : t("chat_message.collapse_translation")}
          >
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform duration-(--ds-duration-base) ease-(--ds-ease-soft)",
                !collapsed && "rotate-180",
              )}
            />
          </Button>
        </div>
        <Collapse open={!collapsed}>
          <div
            data-message-bubble
            className="rounded-md border bg-muted/40 px-3 py-2 text-left text-sm"
          >
            {isLoading ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <span className="size-3.5 animate-spin rounded-full border-2 border-primary/30 border-t-primary" />
                {t("chat_message.translating")}
              </div>
            ) : null}
            {smooth.text.trim() ? (
              <Markdown
                content={smooth.text}
                className="message-markdown"
                isAnimating={smooth.isAnimating}
                streamSpeedCpsRef={smooth.speedCpsRef}
                followSignal={smooth.followSignal}
                onClickCitation={onClickCitation}
                citationOrdinalMap={citationOrdinalMap}
              />
            ) : null}
          </div>
        </Collapse>
      </div>
    );
  },
);
