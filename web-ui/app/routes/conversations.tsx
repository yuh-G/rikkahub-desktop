import * as React from "react";

import { useNavigate, useParams, useSearchParams } from "react-router";

import {
  ConversationQuickJump,
  getConversationMessageAnchorId,
  type ConversationQuickJumpItem,
} from "~/components/conversation-quick-jump";
import { ConversationSidebar } from "~/components/conversation-sidebar";
import { ConversationEmptyState } from "~/components/extended/conversation";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { ChatInput } from "~/components/input/chat-input";
import { VoiceModeBanner } from "~/components/input/voice-mode-banner";
import { useVoiceModeState, voiceMode } from "~/lib/voice/voice-mode";
import { MessageQueuePanel } from "~/components/input/message-queue-panel";
import { GlobalDropZone } from "~/components/global-drop-zone";
import { ChatMessage } from "~/components/message/chat-message";
import { CompactionDivider } from "~/components/message/compaction-divider";
import { ShareExportDialog } from "~/components/message/share-export-dialog";
import { RenameConversationDialog } from "~/components/rename-conversation-dialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Drawer, DrawerContent } from "~/components/ui/drawer";
import { Input } from "~/components/ui/input";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "~/components/ui/resizable";
import { TypingIndicator } from "~/components/ui/typing-indicator";
import { Textarea } from "~/components/ui/textarea";
import { Collapse } from "~/components/ui/collapse";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from "~/components/ui/sidebar";
import { useIsMobile } from "~/hooks/use-mobile";
import { useAvailableCommands } from "~/hooks/use-available-commands";
import { useConversationList } from "~/hooks/use-conversation-list";
import { emitHotkeyAction, onHotkeyAction, type HotkeyBusAction } from "~/lib/hotkey-events";
import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import { useSmoothVirtuosoFollow } from "~/hooks/use-smooth-virtuoso-follow";
import { useTimelineAnchorNavigator } from "~/hooks/use-timeline-anchor-navigator";
import { createClientCommandExecutors, type SlashCommandComposer, type SlashCommandExecutor } from "~/lib/client-commands";
import { extractErrorMessage } from "~/lib/error";
import type { SlashCommandDto } from "~/lib/slash-commands";
import { openSettings } from "~/components/settings/settings-link";
import { registerPendingForegroundConversation } from "~/components/task-completion-notification";
import {
  convertConversationToMarkdown,
  safeMarkdownFilename,
} from "~/lib/export-markdown";
import { exportTextFile } from "~/lib/export-file";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { CHAT_COLUMN_INLINE_PADDING_PX } from "@server/foundation/chat-layout";
import {
  estimateTimelineMessageHeight,
  quantizeTimelineColumnWidth,
  readMeasuredTimelineHeight,
  recordMeasuredTimelineHeight,
} from "~/lib/timeline-height-estimates";
import { cn } from "~/lib/utils";
import { conversationTitleOrEmpty } from "~/lib/display";
import { isCompactionBoundaryMessage } from "~/lib/compaction";
import api, { ApiError } from "~/services/api";
import { TimelineActivityProvider } from "~/contexts/timeline-activity-context";
import { useChatInputStore } from "~/stores";
import { useChainExpandStore } from "~/stores/chain-expand-store";
import {
  evictConversations,
  useConversationEngineStatus,
  useConversationEntry,
  useConversationStore,
} from "~/stores/conversation-store";
import {
  ensureFullConversationDetail,
  loadOlderConversationNodes,
  refreshConversation,
  retainConversationStreamAttention,
  useConversationSubscription,
  warmConversationStream,
} from "~/stores/conversation-stream";
import { WorkbenchHost } from "~/components/workbench/workbench-host";
import { WorkspaceFilesButton } from "~/components/input/workspace-files-button";
import { ContainerPlusMenu } from "~/components/workspace/container-plus-menu";
import { ContainerTabBar } from "~/components/workspace/container-tab-bar";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import { useActiveWallpaperMode } from "~/components/theme-provider";
import {
  AppShellWallpaperUnderlay,
  WallpaperPaneStageUnderlay,
} from "~/components/wallpaper-underlay";
import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import { ConversationTabStrip } from "~/components/workspace/conversation-tab-strip";
import { EngineStatusBar } from "~/components/workspace/engine-status-bar";
import { EnginePluginPanel } from "~/components/workspace/engine-plugin-panel";
import { PaneContainerProvider } from "~/components/workspace/pane-container-context";
import { WorkspaceEmptyState } from "~/components/workspace/workspace-empty-state";
import { useCompressStore, useConversationCompressing } from "~/stores/compress-store";
import {
  useConversationEditingSession,
  useEditingStore,
  type EditingSession,
} from "~/stores/editing-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import {
  CHAT_CONTAINER,
  MAX_PANES,
  flattenColumns,
  groupSiblingOf,
  type ContainerKey,
  type PaneColumn,
  useContainerTabsStore,
} from "~/stores/container-tabs-store";
import { useTabDragStore } from "~/stores/tab-drag-store";
import { confirmDialog } from "~/stores/confirm-store";
import {
  useWorkbench,
  useWorkbenchController,
  WorkbenchProvider,
} from "~/components/workbench/workbench-context";
import {
  type ConversationListDto,
  type MessageNodeDto,
  type MessageDto,
  type ProviderModel,
  type Settings,
  type UIMessagePart,
} from "~/types";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ListChecks,
  Loader2,
  MessageSquare,
  Pencil,
  X,
} from "lucide-react";
import { EmptyGreeting } from "~/components/empty-greeting";
import type { GroupImperativeHandle, PanelImperativeHandle } from "react-resizable-panels";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { recordPromptSent } from "~/components/github-star-prompt";
import { v4 as uuidv4 } from "uuid";
import i18n from "~/i18n";
import { PresenceSurface } from "~/components/ui/motion";
import { MOTION_DURATION_MS, prefersReducedMotion } from "~/lib/motion";
import { TtsPlayBar } from "~/components/tts-play-bar";

interface SelectedNodeMessage {
  node: MessageNodeDto;
  message: MessageNodeDto["messages"][number];
}

const EDIT_DRAFT_ATTACHMENT_MARK = "__from_message_attachment";
const EDIT_DRAFT_SOURCE_INDEX = "__from_message_source_index";
const EMPTY_INPUT_ATTACHMENTS: UIMessagePart[] = [];
const EMPTY_SUGGESTIONS: string[] = [];
// Virtuoso 的 components 必须引用稳定(官方文档明确要求):内联对象每次渲染都是
// 新的组件类型,Header/Footer 被反复卸载重挂 → 尺寸重测(skipAnimationFrameIn-
// ResizeObserver 下同帧同步)→ rangeChanged → setState → 再渲染 → 又是新类型……
// 嵌套更新超 50 次即 React #185 白屏(桌面端快速切换会话高发,崩溃栈实锤 rangeChanged)。
const VirtuosoListHeader = () => <div className="h-4" />;
interface TimelineVirtuosoContext {
  /** 底部留白即提词器跑道：静息 16px；流式期间由跟随引擎临时加高、收尾时无感收回。 */
  runwayRef: (el: HTMLDivElement | null) => void;
}
// 跑道高度由跟随引擎开合,不能充当浏览器滚动锚点(与 Virtuoso 给列表项设的 overflow-anchor:none 同理)。
const VirtuosoListFooter = ({ context }: { context?: TimelineVirtuosoContext }) => (
  <div ref={context?.runwayRef} className="h-4" style={{ overflowAnchor: "none" }} />
);
const VIRTUOSO_COMPONENTS = { Header: VirtuosoListHeader, Footer: VirtuosoListFooter };
const computeTimelineItemKey = (_: number, item: SelectedNodeMessage) => item.message.id;
// 两阶段虚拟化预渲染缓冲区:首帧 0px 秒开视口内消息,下一帧展开至上 1200px / 下 800px 标准虚拟窗口,
// 既保证向上回看预留充足缓冲跑道,又将单会话常驻 DOM 严格收敛在视口邻域 4~6 条消息以内。
const STANDARD_TIMELINE_OVERSCAN = { top: 1200, bottom: 800 } as const;
const COMPRESS_TOKEN_OPTIONS = [500, 1000, 2000, 4000];
// 工作台面板两段式渐进宽度(占横向组宽的百分比):
//   compact(25%):仅浏览文件树时保持紧凑窄栏,把宽敞空间留给主对话;
//   expanded(38%):点开文件检视或代码块预览时自动平滑展宽。
// 注意 react-resizable-panels v4 的数字按像素解析,百分比必须传字符串(如 "25%")。
const WORKBENCH_COMPACT_WIDTH_PCT = 25;
const WORKBENCH_EXPANDED_WIDTH_PCT = 38;
const WORKBENCH_MIN_WIDTH_PCT = 18;
const COMPRESS_KEEP_OPTIONS = [0, 16, 32, 64];
const TRANSLATION_LANGUAGE_KEY = "rikkahub:translate-language";
const TRANSLATION_LANGUAGES = [
  { value: "zh-CN" },
  { value: "zh-TW" },
  { value: "en-US" },
  { value: "ja-JP" },
  { value: "ko-KR" },
  { value: "fr-FR" },
  { value: "de-DE" },
  { value: "es-ES" },
];

interface EditDraft {
  text: string;
  attachments: UIMessagePart[];
  sourceParts: UIMessagePart[];
  textPartIndex: number | null;
}

// 侧栏收起(offcanvas 全隐)或移动端时,正文列顶行需要一个展开入口;
// 常态下折叠按钮在侧栏头部(前端重构A1,明暗切换同步迁往侧栏底部)。
function CollapsedSidebarTrigger() {
  const { isMobile, state } = useSidebar();
  const visible = isMobile || state === "collapsed";
  return (
    <div
      className={cn(
        "flex shrink-0 items-end overflow-hidden transition-[width,opacity,scale] ease-(--ds-ease-soft)",
        visible
          ? "w-7 scale-100 opacity-100 duration-(--ds-duration-base)"
          : "pointer-events-none w-0 scale-90 opacity-0 duration-(--ds-duration-fast)",
      )}
      inert={!visible || undefined}
    >
      <SidebarTrigger className="pointer-events-auto relative z-50 mb-1" />
    </div>
  );
}

function createHomeDraftId() {
  return `home-${uuidv4()}`;
}

function truncatePreviewText(value: string, maxLength = 48): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength)}...`;
}

/**
 * O(maxLength) 提取首部非空白预览摘要：仅扫描前几十个字符即提前终止，
 * 避免流式期间每次 SSE 增量对上万字 reasoning / text 执行全文 `.trim().replace(/\s+/g, " ")`。
 */
function extractLeadingPreview(value: string, maxLength = 48): string | null {
  const len = value.length;
  let i = 0;
  while (i < len && /\s/.test(value[i]!)) {
    i += 1;
  }
  if (i >= len) return null;

  let out = "";
  let inWs = false;
  while (i < len) {
    const ch = value[i]!;
    if (/\s/.test(ch)) {
      inWs = true;
    } else {
      if (inWs) {
        if (out.length >= maxLength) return `${out}...`;
        out += " ";
        inWs = false;
      }
      if (out.length >= maxLength) return `${out}...`;
      out += ch;
    }
    i += 1;
  }
  return out;
}

function getQuickJumpPreview(
  message: MessageDto,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  for (const part of message.parts) {
    if (part.type === "text") {
      const preview = extractLeadingPreview(part.text);
      if (preview) return preview;
    }
  }

  const fallbackPart = message.parts.find(Boolean);
  if (!fallbackPart) return t("conversations.preview.empty_message");

  switch (fallbackPart.type) {
    case "image":
      return t("conversations.preview.image");
    case "video":
      return t("conversations.preview.video");
    case "audio":
      return t("conversations.preview.audio");
    case "document":
      return fallbackPart.fileName.trim().length > 0
        ? t("conversations.preview.document_with_name", {
            name: truncatePreviewText(fallbackPart.fileName.trim(), 32),
          })
        : t("conversations.preview.document");
    case "reasoning": {
      const reasoningPreview = extractLeadingPreview(fallbackPart.reasoning);
      return reasoningPreview ?? t("conversations.preview.thinking");
    }
    case "tool":
    case "server_tool":
      return fallbackPart.toolName.trim().length > 0
        ? t("conversations.preview.tool_with_name", {
            name: truncatePreviewText(fallbackPart.toolName.trim(), 32),
          })
        : t("conversations.preview.tool_call");
    case "loading":
      return t("conversations.preview.thinking");
    case "notice":
      return extractLeadingPreview(fallbackPart.title) ?? "";
    case "text":
      return t("conversations.preview.empty_message");
  }
}

function isAttachmentPart(
  part: UIMessagePart,
): part is Extract<UIMessagePart, { type: "image" | "video" | "audio" | "document" }> {
  return (
    part.type === "image" ||
    part.type === "video" ||
    part.type === "audio" ||
    part.type === "document"
  );
}

function getLastTextPartIndex(parts: UIMessagePart[]): number | null {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type === "text") {
      return index;
    }
  }

  return null;
}

function getDraftSourceIndex(part: UIMessagePart): number | null {
  const value = part.metadata?.[EDIT_DRAFT_SOURCE_INDEX];
  return typeof value === "number" ? value : null;
}

function toEditDraft(message: MessageDto): EditDraft | null {
  const textPartIndex = getLastTextPartIndex(message.parts);
  const text =
    textPartIndex !== null && message.parts[textPartIndex]?.type === "text"
      ? message.parts[textPartIndex].text
      : "";

  const attachments = message.parts.flatMap((part, index) => {
    if (!isAttachmentPart(part)) return [];

    return [
      {
        ...part,
        metadata: {
          ...part.metadata,
          [EDIT_DRAFT_ATTACHMENT_MARK]: true,
          [EDIT_DRAFT_SOURCE_INDEX]: index,
        },
      },
    ];
  });

  if (text.trim().length === 0 && attachments.length === 0) {
    return null;
  }

  return {
    text,
    attachments,
    sourceParts: message.parts,
    textPartIndex,
  };
}

function shouldDeleteAttachmentFileOnRemove(part: UIMessagePart): boolean {
  if (!part.metadata) return true;

  return part.metadata[EDIT_DRAFT_ATTACHMENT_MARK] !== true;
}

function stripEditDraftMetadata(parts: UIMessagePart[]): UIMessagePart[] {
  return parts.map((part) => {
    if (!part.metadata) {
      return part;
    }

    const hasEditMark =
      EDIT_DRAFT_ATTACHMENT_MARK in part.metadata || EDIT_DRAFT_SOURCE_INDEX in part.metadata;
    if (!hasEditMark) {
      return part;
    }

    const nextMetadata = { ...part.metadata };
    delete nextMetadata[EDIT_DRAFT_ATTACHMENT_MARK];
    delete nextMetadata[EDIT_DRAFT_SOURCE_INDEX];

    return {
      ...part,
      metadata: Object.keys(nextMetadata).length > 0 ? nextMetadata : undefined,
    };
  });
}

function buildEditedParts(session: EditingSession, draftParts: UIMessagePart[]): UIMessagePart[] {
  const textPart = draftParts.find(
    (part): part is Extract<UIMessagePart, { type: "text" }> => part.type === "text",
  );
  const editedText = textPart?.text ?? "";

  const retainedAttachmentIndexes = new Set<number>();
  const appendedAttachments: UIMessagePart[] = [];

  draftParts.forEach((part) => {
    if (!isAttachmentPart(part)) return;

    if (part.metadata?.[EDIT_DRAFT_ATTACHMENT_MARK] === true) {
      const sourceIndex = getDraftSourceIndex(part);
      if (sourceIndex !== null) {
        retainedAttachmentIndexes.add(sourceIndex);
      }
      return;
    }

    appendedAttachments.push(part);
  });

  const preservedParts: UIMessagePart[] = [];

  session.sourceParts.forEach((part, index) => {
    if (session.textPartIndex !== null && index === session.textPartIndex && part.type === "text") {
      preservedParts.push({ ...part, text: editedText });
      return;
    }

    if (isAttachmentPart(part)) {
      if (retainedAttachmentIndexes.has(index)) {
        preservedParts.push(part);
      }
      return;
    }

    preservedParts.push(part);
  });

  if (session.textPartIndex === null && textPart && textPart.text.trim().length > 0) {
    return [textPart, ...preservedParts, ...appendedAttachments];
  }

  return [...preservedParts, ...appendedAttachments];
}

function useDraftInputController({
  container,
  activeId,
  isHomeRoute,
  homeDraftId,
  setHomeDraftId,
  setActiveId,
  navigate,
  refreshList,
}: {
  /** 本列所属容器:新会话的归属(workspaceId)由它决定,不读全局激活容器。 */
  container: ContainerKey;
  activeId: string | null;
  isHomeRoute: boolean;
  homeDraftId: string;
  setHomeDraftId: React.Dispatch<React.SetStateAction<string>>;
  setActiveId: React.Dispatch<React.SetStateAction<string | null>>;
  navigate: ReturnType<typeof useNavigate>;
  refreshList: () => void;
}) {
  const draftKey = activeId ?? (isHomeRoute ? homeDraftId : null);
  // 刻意不在这里订阅 drafts[draftKey] 的内容:一旦订阅草稿,每次打字都会让整个窗格
  // (消息列表/对话框/工具条)一起重渲染,造成输入卡顿。草稿内容订阅下沉到
  // ChatInputArea——只有输入区随打字重渲染。
  const setDraftText = useChatInputStore((state) => state.setText);
  const addDraftParts = useChatInputStore((state) => state.addParts);
  const getSubmitParts = useChatInputStore((state) => state.getSubmitParts);
  const clearDraft = useChatInputStore((state) => state.clearDraft);

  const handleSubmit = React.useCallback(async () => {
    if (!draftKey) return;

    const parts = getSubmitParts(draftKey);
    if (parts.length === 0) return;

    if (activeId) {
      // 单端点 StartOrSteer:占用与否由服务端裁决(空闲=落库点火;生成中=排队并在下一模型
      // 请求边界注入,不打断在跑生成)。前端不再按 SSE 滞后的 isGenerating 选端点——快速连发
      // 时那会误判空闲、掐掉自己刚点火的生成。
      await api.post<{ status: string }>(`conversations/${activeId}/messages`, { parts });
      clearDraft(draftKey);
      void recordPromptSent();
      return;
    }

    const conversationId = uuidv4();

    // Send the message BEFORE setting activeId so the detail fetcher doesn't race
    // (`POST /messages` calls ensureConversation on the server; only then does the
    // subsequent `GET /api/conversations/{id}` succeed).
    // 双层标签(M2-1):新会话归属发起它的那一列的容器——工作区容器时把 workspaceId
    // 一并送给 ensureConversation,服务端据此挂载工作区工具与提示词段。并排后必须用
    // 列的容器而不是全局激活容器,否则在非聚焦列发第一句会挂到邻列的工作区上。
    // 左下角在发出前改过的拓展选择一并带上,作这个会话的初值(D19)。
    const extensionSelection = useChatInputStore.getState().extensionDrafts[draftKey];
    const sentDraft = useChatInputStore.getState().drafts[draftKey];
    const releasePendingForeground = await registerPendingForegroundConversation(conversationId);
    try {
      await api.post<{ status: string }>(`conversations/${conversationId}/messages`, {
        parts,
        ...(container !== CHAT_CONTAINER ? { workspaceId: container } : {}),
        ...(extensionSelection ? { extensionSelection } : {}),
      });
    } catch (err) {
      releasePendingForeground();
      throw err;
    }
    void recordPromptSent();
    // 换新草稿键放在请求成功之后:失败时(网络断开、工作区已删)输入框里的内容还在原地。
    // 请求途中接着打的字不跟着发出去的那份一起清掉,带到新会话的输入框里。
    const draftNow = useChatInputStore.getState().drafts[draftKey];
    setHomeDraftId(createHomeDraftId());
    clearDraft(draftKey);
    if (draftNow && sentDraft && draftNow !== sentDraft) {
      const extraText = draftNow.text.startsWith(sentDraft.text)
        ? draftNow.text.slice(sentDraft.text.length).trimStart()
        : draftNow.text;
      const extraParts = draftNow.parts.filter((part) => !sentDraft.parts.includes(part));
      if (extraText) setDraftText(conversationId, extraText);
      if (extraParts.length > 0) addDraftParts(conversationId, extraParts);
    }
    useChatInputStore.getState().clearExtensionDraft(draftKey);
    useContainerTabsStore.getState().openConversation(container, conversationId);

    setActiveId(conversationId);
    navigate(`/c/${conversationId}`);
    window.setTimeout(releasePendingForeground, 300);
    refreshList();
  }, [
    activeId,
    addDraftParts,
    clearDraft,
    container,
    draftKey,
    getSubmitParts,
    navigate,
    refreshList,
    setActiveId,
    setDraftText,
    setHomeDraftId,
  ]);

  const replaceDraft = React.useCallback(
    (text: string, parts: UIMessagePart[]) => {
      if (!draftKey) return;
      clearDraft(draftKey);
      setDraftText(draftKey, text);
      addDraftParts(draftKey, parts);
    },
    [addDraftParts, clearDraft, draftKey, setDraftText],
  );

  const clearCurrentDraft = React.useCallback(() => {
    if (!draftKey) return;
    clearDraft(draftKey);
  }, [clearDraft, draftKey]);

  const getCurrentSubmitParts = React.useCallback(() => {
    if (!draftKey) return [];
    return getSubmitParts(draftKey);
  }, [draftKey, getSubmitParts]);

  return {
    draftKey,
    setDraftText,
    handleSubmit,
    replaceDraft,
    clearCurrentDraft,
    getCurrentSubmitParts,
  };
}

// 输入区渲染边界:把"草稿内容订阅"隔离在这里,这样打字时只有本组件重渲染,
// 而 ConversationsPageInner(侧边栏 / 顶栏 / 对话框 / 面板组 / 消息列表)全部不动。
// 父级传入的都是稳定引用(handlers / useCallback / 原始值),React.memo 让本组件在
// 父级因无关原因(如 SSE 推送)重渲染时也能跳过,只在草稿内容或真正变化的 prop 变化时重渲染。
interface ChatInputAreaProps {
  draftKey: string | null;
  isGenerating: boolean;
  disabled: boolean;
  isEditing: boolean;
  suggestions: string[];
  onSuggestionClick: (suggestion: string) => void;
  onCancelEdit?: () => void;
  shouldDeleteFileOnRemove?: (part: UIMessagePart) => boolean;
  onSend: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  onExportConversation?: (includeReasoning: boolean) => void;
  onCompressConversation?: () => void;
  /** 语音模式开关(仅当选中的 ASR 服务支持 server-VAD 时传入;否则输入区不显示入口)。 */
  onToggleVoiceMode?: () => void;
  voiceModeActive?: boolean;
  slashCommands?: SlashCommandDto[];
  onSlashCommand?: (
    command: SlashCommandDto,
    argument: string,
    composer: SlashCommandComposer,
  ) => Promise<boolean | void> | boolean | void;
  getOptimizeContext?: () => string;
  /** 提示词优化回退用的当前会话 id(未配置优化模型时后端用它回退会话模型)。 */
  conversationId?: string | null;
  /** 队列预览插槽(由父级构造,渲染进输入卡片内顶端)。 */
  queueSlot?: React.ReactNode;
}

const ChatInputArea = React.memo(function ChatInputArea({
  draftKey,
  isGenerating,
  disabled,
  isEditing,
  suggestions,
  onSuggestionClick,
  onCancelEdit,
  shouldDeleteFileOnRemove,
  onSend,
  onStop,
  onExportConversation,
  onCompressConversation,
  onToggleVoiceMode,
  voiceModeActive,
  slashCommands,
  onSlashCommand,
  getOptimizeContext,
  conversationId,
  queueSlot,
}: ChatInputAreaProps) {
  const setText = useChatInputStore((state) => state.setText);
  const addParts = useChatInputStore((state) => state.addParts);
  const replacePartAt = useChatInputStore((state) => state.replacePartAt);
  const removePartAt = useChatInputStore((state) => state.removePartAt);
  const draft = useChatInputStore(
    React.useCallback((state) => (draftKey ? state.drafts[draftKey] : undefined), [draftKey]),
  );
  const inputText = draft?.text ?? "";
  const inputAttachments = draft?.parts ?? EMPTY_INPUT_ATTACHMENTS;

  const handleValueChange = React.useCallback(
    (text: string) => {
      if (!draftKey) return;
      setText(draftKey, text);
    },
    [draftKey, setText],
  );
  const handleAddParts = React.useCallback(
    (parts: UIMessagePart[]) => {
      if (!draftKey || parts.length === 0) return;
      addParts(draftKey, parts);
    },
    [addParts, draftKey],
  );
  const handleReplacePart = React.useCallback(
    (index: number, part: UIMessagePart) => {
      if (!draftKey) return;
      replacePartAt(draftKey, index, part);
    },
    [draftKey, replacePartAt],
  );
  const handleRemovePart = React.useCallback(
    (index: number) => {
      if (!draftKey) return;
      removePartAt(draftKey, index);
    },
    [draftKey, removePartAt],
  );

  return (
    <ChatInput
      value={inputText}
      attachments={inputAttachments}
      ready={draftKey !== null}
      isGenerating={isGenerating}
      disabled={disabled}
      isEditing={isEditing}
      onValueChange={handleValueChange}
      onAddParts={handleAddParts}
      suggestions={suggestions}
      onSuggestionClick={onSuggestionClick}
      onCancelEdit={onCancelEdit}
      shouldDeleteFileOnRemove={shouldDeleteFileOnRemove}
      onReplacePart={handleReplacePart}
      onRemovePart={handleRemovePart}
      onSend={onSend}
      onStop={onStop}
      onExportConversation={onExportConversation}
      onCompressConversation={onCompressConversation}
      onToggleVoiceMode={onToggleVoiceMode}
      voiceModeActive={voiceModeActive}
      slashCommands={slashCommands}
      onSlashCommand={onSlashCommand}
      getOptimizeContext={getOptimizeContext}
      conversationId={conversationId}
      draftKey={draftKey}
      queueSlot={queueSlot}
    />
  );
});

interface QuickJumpActiveHandle {
  setActiveIndex: (index: number) => void;
}

// 活跃轮次状态的唯一消费者是快速跳转条,收进独立小组件:滚动与 rangeChanged 的高频
// 阅读线探测经命令式 ref 只重渲染本组件,巨型 ConversationTimeline(含 Virtuoso)完全
// 不在传播路径上(彻底隔绝 #185 rangeChanged→重渲染正反馈白屏)。
const QuickJumpOverlay = React.forwardRef<
  QuickJumpActiveHandle,
  {
    seedKey: string;
    initialIndex: number;
    indexOffset: number;
    totalCount: number;
    items: ConversationQuickJumpItem[];
    onItemClick: (index: number) => void;
    onLoadOlderAndJumpFirst?: () => void;
  }
>(function QuickJumpOverlay(
  {
    seedKey,
    initialIndex,
    indexOffset,
    totalCount,
    items,
    onItemClick,
    onLoadOlderAndJumpFirst,
  },
  ref,
) {
  const [activeIndex, setActiveIndexState] = React.useState(initialIndex);
  // 切换会话/详情迟到时在 render 期重置初始激活项;分页窗口 prepend 补页(indexOffset 减小)时
  // 同帧原子平移本地下标,杜绝补页瞬间计数器闪跳。
  const seedRef = React.useRef<string | null>(null);
  const prevOffsetRef = React.useRef(indexOffset);
  if (seedRef.current !== seedKey) {
    seedRef.current = seedKey;
    prevOffsetRef.current = indexOffset;
    setActiveIndexState(initialIndex);
  } else if (prevOffsetRef.current !== indexOffset) {
    const delta = prevOffsetRef.current - indexOffset;
    prevOffsetRef.current = indexOffset;
    setActiveIndexState((prev) => Math.max(0, prev + delta));
  }
  React.useImperativeHandle(
    ref,
    () => ({
      setActiveIndex: (next) =>
        setActiveIndexState((prev) => (prev === next ? prev : next)),
    }),
    [],
  );
  return (
    <ConversationQuickJump
      items={items}
      activeIndex={activeIndex}
      indexOffset={indexOffset}
      totalCount={totalCount}
      onItemClick={onItemClick}
      onLoadOlderAndJumpFirst={onLoadOlderAndJumpFirst}
    />
  );
});

/** 消息行的入场:挂载那一刻决定播不播,之后记为已知(滚出视口被回收、再滚回来不重播)。
 *  新的一轮从下方浮上来;同一节点换了内容(切分支、重新生成)只就地淡入——那是横向换版本,
 *  不是新消息从底部来。 */
type TimelineRowMeasureRegistrar = (
  el: HTMLDivElement | null,
  prevEl: HTMLDivElement | null,
  messageId: string,
  freezeMeasurement: boolean,
) => void;

function MessageRow({
  messageId,
  nodeId,
  role,
  knownIds,
  freezeMeasurement,
  onRegisterMeasure,
  className,
  children,
  id,
}: {
  messageId: string;
  nodeId: string;
  role: string;
  knownIds: Set<string>;
  freezeMeasurement: boolean;
  onRegisterMeasure: TimelineRowMeasureRegistrar;
  className?: string;
  children: React.ReactNode;
  id: string;
}) {
  const rowRef = React.useRef<HTMLDivElement | null>(null);
  const measureMetaRef = React.useRef({ messageId, freezeMeasurement, onRegisterMeasure });
  measureMetaRef.current = { messageId, freezeMeasurement, onRegisterMeasure };

  const [enter] = React.useState<"user" | "assistant" | "fade" | null>(() =>
    knownIds.has(messageId)
      ? null
      : knownIds.has(nodeId)
        ? "fade"
        : role === "USER"
          ? "user"
          : "assistant",
  );
  React.useEffect(() => {
    knownIds.add(messageId);
    knownIds.add(nodeId);
  }, [knownIds, messageId, nodeId]);

  // 绝不在 React commit / unmount 阶段调用 .offsetHeight 同步强制布局（否则会在虚拟列表摘除上方旧节点、
  // 尚未更新 paddingTop 的半提交态触发 Blink ClampScrollOffsetAfterOverflowChange 反向夹紧回跳！）。
  // 统一注册到时间线级共享 ResizeObserver，在浏览器排版完成后异步记录 borderBoxSize，卸载期 0 DOM 读取。
  const attachRowRef = React.useCallback((node: HTMLDivElement | null) => {
    const prev = rowRef.current;
    if (prev === node) return;
    rowRef.current = node;
    const meta = measureMetaRef.current;
    meta.onRegisterMeasure(node, prev, meta.messageId, meta.freezeMeasurement);
  }, []);

  React.useEffect(() => {
    const el = rowRef.current;
    if (el) {
      onRegisterMeasure(el, null, messageId, freezeMeasurement);
    }
  }, [freezeMeasurement, messageId, onRegisterMeasure]);

  return (
    <div
      ref={attachRowRef}
      id={id}
      className={cn(
        className,
        enter === "user" && "rk-msg-enter-user",
        enter === "assistant" && "rk-msg-enter-assistant",
        enter === "fade" && "rikkahub-animate-fade-in",
      )}
    >
      {children}
    </div>
  );
}

const ConversationTimeline = React.memo(
  ({
    activeId,
    active = true,
    isHomeRoute,
    settings,
    contentClassName,
    onEdit,
    onDelete,
    onFork,
    onRegenerate,
    onSelectBranch,
    onTranslate,
    onToolApproval,
  }: {
    activeId: string | null;
    /** 是否是窗格当前显示的那一份(见 RetainedTimelines;隐藏的保活实例不抢流式注意力、不响应 ?msg=)。 */
    active?: boolean;
    isHomeRoute: boolean;
    settings: Settings | null;
    contentClassName?: string;
    onEdit: (message: MessageDto) => void | Promise<void>;
    onDelete: (messageId: string) => Promise<void>;
    onFork: (messageId: string, options?: { fromLastCheckpoint?: boolean }) => Promise<void>;
    onRegenerate: (messageId: string) => Promise<void>;
    onSelectBranch: (nodeId: string, selectIndex: number) => Promise<void>;
    onTranslate: (messageId: string) => Promise<void>;
    onToolApproval: (
      toolCallId: string,
      approved: boolean,
      reason: string,
      answer?: string,
      alwaysAllowInSession?: boolean,
    ) => Promise<void>;
  }) => {
    const { t } = useTranslation("page");
    // colocation(D 族支柱②):详情状态在消息面板本地订阅、本地派生 —— 流式增量
    // 只重渲染本子树,顶层(侧边栏/顶栏/输入区)不在传播路径上。切换会话时 store
    // 按 id 直读,缓存命中则首帧就是新会话完整内容(原 render 阶段换内容语义天然满足,
    // 下游 knownIdsRef/滚动播种依赖这一点)。
    const entry = useConversationEntry(activeId);
    const detail = entry?.detail ?? null;
    // I-2(专题2):窗口化快照——detail.messages 是绝对下标 [nodesOffset, total) 的已
    // 加载后缀。Virtuoso 用 firstItemIndex=nodesOffset 做顶部插入的滚动锚定;本组件内
    // 一律使用"已加载数组的本地下标",只在 itemContent/rangeChanged(回调携带全局
    // 偏移)处换算。scrollToIndex/initialTopMostItemIndex 本就是本地坐标,无需换算。
    const nodesOffset = detail?.nodesOffset ?? 0;
    // bug1 兜底:react-virtuoso 不支持 firstItemIndex 原地增大(尺寸树错乱 → 底部
    // 幽灵空白/尾部条目消失)。数据层已尽力避免(mergeConversationSnapshot 前缀保留),
    // 但仍有合法缩窗路径(如离开期间新增消息超过一个快照窗口,本地前缀接不上)——
    // 此时唯一正确的处理是重挂载列表。render 期播种(与 knownIdsRef 同模式)。
    const offsetEpochRef = React.useRef({ activeId: null as string | null, offset: 0, epoch: 0 });
    if (offsetEpochRef.current.activeId !== activeId) {
      offsetEpochRef.current = { activeId, offset: nodesOffset, epoch: 0 };
    } else if (nodesOffset > offsetEpochRef.current.offset) {
      offsetEpochRef.current.epoch += 1;
      offsetEpochRef.current.offset = nodesOffset;
    } else if (nodesOffset < offsetEpochRef.current.offset) {
      offsetEpochRef.current.offset = nodesOffset; // 向上翻页(prepend)是受支持方向,只跟踪
    }
    const listRemountEpoch = offsetEpochRef.current.epoch;
    // 缓存命中时即使订阅尚未建立也不进加载态 —— 内容已在屏上,快照到达后静默校正
    const detailLoading = (entry?.subscribing ?? false) && detail === null;
    const detailError = entry?.error ?? null;
    const isGenerating = detail?.isGenerating ?? false;
    // 域4-1 审批等待(本地订阅,同 colocation 原则):pending 工具卡的计时存活判据——
    // 挂起仍在 = 等用户期间秒数照走(#59 刻意语义);重启后遗留的死 pending 卡不再走表。
    const awaitingApproval = useConversationEngineStatus(activeId)?.phase === "awaiting_approval";
    const conversationTitle = conversationTitleOrEmpty(detail?.title);
    const conversationAssistantId = detail?.assistantId ?? null;
    const selectedNodeItemCacheRef = React.useRef<
      WeakMap<MessageNodeDto, SelectedNodeMessage>
    >(new WeakMap());
    const selectedNodeMessages = React.useMemo<SelectedNodeMessage[]>(() => {
      if (!detail) return [];
      const cache = selectedNodeItemCacheRef.current;
      return detail.messages.map((node) => {
        const message = node.messages[node.selectIndex] ?? node.messages[0];
        const cached = cache.get(node);
        if (cached && cached.message === message) {
          return cached;
        }
        const fresh: SelectedNodeMessage = { node, message };
        cache.set(node, fresh);
        return fresh;
      });
    }, [detail]);
    const canQuickJump =
      Boolean(activeId) && !detailLoading && !detailError && selectedNodeMessages.length > 1;
    const assistant = React.useMemo(() => {
      if (!settings) return null;
      return (
        settings.assistants.find((item) => item.id === conversationAssistantId) ??
        settings.assistants[0] ??
        null
      );
    }, [conversationAssistantId, settings]);
    const modelById = React.useMemo(() => {
      const map = new Map<string, ProviderModel>();
      if (!settings) return map;

      for (const provider of settings.providers) {
        for (const model of provider.models) {
          if (!map.has(model.id)) {
            map.set(model.id, model);
          }
        }
      }

      return map;
    }, [settings]);
    const fallbackModel = React.useMemo(() => {
      if (!settings) return null;
      const fallbackId = assistant?.chatModelId ?? settings.chatModelId;
      return (
        modelById.get(fallbackId) ??
        settings.providers.flatMap((provider) => provider.models)[0] ??
        null
      );
    }, [assistant?.chatModelId, modelById, settings]);

    // 仅对"进入会话(或切换会话)之后才新出现的消息"播放入场动画。首次加载的历史
    // 消息一律不动画——避免长会话进入时 N 条消息并发播 4 属性动画拖垮首屏 mount。
    // activeId 变化(切换会话)→ 重新锁定当前消息集为新会话的"历史";detail 延迟
    // 加载(锁定时为空、随后才有消息)的场景,在消息首次出现时补锁定一次。
    const knownIdsRef = React.useRef<{ activeId: string | null; ids: Set<string> } | null>(null);
    if (
      knownIdsRef.current === null ||
      knownIdsRef.current.activeId !== activeId ||
      (knownIdsRef.current.ids.size === 0 && selectedNodeMessages.length > 0)
    ) {
      knownIdsRef.current = {
        activeId,
        ids: new Set(selectedNodeMessages.flatMap((item) => [item.message.id, item.node.id])),
      };
    }
    const knownMessageIds = knownIdsRef.current.ids;

    // I-2:向上翻页 prepend 的老节点不是"新消息",不播入场动画——offset 变小即 prepend,
    // 把新出现的前缀 id 并入已知集合(含"分享/导出拉全量"一次性展开的场景)。
    const prevOffsetRef = React.useRef<{ activeId: string | null; offset: number }>({
      activeId,
      offset: nodesOffset,
    });
    if (prevOffsetRef.current.activeId !== activeId) {
      prevOffsetRef.current = { activeId, offset: nodesOffset };
    } else if (nodesOffset !== prevOffsetRef.current.offset) {
      if (nodesOffset < prevOffsetRef.current.offset) {
        const prepended = prevOffsetRef.current.offset - nodesOffset;
        for (const item of selectedNodeMessages.slice(0, prepended)) {
          knownIdsRef.current.ids.add(item.message.id);
          knownIdsRef.current.ids.add(item.node.id);
        }
      }
      prevOffsetRef.current = { activeId, offset: nodesOffset };
    }

    const virtuosoRef = React.useRef<VirtuosoHandle>(null);
    // "回到底部"按钮的滚动距离判定与平滑追底挂载用(复现实测:平滑滚动跨越大段未测量的巨型条目时
    // 会因尺寸修正中途卡死,永远到不了底;远距离改瞬时跳转,近距离保留平滑动画)
    const scrollerElRef = React.useRef<HTMLElement | Window | null>(null);
    const lastScrollerWidthRef = React.useRef(0);
    const [scrollerEl, setScrollerEl] = React.useState<HTMLElement | null>(null);
    const [runwayEl, setRunwayEl] = React.useState<HTMLDivElement | null>(null);
    const virtuosoContext = React.useMemo<TimelineVirtuosoContext>(() => ({ runwayRef: setRunwayEl }), []);
    const handleScrollerRef = React.useCallback((el: HTMLElement | Window | null) => {
      scrollerElRef.current = el;
      if (el instanceof HTMLElement && el.clientWidth > 0) {
        lastScrollerWidthRef.current = el.clientWidth;
      }
      setScrollerEl(el instanceof HTMLElement ? el : null);
    }, []);
    // I-2:滚到已加载顶部时向上翻页(去重/到头判断在 loadOlderConversationNodes 内)
    const handleStartReached = React.useCallback(() => {
      if (activeId) void loadOlderConversationNodes(activeId);
    }, [activeId]);
    const [isAtBottom, setIsAtBottom] = React.useState(true);
    // 贴底态的唯一权威是跟随引擎的图钉(useSmoothVirtuosoFollow),这里的 ref/state 只是它经 onPinChange 推送的镜像。
    const isAtBottomRef = React.useRef(true);
    const isNearStreamingTailRef = React.useRef(true);
    const streamAttentionLeaseRef = React.useRef<{ id: string; release: () => void } | null>(null);
    const activeStateRef = React.useRef({ active, activeId });
    activeStateRef.current = { active, activeId };

    // 命令式流式注意力同步（零 setState，遵守 #185 rangeChanged 无重渲染铁律）：
    // 仅当用户正在观看当前激活会话，且贴底或位于距底 1.15 屏之内（如就近展开阅读流式思维链卡片）时，
    // 才保持 30Hz 实时喂水；一旦上翻离开流式尾部超过 1.15 屏，立即释放租约切入 250ms + requestIdleCallback
    // 空闲片攒批（恢复 v6 边流式边翻页零顿挫体验，不再因 800px 预渲染缓冲区与巨型末条消息使整屏上翻全程高频重排）。
    const computeNearStreamingTail = React.useCallback((): boolean => {
      if (isAtBottomRef.current) return true;
      const el = scrollerElRef.current;
      if (!(el instanceof HTMLElement) || el.clientHeight <= 0) return false;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      return distance <= Math.max(480, el.clientHeight * 1.15);
    }, []);

    const syncStreamAttention = React.useCallback(() => {
      const { active: isPaneActive, activeId: currentId } = activeStateRef.current;
      const shouldRetain =
        isPaneActive &&
        Boolean(currentId) &&
        (isAtBottomRef.current || isNearStreamingTailRef.current);
      const existing = streamAttentionLeaseRef.current;
      if (!shouldRetain) {
        if (existing) {
          streamAttentionLeaseRef.current = null;
          existing.release();
        }
        return;
      }
      if (existing && existing.id === currentId) return;
      if (existing) {
        streamAttentionLeaseRef.current = null;
        existing.release();
      }
      streamAttentionLeaseRef.current = {
        id: currentId!,
        release: retainConversationStreamAttention(currentId!),
      };
    }, []);

    const totalListHeightRef = React.useRef(0);
    React.useEffect(() => {
      // 切换会话时 Virtuoso 按 key 重挂,旧会话的总高度不应参与比较
      totalListHeightRef.current = 0;
      isNearStreamingTailRef.current = true;
    }, [activeId]);
    const handleAtBottomStateChange = React.useCallback(
      (atBottom: boolean) => {
        isAtBottomRef.current = atBottom;
        isNearStreamingTailRef.current = atBottom ? true : computeNearStreamingTail();
        syncStreamAttention();
        setIsAtBottom(atBottom);
      },
      [computeNearStreamingTail, syncStreamAttention],
    );

    // 边流式边翻页时在滚动中低开销检测距底是否越过 1.15 屏阈值，越界即刻切入 requestIdleCallback 攒批
    React.useEffect(() => {
      if (!active || !isGenerating || !scrollerEl) return;
      const onScroll = () => {
        const nextNear = computeNearStreamingTail();
        if (nextNear !== isNearStreamingTailRef.current) {
          isNearStreamingTailRef.current = nextNear;
          syncStreamAttention();
        }
      };
      onScroll();
      scrollerEl.addEventListener("scroll", onScroll, { passive: true });
      return () => scrollerEl.removeEventListener("scroll", onScroll);
    }, [active, computeNearStreamingTail, isGenerating, scrollerEl, syncStreamAttention]);
    // 用户往上翻着看时到达的新消息,等他滚回来时已经是旧消息了,不该在视口边缘浮上来:
    // 不在底部时出现的新 id 直接记为已知。保活的隐藏实例同理:离开期间产生、回来时随快照
    // 补进来的消息(subscribing = 快照还没落地)也不是「刚刚出现」的。只在条数变化时扫一遍已加载窗口。
    const lastSeenCountRef = React.useRef(selectedNodeMessages.length);
    if (selectedNodeMessages.length !== lastSeenCountRef.current) {
      lastSeenCountRef.current = selectedNodeMessages.length;
      if ((!isAtBottomRef.current || !active || entry?.subscribing) && knownIdsRef.current) {
        for (const item of selectedNodeMessages) {
          knownIdsRef.current.ids.add(item.message.id);
          knownIdsRef.current.ids.add(item.node.id);
        }
      }
    }
    React.useEffect(() => {
      syncStreamAttention();
    }, [active, activeId, isAtBottom, syncStreamAttention]);
    React.useEffect(
      () => () => {
        const existing = streamAttentionLeaseRef.current;
        if (existing) {
          streamAttentionLeaseRef.current = null;
          existing.release();
        }
      },
      [],
    );
    const isSmoothFollowingRef = React.useRef(false);
    // 打开会话的首帧渲染批量控制(专题2 加餐):increaseViewportBy=800 会让 Virtuoso
    // 挂载时连滚动缓冲区一并渲染,每条长消息的 markdown 管线(remark+KaTeX)要
    // 4-20ms,叠加 DOM 提交与布局就是用户看到的“空白/加载中”。改成两阶段:首帧只
    // 渲染视口内(overscan=0),首次内容绘制后的浏览器空闲期再扩回 800px 滚动预渲染
    // 缓冲——首开耗时与缓冲大小解耦,滚动体验不变。切换会话时重置。
    const [overscanExpanded, setOverscanExpanded] = React.useState(false);
    const overscanExpandedRef = React.useRef(false);
    overscanExpandedRef.current = overscanExpanded;
    React.useEffect(() => {
      setOverscanExpanded(false);
    }, [activeId]);
    const hasRenderedContent = !detailLoading && !detailError && selectedNodeMessages.length > 0;
    React.useEffect(() => {
      if (overscanExpanded || !hasRenderedContent) return;
      // 首帧以 overscan=0 完成绘制上屏后，紧接在下一宏任务展开预渲染缓冲（不再拖延至 300~1500ms 之后，
      // 防止用户已开始上翻阅读且 Virtuoso 50ms 方向锁归零后才迟到触发缓冲区挂载引发无锚定位移）。
      let timer = 0;
      const frame = window.requestAnimationFrame(() => {
        timer = window.setTimeout(() => setOverscanExpanded(true), 0);
      });
      return () => {
        window.cancelAnimationFrame(frame);
        if (timer) window.clearTimeout(timer);
      };
    }, [overscanExpanded, hasRenderedContent]);
    const [isAtTop, setIsAtTop] = React.useState(false);
    const quickJumpRef = React.useRef<QuickJumpActiveHandle | null>(null);
    const didInitialScrollRef = React.useRef<string | null>(null);
    const ensureFullForFocusRef = React.useRef<string | null>(null);

    // C 族闪动修复:"回到底部"按钮延迟出现 —— Virtuoso 挂载稳定期可能瞬时回调
    // atBottom=false→true,立即渲染按钮就是闪现一帧(与加载提示的 250ms 延迟同理)。
    // 150ms 内恢复贴底则全程不可见;真离底(用户上滚)时延迟不可感知。
    const [showJumpToBottom, setShowJumpToBottom] = React.useState(false);
    React.useEffect(() => {
      if (isAtBottom) {
        setShowJumpToBottom(false);
        return;
      }
      const timer = window.setTimeout(() => setShowJumpToBottom(true), 150);
      return () => window.clearTimeout(timer);
    }, [isAtBottom]);

    // 会话内分享: 点消息"分享"进入选择模式, 默认选中该消息及之前所有(对齐 APP).
    // 确认后弹出导出格式选择 (Markdown / 图片). 切换会话时清理, 避免残留选中态.
    // 以 ref 持有最新列表快照，使 handleShare / handleSelectAllToggle 引用在 30Hz 流式增量期间保持绝对稳定，
    // 杜绝因 onShare 引用每帧变化击穿视口内所有历史消息的 React.memo(ChatMessage)。
    const [shareSelecting, setShareSelecting] = React.useState(false);
    const [shareSelectedIds, setShareSelectedIds] = React.useState<Set<string>>(() => new Set());
    const [shareDialogOpen, setShareDialogOpen] = React.useState(false);
    const timelineSnapshotRef = React.useRef({ nodesOffset, selectedNodeMessages });
    timelineSnapshotRef.current = { nodesOffset, selectedNodeMessages };

    const handleShare = React.useCallback(
      async (messageId: string) => {
        // I-2:默认选中"该消息及之前所有"需要完整历史;窗口化时先拉全量。拿不到完整
        // 历史(网络失败)则放弃进入选择模式——绝不拿截断的数据当作全部内容分享。
        const snapshot = timelineSnapshotRef.current;
        let source = snapshot.selectedNodeMessages;
        if (activeId && snapshot.nodesOffset > 0) {
          const full = await ensureFullConversationDetail(activeId);
          if (!full) return;
          source = full.messages.map((node) => ({
            node,
            message: node.messages[node.selectIndex] ?? node.messages[0],
          }));
        }
        const idx = source.findIndex((item) => item.message.id === messageId);
        if (idx < 0) return;
        const ids = new Set<string>();
        for (let i = 0; i <= idx; i++) {
          ids.add(source[i]!.message.id);
        }
        setShareSelectedIds(ids);
        setShareSelecting(true);
      },
      [activeId],
    );

    const handleToggleSelect = React.useCallback((messageId: string) => {
      setShareSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(messageId)) {
          next.delete(messageId);
        } else {
          next.add(messageId);
        }
        return next;
      });
    }, []);

    const handleCancelShare = React.useCallback(() => {
      setShareSelecting(false);
      setShareSelectedIds(new Set());
    }, []);

    const handleSelectAllToggle = React.useCallback(() => {
      const currentMessages = timelineSnapshotRef.current.selectedNodeMessages;
      setShareSelectedIds((prev) => {
        if (prev.size >= currentMessages.length) return new Set();
        return new Set(currentMessages.map((item) => item.message.id));
      });
    }, []);

    const handleConfirmShare = React.useCallback(() => {
      if (shareSelectedIds.size === 0) {
        setShareSelecting(false);
        return;
      }
      setShareSelecting(false);
      setShareDialogOpen(true);
    }, [shareSelectedIds.size]);

    React.useEffect(() => {
      setShareSelecting(false);
      setShareSelectedIds(new Set());
      setShareDialogOpen(false);
    }, [activeId]);

    // 搜索命中跳转时 URL 带 ?msg=<messageId>,用它定位到命中那条消息(对齐安卓)。
    const [searchParams] = useSearchParams();
    // ?msg= 指向当前显示的会话;隐藏着的保活实例不认它(否则会去它自己的消息里找、找不到还拉全量)。
    const focusMessageId = active ? searchParams.get("msg") : null;

    // Layer 4: 帧同步无过冲阻尼追底 + 定向回吸图钉 + 划选冻结锁
    const autoScrollEnabled = !focusMessageId && settings?.displaySetting.enableAutoScroll !== false;
    const {
      isSmoothFollowing,
      lastUserEscapeAtRef,
      handleVirtuosoAtBottomStateChange,
      repinBottom,
      escapeBottom,
      beginBottomSeek,
      cancelBottomSeek,
      bottomSeekUntilRef,
      syncPinFromGeometry,
    } = useSmoothVirtuosoFollow({
      scrollerEl,
      runwayEl,
      active,
      isGenerating,
      enabled: autoScrollEnabled,
      isAtBottomRef,
      onPinChange: handleAtBottomStateChange,
    });
    isSmoothFollowingRef.current = isSmoothFollowing;

    // 首帧定位:按 (activeId, focusMessageId, 是否已有非空消息) 播种一次稳定对象引用，
    // 避免流式期间每次 selectedNodeMessages 数组换新都在 Virtuoso props 上制造无意义的新对象。
    const initialLocationSeedRef = React.useRef<{
      key: string;
      wasEmpty: boolean;
      value: { index: number; align: "start" | "end" };
    } | null>(null);
    const locationSeedKey = `${activeId ?? "home"}:${focusMessageId ?? ""}:${listRemountEpoch}`;
    if (
      initialLocationSeedRef.current === null ||
      initialLocationSeedRef.current.key !== locationSeedKey ||
      (initialLocationSeedRef.current.wasEmpty && selectedNodeMessages.length > 0)
    ) {
      let nextLocation: { index: number; align: "start" | "end" } = {
        index: Math.max(0, selectedNodeMessages.length - 1),
        align: "end",
      };
      if (focusMessageId) {
        const idx = selectedNodeMessages.findIndex((item) =>
          item.node.messages.some((m) => m.id === focusMessageId),
        );
        if (idx >= 0) nextLocation = { index: idx, align: "start" };
      }
      initialLocationSeedRef.current = {
        key: locationSeedKey,
        wasEmpty: selectedNodeMessages.length === 0,
        value: nextLocation,
      };
    }
    const initialLocation = initialLocationSeedRef.current.value;

    const getLatestSelectedItems = React.useCallback(
      () => timelineSnapshotRef.current.selectedNodeMessages,
      [],
    );
    const getLatestNodesOffset = React.useCallback(
      () => timelineSnapshotRef.current.nodesOffset,
      [],
    );
    const handleActiveLocalIndexChange = React.useCallback((localIndex: number) => {
      quickJumpRef.current?.setActiveIndex(localIndex);
    }, []);

    // 单一权威纵向滚动状态机：统管 pinned_bottom / seeking_bottom / seeking_anchor / anchored_hold / free_scroll，
    // 彻底废除跨 Hook 顺序耦合的 BridgeRef 与固定毫秒超时启发式。
    const {
      jumpToLocalIndex: handleQuickJumpItemClick,
      scrollToBottomDeterministically,
      abortAnchorNavigation,
      handleTotalListHeightChanged,
      handleRangeChanged,
    } = useTimelineAnchorNavigator({
      active,
      activeId,
      isGenerating,
      hasFocusTarget: Boolean(focusMessageId),
      autoScrollEnabled,
      scrollerEl,
      scrollerElRef,
      virtuosoRef,
      getItems: getLatestSelectedItems,
      getNodesOffset: getLatestNodesOffset,
      totalListHeightRef,
      isAtBottomRef,
      isSmoothFollowingRef,
      lastUserEscapeAtRef,
      bottomSeekUntilRef,
      overscanExpandedRef,
      overscanConfig: STANDARD_TIMELINE_OVERSCAN,
      initialLocalIndex: initialLocation.index,
      repinBottom,
      escapeBottom,
      beginBottomSeek,
      cancelBottomSeek,
      syncPinFromGeometry,
      onActiveLocalIndexChange: handleActiveLocalIndexChange,
    });

    // 静息态尾部追加跟底：Virtuoso followOutput 已永久设为 false，流式期由 useSmoothContainerFollow 丝滑推进；
    // 非流式静息期若贴底状态下尾部追加了新节点（以 nodesOffset + length 严格递增判别，天然排除顶部 prepend 翻页），单次瞬时对齐新尾项。
    const tailAppendSeedRef = React.useRef<{
      activeId: string | null;
      tailEndIndex: number;
    }>({
      activeId,
      tailEndIndex: nodesOffset + selectedNodeMessages.length,
    });
    React.useEffect(() => {
      const nextTailEnd = nodesOffset + selectedNodeMessages.length;
      if (tailAppendSeedRef.current.activeId !== activeId) {
        tailAppendSeedRef.current = { activeId, tailEndIndex: nextTailEnd };
        return;
      }
      const appendedAtTail = nextTailEnd > tailAppendSeedRef.current.tailEndIndex;
      tailAppendSeedRef.current = { activeId, tailEndIndex: nextTailEnd };
      if (
        appendedAtTail &&
        active &&
        autoScrollEnabled &&
        isAtBottomRef.current &&
        !isGenerating &&
        !isSmoothFollowingRef.current &&
        selectedNodeMessages.length > 0
      ) {
        abortAnchorNavigation(true);
        const targetIndex = selectedNodeMessages.length - 1;
        const frame = window.requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({
            index: targetIndex,
            behavior: "auto",
            align: "end",
          });
        });
        return () => window.cancelAnimationFrame(frame);
      }
    }, [
      abortAnchorNavigation,
      active,
      activeId,
      autoScrollEnabled,
      isGenerating,
      nodesOffset,
      selectedNodeMessages.length,
    ]);

    // 用户发出新消息时（即使与助手占位消息同批抵达）自动清冷却并重钉底部；距底超 2 屏时直达末轮
    const lastUserMessageIdRef = React.useRef<string | null>(null);
    const lastUserSeedConvRef = React.useRef<string | null>(null);
    React.useEffect(() => {
      let latestUserId: string | null = null;
      for (let i = selectedNodeMessages.length - 1; i >= 0; i -= 1) {
        const msg = selectedNodeMessages[i]!.message;
        if (msg.role === "USER") {
          latestUserId = msg.id;
          break;
        }
      }
      if (lastUserSeedConvRef.current !== activeId) {
        lastUserSeedConvRef.current = activeId;
        lastUserMessageIdRef.current = latestUserId;
        return;
      }
      if (latestUserId && latestUserId !== lastUserMessageIdRef.current && autoScrollEnabled) {
        abortAnchorNavigation(true);
        repinBottom();
        const el = scrollerElRef.current;
        if (
          el instanceof HTMLElement &&
          el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight * 2
        ) {
          virtuosoRef.current?.scrollToIndex({
            index: selectedNodeMessages.length - 1,
            behavior: "auto",
            align: "end",
          });
        }
      }
      lastUserMessageIdRef.current = latestUserId;
    }, [abortAnchorNavigation, activeId, selectedNodeMessages, autoScrollEnabled, repinBottom]);

    // 加载指示延迟出现:本地请求通常几十 ms 内返回,"加载中"只闪一帧反而像故障。
    // 250ms 内完成则全程只见空白→内容;真慢(远端大会话)才浮现文案。
    const [showLoadingHint, setShowLoadingHint] = React.useState(false);
    React.useEffect(() => {
      if (!detailLoading) {
        setShowLoadingHint(false);
        return;
      }
      const timer = window.setTimeout(() => setShowLoadingHint(true), 250);
      return () => window.clearTimeout(timer);
    }, [detailLoading]);

    React.useEffect(() => {
      if (!active || !activeId || detailLoading || detailError || selectedNodeMessages.length === 0) {
        return;
      }
      if (!focusMessageId) {
        // 无聚焦消息:进入/切换会话时滚底部一次。流式新消息的跟底统一交给 useSmoothVirtuosoFollow。
        const bottomKey = `${activeId}:bottom`;
        if (didInitialScrollRef.current === bottomKey) return;
        didInitialScrollRef.current = bottomKey;
        const lastIndex = selectedNodeMessages.length - 1;
        const frame = window.requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({ index: lastIndex, behavior: "auto", align: "end" });
        });
        return () => window.cancelAnimationFrame(frame);
      }
      // 有聚焦消息(搜索命中):定位到它所在 node。后端 search 索引每个 node 的全部分支,命中可能
      // 是 selectIndex 之外的消息;只看渲染链会找不到,所以遍历所有分支定位到该消息所在轮次(对齐安卓)。
      const nodeIdx = selectedNodeMessages.findIndex((item) =>
        item.node.messages.some((m) => m.id === focusMessageId),
      );
      if (nodeIdx < 0) {
        // I-2:命中的可能是窗口之外的老消息——按需拉全量,detail 更新后本 effect 重跑定位。
        // 每个 focusMessageId 只拉一次,拉不到(已删)则维持现状不空转。
        if (nodesOffset > 0 && activeId && ensureFullForFocusRef.current !== focusMessageId) {
          ensureFullForFocusRef.current = focusMessageId;
          void ensureFullConversationDetail(activeId);
        }
        return;
      }
      const focusKey = `${activeId}:focus:${focusMessageId}`;
      if (didInitialScrollRef.current === focusKey) return;
      didInitialScrollRef.current = focusKey;
      // 复用单一权威消息锚定状态机(多跳收敛 + 无超时纯几何上方保持锁),彻底取代旧版固定 100/300/600ms 盲试定时器
      const frame = window.requestAnimationFrame(() => {
        handleQuickJumpItemClick(nodeIdx, { instant: true });
      });
      return () => window.cancelAnimationFrame(frame);
    }, [
      active,
      activeId,
      detailError,
      detailLoading,
      focusMessageId,
      handleQuickJumpItemClick,
      nodesOffset,
      selectedNodeMessages,
    ]);

    // 按消息实测缓存 + 结构化估算播种 Virtuoso 初始尺寸树（同 initialLocationSeedRef，每个挂载周期仅生成一次稳定引用，流式 0Hz 开销）。
    // 注意：切勿同时传 defaultItemHeight，react-virtuoso 属性应用顺序中 defaultItemHeight 先填非空 sizeTree 会使 heightEstimates 被静默忽略。
    const uiScaleRaw = Number(settings?.displaySetting.uiFontSize);
    const rootFontSizePx =
      Number.isFinite(uiScaleRaw) && uiScaleRaw > 0 ? 16 * uiScaleRaw : 16;
    const { effectiveColWidth, widthBucket: timelineWidthBucket } = quantizeTimelineColumnWidth(
      scrollerEl?.clientWidth ||
        lastScrollerWidthRef.current ||
        (typeof window !== "undefined" ? window.innerWidth : 1024),
      {
        wideLayout: settings?.displaySetting.wideLayout === true,
        wideLayoutMargin: settings?.displaySetting.wideLayoutMargin,
        rootFontSizePx,
      },
    );
    const latestWidthBucketRef = React.useRef(timelineWidthBucket);
    latestWidthBucketRef.current = timelineWidthBucket;

    // 时间线级单一共享 ResizeObserver：在浏览器完成排版后纯异步读取 borderBoxSize 写入高度缓存，
    // 后台隐藏态(!active)或流式活跃尾行(freezeMeasurement)严格跳过，组件卸载期 0 DOM 访问、0 同步重排。
    const measuredElementsRef = React.useRef<
      Map<Element, { messageId: string; freezeMeasurement: boolean }>
    >(new Map());
    const rowResizeObserverRef = React.useRef<ResizeObserver | null>(null);
    React.useEffect(() => {
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver((entries) => {
        if (!activeStateRef.current.active) return;
        const fallbackBucket = latestWidthBucketRef.current;
        for (const entry of entries) {
          const meta = measuredElementsRef.current.get(entry.target);
          if (!meta || meta.freezeMeasurement) continue;
          const borderBox = entry.borderBoxSize?.[0];
          const height =
            borderBox && typeof borderBox.blockSize === "number"
              ? borderBox.blockSize
              : entry.contentRect.height;
          const inlineSize =
            borderBox && typeof borderBox.inlineSize === "number" && borderBox.inlineSize > 0
              ? borderBox.inlineSize
              : entry.contentRect.width > 0
                ? entry.contentRect.width + CHAT_COLUMN_INLINE_PADDING_PX
                : 0;
          const bucket =
            inlineSize > 0
              ? Math.round(Math.max(240, inlineSize - CHAT_COLUMN_INLINE_PADDING_PX) / 32)
              : fallbackBucket;
          if (height > 0) {
            recordMeasuredTimelineHeight(bucket, meta.messageId, height);
          }
        }
      });
      rowResizeObserverRef.current = ro;
      for (const el of measuredElementsRef.current.keys()) {
        ro.observe(el);
      }
      return () => {
        ro.disconnect();
        rowResizeObserverRef.current = null;
      };
    }, []);

    const handleRegisterRowMeasure = React.useCallback<TimelineRowMeasureRegistrar>(
      (el, prevEl, messageId, freezeMeasurement) => {
        const ro = rowResizeObserverRef.current;
        if (prevEl && prevEl !== el) {
          measuredElementsRef.current.delete(prevEl);
          ro?.unobserve(prevEl);
        }
        if (el) {
          const prevMeta = measuredElementsRef.current.get(el);
          measuredElementsRef.current.set(el, { messageId, freezeMeasurement });
          if (!prevMeta) {
            ro?.observe(el);
          } else if (prevMeta.freezeMeasurement && !freezeMeasurement) {
            // 流式刚收尾解冻时若尾帧高度未再跳变，主动重注册一次触发异步 ResizeObserver 记录终局高度
            ro?.unobserve(el);
            ro?.observe(el);
          }
        }
      },
      [],
    );

    const heightEstimatesSeedRef = React.useRef<{
      key: string;
      wasEmpty: boolean;
      value: number[];
    } | null>(null);
    const estimatesSeedKey = `${activeId ?? "home"}:${listRemountEpoch}`;
    if (
      heightEstimatesSeedRef.current === null ||
      heightEstimatesSeedRef.current.key !== estimatesSeedKey ||
      (heightEstimatesSeedRef.current.wasEmpty && selectedNodeMessages.length > 0)
    ) {
      const estimateOptions = {
        autoCloseThinking: settings?.displaySetting.autoCloseThinking !== false,
        expandedByKey: useChainExpandStore.getState().expandedByKey,
      };
      const estimates = selectedNodeMessages.map(
        ({ message }) =>
          readMeasuredTimelineHeight(timelineWidthBucket, message.id) ??
          estimateTimelineMessageHeight(message, effectiveColWidth, estimateOptions),
      );
      heightEstimatesSeedRef.current = {
        key: estimatesSeedKey,
        wasEmpty: selectedNodeMessages.length === 0,
        value: estimates,
      };
    }
    const initialHeightEstimates = heightEstimatesSeedRef.current.value;

    const handleLoadOlderAndJumpFirst = React.useCallback(async () => {
      if (!activeId) return;
      const full = await ensureFullConversationDetail(activeId);
      if (!full) return;
      window.requestAnimationFrame(() => {
        handleQuickJumpItemClick(0);
      });
    }, [activeId, handleQuickJumpItemClick]);

    // C 族闪动修复:滚动指示状态随会话切换在 render 阶段播种(与上方 knownIdsRef 同模式)。
    const scrollSeedRef = React.useRef<{ activeId: string | null; wasEmpty: boolean } | null>(null);
    if (
      scrollSeedRef.current === null ||
      scrollSeedRef.current.activeId !== activeId ||
      (scrollSeedRef.current.wasEmpty && selectedNodeMessages.length > 0)
    ) {
      scrollSeedRef.current = { activeId, wasEmpty: selectedNodeMessages.length === 0 };
      isAtBottomRef.current = !focusMessageId;
      setIsAtBottom(!focusMessageId);
      setIsAtTop(selectedNodeMessages.length <= 2);
    }

    // 轮次条条目与数组双重身份保持(D 族支柱③):
    // 1. WeakMap<MessageDto, Item> 让全部历史未变消息 O(1) 原样命中;
    // 2. Map<messageId, Item> 让正在流式增长的末条消息在首 48 字预览定型后复用同一 Item 引用;
    // 3. 若映射后整条数组逐项引用未变,直接复用上一轮数组引用 —— 配合稳定 handleQuickJumpItemClick,
    //    QuickJumpOverlay 与数百个刻度行在流式输出期间实现 0Hz 重渲染。
    const quickJumpCacheRef = React.useRef<{
      t: unknown;
      map: WeakMap<MessageDto, ConversationQuickJumpItem>;
      byId: Map<string, ConversationQuickJumpItem>;
      prevItems: ConversationQuickJumpItem[];
    } | null>(null);
    if (quickJumpCacheRef.current === null || quickJumpCacheRef.current.t !== t) {
      quickJumpCacheRef.current = {
        t,
        map: new WeakMap(),
        byId: new Map(),
        prevItems: [],
      };
    }
    const quickJumpCacheState = quickJumpCacheRef.current;
    const quickJumpItems = React.useMemo(() => {
      const { map, byId, prevItems } = quickJumpCacheState;
      const nextItems = selectedNodeMessages.map(({ message }) => {
        const hit = map.get(message);
        if (hit) return hit;
        const effectiveRole = message.isContextCheckpoint ? "CHECKPOINT" : message.role;
        const preview = message.isContextCheckpoint
          ? t("conversations.compaction_divider")
          : getQuickJumpPreview(message, t);
        const prevById = byId.get(message.id);
        if (prevById && prevById.role === effectiveRole && prevById.preview === preview) {
          map.set(message, prevById);
          return prevById;
        }
        const item: ConversationQuickJumpItem = {
          id: message.id,
          role: effectiveRole,
          preview,
        };
        map.set(message, item);
        byId.set(message.id, item);
        return item;
      });
      if (byId.size > nextItems.length * 2 + 64) {
        byId.clear();
        for (const item of nextItems) byId.set(item.id, item);
      }
      if (
        nextItems.length === prevItems.length &&
        nextItems.every((item, idx) => item === prevItems[idx])
      ) {
        return prevItems;
      }
      quickJumpCacheState.prevItems = nextItems;
      return nextItems;
    }, [quickJumpCacheState, selectedNodeMessages, t]);

    const hasActiveWallpaper = Boolean(settings?.displaySetting.wallpaper?.enabled);
    const fadeTopVisible = !isAtTop;
    const fadeBottomVisible = !isAtBottom && !isSmoothFollowing;
    const loadedMessageCount = selectedNodeMessages.length;

    // 预计算每个已加载位置之前(含自身)最近检查点的全局下标:用于 O(1) 判定「从最近检查点创建分叉」是否可用。
    // 窗口化长会话(nodesOffset > 0)若检查点位于尚未加载的更早前缀中,由服务端快照元数据 latestCheckpointNodeIndex 补齐。
    const serverLatestCheckpointIdx =
      typeof entry?.detail?.latestCheckpointNodeIndex === "number"
        ? entry.detail.latestCheckpointNodeIndex
        : -1;
    const lastCheckpointGlobalIdxAt = React.useMemo(() => {
      const result = Array.from<number>({ length: selectedNodeMessages.length });
      let latest =
        serverLatestCheckpointIdx > 0 && serverLatestCheckpointIdx < nodesOffset
          ? serverLatestCheckpointIdx
          : -1;
      for (let i = 0; i < selectedNodeMessages.length; i += 1) {
        if (selectedNodeMessages[i]?.message.isContextCheckpoint) {
          latest = nodesOffset + i;
        }
        result[i] = latest;
      }
      return result;
    }, [nodesOffset, selectedNodeMessages, serverLatestCheckpointIdx]);

    const renderTimelineItem = React.useCallback(
      (index: number, { node, message }: SelectedNodeMessage) => {
        const liveModel = message.modelId ? modelById.get(message.modelId) : undefined;
        const snapshotModel: ProviderModel | null =
          !liveModel && message.modelSnapshot
            ? {
                id: message.modelId || message.modelSnapshot.modelId,
                modelId: message.modelSnapshot.modelId,
                displayName: message.modelSnapshot.displayName,
                type: "CHAT",
              }
            : null;
        const model = liveModel ?? snapshotModel ?? fallbackModel;
        // I-2:index 携带 firstItemIndex 全局偏移,换算回已加载数组的本地下标
        const localIndex = index - nodesOffset;
        const isLastLoaded = localIndex === loadedMessageCount - 1;
        const hasEarlierMessages = index > 0;
        const canForkFromCheckpoint = (lastCheckpointGlobalIdxAt[localIndex] ?? -1) > 0;
        // 压缩发生点分割线:工作区压缩完成时服务端在"当时的最新消息"上落
        // compaction_boundary 注解,线画在该消息下方(普通对话使用内联 ContextCheckpointCard)。
        const dividerBelow = isCompactionBoundaryMessage(message);
        return (
          <MessageRow
            id={getConversationMessageAnchorId(message.id)}
            messageId={message.id}
            nodeId={node.id}
            role={message.isContextCheckpoint ? "CHECKPOINT" : message.role}
            knownIds={knownMessageIds}
            freezeMeasurement={isGenerating && isLastLoaded}
            onRegisterMeasure={handleRegisterRowMeasure}
            className={cn("rk-chat-column px-4 py-2", contentClassName)}
          >
            <ChatMessage
              conversationId={activeId ?? undefined}
              node={node}
              message={message}
              loading={isGenerating && isLastLoaded}
              awaitingApproval={awaitingApproval}
              isLastMessage={isLastLoaded}
              hasEarlierMessages={hasEarlierMessages}
              canForkFromCheckpoint={canForkFromCheckpoint}
              assistant={assistant}
              model={model}
              onEdit={onEdit}
              onDelete={onDelete}
              onFork={onFork}
              onRegenerate={onRegenerate}
              onSelectBranch={onSelectBranch}
              onTranslate={onTranslate}
              onToolApproval={onToolApproval}
              selecting={shareSelecting}
              selected={shareSelectedIds.has(message.id)}
              onToggleSelect={handleToggleSelect}
              onShare={handleShare}
            />
            {dividerBelow ? <CompactionDivider /> : null}
          </MessageRow>
        );
      },
      [
        activeId,
        assistant,
        awaitingApproval,
        contentClassName,
        fallbackModel,
        handleRegisterRowMeasure,
        handleShare,
        handleToggleSelect,
        isGenerating,
        knownMessageIds,
        lastCheckpointGlobalIdxAt,
        loadedMessageCount,
        modelById,
        nodesOffset,
        onDelete,
        onEdit,
        onFork,
        onRegenerate,
        onSelectBranch,
        onToolApproval,
        onTranslate,
        shareSelectedIds,
        shareSelecting,
      ],
    );

    return (
      // @container/timeline:消息区自身作为容器基准。分栏时窗格窄,右侧轮次跳转轨需要
      // 在消息列(max-w-3xl)之外留出 gutter 才不压正文——视口断点(lg:)判不出单个窗格
      // 的真实宽度,正是「轨道贴着消息叠在一起」的根因。
      <div className="@container/timeline relative flex-1 min-h-0">
        {!activeId && !isHomeRoute ? (
          <ConversationEmptyState
            icon={<MessageSquare className="size-10" />}
            title={t("conversations.empty_state.select_title")}
            description={t("conversations.empty_state.select_description")}
          />
        ) : detailLoading ? (
          showLoadingHint ? (
            <ConversationEmptyState
              title={t("conversations.empty_state.loading_title")}
              description={t("conversations.empty_state.loading_description")}
            />
          ) : null
        ) : detailError ? (
          <ConversationEmptyState
            title={t("conversations.empty_state.error_title")}
            description={detailError}
          />
        ) : selectedNodeMessages.length === 0 ? (
          isGenerating ? (
            <div className="flex items-start px-4 py-2">
              <TypingIndicator className="px-1 py-2" />
            </div>
          ) : (
            <ConversationEmptyState
              icon={<MessageSquare className="size-10" />}
              title={t("conversations.empty_state.no_message_title")}
              description={t("conversations.empty_state.no_message_description")}
            />
          )
        ) : (
          <div
            className="rk-scroll-fade-host relative h-full w-full"
            data-fade-top={hasActiveWallpaper ? (fadeTopVisible ? "true" : "false") : undefined}
            data-fade-bottom={hasActiveWallpaper ? (fadeBottomVisible ? "true" : "false") : undefined}
          >
            <div
              aria-hidden="true"
              className="rk-scroll-edge-fade-top"
              data-visible={fadeTopVisible ? "true" : "false"}
            />
            <div
              aria-hidden="true"
              className="rk-scroll-edge-fade-bottom"
              data-visible={fadeBottomVisible ? "true" : "false"}
            />
            <Virtuoso
              key={`${activeId ?? "home"}:${listRemountEpoch}`}
              ref={virtuosoRef}
              scrollerRef={handleScrollerRef}
              className="h-full"
              data={selectedNodeMessages}
              // I-2:顶部插入的滚动锚定。prepend 时 store 原子地同步减小 offset 与增长
              // messages,Virtuoso 保持视口稳定;offset=0(绝大多数会话)时行为与旧版一致。
              firstItemIndex={nodesOffset}
              startReached={handleStartReached}
              initialTopMostItemIndex={initialLocation}
              heightEstimates={initialHeightEstimates}
              // 尺寸测量不等下一帧(官方对新浏览器的推荐配置):Virtuoso 缺省把 ResizeObserver 回调推迟到 rAF,
              // 挂载稳定期"渲染→测量"要迭代多轮,纯帧等待就 100-200ms。关掉后同帧完成。
              // 前提:rangeChanged 绝不重渲染本组件(见 QuickJumpOverlay),否则"测量→回调→重渲染→再测量"
              // 同步嵌套会击穿 React 更新深度上限(#185)。它在 Chromium 下会报一次
              // "ResizeObserver loop completed with undelivered notifications",v6 起即如此,被推迟的通知下一帧补投。
              skipAnimationFrameInResizeObserver
              computeItemKey={computeTimelineItemKey}
              // 永久关闭 Virtuoso 原生 followOutput：流式与收尾统一由 useSmoothVirtuosoFollow 三相提词器接管，
              // 静息尾部新消息由 tailAppendSeedRef 显式定位，彻底根除 Virtuoso followOutputSystem 100ms
              // "SIZE_INCREASED" 闭包在分数缩放/上方重挂载微增 1px 时将用户上翻强行拉回底部的顽疾(#82)。
              followOutput={false}
              atBottomStateChange={handleVirtuosoAtBottomStateChange}
              atTopStateChange={setIsAtTop}
              totalListHeightChanged={handleTotalListHeightChanged}
              rangeChanged={handleRangeChanged}
              // 切入后台保活态时不将 overscan 砍回 0（避免后台卸载重排改变 scrollTop），交由外层 content-visibility:hidden 原地冻结
              increaseViewportBy={overscanExpanded ? STANDARD_TIMELINE_OVERSCAN : 0}
              components={VIRTUOSO_COMPONENTS}
              context={virtuosoContext}
              itemContent={renderTimelineItem}
            />
          </div>
        )}

        {!detailLoading && !detailError && activeId && selectedNodeMessages.length > 0 ? (
          <>
            <PresenceSurface
              show={shareSelecting}
              preset="floating-pill"
              className="absolute bottom-4 left-1/2 z-20 -translate-x-1/2"
            >
              <div className="flex items-center gap-1 rounded-full border bg-background/95 p-1 shadow-lg backdrop-blur">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleCancelShare}
                  title={t("conversations.share.cancel", "取消选择")}
                >
                  <X className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="px-2"
                  onClick={handleSelectAllToggle}
                  title={t("conversations.share.select_all", "全选 / 取消全选")}
                >
                  <ListChecks className="size-4" />
                  <span className="ml-1 text-xs tabular-nums">{shareSelectedIds.size}</span>
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  className="px-2"
                  disabled={shareSelectedIds.size === 0}
                  onClick={handleConfirmShare}
                  title={t("conversations.share.confirm", "导出选中消息")}
                >
                  <Check className="size-4" />
                </Button>
              </div>
            </PresenceSurface>
            <Button
              aria-label={t("conversations.scroll_to_bottom", "滚动到底部")}
              aria-hidden={!(showJumpToBottom && !shareSelecting)}
              tabIndex={showJumpToBottom && !shareSelecting ? 0 : -1}
              className={cn(
                "absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full shadow-md transition-[opacity,translate,scale,background-color,box-shadow] ease-(--ds-ease-soft) hover:shadow-lg dark:bg-background dark:hover:bg-muted",
                showJumpToBottom && !shareSelecting
                  ? "translate-y-0 scale-100 opacity-100 duration-(--ds-duration-fast)"
                  : "pointer-events-none translate-y-2 scale-90 opacity-0 duration-(--ds-duration-micro)",
              )}
              onClick={scrollToBottomDeterministically}
              size="icon"
              type="button"
              variant="outline"
            >
              <ArrowDown className="size-4" />
            </Button>
            {canQuickJump ? (
              <QuickJumpOverlay
                ref={quickJumpRef}
                seedKey={`${activeId ?? "home"}:${selectedNodeMessages.length === 0}`}
                initialIndex={initialLocation.index}
                indexOffset={nodesOffset}
                totalCount={Math.max(
                  nodesOffset + selectedNodeMessages.length,
                  detail?.nodeStamps?.length ?? 0,
                )}
                items={quickJumpItems}
                onItemClick={handleQuickJumpItemClick}
                onLoadOlderAndJumpFirst={nodesOffset > 0 ? handleLoadOlderAndJumpFirst : undefined}
              />
            ) : null}
          </>
        ) : null}
        <ShareExportDialog
          open={shareDialogOpen}
          onOpenChange={setShareDialogOpen}
          messages={selectedNodeMessages
            .filter((item) => shareSelectedIds.has(item.message.id))
            .map((item) => item.message)}
          title={conversationTitle ?? ""}
        />
      </div>
    );
  },
);

/** 每个窗格除正在看的会话外,再保留几份最近看过的会话视图(切回来时内容、滚动位置都还在)。 */
const RETAINED_TIMELINES = 3;

type TimelineProps = React.ComponentProps<typeof ConversationTimeline>;

/**
 * 会话视图保活:最近看过的几个会话各自留一份 ConversationTimeline,不在看的隐藏起来(仍占位排版、
 * 不可见、不可交互),切回来时不必重新挂载、重排虚拟列表,内容当帧就在,滚动位置也还是离开时的样子。
 * 消息列表是虚拟化的,每份只有视口附近的几条在 DOM 里,保活成本是常数级。隐藏实例不订阅流
 * (订阅只跟着当前会话走),回来时快照校正。
 *
 * 用 content-visibility:hidden 而不是 display:none 隐藏:前者跳过隐藏内容的排版与绘制(不拖慢正在看的
 * 会话滚动),但保留布局状态与滚动位置;display:none 会让虚拟列表量到 0 高,回来时要重新测量、位置会跳。槽位按下标固定,换人只替换最久没看的那个槽位,其余实例的 DOM 位置不动(移动滚动容器的
 * DOM 节点会丢滚动位置)。
 */
function RetainedTimelines({
  activeId,
  hidden,
  ...props
}: Omit<TimelineProps, "activeId" | "active"> & { activeId: string | null; hidden?: boolean }) {
  const slotsRef = React.useRef<(string | null)[]>(Array.from({ length: RETAINED_TIMELINES }, () => null));
  const recentRef = React.useRef<string[]>([]);
  // 会话被删除(store 显式淘汰其条目)后,它的保活实例跟着腾出槽位。
  const evicted = useConversationStore((state) =>
    slotsRef.current.filter((id) => id && id !== activeId && !state.entries[id]).join(","),
  );
  if (evicted) {
    for (const id of evicted.split(",")) {
      const index = slotsRef.current.indexOf(id);
      if (index >= 0) slotsRef.current[index] = null;
    }
  }
  // render 期登记(幂等:重复执行结果相同),当帧就把当前会话放进槽位。
  if (activeId && !hidden) {
    const slots = slotsRef.current;
    if (!slots.includes(activeId)) {
      const empty = slots.indexOf(null);
      const victim = empty >= 0 ? empty : slots.indexOf(recentRef.current[recentRef.current.length - 1] ?? null);
      slots[victim >= 0 ? victim : 0] = activeId;
    }
    recentRef.current = [activeId, ...recentRef.current.filter((id) => id !== activeId && slots.includes(id))];
  }
  const shownId = hidden ? null : activeId;

  // 会话切换直接瞬切：旧槽位在同一次 React 提交中立即进入 invisible + content-visibility:hidden，
  // 不做交叉淡出或渐进透明度动画，彻底杜绝新旧两份会话文字叠印残影，充分发挥保活槽位当帧立现的响应速度。
  return (
    <>
      {slotsRef.current.map((id, index) => {
        if (!id) return <React.Fragment key={`slot-${index}`} />;
        const shown = id === shownId;
        return (
          <div
            key={id}
            className={cn(
              "absolute inset-0 flex",
              !shown && "pointer-events-none invisible [content-visibility:hidden]",
            )}
            data-timeline-shown={shown ? "" : undefined}
            aria-hidden={shown ? undefined : true}
            inert={!shown || undefined}
          >
            <TimelineActivityProvider active={shown}>
              <ConversationTimeline {...props} activeId={id} active={shown} isHomeRoute={shown && props.isHomeRoute} />
            </TimelineActivityProvider>
          </div>
        );
      })}
      {!hidden && !activeId ? (
        <div key="none" className="absolute inset-0 flex" data-timeline-shown="">
          <ConversationTimeline {...props} activeId={null} />
        </div>
      ) : null}
    </>
  );
}

export function meta() {
  return [
    { title: i18n.t("page:conversations.meta.title") },
    {
      name: "description",
      content: i18n.t("page:conversations.meta.description"),
    },
  ];
}

export default function ConversationsPage() {
  const workbench = useWorkbenchController();

  return (
    <WorkbenchProvider value={workbench}>
      <ConversationsPageInner />
    </WorkbenchProvider>
  );
}

// ===== 分栏:每列一份的会话视图 =====
// 订阅/选择器/草稿/编辑态/三个会话级对话框全部收进本组件,以 conversationId 为参数——
// 双栏/三栏 = 渲染多个实例。流订阅(entries 多路)与草稿(drafts 按会话键)天然隔离,
// 打字/流式只重渲染所属列。页面层只保留侧栏、容器标签、热键、工作台等全局职责。
// L 轮一级分栏:列 = (容器, 容器内窗格下标),故容器归属由 props 显式传入。

type CurrentAssistantValue = ReturnType<typeof useCurrentAssistant>["currentAssistant"];

interface ConversationPaneViewProps {
  /** 本列所属容器(一级并排:同屏可有多个容器)。 */
  container: ContainerKey;
  /** 本列在所属容器内的窗格下标。 */
  paneIndex: number;
  /** 本列是否为聚焦列(路由/侧栏跟随它)。 */
  focused: boolean;
  /** 本列的会话:焦点列由路由权威(null = "新对话"态);非焦点列 = 窗格激活标签。 */
  conversationId: string | null;
  isHomeRoute: boolean;
  homeDraftId: string;
  setHomeDraftId: React.Dispatch<React.SetStateAction<string>>;
  setActiveId: React.Dispatch<React.SetStateAction<string | null>>;
  navigate: ReturnType<typeof useNavigate>;
  refreshList: () => void;
  settings: Settings | null;
  conversations: ConversationListDto[];
  activeWorkspace?: React.ComponentProps<typeof WorkspaceEmptyState>["workspace"];
  currentAssistantId: ReturnType<typeof useCurrentAssistant>["currentAssistantId"];
  currentAssistant: CurrentAssistantValue;
  onRenameConversation: (conversationId: string, title: string) => Promise<void>;
  onFocusPane: (container: ContainerKey, index: number) => void;
}

const ConversationPaneView = React.memo(function ConversationPaneView({
  container,
  paneIndex,
  focused,
  conversationId,
  isHomeRoute,
  homeDraftId,
  setHomeDraftId,
  setActiveId,
  navigate,
  refreshList,
  settings,
  conversations,
  activeWorkspace,
  currentAssistantId,
  currentAssistant,
  onRenameConversation,
  onFocusPane,
}: ConversationPaneViewProps) {
  const { t } = useTranslation("page");
  const activeWallpaperMode = useActiveWallpaperMode();
  const activeId = conversationId;
  // 非聚焦列永远有会话(多窗格不变量:空窗格即收起),"新对话"态只属于聚焦列。
  const paneIsHome = focused && isHomeRoute;

  // 编辑绑定按会话键控全局存活(editing-store,与 drafts 同款):切走再切回续编辑,
  // 发送不再静默腐化成"发新消息"。窗格本地仅留 UI 瞬态。
  const editingSession = useConversationEditingSession(activeId);
  const beginEdit = useEditingStore((state) => state.beginEdit);
  const endEdit = useEditingStore((state) => state.endEdit);
  const [compressDialogOpen, setCompressDialogOpen] = React.useState(false);
  const [compressTargetTokens, setCompressTargetTokens] = React.useState(2000);
  const [compressKeepRecent, setCompressKeepRecent] = React.useState(32);
  // 目标 Token / 保留条数系统有合理默认(与 /compact 指令同值),收进「高级选项」,不每次摆给用户。
  const [compressAdvancedOpen, setCompressAdvancedOpen] = React.useState(false);
  const [compressAdditionalPrompt, setCompressAdditionalPrompt] = React.useState("");
  // 压缩状态全局化(compress-store):压缩是长任务,状态不随本组件卸载而丢——切页回来
  // busy 互斥/spinner/取消句柄照常;取消语义(R7-4)不变,后端落库前查 request.signal。
  const compressing = useConversationCompressing(activeId);
  const [translationDialogMessageId, setTranslationDialogMessageId] = React.useState<string | null>(
    null,
  );
  // 记住上次选的目标语言:多数人总是译成同一种,下次打开直接回车即可。
  const [translationLanguage, setTranslationLanguageState] = React.useState(() => {
    try {
      const saved = localStorage.getItem(TRANSLATION_LANGUAGE_KEY);
      if (saved && TRANSLATION_LANGUAGES.some((item) => item.value === saved)) return saved;
    } catch {
      /* 隐私模式/存储被禁:退回按界面语言猜 */
    }
    return i18n.language?.startsWith("zh") ? "zh-CN" : navigator.language || "en-US";
  });
  const setTranslationLanguage = React.useCallback((value: string) => {
    setTranslationLanguageState(value);
    try {
      localStorage.setItem(TRANSLATION_LANGUAGE_KEY, value);
    } catch {
      /* 同上:只是少记一次偏好 */
    }
  }, []);
  const [translatingMessage, setTranslatingMessage] = React.useState(false);
  const [systemPromptDialogOpen, setSystemPromptDialogOpen] = React.useState(false);
  const [systemPromptDraft, setSystemPromptDraft] = React.useState("");

  // 订阅生命周期挂在窗格顶层:窗格打开即持流,与消息面板的条件渲染解耦。
  // 分栏 = 每窗格各挂一份,同会话自动共享一条流。
  useConversationSubscription(activeId);
  // 窄选择器取标量/稳定引用 —— 流式增量期间这些值不变,窗格壳零重渲染。
  const conversationAssistantId = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.assistantId ?? null) : null,
  );
  const conversationSystemPrompt = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.systemPrompt ?? null) : null,
  );
  const conversationIsGenerating = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.isGenerating ?? false) : false,
  );
  // 消息发送队列快照(SSE 直通,队空为 null):队列面板据此渲染。
  const conversationMessageQueue = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.messageQueue ?? null) : null,
  );
  const hasDetail = useConversationStore((state) =>
    activeId ? state.entries[activeId]?.detail != null : false,
  );
  const hasMessages = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.messages.length ?? 0) > 0 : false,
  );
  // P5:工作区会话的手动压缩走 pi 原生 compaction(压引擎记忆,UI 历史不动)——
  // 压缩框隐藏"目标 Token/保留最近消息"(那是 UI 历史压缩的参数),文案换语义。
  const isWorkspaceConversation = useConversationStore((state) =>
    activeId ? Boolean(state.entries[activeId]?.detail?.workspaceId) : false,
  );
  const detailLoading = useConversationStore((state) => {
    if (!activeId) return false;
    const entry = state.entries[activeId];
    return (entry?.subscribing ?? false) && (entry?.detail ?? null) === null;
  });
  const detailError = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.error ?? null) : null,
  );
  const chatSuggestions =
    useConversationStore((state) =>
      activeId ? state.entries[activeId]?.detail?.chatSuggestions : undefined,
    ) ?? EMPTY_SUGGESTIONS;

  const {
    draftKey,
    setDraftText,
    handleSubmit,
    replaceDraft,
    clearCurrentDraft,
    getCurrentSubmitParts,
  } = useDraftInputController({
    container,
    activeId,
    isHomeRoute: paneIsHome,
    homeDraftId,
    setHomeDraftId,
    setActiveId,
    navigate,
    refreshList,
  });

  const activeConversationMeta = conversations.find((item) => item.id === activeId);
  const activeAssistantForConversation = React.useMemo(() => {
    const assistantId =
      conversationAssistantId ?? activeConversationMeta?.assistantId ?? currentAssistantId;
    return (
      settings?.assistants.find((assistant) => assistant.id === assistantId) ??
      currentAssistant ??
      null
    );
  }, [
    activeConversationMeta?.assistantId,
    conversationAssistantId,
    currentAssistant,
    currentAssistantId,
    settings,
  ]);
  const canOverrideConversationSystemPrompt =
    activeAssistantForConversation?.allowConversationSystemPrompt === true;

  React.useEffect(() => {
    if (!systemPromptDialogOpen) return;
    setSystemPromptDraft(
      conversationSystemPrompt ?? activeAssistantForConversation?.systemPrompt ?? "",
    );
  }, [
    activeAssistantForConversation?.allowConversationSystemPrompt,
    activeAssistantForConversation?.systemPrompt,
    conversationSystemPrompt,
    systemPromptDialogOpen,
  ]);

  const isNewChat = paneIsHome && !activeId;
  const showSuggestions =
    Boolean(activeId) && !detailLoading && !detailError && chatSuggestions.length > 0;
  const displaySuggestions = showSuggestions ? chatSuggestions : EMPTY_SUGGESTIONS;

  /** 交互改路由前先聚焦本列(fork/新建等依赖"路由同步进聚焦列"的语义)。 */
  const focusSelf = React.useCallback(() => {
    useContainerTabsStore.getState().focusPane(container, paneIndex);
  }, [container, paneIndex]);

  const handleToolApproval = React.useCallback(
    async (toolCallId: string, approved: boolean, reason: string, answer?: string, alwaysAllowInSession?: boolean) => {
      if (!activeId) return;
      await api.post<{ status: string }>(`conversations/${activeId}/tool-approval`, {
        toolCallId,
        approved,
        reason,
        ...(answer != null ? { answer } : {}),
        ...(alwaysAllowInSession ? { alwaysAllowInSession: true } : {}),
      });
    },
    [activeId],
  );

  const handleRegenerate = React.useCallback(
    async (messageId: string) => {
      if (!activeId) return;
      try {
        await api.post<{ status: string }>(`conversations/${activeId}/regenerate`, {
          messageId,
        });
        refreshList();
      } catch (error) {
        // 审计修复配套:压缩窗口内 regenerate 被服务端 409 挡下(写互斥,防压缩落库
        // 覆盖吞消息)。按业务码查 i18n,后端 message 兜底——否则用户点了没反应。
        const coded =
          error instanceof ApiError && error.errorCode
            ? t(`conversations.compress.error.${error.errorCode}`, { defaultValue: error.message })
            : undefined;
        toast.error(coded ?? (error instanceof Error ? error.message : String(error)));
      }
    },
    [activeId, refreshList, t],
  );

  const handleSelectBranch = React.useCallback(
    async (nodeId: string, selectIndex: number) => {
      if (!activeId) return;
      await api.post<{ status: string }>(`conversations/${activeId}/nodes/${nodeId}/select`, {
        selectIndex,
      });
    },
    [activeId],
  );

  const handleDeleteMessage = React.useCallback(
    async (messageId: string) => {
      if (!activeId) return;
      await api.delete<{ status: string }>(`conversations/${activeId}/messages/${messageId}`);
      // 编辑目标被删:绑定成孤儿(提交会 404),连带清草稿——留着只会让下一次发送
      // 打向已删除的消息。旧本地 state 实现同样隐式靠"切换会话清空"兜底,现在显式化。
      if (useEditingStore.getState().byConversation[activeId]?.messageId === messageId) {
        endEdit(activeId);
        clearCurrentDraft();
      }
    },
    [activeId, clearCurrentDraft, endEdit],
  );

  const handleForkMessage = React.useCallback(
    async (messageId: string, options?: { fromLastCheckpoint?: boolean }) => {
      if (!activeId) return;
      const response = await api.post<{ conversationId: string }>(
        `conversations/${activeId}/fork`,
        {
          messageId,
          ...(options?.fromLastCheckpoint ? { fromLastCheckpoint: true } : {}),
        },
      );
      // fork 结果在本窗格打开:先聚焦,路由同步效应会把新会话挂进聚焦窗格。
      focusSelf();
      setActiveId(response.conversationId);
      navigate(`/c/${response.conversationId}`);
      refreshList();
    },
    [activeId, focusSelf, navigate, refreshList, setActiveId],
  );

  const handleTranslateMessage = React.useCallback(async (messageId: string) => {
    setTranslationDialogMessageId(messageId);
  }, []);

  const handleConfirmTranslateMessage = React.useCallback(async () => {
    if (!activeId || !translationDialogMessageId) return;
    setTranslatingMessage(true);
    try {
      // R7-4:翻译端点立即返回 202,翻译在后端异步进行并经 SSE 推送——无需禁用超时。
      await api.post<{ status: string; translation?: string }>(
        `conversations/${activeId}/messages/${translationDialogMessageId}/translate`,
        { targetLanguage: translationLanguage },
      );
      setTranslationDialogMessageId(null);
      refreshConversation(activeId);
      refreshList();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("conversations.translate.failed"));
    } finally {
      setTranslatingMessage(false);
    }
  }, [activeId, refreshList, translationDialogMessageId, translationLanguage]);

  const handleStartEdit = React.useCallback(
    (message: MessageDto) => {
      if (!activeId || (message.role !== "USER" && message.role !== "ASSISTANT")) return;

      const draft = toEditDraft(message);
      if (!draft) return;

      beginEdit(activeId, {
        messageId: message.id,
        sourceParts: draft.sourceParts,
        textPartIndex: draft.textPartIndex,
      });
      replaceDraft(draft.text, draft.attachments);
    },
    [activeId, beginEdit, replaceDraft],
  );

  const handleCancelEdit = React.useCallback(() => {
    if (activeId) endEdit(activeId);
    clearCurrentDraft();
  }, [activeId, clearCurrentDraft, endEdit]);

  const handleClickSuggestion = React.useCallback(
    (suggestion: string) => {
      if (editingSession && activeId) {
        endEdit(activeId);
      }
      if (draftKey) setDraftText(draftKey, suggestion);
    },
    [activeId, draftKey, editingSession, endEdit, setDraftText],
  );

  const handleSend = React.useCallback(async () => {
    // 域9-1(3B)防御层:发送门禁主判定在 chat-input(按钮灰+发送键短路),这里再兜一层
    // ——编辑会话/快捷键/程序化触发等绕开按钮的路径,也不会把"解析中"的附件发出去。
    const draftPartsForGate = getCurrentSubmitParts();
    const parsingIds = useChatInputStore.getState().parsingFileIds;
    if (
      parsingIds.length > 0 &&
      draftPartsForGate.some((part) => {
        const fileId = part.metadata?.fileId;
        return typeof fileId === "number" && parsingIds.includes(fileId);
      })
    ) {
      toast.info(t("input:chat.parsing_send_blocked"));
      return;
    }

    if (!editingSession) {
      await handleSubmit();
      refreshList();
      return;
    }

    if (!activeId) return;

    const draftParts = draftPartsForGate;
    if (draftParts.length === 0) return;

    const nextParts = buildEditedParts(editingSession, draftParts);

    // 编辑用户消息 = 从它重新生成,服务端会截掉它之后的所有轮次;不是最后一轮时先说清楚。
    const detailNow = useConversationStore.getState().entries[activeId]?.detail;
    const editedNodeIndex =
      detailNow?.messages.findIndex((node) => node.messages.some((m) => m.id === editingSession.messageId)) ?? -1;
    const editedMsg = editedNodeIndex >= 0
      ? detailNow?.messages[editedNodeIndex]?.messages.find((m) => m.id === editingSession.messageId)
      : undefined;
    if (
      editedMsg?.role === "USER" &&
      !editedMsg.isContextCheckpoint &&
      detailNow &&
      editedNodeIndex < detailNow.messages.length - 1 &&
      !(await confirmDialog({ title: t("message:chat_message.edit_truncate_confirm"), danger: true }))
    ) {
      return;
    }

    await api.post<{ status: string }>(
      `conversations/${activeId}/messages/${editingSession.messageId}/edit`,
      { parts: stripEditDraftMetadata(nextParts) },
    );

    endEdit(activeId);
    clearCurrentDraft();
  }, [
    activeId,
    clearCurrentDraft,
    editingSession,
    endEdit,
    getCurrentSubmitParts,
    handleSubmit,
    refreshList,
    t,
  ]);

  const handleCompressConversation = React.useCallback(() => {
    if (!activeId) return;
    setCompressDialogOpen(true);
  }, [activeId]);

  // 提示词优化时提取最近 3 轮对话(6 条消息)的纯文本,让优化模型理解"那个""上次的"等指代。
  // 只取 text part,截断到 4000 字符;首条消息时返回空。
  const getOptimizeContext = React.useCallback((): string => {
    // 点击优化时按需读取(不订阅):事件处理器拿最新值即可,不为它拉宽重渲染面
    const detail = activeId ? useConversationStore.getState().entries[activeId]?.detail : null;
    if (!detail || detail.messages.length === 0) return "";
    const recent = detail.messages
      .slice(-6)
      .map((node) => node.messages[node.selectIndex] ?? node.messages[0]);
    const lines: string[] = [];
    for (const message of recent) {
      if (!message) continue;
      if (message.role !== "USER" && message.role !== "ASSISTANT") continue;
      const text = message.parts
        .filter((p) => p.type === "text")
        .map((p) => String((p as { text?: string }).text ?? ""))
        .join("")
        .trim();
      if (!text) continue;
      lines.push(
        `${message.role === "USER" ? t("conversations.optimize_context.user") : t("conversations.optimize_context.assistant")}: ${text}`,
      );
    }
    return lines.join("\n\n").slice(0, 4000);
  }, [activeId]);

  // 压缩执行共享通道:压缩框与 /compact 指令两个入口走同一函数、同一状态与反馈
  // (方案 §5.1,无平行逻辑)。指令路径不传 UI 历史压缩参数(走服务端默认),失败提示
  // 带指令名前缀(方案 §4.4)。
  const performCompress = React.useCallback(
    async (
      params: { additionalPrompt: string; targetTokens?: number; keepRecentMessages?: number },
      errorPrefix = "",
    ) => {
      if (!activeId) return;
      // 捕获发起时的会话 id:压缩期间用户可能切换会话,begin/end/刷新都要落在原会话上。
      const conversationId = activeId;
      const controller = new AbortController();
      useCompressStore.getState().begin(conversationId, controller);
      try {
        // status 契约:compressed / aborted(服务端收到取消后静默吞掉 AbortError 的确认,
        // 不带成功文案)。客户端 abort 路径抛 AbortError;服务端已停止但 fetch 尚未断时
        // 走这里——同一轻量确认文案,不弹成功。
        const result = await api.post<{ status: string }>(`conversations/${conversationId}/compress`, params, {
          timeout: false,
          signal: controller.signal,
        });
        setCompressDialogOpen(false);
        if (result.status === "aborted") {
          toast.info(t("conversations.compress.aborted"));
        } else {
          refreshConversation(conversationId);
          refreshList();
          toast.success(
            isWorkspaceConversation
              ? t("conversations.compress.workspace_success")
              : t("conversations.compress.success"),
          );
        }
      } catch (error) {
        // R7-4:用户主动取消不报错(取消不是失败)——给一条轻量确认,明确上下文未受影响
        // (内测反馈:中止后毫无反应,用户不确定压缩到底做没做)。
        if (controller.signal.aborted) {
          toast.info(t("conversations.compress.aborted"));
        } else {
          // 带业务码的错误按码查 i18n 文案(服务端 CodedError 通道;查不到用后端 message 兜底)。
          const coded =
            error instanceof ApiError && error.errorCode
              ? t(`conversations.compress.error.${error.errorCode}`, { defaultValue: error.message })
              : undefined;
          const message =
            coded ?? (error instanceof Error ? error.message : t("conversations.compress.failed"));
          toast.error(`${errorPrefix}${message}`);
        }
      } finally {
        useCompressStore.getState().end(conversationId);
      }
    },
    [activeId, isWorkspaceConversation, refreshList],
  );

  const handleConfirmCompressConversation = React.useCallback(async () => {
    await performCompress({
      targetTokens: compressTargetTokens,
      additionalPrompt: compressAdditionalPrompt,
      keepRecentMessages: compressKeepRecent,
    });
  }, [compressAdditionalPrompt, compressKeepRecent, compressTargetTokens, performCompress]);

  // ── 斜杠指令:清单(服务端权威)+ 执行分发表(实现池前端部分;方案 §3.4 / §5.9) ──────
  // 新对话页也列全部指令:按本列的工作区与左下角改过的插件选择取;作用对象还不在的(压缩、重命名、引擎指令)执行时报。
  const draftEnginePluginIds = useChatInputStore((state) =>
    !activeId && draftKey ? state.extensionDrafts[draftKey]?.enginePluginIds : undefined,
  );
  const availableSlashCommands = useAvailableCommands(activeId, {
    workspaceId: container !== CHAT_CONTAINER ? container : null,
    ...(draftEnginePluginIds ? { enginePluginIds: draftEnginePluginIds } : {}),
  });
  // 「创建分叉」挂在每条回复下;指令分叉的是选中路径上最新的那条回复。
  const forkLatestReply = React.useCallback(async () => {
    const detail = activeId ? useConversationStore.getState().entries[activeId]?.detail : null;
    const latest = (detail?.messages ?? [])
      .map((node) => node.messages[node.selectIndex] ?? node.messages[0])
      .filter((message) => message?.role === "ASSISTANT")
      .at(-1);
    if (!latest) {
      toast.info(t("conversations.commands.fork_nothing"));
      return false;
    }
    try {
      await handleForkMessage(latest.id);
    } catch {
      toast.error(i18n.t("message:chat_message.action_failed"));
      return false;
    }
  }, [activeId, handleForkMessage, t]);
  // 域5-1(3F):执行器返回 false=未受理(如压缩占用),chat-input 据此回填原文;正常受理返回 void。
  const slashExecutors: Record<string, SlashCommandExecutor> = React.useMemo(
    () => ({
      // /compact [额外指示] → 既有压缩链路;进行中再触发提示占用(复用现有互斥)并告知未受理。
      compact: async (argument: string) => {
        if (!activeId) {
          toast.info(t("conversations.commands.compact_nothing"));
          return false;
        }
        if (compressing) {
          toast.error(t("conversations.compress.busy"));
          return false;
        }
        await performCompress({ additionalPrompt: argument }, "/compact ");
      },
      // 入口类:与对应按钮同一个处理函数。新建、重命名作用于聚焦列,先把本列设为聚焦。
      ...createClientCommandExecutors({
        newConversation: () => {
          focusSelf();
          emitHotkeyAction("newConversation");
        },
        renameConversation: () => {
          if (!activeId) {
            toast.info(t("conversations.commands.needs_conversation", { command: "/name" }));
            return false;
          }
          focusSelf();
          emitHotkeyAction("renameConversation");
        },
        openSettings: () => openSettings(navigate),
        forkLatestReply,
      }),
    }),
    [activeId, compressing, focusSelf, forkLatestReply, navigate, performCompress, t],
  );
  // 引擎特色指令(插件指令、引擎自带指令):交给引擎执行,执行中会话按生成中显示,停止键可中止。
  // 接口要等指令跑完才返回(中间可能弹插件对话框),所以不等它:输入框立刻放手,停止键才按得到。
  const runEngineCommand = React.useCallback(
    (command: SlashCommandDto, argument: string) => {
      if (!command.commandId) return false;
      // 引擎指令在引擎的会话里跑,第一条消息发出前还没有这个会话。
      if (!activeId) {
        toast.info(t("conversations.commands.needs_conversation", { command: `/${command.invocation}` }));
        return false;
      }
      // 生成中输入框本就不认指令;压缩中服务端会拒,先在这里拦下,原文回填不丢参数。
      if (compressing) {
        toast.info(t("conversations.commands.busy"));
        return false;
      }
      const label = `/${command.invocation}`;
      api
        .post<{ status: string }>(
          "commands/run",
          { conversationId: activeId, commandId: command.commandId, args: argument },
          { timeout: false },
        )
        .then((result) => {
          if (result.status === "aborted") toast.info(t("conversations.commands.aborted", { command: label }));
        })
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.errorCode === "command_busy") toast.info(t("conversations.commands.busy"));
          else toast.error(t("conversations.commands.failed", { command: label, error: extractErrorMessage(error, "") }));
        });
    },
    [activeId, compressing, t],
  );
  // 防两表漂移(方案 §3.1):服务端说可用但前端无执行器的通用指令不展示,并留痕便于排查。
  const slashCommands = React.useMemo(() => {
    const runnable = (command: SlashCommandDto) =>
      command.executionTarget === "engine" ? Boolean(command.commandId) : command.name in slashExecutors;
    const known = availableSlashCommands.filter(runnable);
    if (known.length !== availableSlashCommands.length) {
      const missing = availableSlashCommands.filter((c) => !runnable(c)).map((c) => `${c.source} /${c.invocation}`);
      console.warn("[slash-commands] 服务端清单存在前端未实现的指令,已隐藏:", missing);
    }
    return known;
  }, [availableSlashCommands, slashExecutors]);
  const handleSlashCommand = React.useCallback(
    async (command: SlashCommandDto, argument: string, composer: SlashCommandComposer) => {
      if (command.executionTarget === "engine") return await runEngineCommand(command, argument);
      return await slashExecutors[command.name]?.(argument, composer);
    },
    [runEngineCommand, slashExecutors],
  );

  const handleStop = React.useCallback(async () => {
    if (!activeId) return;
    await api.post<{ status: string }>(`conversations/${activeId}/stop`);
  }, [activeId]);

  // 语音模式(台账 §1.3):免提对话循环。入口在输入区,横幅在队列面板之上。
  // 仅当选中的 ASR 服务支持 server-VAD(realtime)时可用——一次性 HTTP 识别只能做输入框听写。
  const voiceState = useVoiceModeState();
  const voiceActive = voiceState.phase !== "off";
  const selectedAsrProvider = React.useMemo(
    () => settings?.asrProviders?.find((item) => item.id === settings?.selectedASRProviderId) ?? null,
    [settings],
  );
  const voiceCapable = Boolean(settings?.selectedASRProviderId && selectedAsrProvider);
  const handleToggleVoiceMode = React.useCallback(() => {
    if (voiceActive) {
      voiceMode.stop();
      return;
    }
    if (!activeId) return;
    if (!settings?.selectedASRProviderId || !selectedAsrProvider) {
      toast.error(t("input:voice.not_configured"));
      return;
    }
    const sampleRate = Number(
      selectedAsrProvider.sampleRate || (selectedAsrProvider.type === "openai_realtime" ? 24000 : 16000),
    );
    voiceMode.start(activeId, selectedAsrProvider.id, sampleRate);
  }, [voiceActive, activeId, settings?.selectedASRProviderId, selectedAsrProvider, t]);

  const handleSaveConversationSystemPrompt = React.useCallback(async () => {
    if (!activeId || activeAssistantForConversation?.allowConversationSystemPrompt !== true) return;
    await api.post<{ status: string }>(`conversations/${activeId}/system-prompt`, {
      systemPrompt: systemPromptDraft,
    });
    setSystemPromptDialogOpen(false);
    refreshConversation(activeId);
    refreshList();
    toast.success(t("conversations.custom_prompt.saved"));
  }, [
    activeAssistantForConversation?.allowConversationSystemPrompt,
    activeId,
    refreshList,
    systemPromptDraft,
  ]);

  const handleSaveConversationSystemPromptValue = React.useCallback(
    async (systemPrompt: string) => {
      if (!activeId || activeAssistantForConversation?.allowConversationSystemPrompt !== true)
        return;
      await api.post<{ status: string }>(`conversations/${activeId}/system-prompt`, {
        systemPrompt,
      });
      setSystemPromptDraft(systemPrompt);
      refreshConversation(activeId);
      refreshList();
      toast.success(t("conversations.custom_prompt.saved"));
    },
    [activeAssistantForConversation?.allowConversationSystemPrompt, activeId, refreshList],
  );

  // 拖拽落点(J 轮二级 + L 轮一级统一到一套三分区):拖动标签悬停内容区时
  // 左/中/右 三区高亮 —— 左/右 = 在本列左/右侧拆出新列,中 = 并入本列。
  // 二级载荷(会话标签)在本容器内分栏/移动;一级载荷(容器)拆出/并入"组"——
  // 与二级完全同构:中区 = 并入本组(组焦点换成它),左右 = 带着自己的会话标签
  // 成独立新组。落点动作与高亮都读内存 store(dataTransfer 在 dragover 阶段读不到)。
  // 屏上的列都属于各组焦点容器,所以拖焦点标签时"目标列 = 自己的列"是常态,不是异常:
  // 落到自己列的左右缘 = 把自己从本组拆出去(与二级"把会话标签拖出本窗格"同构),
  // 少了这条,焦点标签就成了唯一拖不出分栏的标签。
  const dragPayload = useTabDragStore((state) => state.dragging);
  const [dropZone, setDropZone] = React.useState<"left" | "center" | "right" | null>(null);

  const resolveDropZone = (event: React.DragEvent<HTMLDivElement>): "left" | "center" | "right" => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / Math.max(1, rect.width);
    return ratio < 0.25 ? "left" : ratio > 0.75 ? "right" : "center";
  };

  const handleZoneDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const payload = useTabDragStore.getState().dragging;
    setDropZone(null);
    useTabDragStore.getState().setDragging(null);
    if (!payload) return;
    const store = useContainerTabsStore.getState();
    const zone = resolveDropZone(event);

    if (payload.kind === "container") {
      const selfDrag = payload.container === container;
      // 中区 = 并入本组;拖的是本组焦点容器时它已在本组,无动作。
      if (selfDrag && zone === "center") return;
      if (zone === "center") {
        // 并入本组 = 激活它(已在屏上 = 换本组焦点;不在屏上 = 接替本组席位)。
        // 激活前先聚焦本列:被接替的是本组,不是旧的全局焦点组。
        store.focusPane(container, paneIndex);
        store.activateContainer(payload.container);
      } else {
        // 拖出成新组:从原组移除(原组空了即消失)再落到本组左/右。
        // 拖本组焦点容器时锚点取同组另一成员 —— 屏上的列都属于各组焦点容器,单组时
        // 它悬停到的唯一目标就是自己的列,不接这一手它就成了唯一拆不出去的标签。
        const anchor = selfDrag ? groupSiblingOf(store.groups, container) : container;
        // 自锚/列满/本组只剩它自己(anchor 为 null)都会让 splitContainerBeside 返回 false:
        // 守卫收口在 store 一处,视图不重复校验,只在被拒时统一外显原因。
        if (
          anchor === null ||
          !store.splitContainerBeside(payload.container, anchor, zone === "left" ? "left" : "right")
        ) {
          toast.error(t("workspace.tabs.split_full", { max: MAX_PANES }));
          return;
        }
      }
      // 落定后按新状态取该容器的停留会话(state 已被 set 替换,须重新读)。
      const next = useContainerTabsStore.getState();
      const panes = next.panes[payload.container] ?? [];
      const focus = Math.max(
        0,
        Math.min(next.focusedPane[payload.container] ?? 0, panes.length - 1),
      );
      const target = panes[focus]?.active ?? null;
      navigate(target ? `/c/${target}` : "/");
      return;
    }

    // 会话标签只在自己的容器内挪(跨容器等于改会话归属,不是布局操作)。
    if (payload.container !== container) return;
    if (zone === "center") {
      store.moveConversationToPane(container, payload.conversationId, paneIndex);
    } else {
      const ok = store.splitConversation(
        container,
        payload.conversationId,
        zone === "left" ? paneIndex : paneIndex + 1,
      );
      // 分栏被拒(可见列已满 / 源窗格只剩一个标签)→ 退化为移入本列。
      if (!ok) store.moveConversationToPane(container, payload.conversationId, paneIndex);
    }
    navigate(`/c/${payload.conversationId}`);
  };

  // 本列是否接受当前拖拽:决定落点覆盖层挂不挂(不接受时不拦截指针、也不高亮)。
  // 一级载荷落到"自己这列"是常态而非异常(屏上的列都属于各组焦点容器),接与不接看
  // 本组是否还有别人接手这一组:有 = 可拆出去;只剩它自己 = 已是独立组,无处可拆。
  const selfContainerDrag = dragPayload?.kind === "container" && dragPayload.container === container;
  const selfSplittable = useContainerTabsStore(
    (state) => groupSiblingOf(state.groups, container) !== null,
  );
  const dropActive =
    dragPayload !== null &&
    (dragPayload.kind === "container"
      ? dragPayload.container !== container || selfSplittable
      : dragPayload.container === container);
  // 覆盖层的上边界:拖会话标签时让开标签行(它自己是"并入本列"的落点);拖容器时
  // 标签行对它没有语义,铺满整列免留死区。
  const hasTabStrip = useContainerTabsStore(
    (state) => (state.panes[container]?.[paneIndex]?.tabs.length ?? 0) > 0,
  );
  const overlayTop = dragPayload?.kind === "conversation" && hasTabStrip ? "top-9" : "top-0";

  // 新对话(居中) → 正式对话(沉底):用一次性 GPU FLIP 让输入区从屏幕中央顺滑落到底部,
  // 交代空间延续性,零布局抖动;减少动态效果下直接跳过。用 ResizeObserver 保持起跳点准确,
  // 并在再次触发或卸载时取消在飞 WAAPI 动画确保随时可打断。
  const composerDockRef = React.useRef<HTMLDivElement>(null);
  const composerDockRectRef = React.useRef<{ top: number; wasNewChat: boolean } | null>(null);
  const composerDockAnimRef = React.useRef<Animation | null>(null);
  React.useEffect(() => {
    const node = composerDockRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const syncTop = () => {
      if (composerDockAnimRef.current?.playState === "running") return;
      const cur = composerDockRectRef.current;
      if (cur && cur.wasNewChat === isNewChat) {
        cur.top = node.getBoundingClientRect().top;
      }
    };
    const ro = new ResizeObserver(syncTop);
    ro.observe(node);
    if (node.parentElement) ro.observe(node.parentElement);
    return () => ro.disconnect();
  }, [isNewChat]);
  React.useLayoutEffect(() => {
    const node = composerDockRef.current;
    if (!node) return;
    composerDockAnimRef.current?.cancel();
    composerDockAnimRef.current = null;
    const rect = node.getBoundingClientRect();
    const prev = composerDockRectRef.current;
    composerDockRectRef.current = { top: rect.top, wasNewChat: isNewChat };
    if (!prev || prev.wasNewChat === isNewChat || prefersReducedMotion()) return;
    const deltaY = prev.top - rect.top;
    if (Math.abs(deltaY) < 12 || typeof node.animate !== "function") return;
    composerDockAnimRef.current = node.animate(
      [{ transform: `translate3d(0, ${deltaY}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
      { duration: MOTION_DURATION_MS.base, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    return () => {
      composerDockAnimRef.current?.cancel();
      composerDockAnimRef.current = null;
    };
  }, [isNewChat]);

  return (
    <PaneContainerProvider container={container}>
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col overflow-clip"
      // 点击非焦点列任意处 → 聚焦并把路由切到它的激活会话。会话标签自己会导航到它指定
      // 的会话(data-tab-nav),不能让这里先抢一次焦点切换,否则先跳本列旧会话、
      // 再跳目标会话,中间闪一帧。
      onMouseDownCapture={
        focused
          ? undefined
          : (event) => {
              if ((event.target as HTMLElement).closest("[data-tab-nav]")) return;
              onFocusPane(container, paneIndex);
            }
      }
    >
      {activeWallpaperMode === "pane" ? (
        <WallpaperPaneStageUnderlay
          isHero={isNewChat}
          clearStage={settings?.displaySetting.showAssistantBubble === true}
        />
      ) : null}
      <div className="relative z-[1] shrink-0">
      <ConversationTabStrip
        container={container}
        paneIndex={paneIndex}
        focused={focused}
        conversations={conversations}
        onRename={onRenameConversation}
        trailing={
          <div className="flex items-center gap-0.5">
            {canOverrideConversationSystemPrompt ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={cn(
                  "relative size-7 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]",
                  Boolean(conversationSystemPrompt?.trim()) && "text-primary",
                )}
                onClick={() => setSystemPromptDialogOpen(true)}
                disabled={!hasDetail}
                aria-label={t("conversations.custom_prompt.edit_aria")}
                title={
                  conversationSystemPrompt?.trim()
                    ? t("conversations.custom_prompt.button_active")
                    : t("conversations.custom_prompt.edit_aria")
                }
              >
                <Pencil className="size-3.5" />
                {conversationSystemPrompt?.trim() ? (
                  <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
                ) : null}
              </Button>
            ) : null}
            {activeWorkspace ? <WorkspaceFilesButton iconOnly /> : null}
          </div>
        }
      />
      </div>

      <div
        className={cn(
          "relative z-[1] flex flex-1 flex-col min-h-0 overflow-hidden",
          isNewChat && "justify-center",
        )}
      >
        {/* 新对话首页没有消息区,但保活的会话视图不卸载:藏在后面,回到会话时还在。 */}
        <div
          className={cn(
            isNewChat
              ? "pointer-events-none invisible absolute inset-0 [content-visibility:hidden]"
              : "relative flex min-h-0 flex-1",
          )}
        >
          <TimelineActivityProvider active={!isNewChat}>
            <RetainedTimelines
              activeId={activeId}
              hidden={isNewChat}
              isHomeRoute={paneIsHome}
              settings={settings}
              onEdit={handleStartEdit}
              onDelete={handleDeleteMessage}
              onFork={handleForkMessage}
              onRegenerate={handleRegenerate}
              onSelectBranch={handleSelectBranch}
              onTranslate={handleTranslateMessage}
              onToolApproval={handleToolApproval}
            />
          </TimelineActivityProvider>
        </div>

        <div ref={composerDockRef}>
          {isNewChat ? (
            <div>
              {activeWorkspace ? (
                <WorkspaceEmptyState workspace={activeWorkspace} seedKey={draftKey} />
              ) : (
                <div className="mb-6 text-center">
                  <EmptyGreeting scope="chat" seedKey={draftKey} />
                </div>
              )}
            </div>
          ) : null}
          {/* 分块 TTS 播放条是全局单例状态,只挂在聚焦窗格,避免分栏时重复显示。 */}
          {focused ? <TtsPlayBar /> : null}
          {/* pi 引擎瞬态状态条(P5):按窗格各自订阅本会话状态,分栏互不串扰。 */}
          <EngineStatusBar conversationId={activeId} />
          {/* 插件界面(P5.5):对话框卡、状态条目、挂件。同样按窗格订阅。 */}
          <EnginePluginPanel conversationId={activeId} />
          {/* 语音模式横幅(免提对话循环;进退场均有动画)。 */}
          <PresenceSurface show={Boolean(voiceActive && activeId)} preset="scale">
            <VoiceModeBanner onEnd={() => voiceMode.stop()} onRetry={handleToggleVoiceMode} />
          </PresenceSurface>
          <ChatInputArea
            draftKey={draftKey}
            slashCommands={slashCommands}
            onSlashCommand={handleSlashCommand}
            /* 消息发送队列贴片:渲染在输入卡上沿外侧(左右内缩、下沿被卡片盖住,自带
               叠色色差),读作「附着在输入框上的队列」而非输入框的一部分。条件带 items
               长度——空队列不给插槽,否则输入卡上方会留一条空贴片。 */
            queueSlot={
              activeId && conversationMessageQueue && conversationMessageQueue.items.length > 0 ? (
                <MessageQueuePanel conversationId={activeId} queue={conversationMessageQueue} />
              ) : null
            }
            isGenerating={conversationIsGenerating}
            disabled={detailLoading || Boolean(detailError)}
            isEditing={Boolean(editingSession)}
            suggestions={displaySuggestions}
            onSuggestionClick={handleClickSuggestion}
            onCancelEdit={editingSession ? handleCancelEdit : undefined}
            shouldDeleteFileOnRemove={shouldDeleteAttachmentFileOnRemove}
            onSend={handleSend}
            onStop={activeId ? handleStop : undefined}
            onExportConversation={
              hasMessages
                ? async (includeReasoning: boolean) => {
                    // 导出需要完整历史:窗口化(I-2)时先拉全量;拿不到完整历史则报错
                    // 放弃,绝不导出被窗口截断的部分内容。
                    const detail = activeId ? await ensureFullConversationDetail(activeId) : null;
                    if (!detail) {
                      if (activeId) toast.error(t("conversations.errors.load_detail_failed"));
                      return;
                    }
                    const content = await convertConversationToMarkdown(detail, includeReasoning);
                    const filename = safeMarkdownFilename(detail.title || "conversation");
                    // 域10-1:桌面壳落盘 + 定位;浏览器维持下载(编排层分流)。
                    await exportTextFile(content, filename);
                  }
                : undefined
            }
            onCompressConversation={hasMessages ? handleCompressConversation : undefined}
            getOptimizeContext={getOptimizeContext}
            conversationId={activeId}
            onToggleVoiceMode={activeId && (voiceCapable || voiceActive) ? handleToggleVoiceMode : undefined}
            voiceModeActive={voiceActive}
          />
        </div>
      </div>

      {dropActive ? (
        // 落点提示层:三区等分,命中区亮起品牌色薄底 + 描边,并给一句"放手会发生什么"。
        // 只在本列接受当前拖拽时挂载 —— 不接受时既不拦指针也不亮,用户能看出此处不可放。
        <div
          className={cn("absolute inset-x-0 bottom-0 z-30", overlayTop)}
          onDragOver={(event) => {
            const zone = resolveDropZone(event);
            // 拖本组焦点容器落回自己的中区 = 并入它已在的组,什么都不会发生:既不亮也不
            // 拦指针(光标保持"不可放"),别承诺一个空动作。左右缘才是"拆出去"。
            if (selfContainerDrag && zone === "center") {
              setDropZone(null);
              return;
            }
            event.preventDefault();
            setDropZone(zone);
          }}
          onDragLeave={() => setDropZone(null)}
          onDrop={handleZoneDrop}
        >
          {(["left", "center", "right"] as const).map((zone) => (
            <div
              key={zone}
              className={cn(
                "pointer-events-none absolute inset-y-1 flex items-center justify-center rounded-xl transition-[background-color,box-shadow]",
                zone === "left" && "left-1 w-1/4",
                zone === "center" && "left-1/4 right-1/4",
                zone === "right" && "right-1 w-1/4",
                dropZone === zone
                  ? "bg-primary/10 ring-1 ring-primary/30"
                  : "ring-1 ring-transparent",
              )}
            >
              {dropZone === zone ? (
                <span className="rikkahub-animate-scale-in rounded-full bg-[var(--ds-surface-elevated)] px-2.5 py-1 text-mini font-medium text-[var(--ds-text-secondary)] shadow-[var(--ds-elevation-100)]">
                  {t(
                    zone === "center"
                      ? "workspace.tabs.drop_hint_merge"
                      : "workspace.tabs.drop_hint_split",
                  )}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <Dialog
        open={compressDialogOpen}
        onOpenChange={(open) => !compressing && setCompressDialogOpen(open)}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("conversations.compress.dialog_title")}</DialogTitle>
            <DialogDescription>
              {isWorkspaceConversation
                ? t("conversations.compress.workspace_description")
                : t("conversations.compress.dialog_description")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-5">
            {/* P5:工作区会话走 pi 原生压缩,目标 Token/保留最近消息是 UI 历史压缩的
                参数(服务端忽略),隐藏以免误导;额外要求透传为压缩自定义指示。 */}
            {!isWorkspaceConversation ? (
              <div>
                <button
                  type="button"
                  aria-expanded={compressAdvancedOpen}
                  className="flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => setCompressAdvancedOpen((open) => !open)}
                >
                  {t("conversations.compress.advanced")}
                  <ChevronDown
                    className={cn(
                      "size-3.5 transition-transform duration-(--ds-duration-base) ease-(--ds-ease-soft)",
                      compressAdvancedOpen && "rotate-180",
                    )}
                  />
                </button>
                <Collapse open={compressAdvancedOpen}>
                <div className="space-y-5 pt-3">
                <div className="space-y-2">
                  <div className="text-sm font-medium">{t("conversations.compress.target_tokens")}</div>
                  <div className="grid grid-cols-4 gap-2">
                    {COMPRESS_TOKEN_OPTIONS.map((value) => (
                      <Button
                        key={value}
                        type="button"
                        variant={compressTargetTokens === value ? "default" : "outline"}
                        onClick={() => setCompressTargetTokens(value)}
                      >
                        {value}
                      </Button>
                    ))}
                  </div>
                  <Input
                    type="number"
                    min={256}
                    value={compressTargetTokens}
                    onChange={(event) =>
                      setCompressTargetTokens(Math.max(256, Number(event.target.value) || 2000))
                    }
                  />
                </div>
                <div className="space-y-2">
                  <div className="text-sm font-medium">{t("conversations.compress.keep_recent")}</div>
                  <div className="grid grid-cols-4 gap-2">
                    {COMPRESS_KEEP_OPTIONS.map((value) => (
                      <Button
                        key={value}
                        type="button"
                        variant={compressKeepRecent === value ? "default" : "outline"}
                        onClick={() => setCompressKeepRecent(value)}
                      >
                        {value}
                      </Button>
                    ))}
                  </div>
                </div>
                </div>
                </Collapse>
              </div>
            ) : null}
            <label className="block space-y-2">
              <span className="text-sm font-medium">
                {t("conversations.compress.additional_prompt")}
              </span>
              <Textarea
                value={compressAdditionalPrompt}
                onChange={(event) => setCompressAdditionalPrompt(event.target.value)}
                placeholder={t("conversations.compress.additional_placeholder")}
                className="min-h-28"
              />
            </label>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                // R7-4:压缩中点取消 = 中止请求并关框(后端保证取消后不改写会话);
                // 未压缩时就是普通关闭。取消句柄在全局 store,切页回来仍可取消。
                if (activeId) useCompressStore.getState().cancel(activeId);
                setCompressDialogOpen(false);
              }}
            >
              {t("conversations.compress.cancel")}
            </Button>
            <Button
              type="button"
              disabled={compressing}
              onClick={() => void handleConfirmCompressConversation()}
            >
              {compressing ? <Loader2 className="size-4 animate-spin" /> : null}
              {t("conversations.compress.start")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(translationDialogMessageId)}
        onOpenChange={(open) => {
          if (!open && !translatingMessage) setTranslationDialogMessageId(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("conversations.translate.dialog_title")}</DialogTitle>
            <DialogDescription>{t("conversations.translate.dialog_description")}</DialogDescription>
          </DialogHeader>
          <Select value={translationLanguage} onValueChange={setTranslationLanguage}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TRANSLATION_LANGUAGES.map((language) => (
                <SelectItem key={language.value} value={language.value}>
                  {t(`conversations.translate.lang.${language.value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={translatingMessage}
              onClick={() => setTranslationDialogMessageId(null)}
            >
              {t("conversations.translate.cancel")}
            </Button>
            <Button
              type="button"
              disabled={translatingMessage}
              onClick={() => void handleConfirmTranslateMessage()}
            >
              {translatingMessage ? <Loader2 className="size-4 animate-spin" /> : null}
              {t("conversations.translate.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={systemPromptDialogOpen} onOpenChange={setSystemPromptDialogOpen}>
        <DialogContent className="max-h-[calc(100svh-2rem)] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("conversations.custom_prompt.dialog_title")}</DialogTitle>
            <DialogDescription>
              {t("conversations.custom_prompt.dialog_description")}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={systemPromptDraft}
            onChange={(event) => setSystemPromptDraft(event.target.value)}
            className="max-h-[55svh] min-h-72 font-mono text-xs leading-relaxed"
            placeholder={t("conversations.custom_prompt.dialog_placeholder")}
          />
          <DialogFooter>
            {conversationSystemPrompt?.trim() ? (
              <Button
                type="button"
                variant="ghost"
                className="mr-auto text-muted-foreground hover:text-destructive"
                onClick={() => {
                  void handleSaveConversationSystemPromptValue("").then(() =>
                    setSystemPromptDialogOpen(false),
                  );
                }}
                disabled={!activeId}
              >
                {t("conversations.custom_prompt.clear")}
              </Button>
            ) : null}
            <Button variant="outline" onClick={() => setSystemPromptDialogOpen(false)}>
              {t("conversations.custom_prompt.cancel")}
            </Button>
            <Button onClick={() => void handleSaveConversationSystemPrompt()} disabled={!activeId}>
              {t("conversations.custom_prompt.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </PaneContainerProvider>
  );
});

function ConversationsPageInner() {
  const { t } = useTranslation("page");
  const activeWallpaperMode = useActiveWallpaperMode();
  const navigate = useNavigate();
  const { id: routeId } = useParams();
  const isHomeRoute = !routeId;
  const isMobile = useIsMobile();
  const { panel, sizeMode: workbenchSizeMode, closePanel } = useWorkbench();

  const { settings, assistants, currentAssistantId, currentAssistant } = useCurrentAssistant();
  const { conversations, activeId, setActiveId, loading, error, hasMore, loadMore, refreshList } =
    useConversationList({ currentAssistantId, routeId, autoSelectFirst: !isHomeRoute });

  const [homeDraftId, setHomeDraftId] = React.useState(() => createHomeDraftId());

  const activeConversation = conversations.find((item) => item.id === activeId);
  // ===== 双层标签页(工作区 M2-1) =====
  // 路由 /c/:id 是权威:会话的容器归属(列表 meta 或详情快照的 workspaceId)一旦可知,
  // 就把对应容器与会话标签打开——搜索跨容器命中、外部链接进入都自然切换容器。
  // J 轮分栏:openConversation 命中已开窗格时聚焦过去,否则进当前聚焦窗格。
  const detailWorkspaceId = useConversationStore((state) =>
    activeId ? state.entries[activeId]?.detail?.workspaceId : undefined,
  );
  React.useEffect(() => {
    if (!activeId) return;
    const workspaceId = activeConversation ? activeConversation.workspaceId : detailWorkspaceId;
    if (workspaceId === undefined) return; // 归属未知(列表/详情都未到),等下一拍
    useContainerTabsStore.getState().openConversation(workspaceId ?? CHAT_CONTAINER, activeId);
  }, [activeId, activeConversation, detailWorkspaceId]);
  const activeContainer = useContainerTabsStore((state) => state.activeTab);
  // M3-6:工作区容器的首屏空态需要工作区实体(名称/类型/root)。并排后按列取——
  // 每列显示自己容器的空态,而不是聚焦列容器的。
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const workspaceOf = React.useCallback(
    (container: ContainerKey) =>
      container === CHAT_CONTAINER
        ? undefined
        : workspaces.find((item) => item.id === container),
    [workspaces],
  );
  // 侧栏语义随容器切换(方案 §3.1):只列当前容器的会话;完整列表仍用于标题查找等。
  const containerConversations = React.useMemo(
    () =>
      conversations.filter((item) =>
        activeContainer === CHAT_CONTAINER
          ? item.workspaceId == null
          : item.workspaceId === activeContainer,
      ),
    [activeContainer, conversations],
  );

  // 分栏(L 轮分区模型):屏幕列 = 各组焦点容器 × 各自窗格,摊平后左→右渲染。焦点列的
  // 会话以路由为权威,其余列用各自窗格的激活标签。
  // 订阅整个 panes(而非只订阅激活容器的):分栏后同屏有多个容器的窗格,都要参与摊平。
  // 代价可忽略——panes 只在用户开/关/拖标签时变,那些动作本就伴随导航重渲染。
  const groups = useContainerTabsStore((state) => state.groups);
  const openTabs = useContainerTabsStore((state) => state.openTabs);
  const panesRecord = useContainerTabsStore((state) => state.panes);
  const columns = React.useMemo(
    () => flattenColumns(groups, panesRecord, activeContainer),
    [groups, panesRecord, activeContainer],
  );
  // 幽灵标签(开着的容器不在任何组):缀在全局焦点组的标签栏尾部渲染,保持可见可点;
  // 其它组的条不收容它们,免得用户切焦点组时标签跟着乱跳。
  const ghostTabs = React.useMemo(
    () => openTabs.filter((key) => !groups.some((group) => group.includes(key))),
    [openTabs, groups],
  );
  const focusedPaneIndex = useContainerTabsStore((state) => {
    const count = state.panes[state.activeTab]?.length ?? 1;
    return Math.max(0, Math.min(state.focusedPane[state.activeTab] ?? 0, count - 1));
  });

  const handleFocusPane = React.useCallback(
    (container: ContainerKey, index: number) => {
      const store = useContainerTabsStore.getState();
      const count = store.panes[container]?.length ?? 1;
      const current = Math.max(0, Math.min(store.focusedPane[container] ?? 0, count - 1));
      if (store.activeTab === container && current === index) return;
      const target = store.focusPane(container, index);
      if (target) warmConversationStream(target);
      setActiveId(target);
      navigate(target ? `/c/${target}` : "/");
    },
    [navigate, setActiveId],
  );

  React.useEffect(() => {
    const base = t("conversations.meta.title");
    const shownTitle = conversationTitleOrEmpty(activeConversation?.title);
    document.title = shownTitle ? `${shownTitle} - ${base}` : base;
    return () => {
      document.title = base;
    };
  }, [activeConversation?.title, t]);

  const handleSelect = React.useCallback(
    (id: string, messageId?: string) => {
      warmConversationStream(id);
      setActiveId(id);
      // 搜索命中带 messageId 时通过 URL query 传给详情页,加载完成后滚到那条消息位置
      // (对齐安卓);普通点击不带 messageId,维持原"进入会话滚底部"行为。
      const target = messageId ? `/c/${id}?msg=${messageId}` : `/c/${id}`;
      // 同会话也要 navigate 以更新 query(搜索当前会话的某条消息)
      if (routeId !== id || messageId) {
        navigate(target);
      }
    },
    [navigate, routeId, setActiveId],
  );

  const handleAssistantChange = React.useCallback(
    async (assistantId: string) => {
      await api.post<{ status: string }>("settings/assistant", { assistantId });
      await refreshSettingsStore();
      setActiveId(null);
      if (routeId) {
        navigate("/", { replace: true });
      }
      refreshList();
    },
    [navigate, refreshList, routeId, setActiveId],
  );

  const handleTogglePinConversation = React.useCallback(
    async (conversationId: string) => {
      await api.post<{ status: string }>(`conversations/${conversationId}/pin`);
      refreshList();
    },
    [refreshList],
  );

  const handleRegenerateConversationTitle = React.useCallback(
    async (conversationId: string) => {
      // R7-4:标题生成设 120s 客户端上限(原 timeout:false 会让侧栏 spinner 跟着卡死的
      // 后端无限转)。ky 超时会 abort 底层请求;后端在落库前检查 request.signal,
      // 超时后的迟到结果不落库。
      await api.post<{ status: string }>(
        `conversations/${conversationId}/regenerate-title`,
        undefined,
        { timeout: 120_000 },
      );
      // 有活跃订阅(本列/分栏其它列)才需要重取,refreshConversation 对未订阅 id 空操作
      refreshConversation(conversationId);
      refreshList();
    },
    [refreshList],
  );

  const handleMoveConversation = React.useCallback(
    async (conversationId: string, assistantId: string) => {
      await api.post<{ status: string }>(`conversations/${conversationId}/move`, { assistantId });
      if (conversationId === activeId) {
        setActiveId(null);
        setHomeDraftId(createHomeDraftId());
        if (routeId === conversationId) {
          navigate("/", { replace: true });
        }
      }
      refreshList();
    },
    [activeId, navigate, refreshList, routeId, setActiveId],
  );

  const handleUpdateConversationTitle = React.useCallback(
    async (conversationId: string, title: string) => {
      await api.post<{ status: string }>(`conversations/${conversationId}/title`, { title });
      refreshList();
    },
    [refreshList],
  );

  const handleDeleteConversation = React.useCallback(
    async (conversationId: string) => {
      await api.delete<Record<string, never>>(`conversations/${conversationId}`, {
        parseJson: (raw) => (raw ? JSON.parse(raw) : {}),
      });
      evictConversations([conversationId]);
      useContainerTabsStore.getState().forgetConversation(conversationId);
      useEditingStore.getState().endEditMany([conversationId]);
      if (conversationId === activeId) {
        setActiveId(null);
        setHomeDraftId(createHomeDraftId());
        if (routeId === conversationId) {
          navigate("/", { replace: true });
        }
      }
      refreshList();
    },
    [activeId, navigate, refreshList, routeId, setActiveId],
  );

  const handleDeleteConversations = React.useCallback(
    async (conversationIds: string[]) => {
      await api.post<{ status: string; deleted: number }>("conversations/batch-delete", {
        ids: conversationIds,
      });
      evictConversations(conversationIds);
      useEditingStore.getState().endEditMany(conversationIds);
      for (const id of conversationIds) useContainerTabsStore.getState().forgetConversation(id);
      if (activeId && conversationIds.includes(activeId)) {
        setActiveId(null);
        setHomeDraftId(createHomeDraftId());
        if (routeId && conversationIds.includes(routeId)) {
          navigate("/", { replace: true });
        }
      }
      refreshList();
    },
    [activeId, navigate, refreshList, routeId, setActiveId],
  );

  const handleCreateConversation = React.useCallback(() => {
    closePanel();
    setActiveId(null);
    setHomeDraftId(createHomeDraftId());

    if (routeId) {
      navigate("/");
    }
  }, [closePanel, navigate, routeId, setActiveId]);

  // 切换到上/下个会话(按侧边栏列表顺序:置顶优先,然后按更新时间降序,与展示一致)。
  const switchConversation = (direction: -1 | 1) => {
    if (!activeId || containerConversations.length === 0) return;
    const index = containerConversations.findIndex((c) => c.id === activeId);
    if (index === -1) return;
    const target = containerConversations[index + direction];
    if (!target) return;
    warmConversationStream(target.id);
    setActiveId(target.id);
    navigate(`/c/${target.id}`);
  };

  // 重命名当前会话:打开自定义 Dialog(替代 WebView2 原生 prompt —— 其标题栏硬编码
  // "localhost:8080 显示",无法定制、样式与应用割裂)。Dialog 内部处理输入校验与确认。
  const [renameOpen, setRenameOpen] = React.useState(false);
  const renameActiveConversation = () => {
    if (!activeId) return;
    if (!conversations.some((c) => c.id === activeId)) return;
    setRenameOpen(true);
  };

  // 快捷键事件接入:ref 每次 render 更新最新闭包,useEffect 只挂一次监听,避免重建与陈旧。
  const hotkeyHandlerRef = React.useRef<(action: HotkeyBusAction) => void>(() => {});
  hotkeyHandlerRef.current = (action: HotkeyBusAction) => {
    switch (action) {
      case "newConversation":
        handleCreateConversation();
        break;
      case "prevConversation":
        switchConversation(-1);
        break;
      case "nextConversation":
        switchConversation(1);
        break;
      case "renameConversation":
        renameActiveConversation();
        break;
      case "searchConversations":
        break;
    }
  };

  React.useEffect(() => {
    const actions: HotkeyBusAction[] = [
      "newConversation",
      "prevConversation",
      "nextConversation",
      "renameConversation",
    ];
    const offs = actions.map((action) =>
      onHotkeyAction(action, () => hotkeyHandlerRef.current(action)),
    );
    return () => offs.forEach((off) => off());
  }, []);

  const hasWorkbenchPanel = Boolean(panel);
  const workbenchPanelRef = React.useRef<PanelImperativeHandle | null>(null);
  // 用户手动拖拽过的工作台宽度(未拖过时为 null,按 compact=25% / expanded=38% 两段式自动伸缩)。
  const userDraggedWorkbenchWidthRef = React.useRef<number | null>(null);
  const programmaticResizeTargetRef = React.useRef<number | null>(null);
  // 一级分栏的组面板组:新组成立即与它组等宽(用户抱怨"拆完两栏不对称")。
  const outerGroupRef = React.useRef<GroupImperativeHandle | null>(null);

  React.useEffect(() => {
    if (isMobile) return;

    const workbenchPanel = workbenchPanelRef.current;
    if (!workbenchPanel) return;

    if (panel) {
      const autoTarget =
        workbenchSizeMode === "expanded" ? WORKBENCH_EXPANDED_WIDTH_PCT : WORKBENCH_COMPACT_WIDTH_PCT;
      const target =
        userDraggedWorkbenchWidthRef.current !== null
          ? workbenchSizeMode === "expanded"
            ? Math.max(userDraggedWorkbenchWidthRef.current, WORKBENCH_EXPANDED_WIDTH_PCT)
            : userDraggedWorkbenchWidthRef.current
          : autoTarget;
      programmaticResizeTargetRef.current = target;
      workbenchPanel.resize(`${target}%`);
    } else {
      programmaticResizeTargetRef.current = 0;
      workbenchPanel.resize("0%");
    }
  }, [panel, workbenchSizeMode, isMobile]);

  // 一级分栏对称初值(用户反馈:拖出一级分栏后两栏不是默认对称摆放):
  // v4 的动态面板仅保证 minSize 合规,新组会按比例摊薄既有宽度(如 95/5 拆成 90/5/5)。
  // 只在"组数变多"且用户没拖过分隔条(layout 仍全员等宽)时重铺等宽;用户已拖过的
  // 布局原样尊重。effect 里的 setLayout 已保证此刻所有面板都注册完毕。
  const groupsCountRef = React.useRef(groups.length);
  React.useEffect(() => {
    if (isMobile) return;
    const grew = groups.length > groupsCountRef.current;
    groupsCountRef.current = groups.length;
    if (!grew || groups.length < 2) return;
    const group = outerGroupRef.current;
    if (!group) return;
    const layout = group.getLayout();
    const workbench = hasWorkbenchPanel ? Math.max(0, layout["workbench-panel"] ?? 0) : 0;
    const ids = groups.map((_, gi) => `group-panel-${gi}`);
    const sizes = ids.map((id) => layout[id] ?? NaN);
    const alreadyEqual = sizes.every(
      (size) => Number.isFinite(size) && Math.abs(size - sizes[0]!) < 0.5,
    );
    // 面板可能尚未注册(组数刚变的第一帧):缺哪块就跳过,等下一次布局变化再说,
    // 绝不写半截布局(见下"5% 裂条"风险)。
    if (!sizes.every((size) => Number.isFinite(size))) return;
    if (!alreadyEqual) return;
    const share = (100 - workbench) / ids.length;
    group.setLayout(Object.fromEntries(ids.map((id) => [id, share])));
  }, [groups, isMobile, hasWorkbenchPanel]);

  // 全局拖放附件落进聚焦窗格的草稿(草稿键推导与窗格内 useDraftInputController 一致)。
  const focusedDraftKey = activeId ?? (isHomeRoute ? homeDraftId : null);
  const focusedDetailLoading = useConversationStore((state) => {
    if (!activeId) return false;
    const entry = state.entries[activeId];
    return (entry?.subscribing ?? false) && (entry?.detail ?? null) === null;
  });
  const focusedDetailError = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.error ?? null) : null,
  );

  // 路由会话属于哪一列(若它已在某列开着)。点非聚焦列的标签时,路由先变、下一拍才由
  // 同步效应把焦点挪过去;这一帧里旧聚焦列若无条件采用 activeId,就会闪一下别人的会话。
  // 反之,会话尚未落到任何列时(侧栏点击/新建)聚焦列必须立刻采用 activeId,否则每次
  // 切会话都慢一帧。二者的分界正是"是否已被别的列占着"。
  const routeColumnOwner = React.useMemo(() => {
    if (!activeId) return null;
    return columns.find((column) => column.pane.tabs.includes(activeId)) ?? null;
  }, [activeId, columns]);

  const renderColumn = (column: PaneColumn) => {
    const focused = column.container === activeContainer && column.paneIndex === focusedPaneIndex;
    const routeOwned =
      routeColumnOwner === null ||
      (routeColumnOwner.container === column.container &&
        routeColumnOwner.paneIndex === column.paneIndex);
    return (
      <ConversationPaneView
        container={column.container}
        paneIndex={column.paneIndex}
        focused={focused}
        conversationId={focused && routeOwned ? activeId : column.pane.active}
        isHomeRoute={isHomeRoute}
        homeDraftId={homeDraftId}
        setHomeDraftId={setHomeDraftId}
        setActiveId={setActiveId}
        navigate={navigate}
        refreshList={refreshList}
        settings={settings}
        conversations={conversations}
        activeWorkspace={workspaceOf(column.container)}
        currentAssistantId={currentAssistantId}
        currentAssistant={currentAssistant}
        onRenameConversation={handleUpdateConversationTitle}
        onFocusPane={handleFocusPane}
      />
    );
  };

  return (
    <div data-app-shell="" className="relative flex h-full flex-col overflow-clip bg-[var(--ds-app-shell-surface)]">
      <AppShellWallpaperUnderlay />
      {/* 顶带(用户产品决策):Logo 品牌行 + 窗口控制钮直接坐在画布上,不属于任何卡片;
          侧栏卡片自其下方(头像行)起。整带即窗口拖拽区,双击最大化行为不变。
          data-app-titlebar:窗口 chrome 的标记——设置模态遮罩从带下缘起算,模态打开时
          这条带豁免 body 级 pointer-events 锁(app.css),始终可拖可点。 */}
      <div
        data-app-titlebar=""
        {...windowDragRegionProps()}
        className="relative z-[1] flex h-[var(--app-band-h)] shrink-0 select-none items-start"
      >
        {/* 三页同源坐标:品牌行左 16px/距顶 4px(= 设置/图像页的 px-4 pt-1),窗控
            mt-1.5/mr-2 与两页逐字相同(距顶 6px/右 8px)——顶带只是换了宿主,Logo 与
            [– □ ✕] 的位置高度不变。 */}
        <SidebarBrandRow className="ml-4 mt-1" />
        <WindowControlsBar className="ml-auto mt-1.5 mr-2" />
      </div>
      <SidebarProvider defaultOpen className="relative z-[1] min-h-0 flex-1 overflow-clip">
        <GlobalDropZone
          draftKey={focusedDraftKey}
          disabled={focusedDetailLoading || Boolean(focusedDetailError)}
        />
        <RenameConversationDialog
          open={renameOpen}
          onOpenChange={setRenameOpen}
          currentTitle={conversationTitleOrEmpty(conversations.find((c) => c.id === activeId)?.title)}
          onConfirm={(nextTitle) => {
            if (!activeId) return;
            void handleUpdateConversationTitle(activeId, nextTitle)
              .then(() => toast.success(t("common:conversation_sidebar.title_updated")))
              .catch((err) =>
                toast.error(
                  err instanceof Error ? err.message : t("common:conversation_sidebar.title_update_failed"),
                ),
              );
          }}
        />
        <ConversationSidebar
          conversations={containerConversations}
          activeId={activeId}
          loading={loading}
          error={error}
          hasMore={hasMore}
          loadMore={loadMore}
          userName={
            settings?.displaySetting.userNickname?.trim() || t("conversations.user.default_name")
          }
          userAvatar={settings?.displaySetting.userAvatar}
          assistants={assistants}
          assistantTags={settings?.assistantTags ?? []}
          currentAssistantId={currentAssistantId}
          onSelect={handleSelect}
          onAssistantChange={handleAssistantChange}
          onPin={handleTogglePinConversation}
          onRegenerateTitle={handleRegenerateConversationTitle}
          onMoveToAssistant={handleMoveConversation}
          onUpdateTitle={handleUpdateConversationTitle}
          onDelete={handleDeleteConversation}
          onDeleteMany={handleDeleteConversations}
          onCreateConversation={handleCreateConversation}
          webAuthEnabled={settings?.webServerJwtEnabled === true}
        />
        <SidebarInset className="flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent pr-2 pb-2 pl-2">
          {/* 窗控与品牌行已上移到画布顶带;此处只余主卡。 */}
          {/* 内容列 = on-surface 着色 wrapper(撞色带):一级标签行浮在带顶,
              下方白面板盖住其余部分,于是"带"只在标签行处露出;四周 SidebarInset 的
              pt/pr/pb/pl 留出画布边距(左侧即侧栏与面板之间的 gap)。
              L 轮分区模型:分栏时每组是一块同款"撞色带 + 白面板"的独立单元(自己的一级
              标签栏只列本组成员 + 自己的内容列),与二级分栏"每列一条会话标签栏"同构;
              组间由画布色缝隙分隔 —— "两个组"是比"同组两列"更重的边界。 */}
          {groups.length === 1 || isMobile ? (
            <div className="relative isolate flex min-h-0 flex-1 flex-col rounded-[var(--ds-radius-lg)] bg-[var(--ds-tab-band-bg)] pt-[2px]">
              {/* 一级容器标签行:窗控/拖拽由上方 WindowControlsBar 负责,本行纯交互。
                  z-[3] 压过白面板的 elevation-100 外环阴影:否则那道
                  0.5px 暗环会横穿焦点标签与面板的连接处,连体处凭空多出一条缝。 */}
              <div className="relative z-[3] flex h-[31px] shrink-0 items-end gap-1 px-1">
                <CollapsedSidebarTrigger />
                <div className="relative flex h-full min-w-0 flex-1 items-end">
                  <ContainerTabBar
                    group={groups[0] ?? [CHAT_CONTAINER]}
                    groupIndex={0}
                    ghostTabs={ghostTabs}
                    headerTrailing={<ContainerPlusMenu />}
                  />
                </div>
              </div>
              {/* 圆角内容宿主:当右侧工作台打开时采用 Layered Sheet Tuck 叠层几何——
                  外层显现微退后的 --ds-workbench-right-surface,左侧主对话列保留完整右侧 18px 大圆角与
                  elevation-100 投影(z-[2]),右侧工作台经 .rk-workbench-sheet 向左垫入主卡圆角下方,
                  中间由隐形拖拽缝(variant="seam")连接,零 1px 静态分割线与 6 点灰块。 */}
              <div
                data-primary-pane-frame=""
                className={cn(
                  "relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-[16px] rounded-b-[var(--ds-radius-lg)] shadow-[var(--ds-elevation-100)]",
                  isMobile
                    ? "bg-[var(--ds-primary-pane-surface)]"
                    : activeWallpaperMode
                      ? "bg-transparent"
                      : hasWorkbenchPanel
                        ? "bg-[var(--ds-workbench-right-surface)]"
                        : "bg-[var(--ds-primary-pane-surface)]",
                )}
              >
                {!isMobile ? (
                  <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
                    {columns.map((column, index) => {
                      const isRightmostColumn = index === columns.length - 1;
                      return (
                        <React.Fragment key={`${column.container}:${column.paneIndex}`}>
                          {index > 0 ? <ResizableHandle /> : null}
                          <ResizablePanel
                            id={`conversation-column-${column.container}-${column.paneIndex}`}
                            minSize="18%"
                            className={cn(
                              "flex min-h-0 flex-col bg-[var(--ds-primary-pane-surface)]",
                              hasWorkbenchPanel &&
                                isRightmostColumn &&
                                "relative z-[2] overflow-hidden rounded-r-[var(--ds-radius-lg)] shadow-[var(--ds-elevation-100)]",
                            )}
                          >
                            {renderColumn(column)}
                          </ResizablePanel>
                        </React.Fragment>
                      );
                    })}
                    <ResizableHandle
                      variant="seam"
                      className={cn(!hasWorkbenchPanel && "pointer-events-none w-0 mx-0 opacity-0")}
                    />
                    <ResizablePanel
                      id="workbench-panel"
                      defaultSize="0%"
                      minSize={`${WORKBENCH_MIN_WIDTH_PCT}%`}
                      maxSize="62%"
                      collapsible
                      collapsedSize="0%"
                      panelRef={workbenchPanelRef}
                      onResize={(size) => {
                        if (size.asPercentage < WORKBENCH_MIN_WIDTH_PCT) return;
                        const prog = programmaticResizeTargetRef.current;
                        if (prog !== null && Math.abs(size.asPercentage - prog) < 1.2) {
                          return;
                        }
                        userDraggedWorkbenchWidthRef.current = size.asPercentage;
                      }}
                      className={cn("flex min-h-0 flex-col", hasWorkbenchPanel && "rk-workbench-sheet")}
                    >
                      {panel ? (
                        <WorkbenchHost panel={panel} onClose={closePanel} />
                      ) : null}
                    </ResizablePanel>
                  </ResizablePanelGroup>
                ) : (
                  // 窄屏不分栏:只渲染焦点列(其它列的状态保留,回宽屏即恢复)。
                  renderColumn(
                    columns.find(
                      (column) =>
                        column.container === activeContainer && column.paneIndex === focusedPaneIndex,
                    ) ?? columns[0]!,
                  )
                )}

                {isMobile && panel ? (
                  <Drawer
                    open={hasWorkbenchPanel}
                    onOpenChange={(open) => {
                      if (!open) {
                        closePanel();
                      }
                    }}
                    direction="bottom"
                  >
                    <DrawerContent className="h-[85vh] max-h-[85vh]">
                      <WorkbenchHost panel={panel} onClose={closePanel} className="border-l-0" />
                    </DrawerContent>
                  </Drawer>
                ) : null}
              </div>
            </div>
          ) : (
            // L 轮分区模型分栏:每组 = 撞色带 wrapper(自己的一级标签栏,渲染本组全部
            // 标签)+ 白面板(该组焦点容器的二级列);工作台面板与组并列可调。"新建容器"
            // 入口只在全局焦点组的标签栏上。
            <ResizablePanelGroup orientation="horizontal" className="relative isolate flex min-h-0 flex-1" groupRef={outerGroupRef}>
              {groups.map((group, groupIndex) => {
                const focus = group.includes(activeContainer) ? activeContainer : group[0]!;
                const groupColumns = columns.filter((column) => column.container === focus);
                return (
                  // 面板 id 按下标而非焦点容器命名:焦点容器随用户点击切换,若 id 跟着换,
                  // v4 视作新面板注册,宽度记忆全丢。
                  <React.Fragment key={groupIndex}>
                    {groupIndex > 0 ? (
                      <ResizableHandle className="w-1.5 bg-transparent after:w-1.5" />
                    ) : null}
                    <ResizablePanel
                      id={`group-panel-${groupIndex}`}
                      minSize="18%"
                      className="flex min-h-0 flex-col"
                    >
                      <div className="relative isolate flex min-h-0 flex-1 flex-col rounded-[var(--ds-radius-lg)] bg-[var(--ds-tab-band-bg)] pt-[2px]">
                        {/* z-[3] 同单组分支:压过面板阴影外环,连体处不出缝(见上方注释) */}
                        <div className="relative z-[3] flex h-[31px] shrink-0 items-end gap-1 px-1">
                          <div className="relative flex h-full min-w-0 flex-1 items-end">
                            <ContainerTabBar
                              group={group}
                              groupIndex={groupIndex}
                              ghostTabs={group.includes(activeContainer) ? ghostTabs : []}
                              headerTrailing={group.includes(activeContainer) ? <ContainerPlusMenu /> : null}
                            />
                          </div>
                        </div>
                        <div
                          data-primary-pane-frame=""
                          className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-[16px] rounded-b-[var(--ds-radius-lg)] bg-[var(--ds-primary-pane-surface)] shadow-[var(--ds-elevation-100)]"
                        >
                          <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
                            {groupColumns.map((column, index) => (
                              <React.Fragment key={`${column.container}:${column.paneIndex}`}>
                                {index > 0 ? <ResizableHandle /> : null}
                                <ResizablePanel
                                  id={`conversation-column-${column.container}-${column.paneIndex}`}
                                  minSize="18%"
                                  className="flex min-h-0 flex-col"
                                >
                                  {renderColumn(column)}
                                </ResizablePanel>
                              </React.Fragment>
                            ))}
                          </ResizablePanelGroup>
                        </div>
                      </div>
                    </ResizablePanel>
                  </React.Fragment>
                );
              })}
              <ResizableHandle
                variant="seam"
                className={cn(!hasWorkbenchPanel && "pointer-events-none w-0 mx-0 opacity-0")}
              />
              <ResizablePanel
                id="workbench-panel"
                defaultSize="0%"
                minSize={`${WORKBENCH_MIN_WIDTH_PCT}%`}
                maxSize="62%"
                collapsible
                collapsedSize="0%"
                panelRef={workbenchPanelRef}
                onResize={(size) => {
                  if (size.asPercentage < WORKBENCH_MIN_WIDTH_PCT) return;
                  const prog = programmaticResizeTargetRef.current;
                  if (prog !== null && Math.abs(size.asPercentage - prog) < 1.2) {
                    return;
                  }
                  userDraggedWorkbenchWidthRef.current = size.asPercentage;
                }}
                className="flex min-h-0 flex-col"
              >
                {panel ? (
                  <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-workbench-right-surface)] shadow-[var(--ds-elevation-100)]">
                    <WorkbenchHost panel={panel} onClose={closePanel} />
                  </div>
                ) : null}
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </SidebarInset>
        </SidebarProvider>
    </div>
  );
}
