// conversations/task-notification.ts — 统一桌面提醒域（终局完成/异常 + 待用户审批/选择/作答）。
//
// 核心契约：
// 1. 单一事实源：收敛所有「需要提醒用户关注或反馈」的会话事件——
//    - completed: 对话回复完成 / 工作区任务执行完毕
//    - error: 执行异常中断
//    - awaiting_approval: 工具/命令执行挂起等待用户批准权限（工作区 run-and-suspend 与对话模式 pause-resume 同构覆盖）
//    - awaiting_input: ask_user 选择题/提问或引擎插件交互对话框挂起等待用户选择/输入
//    ★ 安静原则：save_memory 走后台待确认记忆队列、不阻塞当前对话推进，严格排除在提醒体系之外。
// 2. 双通道直达（彻底免疫 WebView2 后台休眠）：
//    - 桌面壳（--ui-shell）：直接经 sidecar stdout 单行标记 `RIKKAHUB_DESKTOP_NOTIFY:` / `RIKKAHUB_DESKTOP_NOTIFY_CLEAR:`
//      直通 Tauri Rust 主进程管道，即便主窗口最小化或藏入系统托盘数小时导致渲染进程 JS 被冻结，仍能毫秒级准时弹窗；
//    - Web 托管模式：同步经单一 `/api/events` SSE 广播 `task_notification` / `task_notification_clear`。

import process from "node:process";

import { broadcastTaskNotification, broadcastTaskNotificationClear } from "../api/sse";
import type {
  Assistant,
  Conversation,
  JsonValue,
  Message,
  TaskNotificationEventDto,
  TaskNotificationKindDto,
} from "../foundation/types";
import { isRecord, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { ASK_USER_TOOL_NAME, normalizeAskUserQuestions } from "../tools/ask-user";
import { getWorkspace } from "../workspace";

const DEFAULT_PREVIEW_MAX_CHARS = 220;
const DEFAULT_TITLE_FALLBACK_MAX_CHARS = 56;
const QUIET_TOOL_NAMES: ReadonlySet<string> = new Set(["save_memory"]);
const SENTINEL_CONVERSATION_TITLES: ReadonlySet<string> = new Set(["New Conversation"]);

export const DESKTOP_NOTIFY_STDOUT_PREFIX = "RIKKAHUB_DESKTOP_NOTIFY:";
export const DESKTOP_NOTIFY_CLEAR_STDOUT_PREFIX = "RIKKAHUB_DESKTOP_NOTIFY_CLEAR:";

function isDesktopUiShellActive(): boolean {
  return process.argv.includes("--ui-shell");
}

/**
 * 将 Markdown 文本净化为紧凑单段纯文本摘要(去代码块大段源码、标题井号、链接 URL、引用角标与多余空白)，
 * 供桌面提醒弹窗两行预览展示。
 */
export function stripMarkdownForNotificationPreview(
  raw: string,
  maxChars = DEFAULT_PREVIEW_MAX_CHARS,
): string {
  if (!raw) return "";
  const text = raw
    .replace(/\[citation,[^\]]*\]\([^)]*\)/gi, "")
    .replace(/```([a-zA-Z0-9_+-]*)\s*[\s\S]*?```/g, (_m, lang: string) =>
      lang ? ` [${lang}] ` : " [code] ",
    )
    .replace(/~~~([a-zA-Z0-9_+-]*)\s*[\s\S]*?~~~/g, " [code] ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|~~|\*|_)/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text || text === "(empty response)") return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}…`;
}

/**
 * 解析会话提醒标题：过滤新建会话首轮尚未生成 AI 标题前的占位哨兵 `"New Conversation"`，
 * 回退到用户最近一条提问的纯文本摘要，避免中英文界面下首轮提醒统一顶着英文 `"New Conversation"`。
 */
export function resolveConversationNotificationTitle(conversation: Conversation): string {
  const explicit = conversation.title?.trim() ?? "";
  if (explicit && !SENTINEL_CONVERSATION_TITLES.has(explicit)) return explicit;

  for (let i = conversation.messages.length - 1; i >= 0; i -= 1) {
    const node = conversation.messages[i];
    const msg = node?.messages[node.selectIndex] ?? node?.messages[0];
    if (msg?.role !== "USER") continue;
    const snippet = stripMarkdownForNotificationPreview(
      textFromParts(msg.parts),
      DEFAULT_TITLE_FALLBACK_MAX_CHARS,
    );
    if (snippet) return snippet;
  }
  return "";
}

function resolvePluginDisplayName(pluginId: string | undefined): string | null {
  const trimmed = pluginId?.trim();
  if (!trimmed) return null;
  const record = state.settings.enginePlugins?.find((item) => item.id === trimmed);
  return record?.name?.trim() || trimmed;
}

function extractToolInputSummary(rawInput: string): { isAskUser: boolean; preview: string } {
  let parsed: Record<string, JsonValue> | null = null;
  try {
    const candidate: unknown = JSON.parse(rawInput || "{}");
    if (isRecord(candidate)) parsed = candidate;
  } catch {
    parsed = null;
  }
  if (!parsed) return { isAskUser: false, preview: "" };

  if ("questions" in parsed) {
    const normalized = normalizeAskUserQuestions(parsed.questions);
    if (!("error" in normalized) && normalized.questions.length > 0) {
      const firstQuestion = normalized.questions[0]!;
      const optionPreview =
        firstQuestion.options.length > 0
          ? ` (${firstQuestion.options.slice(0, 3).join(" / ")})`
          : "";
      return {
        isAskUser: true,
        preview: stripMarkdownForNotificationPreview(`${firstQuestion.question}${optionPreview}`),
      };
    }
  }

  const candidateField =
    parsed.command ?? parsed.path ?? parsed.save_to ?? parsed.url ?? parsed.query ?? parsed.prompt;
  return {
    isAskUser: false,
    preview:
      typeof candidateField === "string"
        ? stripMarkdownForNotificationPreview(candidateField)
        : "",
  };
}

function isPendingApprovalPart(part: unknown): part is {
  type: "tool";
  toolCallId: string;
  toolName: string;
  input: string;
  approvalState: { type: "pending"; reason?: string };
} {
  return (
    isRecord(part) &&
    part.type === "tool" &&
    typeof part.toolName === "string" &&
    isRecord(part.approvalState) &&
    part.approvalState.type === "pending"
  );
}

/** 构造终局（完成 / 异常中断）提醒事件。 */
export function buildTaskCompletedEvent(params: {
  conversation: Conversation;
  assistant: Assistant;
  message: Message;
  status: "completed" | "error";
  failureText?: string | null;
  startedAt: number;
  completedAt?: number;
}): TaskNotificationEventDto | null {
  const { conversation, assistant, message, status, failureText, startedAt } = params;
  const completedAt = params.completedAt ?? Date.now();

  let hasImageOutput = false;
  let toolCallCount = 0;
  for (const part of message.parts) {
    if (part.type === "image") hasImageOutput = true;
    if (part.type === "tool") {
      toolCallCount += 1;
      if (part.toolName === "generate_image") hasImageOutput = true;
    }
  }

  const rawText = textFromParts(message.parts);
  const textPreview = stripMarkdownForNotificationPreview(rawText);

  if (
    status === "completed" &&
    !textPreview &&
    !hasImageOutput &&
    toolCallCount === 0 &&
    message.parts.length === 0
  ) {
    return null;
  }

  const preview =
    status === "error"
      ? stripMarkdownForNotificationPreview(failureText ?? "") || textPreview
      : textPreview;

  const workspaceId = conversation.workspaceId ?? null;
  const workspace = workspaceId ? getWorkspace(workspaceId) : null;

  return {
    type: "task_notification",
    id: `${conversation.id}:${message.id}:${status}:${completedAt}`,
    kind: status,
    conversationId: conversation.id,
    messageId: message.id,
    workspaceId,
    workspaceName: workspace?.name?.trim() || null,
    title: resolveConversationNotificationTitle(conversation),
    assistantName: assistant.name?.trim() || "",
    preview,
    hasImageOutput,
    toolCallCount,
    toolName: null,
    pluginName: null,
    durationMs: Math.max(0, completedAt - startedAt),
    timestamp: completedAt,
  };
}

export interface AwaitingApprovalStatusInput {
  startedAt?: number;
  toolCallId?: string;
  toolName?: string;
  summary?: string;
  dialog?: { source: string };
}

/** 构造工作区/子进程引擎在途挂起（工具审批 / ask_user 选择提问 / 插件对话框）提醒事件。 */
export function buildAwaitingEngineNotificationEvent(params: {
  conversation: Conversation;
  assistant: Assistant;
  messageId?: string;
  status: AwaitingApprovalStatusInput;
  timestamp?: number;
}): TaskNotificationEventDto | null {
  const { conversation, assistant, status } = params;
  const toolName = status.toolName?.trim() || null;
  if (toolName && QUIET_TOOL_NAMES.has(toolName)) return null;

  const timestamp = params.timestamp ?? status.startedAt ?? Date.now();
  const isUserQuestionOrDialog = toolName === ASK_USER_TOOL_NAME || Boolean(status.dialog);
  const kind: TaskNotificationKindDto = isUserQuestionOrDialog
    ? "awaiting_input"
    : "awaiting_approval";
  const pluginName = status.dialog ? resolvePluginDisplayName(status.dialog.source) : null;
  const rawSummary = stripMarkdownForNotificationPreview(status.summary ?? "");
  const preview =
    rawSummary ||
    (toolName && toolName !== ASK_USER_TOOL_NAME ? stripMarkdownForNotificationPreview(toolName) : "");

  const workspaceId = conversation.workspaceId ?? null;
  const workspace = workspaceId ? getWorkspace(workspaceId) : null;
  const dedupeToken = status.toolCallId || String(status.startedAt || timestamp);

  return {
    type: "task_notification",
    id: `${conversation.id}:await:${kind}:${dedupeToken}`,
    kind,
    conversationId: conversation.id,
    messageId: params.messageId ?? "",
    workspaceId,
    workspaceName: workspace?.name?.trim() || null,
    title: resolveConversationNotificationTitle(conversation),
    assistantName: assistant.name?.trim() || "",
    preview,
    hasImageOutput: false,
    toolCallCount: 1,
    toolName,
    pluginName,
    durationMs: 0,
    timestamp,
  };
}

/** 构造对话引擎（pause-resume）暂停等待用户反馈（ask_user 选项回答或 MCP 工具审批）提醒事件。 */
export function buildChatPendingToolNotificationEvent(params: {
  conversation: Conversation;
  assistant: Assistant;
  message: Message;
  timestamp?: number;
}): TaskNotificationEventDto | null {
  const { conversation, assistant, message } = params;
  const pendingParts = message.parts.filter(
    (part) => isPendingApprovalPart(part) && !QUIET_TOOL_NAMES.has(part.toolName),
  ) as Array<{
    type: "tool";
    toolCallId: string;
    toolName: string;
    input: string;
    approvalState: { type: "pending"; reason?: string };
  }>;
  if (pendingParts.length === 0) return null;

  // 若同时含 ask_user 与普通工具审批，优先呈现需要用户直接作答的 ask_user 问题卡。
  const primary =
    pendingParts.find((part) => part.toolName === ASK_USER_TOOL_NAME) ?? pendingParts[0]!;
  const extracted = extractToolInputSummary(primary.input);
  const isAskUser = primary.toolName === ASK_USER_TOOL_NAME || extracted.isAskUser;
  const kind: TaskNotificationKindDto = isAskUser ? "awaiting_input" : "awaiting_approval";
  const timestamp = params.timestamp ?? Date.now();
  const workspaceId = conversation.workspaceId ?? null;
  const workspace = workspaceId ? getWorkspace(workspaceId) : null;

  return {
    type: "task_notification",
    id: `${conversation.id}:${message.id}:await:${primary.toolCallId || timestamp}`,
    kind,
    conversationId: conversation.id,
    messageId: message.id,
    workspaceId,
    workspaceName: workspace?.name?.trim() || null,
    title: resolveConversationNotificationTitle(conversation),
    assistantName: assistant.name?.trim() || "",
    preview: extracted.preview,
    hasImageOutput: false,
    toolCallCount: pendingParts.length,
    toolName: primary.toolName || null,
    pluginName: null,
    durationMs: 0,
    timestamp,
  };
}

export interface DesktopNotificationShellCardPayload {
  readonly id: string;
  readonly conversationId: string;
  readonly workspaceId: string | null;
  readonly isWorkspace: boolean;
  readonly kind: TaskNotificationKindDto;
  readonly sourceLabel: string;
  readonly stateLabel: string;
  readonly title: string;
  readonly body: string;
  readonly closeLabel: string;
}

function formatDurationShort(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 3000) return "";
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

interface NotificationStrings {
  stateTaskDone: string;
  stateReplyDone: string;
  stateError: string;
  stateAwaitingApproval: string;
  stateAwaitingInput: string;
  untitledTask: string;
  untitledChat: string;
  fallbackTask: string;
  fallbackReply: string;
  fallbackImage: string;
  fallbackError: string;
  fallbackApproval: (toolName?: string | null) => string;
  fallbackInput: (pluginName?: string | null) => string;
  close: string;
}

const ZH_STRINGS: NotificationStrings = {
  stateTaskDone: "任务已完成",
  stateReplyDone: "回复已完成",
  stateError: "执行中断",
  stateAwaitingApproval: "等待你审批",
  stateAwaitingInput: "等待你回复",
  untitledTask: "工作区任务",
  untitledChat: "新对话",
  fallbackTask: "任务已执行完成，点击查看结果。",
  fallbackReply: "回复已生成完毕，点击查看详情。",
  fallbackImage: "图像已生成完毕，点击查看作品。",
  fallbackError: "后台执行遇到错误，点击查看详情。",
  fallbackApproval: (tool) =>
    tool ? `请求执行 ${tool}，点击返回确认权限。` : "有操作正在等待你的权限确认，点击返回处理。",
  fallbackInput: (plugin) =>
    plugin
      ? `插件「${plugin}」正在等待你的选择或输入，点击返回作答。`
      : "AI 提出了选项或问题，正在等待你的选择。",
  close: "关闭提醒",
};

const EN_STRINGS: NotificationStrings = {
  stateTaskDone: "Task completed",
  stateReplyDone: "Reply ready",
  stateError: "Interrupted",
  stateAwaitingApproval: "Approval needed",
  stateAwaitingInput: "Input needed",
  untitledTask: "Workspace task",
  untitledChat: "New chat",
  fallbackTask: "Task finished running. Click to view results.",
  fallbackReply: "Reply finished generating. Click to view.",
  fallbackImage: "Image generation finished. Click to view.",
  fallbackError: "Background run encountered an error. Click to inspect.",
  fallbackApproval: (tool) =>
    tool
      ? `Permission requested for ${tool}. Click to review.`
      : "An action is waiting for your approval. Click to review.",
  fallbackInput: (plugin) =>
    plugin
      ? `Plugin "${plugin}" is waiting for your choice or input.`
      : "The assistant is waiting for your selection or reply.",
  close: "Dismiss notification",
};

/** 将提醒事件格式化为桌面无边框弹窗可直接渲染的本地化视图载荷（脱离主窗口 JS 亦可独立呈现）。 */
export function formatDesktopNotificationShellCard(
  event: TaskNotificationEventDto,
  language = state.settings.displaySetting?.language ?? "zh-CN",
): DesktopNotificationShellCardPayload {
  const s = String(language).toLowerCase().startsWith("en") ? EN_STRINGS : ZH_STRINGS;
  const isWorkspace = Boolean(event.workspaceId);
  const sourceLabel =
    (isWorkspace ? event.workspaceName : event.assistantName)?.trim() || "RikkaHub";

  let baseState: string;
  switch (event.kind) {
    case "error":
      baseState = s.stateError;
      break;
    case "awaiting_approval":
      baseState = s.stateAwaitingApproval;
      break;
    case "awaiting_input":
      baseState = s.stateAwaitingInput;
      break;
    case "completed":
    default:
      baseState = isWorkspace ? s.stateTaskDone : s.stateReplyDone;
      break;
  }

  const duration =
    event.kind === "completed" || event.kind === "error"
      ? formatDurationShort(event.durationMs)
      : "";
  const stateLabel = duration ? `${baseState} · ${duration}` : baseState;

  const title =
    event.title?.trim() || (isWorkspace ? s.untitledTask : s.untitledChat);

  let body = event.preview?.trim() || "";
  if (event.kind === "awaiting_approval") {
    if (body && event.toolName && !body.startsWith(event.toolName)) {
      body = `${event.toolName}: ${body}`;
    } else if (!body) {
      body = s.fallbackApproval(event.toolName);
    }
  } else if (event.kind === "awaiting_input") {
    if (body && event.pluginName) {
      body = `${event.pluginName} · ${body}`;
    } else if (!body) {
      body = s.fallbackInput(event.pluginName);
    }
  } else if (!body) {
    if (event.kind === "error") {
      body = s.fallbackError;
    } else if (event.hasImageOutput) {
      body = s.fallbackImage;
    } else if (event.toolCallCount > 0 || isWorkspace) {
      body = s.fallbackTask;
    } else {
      body = s.fallbackReply;
    }
  }

  return {
    id: event.id,
    conversationId: event.conversationId,
    workspaceId: event.workspaceId,
    isWorkspace,
    kind: event.kind,
    sourceLabel,
    stateLabel,
    title,
    body,
    closeLabel: s.close,
  };
}

/** 统一发射提醒事件：开关关闭时静默跳过；开启时同步写 SSE `/api/events` 与桌面壳直通 stdout 标记。 */
export function emitTaskNotification(event: TaskNotificationEventDto | null): void {
  if (!event) return;
  if (state.settings.displaySetting?.notifyOnTaskComplete === false) return;
  broadcastTaskNotification(event);
  if (isDesktopUiShellActive()) {
    const shellCard = formatDesktopNotificationShellCard(event);
    process.stdout.write(`${DESKTOP_NOTIFY_STDOUT_PREFIX}${JSON.stringify(shellCard)}\n`);
  }
}

/** 统一发射会话提醒消解信号：通知 Web 浮卡与 Tauri 原生小窗立即收起已处理/已中止会话的停留提醒。 */
export function emitTaskNotificationClear(conversationId: string): void {
  const trimmed = conversationId.trim();
  if (!trimmed) return;
  broadcastTaskNotificationClear(trimmed);
  if (isDesktopUiShellActive()) {
    process.stdout.write(`${DESKTOP_NOTIFY_CLEAR_STDOUT_PREFIX}${trimmed}\n`);
  }
}
