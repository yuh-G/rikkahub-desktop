import * as React from "react";

import { File, FileDown, Image, LoaderCircle, Scissors, Square, Undo2, X } from "lucide-react";
import { startMicCapture } from "~/lib/voice/mic-capture";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useExtensionSelection } from "~/hooks/use-extension-selection";
import {
  AttachmentChip,
  formatAttachmentBytes,
  getPartFileId,
  resolveAttachmentTitle,
  UploadingAttachmentChip,
} from "~/components/input/attachment-chip";
import {
  ChatImagePreviewDialog,
  type ChatImagePreviewItem,
} from "~/components/message/parts/chat-image-viewer";
import { ConversationContextPill } from "~/components/input/conversation-context-pill";
import { ModelList } from "~/components/input/model-list";
import { SearchPickerButton } from "~/components/input/search-picker";
import { MemoryBadge } from "~/components/memory/memory-badge";
import { ExtensionPickerButton } from "~/components/input/extension-picker";
import { CommandHighlightOverlay, SlashCommandMenu, TEXTAREA_METRICS, slashOptionId } from "~/components/input/slash-command-menu";
import { WorkspacePermissionPicker } from "~/components/input/workspace-permission-picker";
import { useSlashCommand } from "~/hooks/use-slash-command";
import type { ComposerPicker, ComposerPickerRequest, SlashCommandComposer } from "~/lib/client-commands";
import { parseSlashCommand, type SlashCommandDto } from "~/lib/slash-commands";
import { useChatInputStore, useSettingsStore } from "~/stores";
import {
  CapsuleMicIcon,
  HairlinePlusIcon,
  PromptSparkleIcon,
  QuickBoltIcon,
  SendArrowUpIcon,
  VoiceWaveformIcon,
} from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { IconSwap, PresenceSurface } from "~/components/ui/motion";
import { Textarea } from "~/components/ui/textarea";
import { useStableDialogData } from "~/lib/motion";
import {
  getPlatformModKeyLabel,
  isImeComposingEvent,
  isSendShortcutEvent,
  useSendShortcutMode,
} from "~/lib/send-shortcut";
import { persistDisplayPatchSilent } from "~/lib/settings-patch";
import { DOCUMENT_UPLOAD_ACCEPT, uploadFilesToDraft } from "~/lib/upload";
import { cn } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";
import type { UIMessagePart } from "~/types";

export interface ChatInputProps {
  value: string;
  attachments: UIMessagePart[];
  suggestions?: string[];
  ready?: boolean;
  disabled?: boolean;
  isGenerating?: boolean;
  isEditing?: boolean;
  onValueChange: (value: string) => void;
  onAddParts: (parts: UIMessagePart[]) => void;
  shouldDeleteFileOnRemove?: (part: UIMessagePart) => boolean;
  onReplacePart?: (index: number, part: UIMessagePart) => Promise<void> | void;
  onRemovePart: (index: number, part: UIMessagePart) => Promise<void> | void;
  onSend: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  onCancelEdit?: () => void;
  onSuggestionClick?: (suggestion: string) => void;
  onExportConversation?: (includeReasoning: boolean) => void;
  onCompressConversation?: () => void;
  /** 语音模式切换(仅当选中的 ASR 服务支持 server-VAD 时由父级传入;否则不显示入口)。 */
  onToggleVoiceMode?: () => void;
  /** 语音模式是否激活(控制入口高亮)。 */
  voiceModeActive?: boolean;
  /** 斜杠指令:当前环境可用清单(服务端 GET /api/commands 权威判定;缺省/空 =
   *  指令面整体关闭,推荐列表/染色/拦截均不生效)。 */
  slashCommands?: SlashCommandDto[];
  /** 斜杠指令拦截执行(完整指令提交时调用;输入框随即清空,不发消息)。执行中的
   *  状态与结果反馈由执行器自理(压缩中提示/toast),不占用发送按钮。composer = 本输入框交给执行器的能力
   *  (打开右下角模型菜单、左下角「拓展」等)。 */
  /** 域5-1(3F):返回 Promise<boolean>;true/undefined=已受理(输入框维持清空),
   *  false/抛错=未受理(输入框回填原始指令文本)。 */
  onSlashCommand?: (
    command: SlashCommandDto,
    argument: string,
    composer: SlashCommandComposer,
  ) => Promise<boolean | void> | boolean | void;
  /** 产品决策①:安卓"清除上下文"对齐(切换语义,再点一次撤销)。 */
  // 提示词优化时,返回最近几轮对话的纯文本作为上下文(让优化模型理解模糊指代)。
  // 无对话(首条消息)时返回空串。只在用户点击"优化提示词"时调用。
  getOptimizeContext?: () => string;
  /** 当前会话 id(提示词优化未配置专属模型时,后端回退此会话的模型;新对话页为 null
   *  → 后端兜底全局默认聊天模型)。与 getOptimizeContext 同属"点击时才消费"的会话
   *  上下文,传静态值即可,不参与渲染。 */
  conversationId?: string | null;
  /** 输入区草稿键:还没落库的新会话在左下角改的拓展选择暂存在这个键下(D19)。 */
  draftKey?: string | null;
  /** 消息发送队列预览(生成中补发的排队项)。队空/无会话时父级传 null,不渲染贴片。
   *  刻意作为 children 式插槽由父级构造:队列面板渲染在输入卡上沿外侧的贴片层里
   *  (见下方渲染处注释),但它的数据源与 API 调用属于会话层,不该穿透进纯输入组件。 */
  queueSlot?: React.ReactNode;
  className?: string;
}

const IMAGE_UPLOAD_ACCEPT = "image/*";

const HiddenFileUploadInputs = React.memo(function HiddenFileUploadInputs({
  fileInputRef,
  imageInputRef,
  onChange,
}: {
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  imageInputRef: React.RefObject<HTMLInputElement | null>;
  onChange: React.ChangeEventHandler<HTMLInputElement>;
}) {
  return (
    <>
      <input
        ref={fileInputRef}
        accept={DOCUMENT_UPLOAD_ACCEPT}
        className="hidden"
        multiple
        onChange={onChange}
        type="file"
      />
      <input
        ref={imageInputRef}
        accept={IMAGE_UPLOAD_ACCEPT}
        className="hidden"
        multiple
        onChange={onChange}
        type="file"
      />
    </>
  );
});

const SLASH_MENU_ID = "chat-slash-command-menu";
const EMPTY_SLASH_COMMANDS: SlashCommandDto[] = [];

function websocketApiUrl(path: string) {
  const base = window.location.origin.replace(/^http/i, "ws");
  // WebSocket 无法携带 Authorization header，启用 web 鉴权时 token 走 access_token query
  return `${base}${appendWebAuthQuery(`/api/${path.replace(/^\/+/, "")}`)}`;
}

function partLabel(part: UIMessagePart, t: (key: string) => string): string {
  switch (part.type) {
    case "document":
      return part.fileName;
    case "image":
      return t("chat.attachment_image");
    case "video":
      return t("chat.attachment_video");
    case "audio":
      return t("chat.attachment_audio");
    default:
      return t("chat.attachment_file");
  }
}

// 专题4:PC 端"长文本粘贴转文件"固定开启、阈值 5000 字(用户决策)。刻意不读
// displaySetting.pasteLongTextAsFile/pasteLongTextThreshold——那是安卓端的设置,
// 会随备份导入被安卓的值覆盖(安卓默认关);PC 行为不受安卓备份影响。两个字段
// 仍照常存储并随备份透传,安卓端自用。
const PASTE_LONG_TEXT_THRESHOLD = 5000;

export type ClipboardPasteDecision =
  | { kind: "native-text" }
  | { kind: "long-text-file"; text: string }
  | { kind: "upload-files"; files: globalThis.File[] };

export function resolveClipboardPasteDecision({
  text,
  types,
  files,
  isEditing,
  longTextThreshold = PASTE_LONG_TEXT_THRESHOLD,
}: {
  text: string;
  types: readonly string[];
  files: globalThis.File[];
  isEditing: boolean;
  longTextThreshold?: number;
}): ClipboardPasteDecision {
  // Word / Excel / WPS 等富文本复制文字或表格时，剪贴板常同时写入 text/html(或 text/rtf)
  // 与一张伴生位图快照(image/*)。存在非空白纯文本且文件全是富文本伴生位图时按文本处理；
  // 文件管理器复制真实文件(Windows / macOS Finder / Linux Nautilus，无 text/html·text/rtf)
  // 以及截图/右键复制图片(无非空白纯文本)仍走文件上传，编辑态与发送态手感完全一致。
  const isRichTextBitmapCopy =
    text.trim().length > 0 &&
    files.length > 0 &&
    (types.includes("text/html") || types.includes("text/rtf")) &&
    files.every((file) => file.type.startsWith("image/"));

  const effectiveFiles = isRichTextBitmapCopy ? [] : files;
  if (effectiveFiles.length > 0) {
    return { kind: "upload-files", files: effectiveFiles };
  }

  // 编辑历史消息时保留粘贴长文本在框内原位替换，不拦截转为 pasted_text.txt 附件。
  if (!isEditing && text.length > longTextThreshold) {
    return { kind: "long-text-file", text };
  }

  return { kind: "native-text" };
}

function ChatInputInner({
  value,
  attachments,
  suggestions = [],
  ready = true,
  disabled = false,
  isGenerating = false,
  isEditing = false,
  onValueChange,
  onAddParts,
  shouldDeleteFileOnRemove,
  onReplacePart,
  onRemovePart,
  onSend,
  onStop,
  onCancelEdit,
  onSuggestionClick,
  onExportConversation,
  onCompressConversation,
  onToggleVoiceMode,
  voiceModeActive = false,
  slashCommands,
  onSlashCommand,
  getOptimizeContext,
  conversationId,
  draftKey,
  queueSlot: queueSlotProp,
  className,
}: ChatInputProps) {
  const { t } = useTranslation("input");
  const sendShortcutMode = useSendShortcutMode();
  const extensions = useExtensionSelection(conversationId, draftKey);
  const settings = extensions.settings;
  const quickMessageIds = extensions.selection.quickMessageIds;

  const quickMessages = React.useMemo(() => {
    const allQuickMessages = settings?.quickMessages ?? [];
    if (quickMessageIds.length === 0 || allQuickMessages.length === 0) {
      return [] as QuickMessageOption[];
    }
    const idSet = new Set(quickMessageIds);
    return allQuickMessages
      .filter((qm) => idSet.has(qm.id))
      .map((qm) => ({
        title: qm.title.trim() || t("chat.quick_message_default_title"),
        content: qm.content.trim(),
      }))
      .filter((item): item is QuickMessageOption => item.content.length > 0);
  }, [quickMessageIds, settings?.quickMessages, t]);

  const imageInputRef = React.useRef<HTMLInputElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const valueRef = React.useRef(value);
  valueRef.current = value;

  // ── 输入框高度拖拽 ──────────────────────────────────────────────────
  // 用户可上下拖动输入框上沿调整高度（左右不拖），高度持久化到 displaySetting，
  // 切换会话 / 重启后保留。拖拽过程中只改本地 dragHeight（流畅），松手才提交一次，
  // 避免 POST 风暴；store 由 SSE 推回更新，无需手动同步。
  const chatInputHeight = useSettingsStore(
    (state) => state.settings?.displaySetting.chatInputHeight ?? null,
  );
  // 拖拽中完全由 ref 直写 textarea.style.minHeight + rAF 节流(零 React 重渲染),
  // 结束时提交一次并更新 persistedHeightDraft 保持连续直至 SSE 回推。
  const [resizing, setResizing] = React.useState(false);
  const [committedHeight, setCommittedHeight] = React.useState<number | null>(null);
  const dragStartRef = React.useRef<{
    startY: number;
    startHeight: number;
    currentHeight: number;
    rafId: number;
  } | null>(null);
  React.useEffect(() => {
    setCommittedHeight(null);
  }, [chatInputHeight]);
  React.useEffect(
    () => () => {
      if (dragStartRef.current) {
        if (dragStartRef.current.rafId) cancelAnimationFrame(dragStartRef.current.rafId);
        document.body.style.cursor = "";
        dragStartRef.current = null;
      }
    },
    [],
  );
  const queueSlot = useStableDialogData(queueSlotProp ?? null);
  const effectiveHeight = committedHeight ?? chatInputHeight;
  const inputMinHeight = effectiveHeight ?? 60;
  const inputMaxHeight = Math.max(
    inputMinHeight,
    typeof window !== "undefined" ? window.innerHeight * 0.7 : 600,
  );
  const onResizePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startHeight = effectiveHeight ?? 60;
    dragStartRef.current = { startY: event.clientY, startHeight, currentHeight: startHeight, rafId: 0 };
    setResizing(true);
    document.body.style.cursor = "ns-resize";
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    // 向下拖（dy > 0）→ 高度减小；向上拖（dy < 0）→ 高度增大。
    const next = start.startHeight - (event.clientY - start.startY);
    const min = 60;
    const max = typeof window !== "undefined" ? window.innerHeight * 0.7 : 600;
    start.currentHeight = Math.round(Math.min(Math.max(next, min), max));
    if (!start.rafId) {
      start.rafId = requestAnimationFrame(() => {
        if (!dragStartRef.current) return;
        dragStartRef.current.rafId = 0;
        const h = dragStartRef.current.currentHeight;
        if (textareaRef.current) {
          textareaRef.current.style.minHeight = `${h}px`;
          textareaRef.current.style.maxHeight = `${Math.max(h, max)}px`;
        }
      });
    }
  };
  const onResizePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag) return;
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    dragStartRef.current = null;
    setResizing(false);
    document.body.style.cursor = "";
    const finalHeight = drag.currentHeight;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setCommittedHeight(finalHeight);
    if (finalHeight !== chatInputHeight) {
      void persistDisplayPatchSilent({ chatInputHeight: finalHeight });
    }
  };
  const onResizeDoubleClick = () => {
    setCommittedHeight(60);
    if (textareaRef.current) {
      textareaRef.current.style.minHeight = "60px";
    }
    if (chatInputHeight != null && chatInputHeight !== 60) {
      void persistDisplayPatchSilent({ chatInputHeight: null });
    }
  };

  const [submitting, setSubmitting] = React.useState(false);
  const uploading = useChatInputStore((state) => state.uploading);
  const uploadProgress = useChatInputStore((state) => state.uploadProgress);
  const [uploadMenuOpen, setUploadMenuOpen] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [asrListening, setAsrListening] = React.useState(false);
  const asrSocketRef = React.useRef<WebSocket | null>(null);
  // 麦克风采集由共享 mic-capture 承担(与语音模式同一实现),这里只持有其清理句柄。
  const asrCaptureRef = React.useRef<{ stop: () => void } | null>(null);
  // 提示词优化:点击后把输入框原文发给"提示词优化模型",返回的优化版直接替换输入框。
  // 优化成功后在优化按钮旁显示常驻"撤销"按钮(不走 toast —— toast 几秒就消失,用户来不及点
  // 或事后想反悔就没机会了)。originalBeforeOptimize 保存原文,点撤销即恢复;重新优化 / 发送
  // 消息时清空。optimizeHint:超过 8s 还在转时以小字内嵌在优化按钮旁显示"模型响应较慢"
  // (原方案放页面底部会把整个输入区往下挤,破坏布局)。
  const [optimizing, setOptimizing] = React.useState(false);
  const [optimizeHint, setOptimizeHint] = React.useState<string | null>(null);
  const [originalBeforeOptimize, setOriginalBeforeOptimize] = React.useState<string | null>(null);
  // 双击 Esc 防误触停止生成:首次按 Esc 进入 2.2s 预备确认态(停止钮展开显示 Esc 键帽),
  // 2.2s 内再按一次才真正中断;鼠标直接点击红色停止按钮维持单次立即停止。
  const [escStopArmed, setEscStopArmed] = React.useState(false);
  const escStopTimerRef = React.useRef<number>(0);

  const isEmpty = value.trim().length === 0 && attachments.length === 0;

  // 域9-1(3B):任一草稿附件仍在解析 → 发送整体门禁(按钮灰 + 发送键短路,换行键保留)。
  // 只阻塞"进行中";failed/empty 不阻塞——用户可自行决定带失败附件发送(走服务端降级)。
  const parsingFileIds = useChatInputStore((state) => state.parsingFileIds);
  const hasParsingAttachments = React.useMemo(() => {
    if (parsingFileIds.length === 0) return false;
    return attachments.some((part) => {
      const fileId = getPartFileId(part);
      return fileId != null && parsingFileIds.includes(fileId);
    });
  }, [attachments, parsingFileIds]);

  // ── 斜杠指令 ──────────────────────────────────────────────────────────
  // 指令面开关:带附件不拦截(附件+文本=用户想发消息);编辑历史消息不触发;
  // 生成中禁用(与压缩互斥同语义)。清单为空 = 指令在此环境不存在(禁用不可见)。
  const [imeComposing, setImeComposing] = React.useState(false);
  const commandOverlayRef = React.useRef<HTMLDivElement | null>(null);
  const slashEnabled =
    ready && !disabled && !isGenerating && !isEditing && attachments.length === 0 && Boolean(onSlashCommand);
  const availableSlashCommands = slashEnabled ? (slashCommands ?? EMPTY_SLASH_COMMANDS) : EMPTY_SLASH_COMMANDS;
  const slash = useSlashCommand({
    text: value,
    commands: availableSlashCommands,
    enabled: slashEnabled,
    onCompleteText: onValueChange,
  });
  // 完整指令判定(拦截与染色共用同一判据);IME 组合中暂停染色——组合串只存在于
  // textarea 层,文字透明会让组合过程不可见。
  const parsedCommand = React.useMemo(
    () => (slashEnabled ? parseSlashCommand(value, availableSlashCommands) : null),
    [availableSlashCommands, slashEnabled, value],
  );
  const commandPainted = parsedCommand !== null && !imeComposing;
  // 指令打开输入框里的选择器:请求带递增序号交给对应选择器,它见到新序号才动。提交期间选择器是禁用的,
  // 所以执行器只记下要开哪个,等提交收尾(submitting 复位)再递出去,两个状态在同一次渲染里生效。
  const [pickerRequest, setPickerRequest] = React.useState<ComposerPickerRequest | null>(null);
  const pendingPickerRef = React.useRef<ComposerPicker | null>(null);
  const slashComposer = React.useMemo<SlashCommandComposer>(
    () => ({
      openPicker: (picker: ComposerPicker) => {
        pendingPickerRef.current = picker;
      },
    }),
    [],
  );
  // 镜像挂载/文本变化时同步滚动位置(textarea 打字会自滚动)。
  React.useEffect(() => {
    const overlay = commandOverlayRef.current;
    const textarea = textareaRef.current;
    if (commandPainted && overlay && textarea) overlay.scrollTop = textarea.scrollTop;
  }, [commandPainted, value]);

  const canStop = ready && Boolean(onStop) && isGenerating && !disabled;
  // 域9-1:解析中门禁并入 canSend——canSend=false 时 actionDisabled 让发送按钮置灰,
  // handlePrimaryAction 顶部 return 短路键盘路径;canStop(停止生成)不受附件解析影响。
  // 消息发送队列:生成中仍允许发送——此时发送=把消息排入队列(服务端 FIFO,当前流收尾后续跑),
  // 不再打断在跑的生成。故 canSend 不再以 !isGenerating 为门。
  const canSend = ready && !disabled && !isEmpty && !hasParsingAttachments;
  // 生成中允许上传:用户常在模型输出时准备下一轮的 prompt 和附件,加文件到草稿和打字
  // 一样都不打断当前生成。submitting(发送的一瞬间)和 uploading 仍保留互斥。
  const canUpload = ready && !disabled && !uploading && !submitting;
  const canSwitchModel = ready && !disabled && !isGenerating && !uploading && !submitting;
  const canUseQuickMessage = ready && !disabled && !uploading && !submitting;
  const canUseAsr = ready && !disabled && !isGenerating && !uploading && !submitting;
  const actionDisabled = submitting || uploading || (!canStop && !canSend);
  // 没配语音识别时,空输入的主按钮不显示一个点了只会报错的麦克风,而是置灰的发送箭头。
  const asrConfigured = Boolean(
    settings?.selectedASRProviderId &&
      settings.asrProviders?.some((item) => item.id === settings.selectedASRProviderId),
  );

  const releaseAsrResources = React.useCallback(() => {
    asrCaptureRef.current?.stop();
    asrCaptureRef.current = null;
  }, []);

  React.useEffect(() => {
    if (!canUpload) {
      setUploadMenuOpen(false);
    }
  }, [canUpload]);

  React.useEffect(() => {
    if (!canStop) {
      window.clearTimeout(escStopTimerRef.current);
      setEscStopArmed(false);
    }
  }, [canStop]);

  React.useEffect(() => () => window.clearTimeout(escStopTimerRef.current), []);

  const handlePrimaryAction = React.useCallback(async () => {
    if (actionDisabled) {
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      // 消息发送队列:输入非空时优先「发送(=生成中则排队)」,只有空输入才退到「停止生成」。
      // 用户打着字时的意图是「补一句」,不是「停掉当前」;停止键在空输入时仍独占(红色)。
      if (canSend) {
        // 斜杠指令是即时动作(压缩/清空等),不可排队:生成中禁用并提示,等当前流收尾再用。
        if (parsedCommand && onSlashCommand) {
          if (isGenerating) {
            toast.info(t("chat.command_queue_blocked"));
            return;
          }
          // 完整指令不作为消息发送,清空输入框交执行器(方案 §3.5)。
          // 域5-1(3F):执行器返回 false / 抛错 = 未受理(如压缩占用),把原始指令文本回填
          // 输入框,用户键入的参数不丢。受理(默认 true)则维持"已清空"。
          const { command, argument } = parsedCommand;
          const originalText = valueRef.current;
          onValueChange("");
          try {
            const accepted = await onSlashCommand(command, argument, slashComposer);
            if (accepted === false) onValueChange(originalText);
          } catch {
            onValueChange(originalText);
          }
          return;
        }
        setOriginalBeforeOptimize(null);
        await onSend();
        return;
      }

      if (canStop) {
        window.clearTimeout(escStopTimerRef.current);
        setEscStopArmed(false);
        await onStop?.();
        return;
      }
    } catch (submitError) {
      const message = submitError instanceof Error ? submitError.message : t("chat.send_failed");
      setError(message);
    } finally {
      setSubmitting(false);
      const picker = pendingPickerRef.current;
      if (picker) {
        pendingPickerRef.current = null;
        setPickerRequest((previous) => ({ picker, seq: (previous?.seq ?? 0) + 1 }));
      }
    }
  }, [actionDisabled, canSend, canStop, isGenerating, onSend, onSlashCommand, onStop, onValueChange, parsedCommand, slashComposer, t]);

  const handleOptimize = React.useCallback(async () => {
    const currentValue = valueRef.current;
    const original = currentValue.trim();
    if (!original || optimizing) return;
    setOptimizing(true);
    setOptimizeHint(null);
    // 8s 后还在转 → 显示"模型响应较慢",给用户感知(不然一直转圈不知道是卡死还是在想)。
    // 完成或出错时在 finally 里清掉。配合下方的 60s 超时,保证不会无限转。
    const slowTimer = setTimeout(() => setOptimizeHint(t("optimize.slow_hint")), 8_000);
    try {
      const context = getOptimizeContext?.() ?? "";
      const res = await api.post<{ text: string }>(
        "prompt/optimize",
        // conversationId:未配置优化模型时后端回退此会话的模型;新对话页可省略。
        { text: currentValue, context, ...(conversationId ? { conversationId } : {}) },
        { timeout: 60_000 },
      );
      const optimized = String(res.text ?? "").trim();
      if (!optimized) {
        toast.error(t("optimize.empty_result"));
        return;
      }
      onValueChange(optimized);
      setOriginalBeforeOptimize(original);
      toast.success(t("optimize.success"));
    } catch (err) {
      // 区分超时和其他错误,给更可操作的提示。AbortError/TimeoutError 是 ky 超时抛的。
      const isTimeout =
        err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
      toast.error(
        isTimeout
          ? t("optimize.timeout")
          : err instanceof Error
            ? err.message
            : t("optimize.failed"),
      );
    } finally {
      clearTimeout(slowTimer);
      setOptimizeHint(null);
      setOptimizing(false);
    }
  }, [optimizing, onValueChange, getOptimizeContext, conversationId, t]);

  const handleTextChange = React.useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      onValueChange(event.target.value);
      if (error) {
        setError(null);
      }
      // 用户开始编辑后,撤销入口就不再有意义(原文已和当前内容脱节)——收起撤销按钮。
      if (originalBeforeOptimize !== null) {
        setOriginalBeforeOptimize(null);
      }
    },
    [error, onValueChange, originalBeforeOptimize],
  );

  const handleQuickMessageSelect = React.useCallback(
    (content: string) => {
      if (!canUseQuickMessage || !content) {
        return;
      }

      const currentValue = valueRef.current;
      const needLineBreak = currentValue.length > 0 && !currentValue.endsWith("\n");
      onValueChange(`${currentValue}${needLineBreak ? "\n" : ""}${content}`);
      if (error) {
        setError(null);
      }
      textareaRef.current?.focus();
    },
    [canUseQuickMessage, error, onValueChange],
  );

  const stopAsr = React.useCallback(() => {
    asrSocketRef.current?.send(JSON.stringify({ type: "stop" }));
    asrSocketRef.current?.close(1000, "stop");
    asrSocketRef.current = null;
    releaseAsrResources();
    setAsrListening(false);
  }, [releaseAsrResources]);

  React.useEffect(() => () => stopAsr(), [stopAsr]);

  const toggleAsr = React.useCallback(async () => {
    if (!canUseAsr) return;
    if (asrListening) {
      stopAsr();
      return;
    }

    if (!settings?.selectedASRProviderId) {
      toast.error(t("asr.not_configured"));
      return;
    }

    try {
      const provider = settings.asrProviders?.find(
        (item) => item.id === settings.selectedASRProviderId,
      );
      if (!provider) {
        toast.error(t("asr.not_configured"));
        return;
      }
      const socket = new WebSocket(websocketApiUrl("asr/realtime"));
      socket.binaryType = "arraybuffer";
      asrSocketRef.current = socket;
      const targetSampleRate = Math.max(
        8000,
        Number(provider.sampleRate || (provider.type === "openai_realtime" ? 24000 : 16000)),
      );
      const baseText = valueRef.current;
      let latestTranscript = "";
      const applyTranscript = (transcript: string) => {
        latestTranscript = transcript.trim();
        if (!latestTranscript) return;
        const prefix =
          baseText.trim().length > 0 && !baseText.endsWith("\n") ? `${baseText}\n` : baseText;
        onValueChange(`${prefix}${latestTranscript}`.trimStart());
        if (error) setError(null);
      };
      socket.onopen = async () => {
        socket.send(JSON.stringify({ type: "start", providerId: provider.id }));
        try {
          // 采集与 PCM 编码走共享实现(与语音模式同一份),帧直接推进本 socket。
          const capture = await startMicCapture(targetSampleRate, (frame) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(frame);
          });
          asrCaptureRef.current = capture;
        } catch (captureError) {
          const message =
            captureError instanceof Error && captureError.message === "mic_insecure_context"
              ? t("asr.insecure_context")
              : captureError instanceof Error
                ? captureError.message
                : t("asr.mic_denied");
          setError(message);
          toast.error(message);
          stopAsr();
        }
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        const payload = JSON.parse(event.data) as {
          type?: string;
          transcript?: string;
          error?: string;
        };
        if (payload.type === "transcript") applyTranscript(payload.transcript ?? "");
        if (payload.type === "error") {
          const message = payload.error || t("asr.failed");
          setError(message);
          toast.error(message);
          stopAsr();
        }
      };
      socket.onerror = () => {
        toast.error(t("asr.connect_failed"));
        stopAsr();
      };
      socket.onclose = () => {
        releaseAsrResources();
        asrSocketRef.current = null;
        setAsrListening(false);
      };
      setAsrListening(true);
    } catch (asrError) {
      const message =
        asrError instanceof Error && asrError.message === "mic_insecure_context"
          ? t("asr.insecure_context")
          : asrError instanceof Error
            ? asrError.message
            : t("asr.mic_denied");
      setError(message);
      toast.error(message);
      stopAsr();
    }
  }, [
    asrListening,
    canUseAsr,
    error,
    onValueChange,
    releaseAsrResources,
    settings,
    stopAsr,
  ]);

  const handleSuggestionSelect = React.useCallback(
    (suggestion: string) => {
      if (!canUseQuickMessage || !suggestion) {
        return;
      }

      onSuggestionClick?.(suggestion);
      if (error) {
        setError(null);
      }
      textareaRef.current?.focus();
    },
    [canUseQuickMessage, error, onSuggestionClick],
  );

  // 换到另一个会话 / 新建会话 / 点了「编辑」后,输入框直接接住键盘,不用先点一下。
  // 只在用户此刻没在别的输入控件里打字、也没开着对话框时接管;触屏不抢(会弹出软键盘)。
  React.useEffect(() => {
    if (!ready || disabled) return;
    if (window.matchMedia("(pointer: coarse)").matches) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body) {
      if (active.closest("[role='dialog'], [role='menu'], [role='listbox']")) return;
      if (active.matches("input, textarea, select, [contenteditable='true']")) return;
    }
    const el = textareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (isEditing) el.setSelectionRange(el.value.length, el.value.length);
  }, [draftKey, isEditing, ready, disabled]);

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // 斜杠推荐菜单优先消费(↑↓/Tab/Enter/Esc;菜单打开时 Enter=补全,绝不发送)。
      if (slash.handleMenuKeyDown(event)) return;

      // 域9-2(3D):编辑模式 Esc = 点"取消"按钮。菜单开着时上面已消费(第一次 Esc 只关
      // 菜单);IME 组合输入中(isComposing)不响应,避免中/日文输入法取词 Esc 误退编辑。
      // 生成中按 Esc = 停止(输入框里有草稿时主按钮是「排队发送」,这是唯一不用先删草稿的停止入口)。
      if (event.key === "Escape") {
        if (isImeComposingEvent(event)) return;
        if (isEditing) {
          event.preventDefault();
          onCancelEdit?.();
        } else if (canStop) {
          event.preventDefault();
          if (escStopArmed) {
            window.clearTimeout(escStopTimerRef.current);
            setEscStopArmed(false);
            void onStop?.();
          } else {
            setEscStopArmed(true);
            window.clearTimeout(escStopTimerRef.current);
            escStopTimerRef.current = window.setTimeout(() => {
              setEscStopArmed(false);
            }, 2200);
          }
        }
        return;
      }

      if (!isSendShortcutEvent(event, sendShortcutMode)) return;

      // 域9-1:发送角色的组合在附件解析中短路(不换行、不发送、不 preventDefault);
      // 按钮侧已由 actionDisabled 置灰。toast 提示避免"按了没反应"的困惑。
      if (hasParsingAttachments) {
        toast.info(t("chat.parsing_send_blocked"));
        return;
      }

      event.preventDefault();
      void handlePrimaryAction();
    },
    [canStop, escStopArmed, handlePrimaryAction, hasParsingAttachments, isEditing, isGenerating, onCancelEdit, onStop, sendShortcutMode, slash.handleMenuKeyDown, t],
  );

  const handleUploadInputChange = React.useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      // React 的 currentTarget 只在同步分发阶段有值,await 恢复后为 null;先同步抓住
      // input 元素再清空 value(不清空则同一文件二次选择不触发 change)。
      const input = event.currentTarget;
      const result = await uploadFilesToDraft(input.files, onAddParts);
      if (result.error) setError(result.error);
      input.value = "";
    },
    [onAddParts],
  );

  const handlePaste = React.useCallback(
    async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!canUpload) return;

      const text = event.clipboardData.getData("text/plain");
      const types = Array.from(event.clipboardData.types ?? []);
      const files = Array.from(event.clipboardData.items)
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is globalThis.File => file !== null);

      const decision = resolveClipboardPasteDecision({
        text,
        types,
        files,
        isEditing,
      });

      if (decision.kind === "native-text") {
        return;
      }

      event.preventDefault();
      if (decision.kind === "long-text-file") {
        const file = new globalThis.File([decision.text], "pasted_text.txt", {
          type: "text/plain",
        });
        toast.info(t("chat.long_text_as_file"));
        const result = await uploadFilesToDraft([file], onAddParts, { isPastedText: true });
        if (result.error) setError(result.error);
        return;
      }

      const result = await uploadFilesToDraft(decision.files, onAddParts);
      if (result.error) setError(result.error);
    },
    [canUpload, isEditing, onAddParts, t],
  );

  const sendHint =
    sendShortcutMode === "mod_enter"
      ? t("chat.send_hint_mod", { mod: getPlatformModKeyLabel() })
      : sendShortcutMode === "enter"
        ? t("chat.send_hint_enter")
        : t("chat.send_hint_newline");
  const placeholder = ready ? t("chat.placeholder_ready") : t("chat.placeholder_not_ready");

  const [draftPreviewIndex, setDraftPreviewIndex] = React.useState<number | null>(null);
  const { draftImagePreviewItems, draftImageIndexByPartIndex } = React.useMemo(() => {
    const items: ChatImagePreviewItem[] = [];
    const indexMap = new Map<number, number>();
    attachments.forEach((part, partIdx) => {
      if (part.type !== "image" || !part.url.trim()) return;
      const imageIdx = items.length;
      indexMap.set(partIdx, imageIdx);
      const title = resolveAttachmentTitle(part, partLabel(part, t));
      const sizeLabel = formatAttachmentBytes(
        typeof part.metadata?.fileSize === "number" ? part.metadata.fileSize : null,
      );
      items.push({
        rawUrl: part.url,
        alt: title,
        meta: (
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <span className="truncate font-medium text-[var(--ds-text-primary)]">{title}</span>
            {sizeLabel ? (
              <span className="shrink-0 tabular-nums text-[var(--ds-text-tertiary)]">
                · {sizeLabel}
              </span>
            ) : null}
          </span>
        ),
      });
    });
    return { draftImagePreviewItems: items, draftImageIndexByPartIndex: indexMap };
  }, [attachments, t]);

  React.useEffect(() => {
    if (draftPreviewIndex === null) return;
    if (draftImagePreviewItems.length === 0) {
      setDraftPreviewIndex(null);
    } else if (draftPreviewIndex >= draftImagePreviewItems.length) {
      setDraftPreviewIndex(draftImagePreviewItems.length - 1);
    }
  }, [draftImagePreviewItems.length, draftPreviewIndex]);

  return (
    <div className={className}>
      <div className="rk-chat-column px-4 py-4">
        {/* 可拖拽的上沿手柄：常态隐形保持输入卡上沿纯净，仅悬停顶边或拖拽中轻柔浮现。 */}
        <div
          className="group/resize flex h-2.5 cursor-ns-resize touch-none items-center justify-center"
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          onPointerCancel={onResizePointerUp}
          onDoubleClick={onResizeDoubleClick}
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("resize_handle")}
          title={t("resize_handle")}
        >
          <div
            className={cn(
              "h-1 w-9 rounded-full transition-[opacity,background-color,scale] duration-(--ds-duration-fast) ease-(--ds-ease-swift)",
              resizing
                ? "scale-x-125 bg-primary/70 opacity-100"
                : "bg-[var(--ds-on-surface-active)] opacity-0 group-hover/resize:scale-x-110 group-hover/resize:opacity-100",
            )}
          />
        </div>

        {/* 消息发送队列贴片:附着在输入卡上沿外侧,通过 Collapse 平滑探出与收回。 */}
        <Collapse open={Boolean(queueSlotProp)}>
          {queueSlot ? (
            <div className="mx-2 -mb-3 rounded-t-[var(--ds-chat-composer-radius)] bg-[var(--ds-queue-surface)] px-3 pb-4.5 pt-1.5">
              {queueSlot}
            </div>
          ) : null}
        </Collapse>

        {/* @container/composer:输入卡自身作为容器查询基准。分栏时窗格变窄,工具条要按
            「卡片实际宽度」而非视口宽度收起标签——视口断点(sm:/lg:)在分栏下永远为真,
            正是「元素挤在一起」的根因(issue:分栏排版元素重叠)。 */}
        <div className="chat-input-box @container/composer relative flex flex-col gap-2 rounded-[var(--ds-chat-composer-radius)] bg-[var(--ds-chat-composer-surface)] p-3">
          {/* 斜杠指令推荐列表:锚定输入卡片上方,随输入实时过滤(方案 §4.2),进退场均平滑。 */}
          <PresenceSurface
            show={slash.menuOpen && slash.matches.length > 0}
            preset="floating-pill"
            className="absolute bottom-full left-0 z-20 mb-2 w-full max-w-[420px]"
          >
            <SlashCommandMenu
              id={SLASH_MENU_ID}
              commands={slash.matches}
              selectedIndex={slash.selectedIndex}
              query={slash.query}
              onHover={slash.setSelectedIndex}
              onPick={slash.pick}
            />
          </PresenceSurface>
          {/* 待确认记忆提醒角标:浮在输入框右上角外沿,像消息提醒。仅有待确认项时渲染。 */}
          <div className="absolute -top-4 right-2 z-10">
            <MemoryBadge />
          </div>

          <Collapse open={isEditing}>
            <div className="flex items-center justify-between rounded-[var(--ds-radius-md)] bg-[var(--ds-pill-bg)] px-3 py-2 text-xs">
              <span className="font-medium text-[var(--ds-brand-primary)]">{t("chat.editing_tip")}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 rounded-full px-2.5 text-xs text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                onClick={onCancelEdit}
                disabled={submitting || uploading}
              >
                {t("chat.cancel_edit")}
              </Button>
            </div>
          </Collapse>

          {uploading ? (
            <div className="flex flex-wrap gap-2 px-1 pt-0.5">
              <UploadingAttachmentChip percent={uploadProgress} />
            </div>
          ) : null}

          {attachments.length > 0 ? (
            // issue #51:附件多且文件名长时,限高两行双行信息卡 + 区内滚动,输入框本体高度不受附件数量影响。
            <div className="flex max-h-[104px] flex-wrap gap-2 overflow-y-auto px-1 pt-0.5">
              {attachments.map((part, index) => {
                const fileId = getPartFileId(part);
                const url = "url" in part && typeof part.url === "string" ? part.url : "";
                const key = fileId != null ? `file-${fileId}` : url ? `url-${url}` : `${part.type}-${index}`;
                const draftImageIdx = draftImageIndexByPartIndex.get(index);
                return (
                  <AttachmentChip
                    key={key}
                    part={part}
                    fallbackLabel={partLabel(part, t)}
                    canEditPasted={canUpload}
                    onPreviewImage={
                      draftImageIdx !== undefined
                        ? () => setDraftPreviewIndex(draftImageIdx)
                        : undefined
                    }
                    onReplacePastedText={
                      onReplacePart
                        ? async (nextPart) => {
                            const canDeleteServerFile = shouldDeleteFileOnRemove?.(part) ?? true;
                            if (fileId != null && canDeleteServerFile) {
                              await api.delete<{ status: string }>(`files/${fileId}`).catch(() => {});
                            }
                            await onReplacePart(index, nextPart);
                          }
                        : undefined
                    }
                    onRemove={async () => {
                      if (!ready || disabled || submitting) return;
                      const canDeleteServerFile = shouldDeleteFileOnRemove?.(part) ?? true;
                      if (fileId != null && canDeleteServerFile) {
                        try {
                          await api.delete<{ status: string }>(`files/${fileId}`);
                        } catch (deleteError) {
                          const message =
                            deleteError instanceof Error
                              ? deleteError.message
                              : t("chat.delete_attachment_failed");
                          setError(message);
                          return;
                        }
                      }
                      await onRemovePart(index, part);
                    }}
                  />
                );
              })}
            </div>
          ) : null}

          <div className="relative">
            {/* 指令染色镜像层:命中完整指令时 textarea 文字透明化(光标保留),
                由镜像以完全相同的度量渲染文本并把指令段染 --command 蓝。 */}
            {commandPainted && parsedCommand ? (
              <CommandHighlightOverlay
                ref={commandOverlayRef}
                text={value}
                tokenLength={parsedCommand.tokenLength}
              />
            ) : null}
            <Textarea
              ref={textareaRef}
              autoSize
              value={value}
              onChange={handleTextChange}
              onKeyDown={handleKeyDown}
              onPaste={(event) => {
                void handlePaste(event);
              }}
              onScroll={(event) => {
                const overlay = commandOverlayRef.current;
                if (overlay) overlay.scrollTop = event.currentTarget.scrollTop;
              }}
              onCompositionStart={() => setImeComposing(true)}
              onCompositionEnd={() => setImeComposing(false)}
              placeholder={placeholder}
              disabled={!ready || disabled}
              aria-controls={slash.menuOpen ? SLASH_MENU_ID : undefined}
              aria-activedescendant={
                slash.menuOpen && slash.matches[slash.selectedIndex]
                  ? slashOptionId(SLASH_MENU_ID, slash.matches[slash.selectedIndex])
                  : undefined
              }
              className={cn(
                TEXTAREA_METRICS,
                "resize-none border-0 bg-transparent dark:bg-transparent shadow-none hover:shadow-none focus-visible:shadow-none focus-visible:ring-0",
                commandPainted && "text-transparent caret-[var(--ds-text-primary)]",
              )}
              rows={2}
              style={{ minHeight: `${inputMinHeight}px`, maxHeight: `${inputMaxHeight}px` }}
            />
          </div>
          {/* 工具条两组都允许收缩(min-w-0 + 各自 shrink):此前两组内的 Button 都带
              shrink-0,窄容器下无人让位,右组被左组顶出去形成重叠(分栏排版 bug)。
              收缩后由各控件自己的 @max-2xl/composer 变体收起文字标签,只留图标。 */}
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 shrink items-center gap-1">
              <DropdownMenu open={uploadMenuOpen} onOpenChange={setUploadMenuOpen}>
                <HiddenFileUploadInputs
                  fileInputRef={fileInputRef}
                  imageInputRef={imageInputRef}
                  onChange={handleUploadInputChange}
                />
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={!canUpload}
                    aria-label={t("chat.add_menu")}
                    className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                  >
                    <HairlinePlusIcon
                      className={cn("size-4 transition-transform duration-(--ds-duration-base) ease-(--ds-ease-spring)", uploadMenuOpen && "rotate-45")}
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="min-w-40" side="top" align="start" sideOffset={8}>
                  <DropdownMenuItem
                    onClick={() => {
                      imageInputRef.current?.click();
                    }}
                  >
                    <Image className="size-4" />
                    {t("chat.upload_image")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => {
                      fileInputRef.current?.click();
                    }}
                  >
                    <File className="size-4" />
                    {t("chat.upload_document")}
                  </DropdownMenuItem>
                  {(onExportConversation || onCompressConversation) ? <DropdownMenuSeparator /> : null}
                  {onExportConversation && (
                    <DropdownMenuItem
                      onClick={() => {
                        onExportConversation(false);
                      }}
                    >
                      <FileDown className="size-4" />
                      {t("chat.export_conversation")}
                    </DropdownMenuItem>
                  )}
                  {onExportConversation && (
                    <DropdownMenuItem
                      onClick={() => {
                        onExportConversation(true);
                      }}
                    >
                      <FileDown className="size-4" />
                      {t("chat.export_conversation_with_reasoning")}
                    </DropdownMenuItem>
                  )}
                  {onCompressConversation && (
                    <DropdownMenuItem
                      onClick={() => {
                        onCompressConversation();
                      }}
                    >
                      <Scissors className="size-4" />
                      {t("compress_history")}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <QuickMessageButton
                quickMessages={quickMessages}
                disabled={!canUseQuickMessage}
                onSelect={handleQuickMessageSelect}
              />
              {onToggleVoiceMode ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={onToggleVoiceMode}
                  className={cn(
                    "size-8 rounded-full",
                    voiceModeActive
                      ? "bg-[var(--ds-pill-bg)] text-[var(--ds-brand-primary)] hover:bg-[color-mix(in_srgb,var(--ds-brand-primary)_16%,transparent)]"
                      : "toolbar-btn text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]",
                  )}
                  title={voiceModeActive ? t("voice.end_title") : t("voice.start")}
                  aria-label={voiceModeActive ? t("voice.end_title") : t("voice.start")}
                  aria-pressed={voiceModeActive}
                >
                  <VoiceWaveformIcon className="size-4" />
                </Button>
              ) : null}
              <SearchPickerButton disabled={!canSwitchModel} />
              <ExtensionPickerButton
                settings={settings}
                selection={extensions.selection}
                onChange={extensions.change}
                ready={extensions.ready}
                disabled={!canSwitchModel}
                openRequest={pickerRequest}
              />
              <WorkspacePermissionPicker />
            </div>
            <div className="relative flex min-w-0 shrink items-center gap-1">
              {/* 优化较慢提示 / 双击 Esc 确认气泡:浮在按钮组上方,绝对定位不挤占布局。 */}
              {escStopArmed && isGenerating && !isEmpty ? (
                <span className="rikkahub-animate-scale-in absolute -top-9 right-0 z-10 whitespace-nowrap rounded-full bg-destructive px-2.5 py-1 text-mini font-medium text-white shadow-[var(--ds-elevation-200)]">
                  {t("chat.stop_esc_confirm")}
                </span>
              ) : optimizeHint ? (
                <span className="rikkahub-animate-fade-in absolute -top-9 right-0 z-10 whitespace-nowrap rounded-full bg-[var(--ds-surface-elevated)] px-2.5 py-1 text-mini font-medium text-[var(--ds-text-secondary)] shadow-[var(--ds-elevation-200)]">
                  {optimizeHint}
                </span>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={isEmpty || optimizing || isGenerating || disabled}
                onClick={() => {
                  void handleOptimize();
                }}
                className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                title={t("optimize.title")}
              >
                <IconSwap activeKey={optimizing ? "loading" : "idle"}>
                  {optimizing ? (
                    <LoaderCircle className="size-4 animate-spin" />
                  ) : (
                    <PromptSparkleIcon className="size-4" />
                  )}
                </IconSwap>
              </Button>
              <PresenceSurface show={originalBeforeOptimize !== null} preset="scale">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  title={t("optimize.undo_title")}
                  onClick={() => {
                    if (originalBeforeOptimize !== null) onValueChange(originalBeforeOptimize);
                    setOriginalBeforeOptimize(null);
                  }}
                >
                  <Undo2 className="size-3.5" />
                  {t("optimize.undo")}
                </Button>
              </PresenceSurface>
              <ConversationContextPill
                conversationId={conversationId}
                canCompress={Boolean(onCompressConversation) && !isGenerating && !disabled && ready}
                onCompress={onCompressConversation}
              />
              <ModelList disabled={!canSwitchModel} openRequest={pickerRequest} />
              {/* cpd-action-btn:语音/发送合一——空文本=麦克风(常驻底色),有文本=
                  品牌色上箭头,录音=红底声纹条,生成中=红底停止。状态切换带宽度/配色过渡。
                  消息发送队列:生成中且有文本 → 上箭头=「发送并排队」(不打断当前流);仅空文本才落红停止。 */}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={
                  isGenerating || !isEmpty
                    ? actionDisabled
                    : asrListening
                      ? false
                      : !canUseAsr || !asrConfigured
                }
                title={
                  isGenerating
                    ? isEmpty
                      ? escStopArmed
                        ? t("chat.stop_esc_confirm")
                        : t("chat.stop_generating_esc")
                      : t("chat.queue_send")
                    : asrListening
                      ? t("asr.stop")
                      : isEmpty
                        ? asrConfigured
                          ? t("asr.start")
                          : t("chat.type_to_send")
                        : hasParsingAttachments
                          ? t("chat.parsing_send_blocked")
                          : t("chat.send")
                }
                aria-label={
                  isGenerating
                    ? isEmpty
                      ? escStopArmed
                        ? t("chat.stop_esc_confirm")
                        : t("chat.stop_generating_esc")
                      : t("chat.queue_send")
                    : asrListening
                      ? t("asr.stop")
                      : isEmpty
                        ? asrConfigured
                          ? t("asr.start")
                          : t("chat.type_to_send")
                        : t("chat.send")
                }
                onClick={() => {
                  if (isGenerating || !isEmpty) void handlePrimaryAction();
                  else toggleAsr();
                }}
                className={cn(
                  "cpd-action-btn size-8 rounded-full",
                  isGenerating && isEmpty
                    ? escStopArmed
                      ? "cpd-action-btn--stop-armed"
                      : "cpd-action-btn--send !bg-destructive !text-white"
                    : asrListening
                      ? "cpd-action-btn--recording"
                      : isEmpty
                        ? "cpd-action-btn--idle text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                        : "cpd-action-btn--send",
                )}
              >
                {submitting || uploading ? (
                  <span className="cpd-icon-enter" key="busy">
                    <LoaderCircle className="size-4 animate-spin" />
                  </span>
                ) : isGenerating && isEmpty ? (
                  escStopArmed ? (
                    <span className="cpd-icon-enter items-center gap-1" key="stop-armed">
                      <Square className="size-3 fill-current" />
                      <span className="font-sans text-mini font-medium tracking-tight">Esc</span>
                    </span>
                  ) : (
                    <span className="cpd-icon-enter" key="stop">
                      <Square className="size-3.5 fill-current" />
                    </span>
                  )
                ) : asrListening ? (
                  <span className="cpd-voice-bars rikkahub-icon-in" key="bars">
                    <span />
                    <span />
                    <span />
                  </span>
                ) : isEmpty && asrConfigured ? (
                  <span className="cpd-icon-enter" key="mic">
                    <CapsuleMicIcon className="size-4" />
                  </span>
                ) : isEmpty ? (
                  <span className="flex" key="send">
                    <SendArrowUpIcon className="size-4" />
                  </span>
                ) : (
                  <span className="cpd-icon-enter" key="send">
                    <SendArrowUpIcon className="size-4" />
                  </span>
                )}
              </Button>
            </div>
          </div>
        </div>
        {/* 建议问题 chips:置于输入卡下方,pill-bg 胶囊 + 品牌色 */}
        {suggestions.length > 0 ? (
          <div className="rikkahub-animate-fade-in flex gap-1.5 overflow-x-auto px-1 pt-2">
            {suggestions.map((suggestion, index) => (
              <button
                key={`${suggestion}-${index}`}
                type="button"
                disabled={!canUseQuickMessage}
                className="inline-flex h-6 shrink-0 items-center rounded-full bg-[var(--ds-pill-bg)] px-2.5 text-xs font-medium text-[var(--ds-brand-primary)] transition-opacity hover:opacity-80 active:opacity-70 active:duration-0 disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => {
                  handleSuggestionSelect(suggestion);
                }}
              >
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
        <p className="mt-1.5 select-none text-center text-mini text-[var(--ds-composer-hint-text)] [text-shadow:var(--ds-composer-hint-shadow)]">{sendHint}</p>
        {error ? <p className="rikkahub-animate-fade-in mt-1 text-center text-xs text-destructive">{error}</p> : null}
      </div>

      {draftImagePreviewItems.length > 0 ? (
        <ChatImagePreviewDialog
          rawUrl={
            draftPreviewIndex !== null
              ? (draftImagePreviewItems[draftPreviewIndex]?.rawUrl ?? null)
              : null
          }
          open={draftPreviewIndex !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDraftPreviewIndex(null);
          }}
          alt={
            (draftPreviewIndex !== null
              ? draftImagePreviewItems[draftPreviewIndex]?.alt
              : undefined) ?? t("chat.attachment_image")
          }
          items={draftImagePreviewItems}
          activeIndex={draftPreviewIndex ?? 0}
          onActiveIndexChange={setDraftPreviewIndex}
        />
      ) : null}
    </div>
  );
}

export const ChatInput = React.memo(ChatInputInner);
ChatInput.displayName = "ChatInput";

type QuickMessageOption = {
  title: string;
  content: string;
};

interface QuickMessageButtonProps {
  quickMessages: QuickMessageOption[];
  disabled?: boolean;
  onSelect: (content: string) => void;
}

const QuickMessageButton = React.memo(function QuickMessageButton({
  quickMessages,
  disabled = false,
  onSelect,
}: QuickMessageButtonProps) {
  const { t } = useTranslation("input");
  if (quickMessages.length === 0) {
    return null;
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label={t("chat.quick_message_default_title")}
          className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
        >
          <QuickBoltIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-64" side="top" align="start" sideOffset={8}>
        {quickMessages.map((quickMessage, index) => {
          const key = `${quickMessage.title}-${index}`;
          return (
            <DropdownMenuItem
              key={key}
              className="items-start py-2 whitespace-normal"
              onClick={() => {
                onSelect(quickMessage.content);
              }}
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[0.8125rem] font-medium text-[var(--ds-text-primary)]">
                  {quickMessage.title}
                </div>
                <div className="mt-0.5 line-clamp-2 text-xs leading-snug text-[var(--ds-text-secondary)]">
                  {quickMessage.content}
                </div>
              </div>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
