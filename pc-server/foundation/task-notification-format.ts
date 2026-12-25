// foundation/task-notification-format.ts — 任务完成与待用户反馈提醒卡片的跨端纯函数格式化单源。
//
// 纪律:零 I/O、零 bun:/node: 运行时依赖(pc-server 与 web-ui 经 @server/foundation/task-notification-format
// 同源共用,受 web-ui/app/tests/conventions-guard.test.ts 传递闭包与文案对齐门禁保护)。

import type { TaskNotificationEventDto, TaskNotificationKindDto } from "./types/dto";

export const TASK_NOTIFICATION_MAX_QUEUE_ITEMS = 32;

/**
 * 按 Unicode 码点(code points)安全截断字符串,彻底杜绝 String.prototype.slice 在 Emoji 或
 * CJK 扩展区代理对(surrogate pair)中间劈开产生孤立代理项(\ud83d…),导致 JSON 跨进程反序列化失败。
 */
export function sliceCodePoints(text: string, maxCodePoints: number): string {
  if (!text || maxCodePoints <= 0) return "";
  // 快路径:UTF-16 长度 <= 上限时,码点数必 <= 上限,零数组分配直接返回。
  if (text.length <= maxCodePoints) return text;
  let codePoints = 0;
  let cuIndex = 0;
  while (cuIndex < text.length && codePoints < maxCodePoints) {
    const code = text.codePointAt(cuIndex)!;
    cuIndex += code > 0xffff ? 2 : 1;
    codePoints += 1;
  }
  return text.slice(0, cuIndex);
}

/** 格式化耗时:小于 3 秒不展示,3~59 秒显示 `12s`,1 分钟以上显示 `1m 24s`。 */
export function formatTaskDurationLabel(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 3000) return "";
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export interface TaskNotificationCardViewModel {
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

export interface TaskNotificationStrings {
  readonly state_task_done: string;
  readonly state_reply_done: string;
  readonly state_error: string;
  readonly state_awaiting_approval: string;
  readonly state_awaiting_input: string;
  readonly untitled_task: string;
  readonly untitled_chat: string;
  readonly fallback_task: string;
  readonly fallback_reply: string;
  readonly fallback_image: string;
  readonly fallback_error: string;
  readonly fallback_approval: string;
  readonly fallback_approval_tool: string;
  readonly fallback_input: string;
  readonly fallback_input_plugin: string;
  readonly close: string;
}

export const TASK_NOTIFICATION_ZH_STRINGS: TaskNotificationStrings = {
  state_task_done: "任务已完成",
  state_reply_done: "回复已完成",
  state_error: "执行中断",
  state_awaiting_approval: "等待你审批",
  state_awaiting_input: "等待你回复",
  untitled_task: "工作区任务",
  untitled_chat: "新对话",
  fallback_task: "任务已执行完成，点击查看结果。",
  fallback_reply: "回复已生成完毕，点击查看详情。",
  fallback_image: "图像已生成完毕，点击查看作品。",
  fallback_error: "后台执行遇到错误，点击查看详情。",
  fallback_approval: "有操作正在等待你的权限确认，点击返回处理。",
  fallback_approval_tool: "请求执行 {{tool}}，点击返回确认权限。",
  fallback_input: "AI 提出了选项或问题，正在等待你的选择。",
  fallback_input_plugin: "插件「{{plugin}}」正在等待你的选择或输入，点击返回作答。",
  close: "关闭提醒",
};

export const TASK_NOTIFICATION_EN_STRINGS: TaskNotificationStrings = {
  state_task_done: "Task completed",
  state_reply_done: "Reply ready",
  state_error: "Interrupted",
  state_awaiting_approval: "Approval needed",
  state_awaiting_input: "Input needed",
  untitled_task: "Workspace task",
  untitled_chat: "New chat",
  fallback_task: "Task finished running. Click to view results.",
  fallback_reply: "Reply finished generating. Click to view.",
  fallback_image: "Image generation finished. Click to view.",
  fallback_error: "Background run encountered an error. Click to inspect.",
  fallback_approval: "An action is waiting for your approval. Click to review.",
  fallback_approval_tool: "Permission requested for {{tool}}. Click to review.",
  fallback_input: "The assistant is waiting for your selection or reply.",
  fallback_input_plugin: 'Plugin "{{plugin}}" is waiting for your choice or input.',
  close: "Dismiss notification",
};

export type TaskNotificationTranslator = (
  key: string,
  options?: Record<string, unknown>,
) => string;

export function createStaticTaskNotificationTranslator(
  language: unknown,
): TaskNotificationTranslator {
  const dict = String(language ?? "zh-CN").toLowerCase().startsWith("en")
    ? TASK_NOTIFICATION_EN_STRINGS
    : TASK_NOTIFICATION_ZH_STRINGS;
  return (key, options) => {
    const shortKey = key.replace(/^common:task_notification\./, "") as keyof TaskNotificationStrings;
    const template = dict[shortKey] ?? key;
    if (!options) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (_m, token: string) =>
      options[token] !== undefined && options[token] !== null ? String(options[token]) : "",
    );
  };
}

/** 将提醒事件统一归一化为桌面原生小窗与 Web 右下角浮卡共用的本地化卡片视图模型。 */
export function buildTaskNotificationCardContent(
  event: TaskNotificationEventDto,
  t: TaskNotificationTranslator,
): TaskNotificationCardViewModel {
  const isWorkspace = Boolean(event.workspaceId);
  const sourceLabel =
    (isWorkspace ? event.workspaceName : event.assistantName)?.trim() || "RikkaHub";

  let baseState: string;
  switch (event.kind) {
    case "error":
      baseState = t("common:task_notification.state_error");
      break;
    case "awaiting_approval":
      baseState = t("common:task_notification.state_awaiting_approval");
      break;
    case "awaiting_input":
      baseState = t("common:task_notification.state_awaiting_input");
      break;
    case "completed":
    default:
      baseState = isWorkspace
        ? t("common:task_notification.state_task_done")
        : t("common:task_notification.state_reply_done");
      break;
  }

  const durationLabel =
    event.kind === "completed" || event.kind === "error"
      ? formatTaskDurationLabel(event.durationMs)
      : "";
  const stateLabel = durationLabel ? `${baseState} · ${durationLabel}` : baseState;

  const title =
    event.title?.trim() ||
    (isWorkspace
      ? t("common:task_notification.untitled_task")
      : t("common:task_notification.untitled_chat"));

  let body = event.preview?.trim() || "";
  if (event.kind === "awaiting_approval") {
    if (body && event.toolName && !body.startsWith(event.toolName)) {
      body = `${event.toolName}: ${body}`;
    } else if (!body) {
      body = event.toolName
        ? t("common:task_notification.fallback_approval_tool", { tool: event.toolName })
        : t("common:task_notification.fallback_approval");
    }
  } else if (event.kind === "awaiting_input") {
    if (body && event.pluginName) {
      body = `${event.pluginName} · ${body}`;
    } else if (!body) {
      body = event.pluginName
        ? t("common:task_notification.fallback_input_plugin", { plugin: event.pluginName })
        : t("common:task_notification.fallback_input");
    }
  } else if (!body) {
    if (event.kind === "error") {
      body = t("common:task_notification.fallback_error");
    } else if (event.hasImageOutput) {
      body = t("common:task_notification.fallback_image");
    } else if (event.toolCallCount > 0 || isWorkspace) {
      body = t("common:task_notification.fallback_task");
    } else {
      body = t("common:task_notification.fallback_reply");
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
    closeLabel: t("common:task_notification.close"),
  };
}
