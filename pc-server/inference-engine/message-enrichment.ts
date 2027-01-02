// inference-engine/message-enrichment.ts — 会话消息 → 模型视野的引擎无关富化层
//
// 定位:把"DB 里用户写的消息"变成"模型该看到的消息"的全部文本加工集中在一处,
// 聊天引擎(conversation-encoding)与 pi 工作区引擎(orchestrator → context-encoder)
// 共用同一份裁决——四件套(消息模板/时间提醒/lorebook+模式注入/上下文窗口化)
// 从此与"谁跑 agent 循环"无关。新增引擎接进来的唯一义务:先过 enrichMessages,
// 再按自己的协议编码。窗口化 = 滞回截断 ∨ 压缩切点锚(P9:pi 的压缩切点经
// windowStartMessageId 接入同一入口——注入行恒在窗口内、恒在切点之后,聊天位
// 注入/时间提醒在两种模式下逐字生效)。
//
// 幂等纪律(双引擎分层的接缝):注入/提醒产生的是合成消息,不写 DB——pi 每轮从
// DB 原文重新富化,注入语义"每次生成重新裁决"不变(安卓 PromptInjectionTransformer
// 同语义),DB 里永远不会沉淀出第二条 lorebook 正文。EnrichResult 用 syntheticIds
// 显式列出它们的 id——pi 生成路径把富化全序列(含合成行)灌进引擎,编码器据 id
// 把合成行挡在压缩切点映射与退化诊断之外(context-encoder 头注);手动压缩则经
// encodableMessages 剥回纯真实行(注入是配置不是对话,不进用户策展的摘要)。
// 消息对象本身零改动(不挂 metadata 标记,不扩 Message 类型)。
//
// 稳定→易变排序的缓存哲学与 conversationTransformedMessages 一致:系统位注入
// (before/after_system_prompt)不进本层消息序列,由调用方并入各自的系统提示词面
// (聊天引擎:internalMessages[0];pi:appendSystemPrompt 条目),保证聊天位序列稳定。

import type { Assistant, Conversation, JsonValue, Message, MessagePart, Model } from "../foundation/types";
import { applyPlaceholders, cloneJson, message, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import {
  activePromptInjections as activePromptInjectionsCore,
  applyMessageTemplateToParts,
  applyPromptInjectionsToMessages,
  createTemplateContext,
  templateVariables as templateVariablesCore,
  type TemplateContext,
} from "../assistants";

// ---- 模板变量(与 conversation-encoding.templateVariables 同一装配,集中到此) ----

export function templateVariables(messageText: string, role: string, assistant: Assistant, modelItem: Model, at?: Date, context?: TemplateContext) {
  return templateVariablesCore(
    messageText,
    role,
    assistant,
    modelItem,
    String(state.settings.displaySetting.userNickname ?? "").trim() || "User",
    at,
    context,
  );
}

// ---- 时间提醒(逐字搬迁自 conversation-encoding.timeReminderContent) ----

function messageTimestamp(msg: Message): Date | undefined {
  const parsed = Date.parse(String(msg.createdAt ?? ""));
  return Number.isFinite(parsed) ? new Date(parsed) : undefined;
}

// 间隔超过该阈值才在 USER 消息前补时间提醒(首条恒提醒)。刻意硬编码不开放给用户:
// 这是感知类节奏阈值,用户无需感知;10min 对齐桌面 IM 场景(APP 出厂默认 60min 偏久,
// 间隔 10min~1h 的回来接着聊才是桌面高频)。可调则必须补分钟级文案分支。
const TIME_REMINDER_GAP_THRESHOLD_SECONDS = 10 * 60;

const WEEKDAY_LONG: Intl.DateTimeFormatOptions = { weekday: "long" };
const DATETIME_MEDIUM: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "medium" };

function timeReminderContent(current: Message, previous: Message | undefined, context: TemplateContext) {
  const currentTime = new Date(current.createdAt);
  const weekday = context.format(WEEKDAY_LONG, currentTime);
  const timeText = context.format(DATETIME_MEDIUM, currentTime);
  if (!previous) return `<time_reminder>Current time: ${weekday}, ${timeText}</time_reminder>`;
  const gapSeconds = Math.floor((Date.parse(current.createdAt) - Date.parse(previous.createdAt)) / 1000);
  // createdAt 不可解析时 gapSeconds 为 NaN(NaN<=阈值 为 false),原实现会输出 "NaN d",
  // 用否定式条件一并挡掉。三档文案与 APP TimeReminderTransformer.formatGap 一致(min/h/d)。
  if (!(gapSeconds > TIME_REMINDER_GAP_THRESHOLD_SECONDS)) return "";
  const gapText =
    gapSeconds < 3600
      ? `${Math.floor(gapSeconds / 60)} min`
      : gapSeconds < 86400
        ? `${Math.floor(gapSeconds / 3600)} h`
        : `${Math.floor(gapSeconds / 86400)} d`;
  return `<time_reminder>Current time: ${weekday}, ${timeText} (${gapText} since last message)</time_reminder>`;
}

/** 在 USER 消息前插时间提醒(首条 USER 恒提醒,后续间隔 >10min 提醒)。
 *  previousUserMessage: 调用方若已把 system 等前缀拼在序列前,传最后一条非 USER
 *  消息作为"首条 USER 的前一条"基准,保持与聊天引擎原语义(首条提醒看 gap)一致。
 *  返回新数组;提醒消息是新对象,调用方经 EnrichResult.syntheticIds 识别。 */
export function applyTimeReminders(
  messages: Message[],
  assistant: Assistant,
  previousUserMessage?: Message,
  context: TemplateContext = createTemplateContext(),
): { messages: Message[]; syntheticIds: Set<string> } {
  if (!assistant.enableTimeReminder) return { messages, syntheticIds: new Set() };
  const out: Message[] = [];
  const syntheticIds = new Set<string>();
  let firstUserReminderInjected = false;
  let previous = previousUserMessage;
  for (const selected of messages) {
    // 压缩检查点是前序历史的合成摘要而非真实用户发言:不前置 <time_reminder>,也不顶替首条真实 USER 的时间基准。
    if (selected.isContextCheckpoint) {
      out.push(selected);
      continue;
    }
    if (selected.role === "USER") {
      const reminder = timeReminderContent(selected, firstUserReminderInjected ? previous : undefined, context);
      if (reminder) {
        const reminderMessage = message("USER", [{ type: "text", text: reminder }]);
        syntheticIds.add(reminderMessage.id);
        out.push(reminderMessage);
      }
      firstUserReminderInjected = true;
    }
    out.push(selected);
    previous = selected;
  }
  return { messages: out, syntheticIds };
}

// ---- lorebook / 模式注入 ----

/** 生效注入集合。assistant 是会话视角下的助手(conversationAssistant),它的模式注入 / 世界书 id
 *  已经是这个会话实际选的那一份(D19)。 */
export function activePromptInjections(assistant: Assistant, messages: Message[]): Array<Record<string, JsonValue>> {
  return activePromptInjectionsCore(assistant, messages, state.settings.lorebooks, state.settings.modeInjections);
}

/** 注入按位置分两路:系统位(before/after_system_prompt)返回文本,由调用方并入
 *  系统提示词面;聊天位(top/bottom/at_depth)走 applyPromptInjectionsToMessages
 *  插队,插队消息带 enrich:synthetic 标记。 */
export function splitInjectionsByPlacement(injections: Array<Record<string, JsonValue>>) {
  const system = injections.filter((injection) => {
    const position = String(injection.position ?? "").toLowerCase();
    return position === "before_system_prompt" || position === "after_system_prompt";
  });
  const chat = injections.filter((injection) => {
    const position = String(injection.position ?? "").toLowerCase();
    return position !== "before_system_prompt" && position !== "after_system_prompt";
  });
  return { system, chat };
}

// ---- 消息模板(占位符 + 模板包装,逐消息应用) ----

/** 对单条消息应用占位符(非 ASSISTANT 的 {{message}} 等)与模板包装。
 *  与 conversation-encoding 里两条消费路径(OpenAI messages / Responses input)
 *  共用的 per-message 加工,抽出来供 pi 编码器复用。逐消息调用时由调用方传同一个渲染上下文
 *  (enrichMessages 每次请求建一个),格式化器整个请求只建一次。 */
export function applyTemplateToMessage(
  selected: Message,
  template: string,
  role: string,
  assistant: Assistant,
  modelItem: Model,
  context: TemplateContext = createTemplateContext(),
): MessagePart[] {
  const messageAt = messageTimestamp(selected);
  if (selected.role === "ASSISTANT") {
    // 助手消息无占位符展开(rawContent 不进模板变量),只套模板。
    return applyMessageTemplateToParts(selected.parts, "assistant", template, messageAt, context);
  }
  const variables = templateVariables(textFromParts(selected.parts), role, assistant, modelItem, messageAt, context);
  const placeholderParts = selected.parts.map((part) =>
    part.type === "text" ? { ...part, text: applyPlaceholders(String(part.text ?? ""), variables) } : part,
  );
  return applyMessageTemplateToParts(placeholderParts, role, template, messageAt, context);
}

// ---- 上下文滞回截断(专题11-P2-1) ----

/** 滞回窗口起点:limit>0 且超长时,起点按步长 S=ceil(limit×0.2) 量化前移。
 *  与 conversationTransformedMessages 同一公式,抽出来供两引擎共用。 */
export function truncationStartFor(messageCount: number, contextLimit: number): number {
  if (!(contextLimit > 0) || messageCount <= contextLimit) return 0;
  const step = Math.max(1, Math.ceil(contextLimit * 0.2));
  return Math.floor((messageCount - contextLimit) / step) * step;
}

/** 已执行工具 = 有 output(与安卓 UIMessagePart.Tool.isExecuted 同义:output.isNotEmpty())。 */
function toolPartExecuted(part: MessagePart): boolean {
  return part.type === "tool" && Array.isArray(part.output) && part.output.length > 0;
}

/** 截断起点回退到安全边界,避免把 tool call 与其 result 拆散、或让上下文从半截工具
 *  调用开始——对齐安卓 limitContext 的 alignContextStart。滞回/锚点起点是纯算术,不看
 *  消息内容,可能恰好压在一对工具中间;一旦切开,编码侧会把"无对应 call 的 tool result"
 *  发给上游,OpenAI/Claude 直接 400,且因前缀稳定会连续多轮 400。
 *
 *  只向前(下标减小)调整,因此不破坏"最多保留 limit 条"的下界;调整只依赖 [0,start)
 *  区间,这部分对追加消息稳定。判定规则(与安卓一致):
 *   R1 起点消息含已执行 tool → 其 call 在更早处已被切掉,往前找到那条"尚未执行(纯 call)"
 *      的消息作为新起点(即这次调用真正的发起处)。
 *   R2 起点消息含未执行 tool(纯 call) → 它是某次工具链的发起,往前归并到触发它的最近
 *      一条 USER(工具链入口)。 */
export function alignContextStart(messages: Message[], start: number): number {
  let adjusted = Math.min(start, messages.length);
  const visited = new Set<number>();
  let needsAdjustment = true;
  while (needsAdjustment && adjusted > 0) {
    needsAdjustment = false;
    if (visited.has(adjusted)) break; // 防御:环则停(正常路径不会触发)
    visited.add(adjusted);
    const current = messages[adjusted];
    if (!current) break;
    const tools = current.parts.filter((p): p is Extract<MessagePart, { type: "tool" }> => p.type === "tool");
    // R1:当前含已执行 tool → 往前找对应的纯 call(未执行 tool)
    if (tools.some((t) => toolPartExecuted(t))) {
      for (let i = adjusted - 1; i >= 0; i--) {
        if (messages[i].parts.some((p) => p.type === "tool" && !toolPartExecuted(p))) {
          adjusted = i;
          needsAdjustment = true;
          break;
        }
      }
    }
    // R2:当前含未执行 tool(纯 call) → 往前归并到最近的 USER(工具链入口)
    if (messages[adjusted].parts.some((p) => p.type === "tool" && !toolPartExecuted(p))) {
      for (let i = adjusted - 1; i >= 0; i--) {
        if (messages[i].role === "USER") {
          adjusted = i;
          needsAdjustment = true;
          break;
        }
      }
    }
  }
  return adjusted;
}

// ---- 主编排:富化管线(两引擎共用) ----

export interface EnrichOptions {
  conversation: Conversation;
  assistant: Assistant;
  model: Model;
  /** 窗口锚(P9):从这条消息(含)起保留,与滞回截断起点取 max。生产侧唯一传法是
   *  引擎压缩切点(effectiveEngineCompaction 的 cutMessageId)——压缩重放会隐藏切点之前
   *  的条目,把切点接入窗口边界后,注入行/提醒恒在切点之后:既进模型视野,又永不
   *  落进被摘要吸收的旧历史。id 不在序列中(陈旧压缩记录/消息被删)时视为无锚。 */
  windowStartMessageId?: string;
  /** 时间提醒的"首条 USER 前一条"基准(聊天引擎传 system 消息,pi 路径无此前缀)。 */
  timeReminderAnchor?: Message;
}

export interface EnrichResult {
  /** 富化后的消息序列(系统位注入不在内——那是系统提示词面的事)。 */
  messages: Message[];
  /** 系统位注入文本(before/after 已按序拼接;调用方并入系统提示词面)。 */
  systemInjectionBefore: string;
  systemInjectionAfter: string;
  /** 命中的注入条目(诊断/测试断言用)。 */
  injections: Array<Record<string, JsonValue>>;
  /** 本轮产生的合成消息 id(时间提醒/聊天位注入);生成路径随全序列灌进 pi 编码器
   *  (挡在切点映射/退化诊断之外),手动压缩路径经 encodableMessages 剥除。 */
  syntheticIds: Set<string>;
}

/** 检查点后紧跟非 USER 消息时追加的中继提示(逐字对齐 Android ChatRequestFactory.kt CONTINUATION_HINT):
 *  防止一轮中途压缩(检查点后紧跟 ASSISTANT 或检查点位于末尾)时模型把摘要误当成用户刚发的问题去寒暄回应。
 *  按"后面不是 USER"而非"是否在末尾"判定:后续轮次请求前缀恒定不变,100% 保住提示词缓存。 */
export const CHECKPOINT_CONTINUATION_HINT =
  "The conversation history before this point was replaced by the summary above. " +
  "If a task was in progress, continue it from where it left off: do not reply to the summary itself, " +
  "and do not ask the user to repeat anything.";

/** 消息富化主管线:窗口化(检查点截断 ∨ 滞回截断 ∨ 压缩切点锚) → 模板/占位符 → 时间提醒 →
 *  注入(聊天位)。系统位注入单列返回。产物 messages 已完成模板渲染——调用方(聊天
 *  编码器/pi 编码器)直接消费,不得再套 applyMessageTemplateToParts,否则 {{message}}
 *  会被双重包装。纯函数:不改 conversation/assistant,合成消息 id 经 syntheticIds
 *  显式返回。 */
export function enrichMessages(baseMessages: Message[], options: EnrichOptions): EnrichResult {
  const { assistant, model } = options;
  const template = assistant.messageTemplate?.trim() || "{{ message }}";

  // 1. 窗口化:
  //    - 若存在 isContextCheckpoint(且未被更晚的工作区引擎压缩切点 anchorIndex 超越):
  //      对齐 Android Message.kt limitContext —— 先丢弃最后一个检查点之前的旧消息(仅留给用户翻阅),
  //      检查点自身作为前序历史唯一摘要恒保留在窗口首项,contextMessageLimit 仅截断检查点之后的新消息;
  //      若紧随检查点之后不是 USER 消息,在内存副本上追加 CHECKPOINT_CONTINUATION_HINT(不改 DB 原对象)。
  //    - 否则按滞回截断与压缩切点锚取 max,再经 alignContextStart 回退防劈开 tool call/result。
  let checkpointIndex = -1;
  for (let i = baseMessages.length - 1; i >= 0; i -= 1) {
    if (baseMessages[i]?.isContextCheckpoint) {
      checkpointIndex = i;
      break;
    }
  }
  const anchorIndex = options.windowStartMessageId
    ? baseMessages.findIndex((msg) => msg.id === options.windowStartMessageId)
    : -1;

  let windowed: Message[];
  if (checkpointIndex >= 0 && !(anchorIndex > checkpointIndex)) {
    const rawCheckpoint = baseMessages[checkpointIndex]!;
    const afterCheckpoint = baseMessages.slice(checkpointIndex + 1);
    const afterHysteresis = truncationStartFor(afterCheckpoint.length, assistant.contextMessageLimit);
    const afterStart = alignContextStart(afterCheckpoint, afterHysteresis);
    const keptAfter = afterStart > 0 ? afterCheckpoint.slice(afterStart) : afterCheckpoint;
    const needsContinuationHint = keptAfter[0]?.role !== "USER";
    const clonedParts = rawCheckpoint.parts.map((part) => cloneJson(part));
    if (needsContinuationHint) {
      clonedParts.push({ type: "text", text: CHECKPOINT_CONTINUATION_HINT });
    }
    windowed = [{ ...rawCheckpoint, parts: clonedParts }, ...keptAfter];
  } else {
    const hysteresisStart = truncationStartFor(baseMessages.length, assistant.contextMessageLimit);
    const rawStart = Math.max(hysteresisStart, anchorIndex >= 0 ? anchorIndex : 0);
    const start = alignContextStart(baseMessages, rawStart);
    windowed = start > 0 ? baseMessages.slice(start) : baseMessages;
  }

  // 2. 模板/占位符逐消息渲染(一次到位:pi 编码器与聊天编码器吃同一份渲染产物)。整个请求共用一个渲染上下文。
  //    检查点摘要保持纯净原文(不套用用户角色扮演模板),避免把系统摘要包装成用户人设台词。
  const templateContext = createTemplateContext();
  const templated = windowed.map((msg) => {
    if (msg.isContextCheckpoint) return msg;
    const role = msg.role === "SYSTEM" ? "system" : msg.role === "TOOL" ? "tool" : msg.role === "ASSISTANT" ? "assistant" : "user";
    return { ...msg, parts: applyTemplateToMessage(msg, template, role, assistant, model, templateContext) };
  });

  // 3. 时间提醒(在模板之后、注入之前——提醒本身不套模板,与聊天引擎现状一致)。
  const { messages: withReminders, syntheticIds: reminderIds } = applyTimeReminders(
    templated,
    assistant,
    options.timeReminderAnchor,
    templateContext,
  );

  // 4. lorebook/模式注入:系统位文本抽出,聊天位消息插队(合成 id 并入返回集)。
  const injections = activePromptInjections(assistant, withReminders);
  const { system, chat } = splitInjectionsByPlacement(injections);
  const withRemindersIds = new Set(withReminders.map((msg) => msg.id));
  const injected = applyPromptInjectionsToMessages(withReminders, chat);
  const syntheticIds = new Set(reminderIds);
  for (const msg of injected) {
    if (!withRemindersIds.has(msg.id)) syntheticIds.add(msg.id);
  }

  const systemTextOf = (position: string) =>
    system
      .filter((injection) => String(injection.position ?? "").toLowerCase() === position)
      .map((injection) => String(injection.content ?? "").trim())
      .filter(Boolean)
      .join("\n");

  return {
    messages: injected,
    systemInjectionBefore: systemTextOf("before_system_prompt"),
    systemInjectionAfter: systemTextOf("after_system_prompt"),
    injections,
    syntheticIds,
  };
}

/** 手动压缩路径专用:把富化产物剥回"可编码"的纯真实行(P9 起生成路径不再剥——
 *  合成消息随全序列灌进 pi 引擎,聊天位注入/时间提醒在工作区会话同样生效)。
 *  手动压缩的摘要应只覆盖真实对话:注入是配置不是对话,提醒只描述节奏,均不进
 *  用户策展的摘要。 */
export function encodableMessages(enriched: Message[], syntheticIds: Set<string>): Message[] {
  return enriched.filter((msg) => !syntheticIds.has(msg.id)).map((msg) => cloneJson(msg));
}
