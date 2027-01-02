import * as React from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, Copy, Ellipsis, GitFork, Languages, Pencil, RefreshCw, Share2, Volume2, VolumeX, Trash2, Zap } from "lucide-react";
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
import { useSmoothStreamText } from "~/hooks/use-smooth-stream-text";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { ChatMessageAnnotationsRow } from "./chat-message-annotations";
import { ChatMessageAvatarRow } from "./chat-message-avatar-row";
import { ContextCheckpointCard } from "./context-checkpoint-card";
import { MessageParts } from "./message-part";
import { AudioPart } from "./parts/audio-part";
import { NoticeCard } from "./parts/notice-part";
import { VideoPart } from "./parts/video-part";
import { ModelCallErrorCard } from "./model-call-error-card";
import { OcrFallbackCard } from "./ocr-fallback-card";
import { partitionUserMessageParts, UserMessageAttachments } from "./user-message-attachments";
import Markdown from "~/components/markdown/markdown";
import { toast } from "sonner";
import { confirmDialog } from "~/stores/confirm-store";

interface ChatMessageProps {
  conversationId?: string;
  node: MessageNodeDto;
  message: MessageDto;
  loading?: boolean;
  /** 会话级"审批等待仍在挂起"(engineStatus awaiting_approval)——pending 工具卡的
   *  计时存活信号,见 ToolPartProps.awaitingApproval。 */
  awaitingApproval?: boolean;
  isLastMessage?: boolean;
  /** 该节点上方是否存在更早的消息（用于检查点提示与分叉可见性）。 */
  hasEarlierMessages?: boolean;
  /** 该节点及上方是否存在至少一枚非首条的检查点，支持「从最近检查点创建分叉」。 */
  canForkFromCheckpoint?: boolean;
  assistant?: AssistantProfile | null;
  model?: ProviderModel | null;
  onEdit?: (message: MessageDto) => void | Promise<void>;
  onRegenerate?: (messageId: string) => void | Promise<void>;
  onSelectBranch?: (nodeId: string, selectIndex: number) => void | Promise<void>;
  onDelete?: (messageId: string) => void | Promise<void>;
  onFork?: (messageId: string, options?: { fromLastCheckpoint?: boolean }) => void | Promise<void>;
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

const NON_WHITESPACE_RE = /\S/;

function hasRenderablePart(part: UIMessagePart): boolean {
  switch (part.type) {
    case "text":
      return NON_WHITESPACE_RE.test(part.text);
    case "image":
    case "video":
    case "audio":
      return NON_WHITESPACE_RE.test(part.url);
    case "document":
      return NON_WHITESPACE_RE.test(part.url) || NON_WHITESPACE_RE.test(part.fileName);
    case "reasoning":
      return NON_WHITESPACE_RE.test(part.reasoning);
    case "tool":
    case "server_tool":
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

function messageHasOcrFallbackError(message: MessageDto): boolean {
  if (message.role !== "ASSISTANT") return false;
  return (message.annotations ?? []).some(
    (annotation) => annotation.type === "ocr_fallback_error",
  );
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
    case "server_tool":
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

function getNerdStats(
  usage: TokenUsage,
  createdAt: string,
  finishedAt: string | null | undefined,
  t: TFunction,
  live = true,
  generationTimeMs?: number | null,
): NerdStatItem[] {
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
    // 速度分母 = 纯生成耗时(优先读取顶层 generationTimeMs,其次 usage.generationMs,均不含轮间工具执行/审批等待)。
    // 工具调用回合用全程墙钟会把速度稀释到失真(内测反馈)。旧数据/未记录时回退全程。
    const pureGenMs =
      typeof generationTimeMs === "number" && generationTimeMs > 0
        ? generationTimeMs
        : usage.generationMs && usage.generationMs > 0
          ? usage.generationMs
          : null;
    const speedMs = pureGenMs ?? durationMs;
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

  return items;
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

interface ParsedCitationSource {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly hostname: string;
}

function extractSearchWebSources(parts: UIMessagePart[]): ParsedCitationSource[] {
  const sources: ParsedCitationSource[] = [];
  for (let p = 0; p < parts.length; p += 1) {
    const part = parts[p]!;
    if (part.type !== "tool" || part.toolName !== "search_web") continue;
    const outputText = part.output
      .filter(
        (outputPart): outputPart is { type: "text"; text: string } => outputPart.type === "text",
      )
      .map((outputPart) => outputPart.text)
      .join("\n");
    const parsed = parseToolOutputJson(outputText);
    if (!parsed || typeof parsed !== "object") continue;
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) continue;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;
      const id = String((item as { id?: unknown }).id ?? "").trim();
      const url = String((item as { url?: unknown }).url ?? "").trim();
      const title = String((item as { title?: unknown }).title ?? "").replace(/\s+/g, " ").trim();
      const hostname = url ? extractHostname(url) : "";
      sources.push({ id, url, title, hostname });
    }
  }
  return sources;
}

function buildAllCitationMaps(
  parts: UIMessagePart[],
  annotations?: UIMessageAnnotation[],
): {
  urlMap: Map<string, string>;
  ordinalMap: Map<string, number>;
  infoMap: Map<string, string>;
} {
  const urlMap = new Map<string, string>();
  const ordinalMap = new Map<string, number>();
  const infoMap = new Map<string, string>();
  let nextOrdinal = 1;
  const assignOrdinal = (key: string) => {
    const trimmed = key.trim();
    if (!trimmed || ordinalMap.has(trimmed)) return;
    ordinalMap.set(trimmed, nextOrdinal++);
  };

  annotations
    ?.filter((annotation) => annotation.type === "url_citation")
    .forEach((annotation, index) => {
      addCitationUrlAlias(urlMap, `${index + 1}`, annotation.url);
      if (annotation.title) addCitationUrlAlias(urlMap, annotation.title, annotation.url);

      const hostname = extractHostname(annotation.url);
      const title = (annotation.title ?? "").replace(/\s+/g, " ").trim();
      if (hostname || title) {
        const encoded = `${hostname}\t${title}`;
        addCitationUrlAlias(infoMap, `${index + 1}`, encoded);
        if (title) addCitationUrlAlias(infoMap, title, encoded);
      }

      const idx = nextOrdinal;
      assignOrdinal(`${idx}`);
      if (annotation.title) assignOrdinal(annotation.title);
    });

  // 单次解析 search_web 工具 JSON 输出，避免每帧重复 3 次 JSON.parse
  let toolItemIndex = 0;
  for (let p = 0; p < parts.length; p += 1) {
    const part = parts[p]!;
    if (part.type !== "tool" || part.toolName !== "search_web") continue;
    const sources = extractSearchWebSources([part]);
    for (let index = 0; index < sources.length; index += 1) {
      const src = sources[index]!;
      if (src.url) {
        if (src.id) addCitationUrlAlias(urlMap, src.id, src.url);
        addCitationUrlAlias(urlMap, `${index + 1}`, src.url);
        if (src.title) addCitationUrlAlias(urlMap, src.title, src.url);
      }
      if (src.hostname || src.title) {
        const encoded = `${src.hostname}\t${src.title}`;
        if (src.id) addCitationUrlAlias(infoMap, src.id, encoded);
        addCitationUrlAlias(infoMap, `${index + 1}`, encoded);
        if (src.title) addCitationUrlAlias(infoMap, src.title, encoded);
      }
      const ordinalForThisItem = nextOrdinal;
      if (src.id) assignOrdinal(src.id);
      assignOrdinal(`${ordinalForThisItem}`);
      if (src.title) assignOrdinal(src.title);
      toolItemIndex += 1;
    }
  }
  void toolItemIndex;

  return { urlMap, ordinalMap, infoMap };
}

function useStableSearchWebParts(parts: UIMessagePart[]): UIMessagePart[] {
  const prevRef = React.useRef<UIMessagePart[]>([]);
  const filtered: UIMessagePart[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.type === "tool" && part.toolName === "search_web") {
      filtered.push(part);
    }
  }
  const prev = prevRef.current;
  if (filtered.length === prev.length && filtered.every((item, idx) => item === prev[idx])) {
    return prev;
  }
  prevRef.current = filtered;
  return filtered;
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
  return buildAllCitationMaps(parts, annotations).infoMap;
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
    canForkFromCheckpoint = false,
  }: {
    node: MessageNodeDto;
    message: MessageDto;
    loading: boolean;
    alignRight: boolean;
    /** 下方还有消息:重新生成会把它们清掉,需要先说清楚。 */
    hasLaterMessages?: boolean;
    canForkFromCheckpoint?: boolean;
    onEdit?: (message: MessageDto) => void | Promise<void>;
    onRegenerate?: (messageId: string) => void | Promise<void>;
    onSelectBranch?: (nodeId: string, selectIndex: number) => void | Promise<void>;
    onDelete?: (messageId: string) => void | Promise<void>;
    onFork?: (messageId: string, options?: { fromLastCheckpoint?: boolean }) => void | Promise<void>;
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

    const handleFork = React.useCallback(async (fromLastCheckpoint = false) => {
      if (!onFork) return;

      setForking(true);
      try {
        await onFork(message.id, fromLastCheckpoint ? { fromLastCheckpoint: true } : undefined);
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
                  void handleFork(false);
                }}
              >
                <GitFork className="size-3.5" />
                {t("chat_message.create_fork")}
              </DropdownMenuItem>
            )}
            {onFork && canForkFromCheckpoint && (
              <DropdownMenuItem
                disabled={actionDisabled}
                onSelect={() => {
                  void handleFork(true);
                }}
              >
                <GitFork className="size-3.5" />
                {t("chat_message.create_fork_from_checkpoint")}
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

    if (!displaySetting?.showTokenUsage || !message.usage) {
      return null;
    }

    const items = getNerdStats(
      message.usage,
      message.createdAt,
      message.finishedAt,
      t,
      live,
      message.generationTimeMs,
    );
    if (items.length === 0) return null;

    return (
      <div
        className={cn(
          "flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-1 text-mini tabular-nums text-muted-foreground/50",
          alignRight ? "justify-end" : "justify-start",
        )}
      >
        {items.map((item) => (
          <div key={item.key} className="inline-flex items-center gap-1">
            {item.icon}
            <span>{item.label}</span>
          </div>
        ))}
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
    conversationId,
    node,
    message,
    loading = false,
    awaitingApproval,
    isLastMessage = false,
    hasEarlierMessages = true,
    canForkFromCheckpoint = false,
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
    const userPartition = React.useMemo(
      () => (isUser ? partitionUserMessageParts(message.parts) : null),
      [isUser, message.parts],
    );
    const shouldRenderBubble = isUser
      ? Boolean(userPartition?.bubbleParts.some(hasRenderablePart))
      : true;
    const hasModelCallError = messageHasModelCallError(message);
    const hasOcrFallbackError = messageHasOcrFallbackError(message);
    const [modelProviderId, providerModelId] = React.useMemo(
      () => [
        providerIdForMessageModel(message.modelId, providers),
        providerModelIdForMessageModel(message.modelId, providers),
      ],
      [message.modelId, providers],
    );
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
    const searchWebParts = useStableSearchWebParts(message.parts);
    const citationMaps = React.useMemo(
      () => buildAllCitationMaps(searchWebParts, message.annotations),
      [message.annotations, searchWebParts],
    );
    const citationUrlMap = useStableMap(citationMaps.urlMap);
    const citationOrdinalMap = useStableMap(citationMaps.ordinalMap);
    const citationInfoMap = useStableMap(citationMaps.infoMap);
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

    if (message.isContextCheckpoint) {
      return (
        <ContextCheckpointCard
          conversationId={conversationId}
          message={message}
          hasEarlierMessages={hasEarlierMessages}
          loading={loading}
          selecting={selecting}
          onDelete={onDelete}
          onForkFromCheckpoint={
            onFork && hasEarlierMessages
              ? () => onFork(message.id, { fromLastCheckpoint: true })
              : undefined
          }
        />
      );
    }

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
          "group/message relative flex min-w-0 w-full flex-col gap-4",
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
        <div className="flex min-w-0 w-full flex-col gap-2">
          <div className="[text-shadow:var(--ds-wallpaper-bare-text-shadow)]">
            <ChatMessageAvatarRow
              message={message}
              hasMessageContent={hasMessageContent}
              loading={loading}
              assistant={assistant}
              model={model}
            />
          </div>

          {userPartition && userPartition.chipAttachments.length > 0 ? (
            <UserMessageAttachments
              parts={userPartition.chipAttachments}
              selecting={selecting}
            />
          ) : null}

          {userPartition && userPartition.standaloneMedia.length > 0 ? (
            <div className="flex min-w-0 w-full justify-end">
              <div className="flex max-w-[85%] flex-col items-end gap-2">
                {userPartition.standaloneMedia.map((mediaPart, mediaIndex) =>
                  mediaPart.type === "video" ? (
                    <VideoPart key={`user-video-${mediaIndex}-${mediaPart.url}`} url={mediaPart.url} />
                  ) : (
                    <AudioPart key={`user-audio-${mediaIndex}-${mediaPart.url}`} url={mediaPart.url} />
                  ),
                )}
              </div>
            </div>
          ) : null}

          {shouldRenderBubble ? (
            <div className={cn("flex min-w-0 w-full", isUser ? "justify-end" : "justify-start")}>
              <div
                data-message-bubble
                className={cn(
                  "flex min-w-0 flex-col gap-2 text-sm leading-[1.72]",
                  isUser
                    ? "max-w-[85%] rounded-[var(--ds-radius-lg)] bg-[var(--ds-user-bubble-surface)] px-4 py-2.5 text-[var(--ds-text-primary)] shadow-[var(--ds-user-bubble-shadow)]"
                    : showAssistantBubble
                      ? "w-fit max-w-[92%] rounded-[var(--ds-radius-lg)] bg-[var(--ds-assistant-bubble-surface)] px-3.5 py-2.5 shadow-[var(--ds-assistant-bubble-shadow)]"
                      : "w-full",
                )}
              >
                <MessageParts
                  parts={userPartition ? userPartition.bubbleParts : message.parts}
                  conversationId={conversationId}
                  activeChatModelId={message.modelId ?? model?.id ?? null}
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
          ) : null}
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
              canForkFromCheckpoint={canForkFromCheckpoint}
            />
          </div>
        )}

        {hasModelCallError ? (
          <div onClick={(e) => e.stopPropagation()}>
            <ModelCallErrorCard
              annotations={message.annotations}
              settingsSearch={modelSettingsSearch}
              onRetry={isLastMessage && !loading && onRegenerate ? () => void onRegenerate(message.id) : undefined}
            />
          </div>
        ) : hasOcrFallbackError ? (
          <OcrFallbackCard
            annotations={message.annotations}
            loading={loading}
            hasLaterMessages={!isLastMessage}
            onRetry={!loading && onRegenerate ? () => onRegenerate(message.id) : undefined}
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
    const isLoading =
      !NON_WHITESPACE_RE.test(content) ||
      (content.length <= 32 && content.trim() === TRANSLATING_SENTINEL);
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
            {NON_WHITESPACE_RE.test(smooth.text) ? (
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
