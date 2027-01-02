// conversations/orchestrator.ts — 会话生成编排（引擎路由、生成主链路与收尾任务）
// 纪律：纯搬迁自 server.ts（阶段 5.3g），行为不变。推理引擎经 GenerationEvent sink 与本层解耦。

import type { ApiMessage, Assistant, Conversation, JsonValue, Message, MessageNode, Model, Provider, ToolPendingOutput } from "../foundation/types";
import { bumpAnalyticsErrCount } from "../app-config/analytics";
import { getConversationRestoreEpoch, isConversationRestoreEpochCurrent } from "../backup/mutex";
import type { GenerationEventSink, GenerationTarget, ToolExecutor } from "../inference-engine/events";
import { id, isRecord, message, textFromParts } from "../foundation/utils";
import { CodedError } from "../foundation/errors";
import { classifyProxyError, resolveUserAgent } from "../foundation/net";
import { classifyContextOverflowError, classifyOAuthCredentialError, classifyOutputCapError, classifyRateLimitError } from "../inference-engine/provider-errors";
import { state } from "../persistence/json-store";
import { addLog } from "../api/logs";
import { broadcastConversation, broadcastEngineStatus, broadcastList, broadcastNodeUpdate, flushPendingNodeBroadcast, touchStream } from "../api/sse";
import {
  buildAwaitingEngineNotificationEvent,
  buildChatPendingToolNotificationEvent,
  buildTaskCompletedEvent,
  emitTaskNotification,
  emitTaskNotificationClear,
} from "./task-notification";
import { findModel } from "../model-providers";
import { externalizeConversationInlineImages } from "./inline-image-externalizer";
import {
  finishReasoningParts,
  finishToolParts,
  isEmptyAssistantPlaceholder,
  setMessageLoading,
  streamStartedMessages,
  stripLoadingPlaceholder,
} from "../inference-engine/parts";
import { createGenerationEventApplier } from "./generation-apply";
import { apiToolCallFromPart, toolExecutionErrorPayload, toolResultTextForApi } from "../tools/format";
import { executeToolCall, realizeToolResult, toolResultToParts } from "../tools/execution";
import { resolveEngine, setEngineHostStateHandler, type EngineRoute } from "../engines";
import { ENGINE_HOST_EXITED, ENGINE_HOST_GAVE_UP } from "../subprocess-engine/supervisor";
import { modelGrantFor } from "../engines/model-grant";
import { appToolSpecsFor, createAppToolCaller, createToolPermissionChecker, type AppToolsContext } from "../engines/app-tools";
import { clearToolApprovalWaiters } from "../inference-engine/approval-gate";
import { sweepWorkspaceReservedNameArtifacts } from "../workspace/files";
import { shellAvailability } from "../workspace/runtime";
import { buildEngineInstructions } from "../engines/instructions";
import { enginePluginsFor } from "../engines/plugins";
import { bindEngineTurn, setEngineTurnRequestHandler, type EngineTurnBinding } from "../engines/host";
import { promptInputFromParts, userInputsFor } from "../inference-engine/prompt-input";
import type {
  AppToolSpec,
  CapturedEngineCompaction,
  CompactRequest,
  CompactResult,
  EngineCommand,
  EngineDriver,
  EngineKind,
  EngineSessionView,
  EngineTurnRequest,
  ModelGrant,
  TurnInput,
  TurnRef,
  EngineWorkspace,
} from "../engines/contract";
import { effectiveEngineCompaction, parseEngineCompactions } from "./engine-compactions";
import { encodableMessages, enrichMessages, applyTemplateToMessage } from "../inference-engine/message-enrichment";
import { applyOutputTransforms } from "../assistants";
import { TITLE_CHARACTER_LIMIT } from "../app-config/prompts";
import { flushConvDirtyNow, getConversation, getConversationsDb, markConversationRowDirty, markMessageNodeDirty, persistConversation, scheduleThrottledConvFlush, selectedConversationMessages } from "./index";
import { checkoutConversation, releaseConversation } from "./working-set";
import { appendCompactionEntries, buildEngineSessionView, createEngineSessionWriter, type EngineSessionWriter } from "./engine-session";
import { createEngineInteraction } from "./engine-interaction";
import { conversationExistsInDb } from "./read-queries";
import { reportError } from "../observability/app-errors";
import { abortGeneration, abortReasonOf, awaitingApproval, compressing, engineUnresponsive, generating, standingEngineStatuses } from "./generation-state";
import { deliverQueuedReply, enqueueMessage, holdMessageQueue, isQueueHeldByInterrupt, isQueuePaused, notifyQueuedGenerationDispatched, pauseMessageQueue, queueSnapshotFor, removeQueuedMessage, setOnQueuedGenerationDispatched, shiftNextQueued } from "./message-queue";
import { clearSteeringChannel, drainSteeringMessages } from "./steering-channel";
import {
  appendTextPart,
  canResumeToolExecution,
  ensureUsage,
  conversationAssistant,
  pinConversationSelection,
  finishMessage,
  hasPendingToolApproval,
  hasResumableToolParts,
  toolApprovalType,
} from "./helpers";
import { attachOcrToImageParts, generateSuggestionsForConversation, generateTitleForConversation, limitAuxiliaryText, markCompactionBoundary, modelExists, resolvePostGenerationModelIds, shouldAutoGenerateTitle } from "./auxiliary";
import {
  ensureMessagesModelImagesReady,
  hasModelVisibleLocalImages,
  supportsInputModality,
} from "../inference-engine/message-builder";


/** 生成会话句柄（steer 边界节点分裂的统一管理核心，对齐 Codex transcript 逐项累积）。
 *  generateAnswer 装配时创建一次、随本次生成存活。初始落点 = ai_1（ensureAssistantGenerationNode
 *  给出的 assistant 节点）；steer 边界由 steerBoundary 调 retarget 把后续流式换绑进新开的
 *  continuation 节点 ai_2——从而延续输出在数据层落在 steer user 之后（②模型层重答污染的治本）。
 *  引擎/驱动/tool-loop 只见它的只读面 GenerationTarget（活视图，每次现读），落点统一由
 *  session 管；未来新引擎把 onSteerBoundary 指向同一 steerBoundary 即自动继承分裂能力。 */
export interface GenerationSession extends GenerationTarget {
  retarget(next: { node: MessageNode; message: Message }): void;
}

function createGenerationSession(conversationId: string, initial: { node: MessageNode; message: Message }): GenerationSession {
  let node = initial.node;
  let message = initial.message;
  activeGenerationMessages.set(conversationId, message);
  return {
    get node() {
      return node;
    },
    get message() {
      return message;
    },
    retarget(next) {
      node = next.node;
      message = next.message;
      // 所有权记录随落点走:finalizeOutcome 的接管守卫按「新流是否复用同一消息对象」
      // 判定,换绑后不更新会让守卫拿旧 ai_1 比对新流的 ai_2,永远判不中。
      activeGenerationMessages.set(conversationId, message);
    },
  };
}

export async function executeApprovedToolPart(
  part: Record<string, JsonValue>,
  assistant: Assistant,
  context?: import("../inference-engine/events").ToolContext,
) {
  const approvalType = toolApprovalType(part);
  if (approvalType === "answered") return String((part.approvalState as Record<string, JsonValue>)?.answer ?? "");
  if (approvalType === "denied") {
    const reason = String((part.approvalState as Record<string, JsonValue>)?.reason ?? "").trim() || "No reason provided";
    return { error: `Tool execution denied by user. Reason: ${reason}` };
  }
  // 走到这里 = 用户对 pending 卡显式批准。
  return executeToolCall(apiToolCallFromPart(part), assistant, context);
}

export async function resumeApprovedToolParts(
  conversation: Conversation,
  assistant: Assistant,
  assistantMessage: Message,
  assistantNode: MessageNode,
  useResponseInput: boolean,
  signal?: AbortSignal,
) {
  const toolMessages: ApiMessage[] = [];
  let changed = false;
  for (const part of assistantMessage.parts) {
    if (!isRecord(part) || part.type !== "tool") continue;
    if (Array.isArray(part.output) && part.output.length > 0) continue;
    if (!canResumeToolExecution(part)) continue;
    let toolResult: unknown;
    try {
      toolResult = await executeApprovedToolPart(part, assistant, {
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        messageNodeId: assistantNode.id,
        assistantMessageId: assistantMessage.id,
        activeModelId: assistantMessage.modelId ?? undefined,
        signal,
      });
    } catch (err) {
      toolResult = toolExecutionErrorPayload(err);
    }
    const normalized = await toolResultToParts(toolResult);
    part.output = await realizeToolResult(normalized);
    changed = true;
    toolMessages.push(
      useResponseInput
        ? { type: "function_call_output", call_id: String(part.toolCallId ?? ""), output: toolResultTextForApi(part) }
        : { role: "tool", tool_call_id: String(part.toolCallId ?? ""), content: toolResultTextForApi(part) },
    );
  }
  if (changed) {
    // issue #59:审批恢复(批准后重跑/暂停后 resume)直写 output,不经应用器——终点戳
    // 由 finishToolParts 统一补(只补不覆盖,同款语义收进共享函数)。denied 分支的
    // {error} 载荷同样是被用户裁决的终局,一并定格。
    finishToolParts(assistantMessage);
    conversation.updateAt = Date.now();
    touchStream({ message: assistantMessage, conversation, node: assistantNode });
  }
  return toolMessages;
}

const POST_GENERATION_TAIL_NODES = 10;

/**
 * 构造后生成任务(自动标题 + 建议回复)所需的轻量只读快照:
 * shouldAutoGenerateTitle / generateTitleForConversation / generateSuggestionsForConversation
 * 仅读取会话元数据、首节点 messages[0] 与末尾 <=8 个节点;裁剪掉百轮长会话中间历史节点,
 * 避免每轮结束在单线程事件循环上对整棵数十 MB 会话树做同步 JSON.stringify 深拷贝。
 */
function buildPostGenerationSnapshot(conversation: Conversation): Conversation {
  const total = conversation.messages.length;
  const subsetNodes =
    total <= POST_GENERATION_TAIL_NODES + 1
      ? conversation.messages
      : [conversation.messages[0]!, ...conversation.messages.slice(-POST_GENERATION_TAIL_NODES)];
  return {
    ...conversation,
    messages: JSON.parse(JSON.stringify(subsetNodes)) as MessageNode[],
    chatSuggestions: [...(conversation.chatSuggestions ?? [])],
  };
}

// 批6复审 G2:当前生成流正在写的消息(按会话)。R2-3 的入口接管 abort 后,旧流异步退出,
// 若新流经 ensureAssistantGenerationNode 复用了同一空占位消息,旧流的收尾不得再触碰它。
// generating 登记判定"是否被接管",本记录判定"新流是否复用了同一消息对象"。
const activeGenerationMessages = new Map<string, Message>();

function completeConversationGeneration(conversationId: string, controller: AbortController) {
  const current = generating.get(conversationId);
  if (current !== controller) {
    // 已被接管(current 为新流 controller):所有权归新流,不得清。
    // 登记被外部清除(stop/删会话,current 为空):顺手清所有权记录,防陈旧 Message 引用滞留。
    if (!current) activeGenerationMessages.delete(conversationId);
    return;
  }
  generating.delete(conversationId);
  activeGenerationMessages.delete(conversationId);
  // The generating Map drives the sidebar's per-conversation streaming indicator
  // (rendered via the conversations-list SSE). Now that broadcastNodeUpdateNow no
  // longer pings the list on every chunk (see comment at api/sse.ts scheduleNodeBroadcast), we have
  // to explicitly refresh on the false→true and true→false transitions so the
  // indicator turns on/off. Caller `generateAnswer` calls broadcastConversation
  // at start which already touches broadcastList, and we cover the end transition
  // right here.
  broadcastList();
  // 1.2.6:流式结束,全量 reconcile 活库——刷残余脏标记 + persistConversation,把流式
  // 期间增量 upsert 的节点和任何新增/删除的节点统一对齐(清孤立节点行),并给流式期间
  // 没建索引的节点补建索引。幂等(按库里的行对账,只写有差别的)。会话已被并发删除时跳过;
  // flushConvDirty 也会跳过已删会话的脏标记。
  flushConvDirtyNow();
  const conv = getConversation(conversationId);
  if (conv) persistConversation(conv);
}

function conversationStillExists(conversationId: string) {
  // DB-first 批1:直查活库;纯内存单测(未开 SQLite 活库)退回 working-set 判定。
  const db = getConversationsDb();
  return db ? conversationExistsInDb(db, conversationId) : getConversation(conversationId) !== undefined;
}

/** 队列快照变化 → 会话 SSE 重广播(前端队列面板即据此刷新)。低频事件,不走合帧热路径。 */
function broadcastQueueState(conversationId: string) {
  const conv = getConversation(conversationId);
  if (conv) broadcastConversation(conv);
}

/**
 * steering 轮边界（用户问题②，对齐 Codex pending_input + transcript 逐项累积）：引擎在
 * 「即将构建下一模型请求之前」调用（聊天引擎 = 工具批执行完 / 最终轮无工具；pi = turn_end）。
 * 排水 steering 通道（只取仍在 FIFO 队列的项——被撤回/编辑的不注入），逐条落库 steer user
 * 节点（完整气泡 + `steered` 注解，与 dispatchQueuedHead 同构：正则变换入队时已做）+ 从队列
 * 移除（已注入≠待触发，防收尾再派发一次）+ 刷新面板，返回各消息文本供引擎编码。副作用全部
 * 收在本协调器（落库/队列/广播/换绑），引擎只拿纯文本——层纪律与 executeTool 同。语音回复
 * 通道：被注入项的等待方经 removeQueuedMessage 收 null（该轮回复涵盖全部补发，无单条回复
 * 可播报），语音模式跳过播报直接重开麦。
 *
 * Steer 边界节点分裂（对齐 Codex 数据序 [assistant_r1, user_steer, assistant_r2]）：排水命中
 * 后，把当前 assistant 节点收口定格（finishReasoningParts + finishedAt），落库 steer user，
 * 再新开一个 continuation assistant 节点接管后续流式（session.retarget，引擎经 GenerationTarget
 * 活视图自动跟随）。于是延续输出在数据层落在 steer user 之后——模型与用户都不会把 steer user
 * 误读为悬空未答。若当前节点还是无任何可见内容的空占位（isEmptyAssistantPlaceholder），不
 * 固化、直接剔除，避免「空气泡 + 插话」。整批多条 steer 只分裂一次（一个 ai_2 接住这批之后
 * 的全部延续）。
 *
 * 不变式：返回非空 ⟺ 发生了分裂（pushSteeringMessage 不收纯附件项，通道里每项都有文本），
 * 引擎侧据此把累计文本/耗时切到「当前段」口径。
 */
function steerBoundary(conversationId: string, session: GenerationSession): string[] {
  const conversation = getConversation(conversationId);
  if (!conversation) return [];
  const taken = drainSteeringMessages(conversationId, (itemId) => queueSnapshotFor(conversationId)?.items.some((it) => it.id === itemId) ?? false);
  if (taken.length === 0) return [];

  // 1) 收口/剔除当前 assistant 节点。空占位剔除而非定格，避免空气泡。
  const prevMessage = session.message;
  const nodeIndex = conversation.messages.findIndex((n) => n.id === session.node.id);
  if (nodeIndex >= 0) {
    if (isEmptyAssistantPlaceholder(prevMessage)) {
      conversation.messages.splice(nodeIndex, 1);
    } else {
      // 收口 ai_1：定格为一段已完成的「答复」。它留在 steer user 之前，观感=真的答完了。
      finishReasoningParts(prevMessage);
      stripLoadingPlaceholder(prevMessage);
      prevMessage.finishedAt = new Date().toISOString();
      void externalizeConversationInlineImages(conversationId, prevMessage.id).catch((err) => {
        console.warn("[conv-image] steer 分裂节点内联图片外部化失败", conversationId, err);
      });
    }
  }

  // 2) 逐条落库 steer user 节点（完整气泡）。steered 注解是可选元数据（非功能依赖），
  //    默认不做任何特殊渲染；PC→APP 导出经 PC_ONLY_ANNOTATION_TYPES 剥离。
  const texts: string[] = [];
  for (const item of taken) {
    const userMessage = message("USER", item.parts.map((p) => ({ ...p })));
    userMessage.annotations.push({ type: "steered" });
    const userNode = { id: id(), messages: [userMessage], selectIndex: 0 };
    conversation.messages.push(userNode);
    texts.push(textFromParts(item.parts));
    removeQueuedMessage(conversationId, item.id);
  }

  // 3) 新开 continuation assistant 节点 ai_2 接管后续流式（整批只开一个）。与生成入口
  //    同款 loading 占位:用户看到的是「新一轮正在思考」的打字点,首个 delta 自动摘除。
  const continuationMessage = message("ASSISTANT", [], prevMessage.modelId);
  if (prevMessage.modelSnapshot) {
    continuationMessage.modelSnapshot = { ...prevMessage.modelSnapshot };
  }
  continuationMessage.finishedAt = null; // 新节点进入生成态
  continuationMessage.annotations = [];
  setMessageLoading(continuationMessage);
  const continuationNode: MessageNode = { id: id(), messages: [continuationMessage], selectIndex: 0 };
  conversation.messages.push(continuationNode);

  conversation.chatSuggestions = [];
  conversation.updateAt = Date.now();
  persistConversation(conversation);
  broadcastConversation(conversation);
  broadcastQueueState(conversationId);

  // 4) 换绑：之后所有 sink 事件落进 ai_2（引擎无感）。
  session.retarget({ node: continuationNode, message: continuationMessage });
  return texts;
}

/** 队首派发核心(前置:调用方已确认空闲且未暂停)。 */
function dispatchQueuedHead(conversationId: string) {
  const conversation = getConversation(conversationId);
  if (!conversation) return;
  const next = shiftNextQueued(conversationId);
  if (!next) return;
  // 把队首的用户消息本体落库进历史(与 send 入口同构;parts 入队时已做正则变换),再基于最新历史点火下一条。
  // OCR 在 generateAnswer 内统一受控执行(立即可中止、立即占 generating 位防并发误判空闲)。
  const copiedParts = next.parts.map((p) => ({ ...p }));
  const userMessage = message("USER", copiedParts);
  const userNode = { id: id(), messages: [userMessage], selectIndex: 0 };
  conversation.messages.push(userNode);
  conversation.chatSuggestions = [];
  conversation.updateAt = Date.now();
  persistConversation(conversation);
  broadcastConversation(conversation);
  // 队列状态已变(少一条),面板立即刷新。
  broadcastQueueState(conversationId);
  // 语音模式回复通道:登记本条生成源自哪个排队项(经 message-queue 回调,仅 waitingReply 项生效)。
  notifyQueuedGenerationDispatched(conversationId, next);
  void generateAnswer(conversation);
}

/**
 * 消息发送队列派发(跨引擎统一):空闲 && 未暂停 && 未被打断冻结 && 队非空时,从队首
 * 取下一条待生成并点火。触发点:generateAnswer 收尾(经 stillMine 快照判「未被接管」后
 * 调用)+ queue/resume 端点(空闲时)。队列对引擎种类无感——它只调 generateAnswer,
 * 而那是聊天/pi 唯一注册生成的入口,新增引擎自动继承。
 * 终局三态门控(对齐 Codex ThreadIdleCause):heldByInterrupt(用户 stop/写入口接管
 * 中止)时 return——打断意图支配派发,冻结的队列等用户显式 resume。
 */
export function dispatchMessageQueue(conversationId: string) {
  if (generating.has(conversationId)) return; // 占用中:不打断,等当前流收尾续跑。
  // 压缩窗口互斥(与 send/enqueue 入口的 409 同一理由:压缩完成时整体覆盖 messages,
  // 窗口内点火的生成会被吞)。压缩端点 finally 解锁后接续调用本函数续跑。
  if (compressing.has(conversationId)) return;
  if (isQueuePaused(conversationId)) return;
  if (isQueueHeldByInterrupt(conversationId)) return;
  dispatchQueuedHead(conversationId);
}

/** 语音模式回复通道:登记「当前正在跑的排队生成」的源排队项 id。值仅存于内存,随收尾结算
 *  后删除;并发安全靠 generateAnswer 的「先 abort 再接管」不变式(同会话同一时刻只跑一条)。 */
const queuedGenerationSource = new Map<string, string>();
/** 已交付回复的排队项 id(防同消息被接管重跑时重复交付)。键同排队项生命周期,交付后即弃。 */
const deliveredQueuedGenerations = new Set<string>();
// 排队项被派发即登记来源。回复等待只在语音模式注册(waitingReply),键盘排队不触发回复通道。
setOnQueuedGenerationDispatched((conversationId, item) => {
  if (item.waitingReply) queuedGenerationSource.set(conversationId, item.id);
});

/** 正在执行引擎特色指令的会话 → 执行期间引擎请求开的轮次(指令正常结束后按到达顺序处理)。 */
const commandTurnRequests = new Map<string, EngineTurnRequest[]>();

/**
 * 备份恢复静默期清扫编排器全部内存瞬态表与活跃任务提醒卡片(修复 D-14):
 * 清除 `commandTurnRequests`、`queuedGenerationSource`、`deliveredQueuedGenerations`、`activeGenerationMessages`，
 * 并对活跃会话发出提醒消解事件。
 */
export function clearAllOrchestratorTransientState(activeConversationIds?: Iterable<string>): void {
  const ids = new Set<string>([
    ...commandTurnRequests.keys(),
    ...queuedGenerationSource.keys(),
    ...activeGenerationMessages.keys(),
    ...(activeConversationIds ?? []),
  ]);
  commandTurnRequests.clear();
  queuedGenerationSource.clear();
  deliveredQueuedGenerations.clear();
  activeGenerationMessages.clear();
  for (const convId of ids) {
    emitTaskNotificationClear(convId);
  }
}

/** 引擎发起的轮次(host.turn.request)。插件以用户身份发的消息进发送队列,按普通轮次派发(空闲即发、
 *  忙时排队)。其余请求只在会话空闲时开轮:忙、压缩中、队列暂停或被打断冻结时不开,引擎把挂起的内容
 *  并进下一轮;正在执行指令时先记下,指令结束后再判。会话已不归发起的引擎(切了工作区)时一律忽略。 */
function handleEngineTurnRequest(req: EngineTurnRequest): void {
  const conversation = getConversation(req.conversationId);
  if (!conversation || resolveEngine(conversation).driver.kind !== req.engine) return;
  if (req.prompt !== undefined) {
    enqueueMessage(req.conversationId, [{ type: "text", text: req.prompt }]);
    broadcastQueueState(req.conversationId);
    dispatchMessageQueue(req.conversationId);
    return;
  }
  const deferred = commandTurnRequests.get(req.conversationId);
  if (deferred) {
    deferred.push(req);
    return;
  }
  if (generating.has(req.conversationId) || compressing.has(req.conversationId)) return;
  if (isQueuePaused(req.conversationId) || isQueueHeldByInterrupt(req.conversationId)) return;
  void generateAnswer(conversation, undefined, { engineTrigger: { requestId: req.requestId } });
}
setEngineTurnRequestHandler(handleEngineTurnRequest);

/** P7.2.6:引擎宿主进程无响应时,给有调用卡在它上面的会话亮「引擎无响应」状态条;缓过来或被强杀重启后撤掉,
 *  恢复原来的状态条(等待审批 / 压缩中),都没有就清空。 */
function onEngineHostState(hostState: string, conversationIds: string[]): void {
  if (hostState === "unresponsive") {
    const startedAt = Date.now();
    for (const id of conversationIds) {
      engineUnresponsive.set(id, startedAt);
      broadcastEngineStatus(id, { busy: true, phase: "unresponsive", startedAt });
    }
    return;
  }
  for (const id of [...engineUnresponsive.keys()]) {
    engineUnresponsive.delete(id);
    broadcastEngineStatus(id, standingEngineStatuses(id).at(-1) ?? { busy: false });
  }
}
setEngineHostStateHandler(onEngineHostState);

async function runPostGenerationTasks(
  conversationId: string,
  snapshot: Conversation,
  assistantMessageId: string,
  capturedEpoch: number = getConversationRestoreEpoch(),
) {
  if (!isConversationRestoreEpochCurrent(capturedEpoch)) return;
  const liveConversation = () =>
    isConversationRestoreEpochCurrent(capturedEpoch) ? getConversation(conversationId) : undefined;
  // 对话中原生直出的内联图片(Gemini inlineData / OpenAI Responses image_generation_call)原位外部化为
  // 会话域独立文件;图片只归会话所有,作品库经只读投影展示。
  await externalizeConversationInlineImages(conversationId, assistantMessageId).catch((err) => {
    console.warn("[conv-image] 内联图片外部化失败", conversationId, err);
  });
  if (!isConversationRestoreEpochCurrent(capturedEpoch)) return;
  // 快速模型解析一次,两个后台任务共用。null = 没配(空/出厂哨兵/指向已删模型)或对应
  // 子功能被用户在设置里关停 → 两者都静默跳过:标题退成首条消息文本,建议不生成,不弹
  // 任何失败提示,也不擅自拿主模型跑(建议回复每轮一次,用主模型不划算)。用户想要 AI
  // 标题就去设置里配快速模型;只要其一就在快速模型卡的 Prompt 页关掉另一个。
  const { title: titleModelId, suggestion: suggestionModelId } = resolvePostGenerationModelIds();
  if (shouldAutoGenerateTitle(snapshot) && titleModelId) {
    try {
      const title = await generateTitleForConversation(snapshot, titleModelId);
      const live = liveConversation();
      if (live && shouldAutoGenerateTitle(live)) {
        live.title = title;
        persistConversation(live);
        broadcastConversation(live);
      }
    } catch (titleError) {
      addLog({
        providerId: "",
        providerName: "RikkaHub PC",
        url: "conversation:title",
        ok: false,
        status: 0,
        kind: "aux:title",
        error: titleError instanceof Error ? titleError.message : String(titleError),
      });
      // info 级:标题只是便利功能,回退首条消息文本后用户无感损失。只进错误中心供排查,
      // 不弹全局 toast——后台任务的失败不该打断用户手上的事。
      reportError("provider", "info", "标题自动生成失败，已回退为首条消息文本", titleError, "title_generation_failed");
      // Title generation failed → fall back to first user message text (Android parity).
      const live = liveConversation();
      if (live && shouldAutoGenerateTitle(live)) {
        const firstText = textFromParts(live.messages[0]?.messages[0]?.parts ?? []).trim();
        const fallback = limitAuxiliaryText(firstText, TITLE_CHARACTER_LIMIT) || "New Conversation";
        live.title = fallback;
        persistConversation(live);
        broadcastConversation(live);
      }
    }
  } else if (shouldAutoGenerateTitle(snapshot)) {
    // 未配快速模型 → 不调任何模型,直接用首条用户消息文本命名(与 Android 同口径)。
    const live = liveConversation();
    if (live && shouldAutoGenerateTitle(live)) {
      const firstText = textFromParts(live.messages[0]?.messages[0]?.parts ?? []).trim();
      const fallback = limitAuxiliaryText(firstText, TITLE_CHARACTER_LIMIT) || "New Conversation";
      if (fallback !== live.title) {
        live.title = fallback;
        persistConversation(live);
        broadcastConversation(live);
      }
    }
  }

  if (!suggestionModelId) return;
  try {
    const suggestions = await generateSuggestionsForConversation(snapshot, suggestionModelId);
    const live = liveConversation();
    const lastNode = live?.messages[live.messages.length - 1];
    const lastMessage = lastNode?.messages[lastNode.selectIndex] ?? lastNode?.messages[0];
    if (live && lastMessage?.id === assistantMessageId && !generating.has(live.id)) {
      live.chatSuggestions = suggestions;
      live.updateAt = Date.now();
      persistConversation(live);
      broadcastConversation(live);
    }
  } catch (suggestionError) {
    // Suggestions are auxiliary;正文生成状态不应受影响。info 级同标题:少几个建议 chip
    // 不构成需要打扰用户的故障。
    reportError("provider", "info", "会话建议生成失败", suggestionError, "suggestion_generation_failed");
  }
}

/** 工作区引擎的模型授权(engines/model-grant:上限走 requiredOutputCap 单源、请求头走
 *  applyModelRequestHeaders,与聊天引擎同一组函数)。订阅令牌不在授权里:引擎经
 *  host.models.credential 按 providerId 取,应用侧锁内刷新(engines/host)。UA 与全局 fetch 壳
 *  同一口径(当前代理设置里的自定义 UA,否则品牌默认)。 */
function engineGrantFor(provider: Provider, model: Model, assistant: Assistant, conversationId: string): ModelGrant {
  const grant = modelGrantFor(provider, model, assistant, conversationId, resolveUserAgent(state.settings.proxyConfig));
  if (!grant) throw new Error(`provider 类型 ${provider.type} 无法在工作区引擎使用`);
  return grant;
}

/** 会话工作区(契约 EngineWorkspace)。shell 是本机探测到的 bash(与聊天引擎挂载 bash 同一探针),
 *  没有则不带,引擎挂兜底搜索工具。 */
function engineWorkspaceFor(route: EngineRoute): EngineWorkspace | null {
  if (!route.workspace) return null;
  const { shell } = shellAvailability();
  return { cwd: route.workspace.cwd, root: route.workspace.root, ...(shell ? { shell } : {}) };
}

/** P7:本轮压缩产物落 conversation.engineCompactions。cutMessageId 为 null(pi 自动压缩
 *  的切点可能落在本轮 prompt 之后,而本轮消息尚未入库)按"外收拢"落当前尾消息
 *  id——只多保不少保,下一轮编码器按"切点在场"自校验生效。 */
function applyCapturedEngineCompactions(conversation: Conversation, captured: CapturedEngineCompaction[]): void {
  if (!captured.length) return;
  const tail = selectedConversationMessages(conversation).at(-1);
  const records = parseEngineCompactions(conversation.engineCompactions);
  for (const item of captured) {
    const cutMessageId = item.cutMessageId ?? tail?.id;
    if (!cutMessageId) continue; // 无任何消息可挂靠(理论不可达):丢记录好过写错切点
    records.push({
      cutMessageId,
      summary: item.summary,
      tokensBefore: item.tokensBefore,
      createdAt: new Date().toISOString(),
    });
  }
  conversation.engineCompactions = records as unknown as JsonValue[];
  // 压缩发生点外显:分割线锚定"压缩时刻的最新消息"(自动/手动压缩同点生效)。
  markCompactionBoundary(conversation);
  markConversationRowDirty(conversation.id);
  scheduleThrottledConvFlush();
}

/** 一次驱动调用的应用侧外壳:绑定本轮上下文(engines/host 按 turnId 路由回调),把编排器的
 *  中止信号转成 driver.abort,结束解绑。调用前已中止则按中止抛出(与引擎内同一形态);
 *  调用中中止由驱动中止该会话的轮次——驱动在调用的同步前缀里登记,不会漏。 */
async function callEngineDriver<T>(
  driver: EngineDriver,
  turn: TurnRef,
  binding: EngineTurnBinding,
  signal: AbortSignal | undefined,
  abortMessage: string,
  call: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new DOMException(abortMessage, "AbortError");
  const unbind = bindEngineTurn(turn, binding);
  const onAbort = () => {
    void driver.abort(turn.conversationId, (signal && abortReasonOf(signal)) ?? "interrupted");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await call();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    unbind();
  }
}

/** 一轮生成的应用侧输入(generateAnswer 入口一次性装配,贯穿本次生成)。 */
interface GenerationTurnContext {
  conversation: Conversation;
  /** 流式落点活视图:每次现读,不得解构缓存——steer 边界分裂会把落点换到新开的续写节点。 */
  target: GenerationTarget;
  assistant: Assistant;
  provider: Provider;
  model: Model;
  /** 工具执行闭包(内部已挂生成级 signal 与部分输出回写)。 */
  executeTool: ToolExecutor;
  /** 本次生成的引擎私有条目写入方(只有 portable 驱动经 host.session.append 写)。 */
  sessionWriter: EngineSessionWriter;
  /** steering 轮边界:只下发给声明 steering:"boundary" 的驱动。调用即排水并完成数据层分裂
   *  (落库补发、换绑落点、通知 FIFO 队列移除),返回补发文本;空数组 = 无补发。 */
  onSteerBoundary?: () => string[];
  /** 引擎发起的轮次(响应 host.turn.request):本轮没有用户输入,引擎按请求 id 取回自己挂起的内容。 */
  engineTrigger?: { requestId: string };
}

/** 一次引擎原生压缩的应用侧输入。 */
interface CompactionContext {
  conversation: Conversation;
  assistant: Assistant;
  provider: Provider;
  model: Model;
  /** 执行摘要的模型(「设置 → 模型 → 场景模型」的压缩模型,未配置 = 会话模型)。窗口锚定与
   *  富化裁决仍按会话模型(压缩对象是会话模型实际看到的消息)。 */
  summarizer: { provider: Provider; model: Model };
  /** 用户附加指示(compress 框的 additionalPrompt)。 */
  customInstructions: string;
}

interface PortableCallDeps {
  assistant: Assistant;
  providerItem: Provider;
  selectedModel: Model;
}

/** portable 驱动一次调用(生成 / 指令执行)除本轮输入之外的装配:会话视图、指令面、工具面、插件。指令执行与
 *  紧接着的一轮生成用同一套输入,引擎才能接着用同一个长驻会话。excludeMessageId = 本轮 prompt 消息(不进历史)。 */
function assemblePortableCall(
  conversation: Conversation,
  deps: PortableCallDeps,
  route: EngineRoute,
  toolContext: AppToolsContext,
  excludeMessageId: string | undefined,
): { base: Omit<TurnInput, "prompt" | "trigger">; view: EngineSessionView; tools: AppToolSpec[] } {
  const { driver } = route;
  // 四件套富化(P9 灌注统一):历史消息(不含本轮 prompt)经共享层裁决;压缩切点
  // (effectiveEngineCompaction 单源判定)作为富化窗口锚——注入行/提醒恒在窗口内、恒在
  // 切点之后:既进模型视野,又永不落进被摘要吸收的旧历史。富化全序列(含合成行)
  // 进引擎,每轮从 DB 原文重新裁决,DB 零沉淀。
  const historySource = selectedConversationMessages(conversation).filter((msg) => msg.id !== excludeMessageId);
  const compactionRecords = parseEngineCompactions(conversation.engineCompactions);
  const cut = effectiveEngineCompaction(compactionRecords, historySource, deps.selectedModel);
  const enriched = enrichMessages(historySource, {
    conversation,
    assistant: deps.assistant,
    model: deps.selectedModel,
    windowStartMessageId: cut?.cutMessageId,
  });
  // 系统位注入(before/after_system_prompt)经 appendSystemPrompt 进引擎系统面——
  // 与人设/记忆/搜索指引同一插槽。
  const systemInjection = [enriched.systemInjectionBefore, enriched.systemInjectionAfter].filter(Boolean).join("\n");
  const tools = appToolSpecsFor(toolContext);
  const base = {
    model: engineGrantFor(deps.providerItem, deps.selectedModel, deps.assistant, conversation.id),
    // 思考强度与聊天引擎同源(助手设置),档位翻译归引擎。
    reasoningLevel: deps.assistant.reasoningLevel,
    workspace: engineWorkspaceFor(route),
    instructions: buildEngineInstructions(conversation, deps.assistant, deps.selectedModel, systemInjection ? [systemInjection] : undefined),
    plugins: enginePluginsFor(driver.kind, state.settings, deps.assistant),
    tools,
  };
  const view = buildEngineSessionView(getConversationsDb(), {
    conversationId: conversation.id,
    engine: driver.kind,
    neutral: historySource,
    enriched: enriched.messages,
    syntheticIds: enriched.syntheticIds,
    userInputs: userInputsFor(enriched.messages, deps.selectedModel),
    compactions: compactionRecords,
  });
  return { base, view, tools };
}

/** portable 引擎(工作区会话)一轮生成的应用侧装配(P3 路由 + P4 资源统一 + P7 会话数据统一
 *  + P8/P9 注入面统一;P2.2 起组成契约 TurnInput 交给驱动)。输入是本轮的应用侧上下文 + 入口
 *  路由判定出的驱动与工作区运行时。
 *  - prompt 输入取末 USER 节点选中消息(P4 附件面:文档/OCR 文本化与聊天引擎同母本,
 *    图片单独成列);prompt 文本经消息模板渲染(四件套之一);
 *  - 引擎上下文 = 富化后的选中路径历史(不含本轮 prompt 消息)+ conversation.engineCompactions,
 *    经 host.session.load 交给引擎(视图由 conversations/engine-session 组装),引擎每轮据此
 *    确定性重建——重新生成/编辑重发/分支切换天然生效(UI 选中路径就是引擎
 *    记忆,所见即所记);
 *  - 消息富化 = enrichMessages(四件套共享层):模板/时间提醒/lorebook+模式注入/
 *    窗口化(滞回截断 ∨ 压缩切点锚,P9)——聊天位注入/时间提醒随富化全序列(含
 *    合成行)进引擎,与聊天引擎逐字同生效;合成行由 syntheticIds 标出,挡在切点映射/
 *    退化诊断外;系统位注入经 appendSystemPrompt 进引擎系统面;
 *  - 工具面 = 七个工作区工具 + 通用工具/MCP 桥的规格,调用经 host.tools.call 回到应用
 *    (审批/执行/实体化);
 *  - 指令面 = EngineInstructions(人设+记忆冻结/注入面/技能白名单/全局 AGENTS.md)。 */
async function runPortableGeneration(
  ctx: GenerationTurnContext,
  route: EngineRoute,
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<string> {
  const { conversation, target } = ctx;
  const { driver } = route;
  const deps: PortableCallDeps = { assistant: ctx.assistant, providerItem: ctx.provider, selectedModel: ctx.model };
  // 引擎发起的轮次没有本轮用户输入:历史就是整条选中路径,内容由引擎按请求 id 取回。
  const lastUserNode = ctx.engineTrigger
    ? undefined
    : [...conversation.messages].reverse().find((node) => (node.messages[node.selectIndex] ?? node.messages[0])?.role === "USER");
  const promptMessage = lastUserNode ? (lastUserNode.messages[lastUserNode.selectIndex] ?? lastUserNode.messages[0]) : null;
  // prompt 文本先经消息模板渲染(与历史消息同一富化口径),再走附件文本化。
  const template = deps.assistant.messageTemplate?.trim() || "{{ message }}";
  const templatedPromptParts = promptMessage
    ? applyTemplateToMessage(promptMessage, template, "user", deps.assistant, deps.selectedModel)
    : [];
  const promptInput = promptMessage
    ? promptInputFromParts(templatedPromptParts, deps.selectedModel)
    : { text: "", images: [] };
  if (!ctx.engineTrigger && !promptInput.text && !promptInput.images.length) {
    // 无文本且无图片输入直接走失败分支给出人话。
    throw new Error("工作区会话缺少可发送的用户消息内容,无法驱动工作区引擎。");
  }

  // 问题4(2.0.0 内测):每轮生成前清扫工作区根的 Windows 保留设备名残留(nul 等)——
  // 兼作存量自愈:内测期已产生的残留在用户下次使用该工作区时自动消失。
  if (route.workspace) sweepWorkspaceReservedNameArtifacts(route.workspace.cwd);

  const toolContext = { conversation, assistant: deps.assistant, sink, target, model: deps.selectedModel, signal };
  const { base, view, tools } = assemblePortableCall(conversation, deps, route, toolContext, promptMessage?.id);
  const turn: TurnRef = { conversationId: conversation.id, turnId: id() };
  const interaction = createEngineInteraction(conversation.id, sink, signal);
  const input: TurnInput = {
    ...base,
    prompt: promptInput,
    ...(ctx.engineTrigger ? { trigger: { kind: "engine" as const, requestId: ctx.engineTrigger.requestId } } : {}),
  };
  const binding: EngineTurnBinding = {
    sink,
    session: {
      view,
      // 锚定 = 调用时的落点(补发分裂后是续写消息),每次现读。
      append: (entries) => ctx.sessionWriter.append(target.message.id, entries),
    },
    callTool: createAppToolCaller(toolContext, tools),
    checkPermission: createToolPermissionChecker(toolContext),
    interaction: interaction.interaction,
    // steering 轮边界(用户问题②):编排层同一回调经 host.steer.take 直通引擎,在引擎轮边界
    // 调用(落库/队列联动/分裂在 steerBoundary,引擎只拿文本注入)。
    ...(ctx.onSteerBoundary ? { steer: ctx.onSteerBoundary } : {}),
    providers: [deps.providerItem],
  };
  const result = await callEngineDriver(driver, turn, binding, signal, "Generation stopped", () =>
    driver.startTurn({ ...turn, input }),
  ).finally(() => {
    interaction.close();
    // 审批等待者兜底清扫:正常路径下等待者随用户决定/中止即刻注销,这里只防实现疏漏把
    // 在途工具调用泄漏成永久悬挂(approval-gate 头注)。等待者由应用侧工具面登记,清扫归应用。
    clearToolApprovalWaiters(conversation.id);
  });
  applyCapturedEngineCompactions(conversation, result.compactions);
  return result.text;
}

/** 进程内驱动(聊天引擎)一轮生成的应用侧装配:会话活视图、工具执行闭包与配置快照经进程内
 *  绑定交给驱动,中止经 callEngineDriver 转成 driver.abort。
 *  P1-4:generateAnswer 入口解析的 assistant/provider/model 贯穿本次生成,
 *  聊天引擎不再从可能已被替换的 state.settings 重新解析。 */
async function runInProcessGeneration(
  ctx: GenerationTurnContext,
  driver: EngineDriver,
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<string> {
  const { conversation } = ctx;
  const turn: TurnRef = { conversationId: conversation.id, turnId: id() };
  const binding: EngineTurnBinding = {
    sink,
    // steering 轮边界(用户问题②):透传给聊天引擎的工具循环骨架。
    ...(ctx.onSteerBoundary ? { steer: ctx.onSteerBoundary } : {}),
    providers: [ctx.provider],
    inProcess: {
      conversation,
      target: ctx.target,
      assistant: ctx.assistant,
      provider: ctx.provider,
      model: ctx.model,
      executeTool: ctx.executeTool,
    },
  };
  const result = await callEngineDriver(driver, turn, binding, signal, "Generation stopped", () => driver.startTurn(turn));
  return result.text;
}

/** 纯生成逻辑:按入口路由判定的驱动分发,由 sink 发出生成事件。portable 驱动收契约 TurnInput,
 *  进程内驱动经进程内绑定读会话。本函数不直接写 state.json、不直接广播 SSE、不直接落盘
 *  SQLite——这些副作用由协调器 generateAnswer 统一处理。 */
async function runGeneration(
  ctx: GenerationTurnContext,
  route: EngineRoute,
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
  return route.driver.capabilities.placement === "portable"
    ? runPortableGeneration(ctx, route, sink, signal)
    : runInProcessGeneration(ctx, route.driver, sink, signal);
}

/** portable 引擎原生压缩的应用侧装配(P5 原生 compaction + P7 产物落 engineCompactions)。
 *  路由判定(工作区可用)已在入口完成,本函数只组 CompactRequest;engine_status 经
 *  调用方注入的 sink 直通,广播与终局清条不在此层。
 *  压缩的对象是"模型实际看到的消息":与生成路径同一富化裁决(模板/提醒/注入),
 *  但合成消息经 encodableMessages 剥回纯真实行(P9)——手动压缩是用户策展行为,
 *  摘要只覆盖真实对话;注入是配置不是对话,时间提醒只描述节奏,均不进摘要。
 *  窗口锚照常生效:切点前的历史已被上一轮摘要吸收,压缩对象从切点起即可。 */
async function runPortableCompaction(
  ctx: CompactionContext,
  route: EngineRoute,
  sink: GenerationEventSink,
  signal?: AbortSignal,
): Promise<CompactResult> {
  const { conversation, assistant } = ctx;
  const { driver } = route;
  if (!driver.compact) throw new Error(`引擎 ${driver.kind} 未实现原生压缩`);
  const compact = driver.compact.bind(driver);
  const compactionRecords = parseEngineCompactions(conversation.engineCompactions);
  const neutral = selectedConversationMessages(conversation);
  if (hasModelVisibleLocalImages(neutral, ctx.model)) {
    await ensureMessagesModelImagesReady(neutral, ctx.model, signal);
  }
  const cut = effectiveEngineCompaction(compactionRecords, neutral, ctx.model);
  const enriched = enrichMessages(neutral, {
    conversation,
    assistant,
    model: ctx.model,
    windowStartMessageId: cut?.cutMessageId,
  });
  const history = encodableMessages(enriched.messages, enriched.syntheticIds);
  const systemInjection = [enriched.systemInjectionBefore, enriched.systemInjectionAfter].filter(Boolean).join("\n");
  // 摘要模型:公共压缩模型优先(ctx.summarizer,装配点已决策);引擎用不了时由驱动回退会话
  // 模型并上报 warn——公共设置是偏好不是硬约束,压缩必须总能进行。注意窗口锚定/富化裁决
  // (上方 cut/enriched)仍按 ctx.model:压缩对象是"会话模型实际看到的消息",与生成路径
  // 同一视角,勿随摘要模型漂移。
  const separateSummarizer = ctx.summarizer.model.id !== ctx.model.id;
  const turn: TurnRef = { conversationId: conversation.id, turnId: id() };
  const interaction = createEngineInteraction(conversation.id, null, signal);
  const request: CompactRequest = {
    ...turn,
    model: engineGrantFor(ctx.provider, ctx.model, assistant, conversation.id),
    summarizer: separateSummarizer
      ? engineGrantFor(ctx.summarizer.provider, ctx.summarizer.model, assistant, conversation.id)
      : null,
    reasoningLevel: assistant.reasoningLevel,
    workspace: engineWorkspaceFor(route),
    instructions: buildEngineInstructions(conversation, assistant, ctx.model, systemInjection ? [systemInjection] : undefined),
    plugins: enginePluginsFor(driver.kind, state.settings, assistant),
    customInstructions: ctx.customInstructions,
  };
  const binding: EngineTurnBinding = {
    sink,
    session: {
      view: buildEngineSessionView(getConversationsDb(), {
        conversationId: conversation.id,
        engine: driver.kind,
        neutral,
        enriched: history,
        syntheticIds: new Set(),
        userInputs: userInputsFor(history, ctx.model),
        compactions: compactionRecords,
      }),
    },
    // 插件在压缩会话里同样能弹对话框、设状态条目(插件能介入压缩)。
    interaction: interaction.interaction,
    providers: [ctx.provider, ctx.summarizer.provider],
  };
  const result = await callEngineDriver(driver, turn, binding, signal, "Compaction cancelled", () => compact(request)).finally(() =>
    interaction.close(),
  );
  // 产物落库与生成路径的压缩捕获同一落点、同一 helper;原生压缩条目锚定到同一条尾消息。
  applyCapturedEngineCompactions(conversation, [result.compaction]);
  if (result.native) {
    appendCompactionEntries(getConversationsDb(), conversation.id, driver.kind, selectedConversationMessages(conversation).at(-1), [result.native]);
  }
  return result;
}

/** 引擎原生压缩入口(压缩路由与生成路由同源:resolveEngine)。返回 null = 路由到的驱动没有
 *  原生压缩(聊天引擎无引擎记忆)——调用方回落 UI 历史压缩(聊天引擎从 UI 历史构建请求,
 *  压 UI 历史即压上下文)。工作区不可用(缺根/未信任)时路由落到聊天引擎兜底,同样回落——
 *  与生成路由的降级天然一致。
 *  压缩期间 engine_status 直通状态条,finally 兜底清除(取消/失败不挂"压缩中");
 *  瞬态状态的「怎么发」是引擎的事(经 sink),「怎么播/怎么兜底清」是本层的事,
 *  与 generateAnswer 的 sink 职责划分一致。 */
export async function compactEngineConversation(
  conversation: Conversation,
  customInstructions: string,
  signal?: AbortSignal,
): Promise<{ engine: EngineKind; summary: string; tokensBefore: number; estimatedTokensAfter: number | null } | null> {
  const assistant = conversationAssistant(conversation);
  const route = resolveEngine(conversation);
  if (!route.driver.capabilities.nativeCompaction) return null;
  const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
  // 压缩模型公共化(「设置 → 模型 → 场景模型」是公共基础设施):配置了压缩模型则
  // 所有引擎的摘要生成都用它,未配置回退会话模型。modelExists 先行:压缩模型被
  // 删除后设置残留 id 不该改变语义(findModel 对不存在 id 会兜底 chatModelId,
  // 那是"默认聊天模型"不是"用户指定的压缩模型",宁可回退会话模型)。
  const summarizerPicked = modelExists(state.settings.compressModelId)
    ? findModel(state.settings.compressModelId)
    : picked;
  try {
    const result = await runPortableCompaction(
      {
        conversation,
        assistant,
        provider: picked.provider,
        model: picked.model,
        summarizer: { provider: summarizerPicked.provider, model: summarizerPicked.model },
        customInstructions,
      },
      route,
      (event) => {
        if (event.kind === "engine_status") broadcastEngineStatus(conversation.id, event.status);
      },
      signal,
    );
    return {
      engine: route.driver.kind,
      summary: result.summary,
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.estimatedTokensAfter,
    };
  } finally {
    engineUnresponsive.delete(conversation.id);
    broadcastEngineStatus(conversation.id, { busy: false });
  }
}

// ---- 引擎特色指令(P5.7) ----

/** 会话此刻的引擎特色指令(驱动没有这项能力、或工作区不可用时为空)。驱动出错只上报,指令面照常给通用指令。 */
export async function listEngineCommands(conversation: Conversation): Promise<{ engine: EngineKind; commands: EngineCommand[] }> {
  const route = resolveEngine(conversation);
  const { driver } = route;
  if (!driver.capabilities.commands || !driver.listCommands) return { engine: driver.kind, commands: [] };
  try {
    const commands = await driver.listCommands({
      conversationId: conversation.id,
      plugins: enginePluginsFor(driver.kind, state.settings, conversationAssistant(conversation)),
      workspace: engineWorkspaceFor(route),
    });
    return { engine: driver.kind, commands };
  } catch (err) {
    reportError("internal", "warn", `引擎 ${driver.kind} 的指令清单取不到`, err, "engine_commands_unavailable", { engine: driver.kind });
    return { engine: driver.kind, commands: [] };
  }
}

/** 执行一条引擎特色指令。指令不是一轮生成:不开回答节点、不进发送队列,但执行期间会话算「在生成」(与生成同一个
 *  登记:停止键中止它,发送进队列,侧栏绿灯亮),处理函数里的对话框照常进「等待用户」。处理函数要模型再答一轮时
 *  经 host.turn.request 回来,先记下,指令正常结束后再开轮;期间排队的消息随后照常派发。
 *  生成或压缩进行中时以 command_busy 拒绝。 */
export async function runEngineCommand(conversation: Conversation, commandId: string, args: string): Promise<void> {
  if (generating.has(conversation.id) || compressing.has(conversation.id)) {
    throw new CodedError("会话正在生成或压缩,稍后再执行指令", "command_busy");
  }
  const capturedEpoch = getConversationRestoreEpoch();
  const route = resolveEngine(conversation);
  const { driver } = route;
  if (!driver.capabilities.commands || !driver.runCommand) throw new Error(`引擎 ${driver.kind} 没有引擎特色指令`);
  const runCommand = driver.runCommand.bind(driver);
  const controller = new AbortController();
  generating.set(conversation.id, controller);
  commandTurnRequests.set(conversation.id, []);
  checkoutConversation(conversation.id);
  broadcastList();
  broadcastConversation(conversation);
  const { signal } = controller;
  const assistant = conversationAssistant(conversation);
  let wasAwaitingUserFeedback = false;
  const forwardCommandEngineStatus = (status: import("../inference-engine/events").EngineStatus) => {
    broadcastEngineStatus(conversation.id, status);
    if (status.busy && status.phase === "awaiting_approval") {
      wasAwaitingUserFeedback = true;
      emitTaskNotification(
        buildAwaitingEngineNotificationEvent({ conversation, assistant, status }),
      );
    } else if (wasAwaitingUserFeedback) {
      wasAwaitingUserFeedback = false;
      emitTaskNotificationClear(conversation.id);
    }
  };
  const interaction = createEngineInteraction(conversation.id, (event) => {
    if (event.kind === "engine_status") forwardCommandEngineStatus(event.status);
  }, signal);
  let completed = false;
  try {
    const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
    const deps: PortableCallDeps = { assistant, providerItem: picked.provider, selectedModel: picked.model };
    const sink: GenerationEventSink = (event) => {
      if (event.kind === "engine_status") forwardCommandEngineStatus(event.status);
    };
    const toolContext: AppToolsContext = { conversation, assistant, sink, model: picked.model, signal };
    await ensureMessagesModelImagesReady(selectedConversationMessages(conversation), picked.model, signal);
    // 工具面照常给(与生成同一套输入,引擎才接着用同一个会话),但不接调用与审批:指令的处理函数调不到工具,
    // 工具只在随后的模型轮次里跑;万一有调用,以错误拒绝而不是挂一张没有卡片可点的审批。
    const { base, view } = assemblePortableCall(conversation, deps, route, toolContext, undefined);
    const turn: TurnRef = { conversationId: conversation.id, turnId: id() };
    const db = getConversationsDb();
    const binding: EngineTurnBinding = {
      sink,
      // 指令里追加的原生条目(插件的状态条目、压缩)锚定到调用时的尾消息并当场封存——指令不改消息内容。
      session: { view, append: (entries) => appendCompactionEntries(db, conversation.id, driver.kind, selectedConversationMessages(conversation).at(-1), entries) },
      interaction: interaction.interaction,
      providers: [picked.provider],
    };
    const result = await callEngineDriver(driver, turn, binding, signal, "Command cancelled", () =>
      runCommand({ ...turn, input: { ...base, prompt: { text: "", images: [] } }, commandId, args }),
    );
    applyCapturedEngineCompactions(conversation, result.compactions);
    completed = true;
  } finally {
    interaction.close();
    if (wasAwaitingUserFeedback) {
      wasAwaitingUserFeedback = false;
      emitTaskNotificationClear(conversation.id);
    }
    clearToolApprovalWaiters(conversation.id);
    awaitingApproval.delete(conversation.id);
    engineUnresponsive.delete(conversation.id);
    broadcastEngineStatus(conversation.id, { busy: false });
    // 执行期间进 steering 通道的补发不注入随后开的轮次(队列里还有同一条,收尾派发)。
    clearSteeringChannel(conversation.id);
    const deferred = commandTurnRequests.get(conversation.id) ?? [];
    commandTurnRequests.delete(conversation.id);
    const epochCurrent = isConversationRestoreEpochCurrent(capturedEpoch);
    const abortReason = signal.aborted ? abortReasonOf(signal) ?? "interrupted" : null;
    const owned = epochCurrent && abortReason !== "deleted" && generating.get(conversation.id) === controller;
    if (epochCurrent && abortReason !== "deleted") {
      completeConversationGeneration(conversation.id, controller);
      if (conversationStillExists(conversation.id)) broadcastConversation(conversation);
    } else if (generating.get(conversation.id) === controller) {
      generating.delete(conversation.id);
      activeGenerationMessages.delete(conversation.id);
    }
    releaseConversation(conversation.id);
    // 被停止、接管或删除时不开插件要的轮次(挂起的内容由引擎并进下一轮)。
    if (completed && owned) for (const req of deferred) handleEngineTurnRequest(req);
    if (owned) dispatchMessageQueue(conversation.id);
  }
}

/** 会话的引擎判定(注册表路由的只读查询)。编排器外的消费点(审批端点等)用它替代
 *  自行判定(如以"工作区可用"旁路推断引擎),保证与生成/压缩路由永远同源——
 *  第三引擎接入时这些消费点自动跟随注册表,无需再改。 */
export function resolveEngineForConversation(conversation: Conversation): EngineDriver {
  return resolveEngine(conversation).driver;
}

function isSteeredUserMessage(msg: Message | undefined): boolean {
  return Boolean(
    msg &&
      msg.role === "USER" &&
      Array.isArray(msg.annotations) &&
      msg.annotations.some((item) => isRecord(item) && item.type === "steered"),
  );
}

/** 回溯定位触发本轮回答的起始 USER 节点(跨过本轮中途注入的 `{ type: "steered" }` 补发节点)。 */
function findTriggerUserNodeIndex(conversation: Conversation, assistantIdx: number): number {
  let fallbackUserIdx = -1;
  for (let i = assistantIdx - 1; i >= 0; i -= 1) {
    const node = conversation.messages[i];
    const msg = node?.messages[node.selectIndex] ?? node?.messages[0];
    if (msg?.role === "USER") {
      if (fallbackUserIdx < 0) fallbackUserIdx = i;
      if (!isSteeredUserMessage(msg)) return i;
    }
  }
  return fallbackUserIdx;
}

/**
 * 生成前无感补齐图片 OCR 文本(统一在 generateAnswer 的 controller 保护下执行):
 * - 新发/编辑/队首派发的当前轮用户图片在此静默提取 ocrText;
 * - 用户在引导卡点击「设为 OCR 模型并重新回答」或「重试」(retryOcr=true)时,对本轮用户图片强制重跑 OCR;
 * - 多轮对话中从视觉模型热切到纯文本模型,或在设置中更换了新的 ocrModelId 后,自动补齐历史未提取图片。
 */
async function backfillOcrBeforeGeneration(
  conversation: Conversation,
  assistantNode: MessageNode,
  chatModel: Model,
  retryOcr: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const currentOcrModelId = state.settings.ocrModelId;
  if (supportsInputModality(chatModel, "IMAGE") || !modelExists(currentOcrModelId)) {
    return;
  }
  const assistantIdx = conversation.messages.findIndex((n) => n.id === assistantNode.id);
  const limit = assistantIdx >= 0 ? assistantIdx : conversation.messages.length;
  const triggerUserIdx = findTriggerUserNodeIndex(conversation, limit);
  const changedNodes: MessageNode[] = [];

  for (let i = 0; i < limit; i += 1) {
    if (signal?.aborted) break;
    const node = conversation.messages[i];
    const msg = node?.messages[node.selectIndex] ?? node?.messages[0];
    if (!node || !msg || msg.role !== "USER") continue;
    const forceRetryNode = retryOcr && triggerUserIdx >= 0 && i >= triggerUserIdx;
    const hasCandidateImage = msg.parts.some((p) => {
      if (!isRecord(p) || p.type !== "image") return false;
      const meta = isRecord(p.metadata) ? p.metadata : {};
      if (String(meta.ocrText ?? "").trim() || meta.ocrDone === true) return false;
      const failedWithCurrentModel =
        typeof meta.ocrError === "string" &&
        meta.ocrError.trim().length > 0 &&
        (!meta.ocrFailedModelId || meta.ocrFailedModelId === currentOcrModelId);
      if (!forceRetryNode && failedWithCurrentModel) {
        return false;
      }
      return true;
    });
    if (!hasCandidateImage) continue;
    const nextParts = await attachOcrToImageParts(msg.parts, chatModel, {
      retryFailed: forceRetryNode,
      signal,
    });
    if (signal?.aborted) break;
    if (nextParts !== msg.parts) {
      msg.parts = nextParts;
      changedNodes.push(node);
    }
  }

  if (
    changedNodes.length > 0 &&
    !signal?.aborted &&
    conversationStillExists(conversation.id) &&
    getConversation(conversation.id) === conversation
  ) {
    conversation.updateAt = Date.now();
    persistConversation(conversation);
    for (const node of changedNodes) {
      broadcastNodeUpdate(conversation, node);
    }
  }
}

/**
 * 回合收尾意图感知 OCR 引导裁决:
 * 仅当同时满足 ① 当前主模型不支持直接看图 ② 触发本轮的用户消息(含中途 steered 节点)存在未识别图片
 * ③ 本轮并非生图/改图场景(未调用 generate_image 工具)时,才在模型回复消息上写入 ocr_fallback_error 注解。
 */
export function maybeAttachOcrFallbackAnnotation(
  conversation: Conversation,
  assistantNode: MessageNode,
  assistantMessage: Message,
  chatModel: Model,
): void {
  if (supportsInputModality(chatModel, "IMAGE")) return;
  const assistantIdx = conversation.messages.findIndex((n) => n.id === assistantNode.id);
  if (assistantIdx <= 0) return;

  const triggerUserIdx = findTriggerUserNodeIndex(conversation, assistantIdx);
  if (triggerUserIdx < 0) return;

  const unreadImageMetas: Record<string, JsonValue>[] = [];
  for (let i = triggerUserIdx; i < assistantIdx; i += 1) {
    const node = conversation.messages[i];
    const msg = node?.messages[node.selectIndex] ?? node?.messages[0];
    if (!msg || msg.role !== "USER") continue;
    for (const part of msg.parts) {
      if (!isRecord(part) || part.type !== "image") continue;
      const meta = isRecord(part.metadata) ? part.metadata : {};
      if (String(meta.ocrText ?? "").trim() || meta.ocrDone === true) continue;
      unreadImageMetas.push(meta);
    }
  }
  if (unreadImageMetas.length === 0) return;

  // 若本轮触发用户消息之后的助手回复调用了 generate_image,说明属于生图/改图工作流,免打扰静默放行
  for (let i = triggerUserIdx + 1; i <= assistantIdx; i += 1) {
    const node = conversation.messages[i];
    const msg =
      node?.id === assistantNode.id
        ? assistantMessage
        : (node?.messages[node.selectIndex] ?? node?.messages[0]);
    if (!msg || msg.role !== "ASSISTANT") continue;
    const calledImageTool = msg.parts.some(
      (part) => isRecord(part) && part.type === "tool" && part.toolName === "generate_image",
    );
    if (calledImageTool) return;
  }

  const ocrConfigured = modelExists(state.settings.ocrModelId);
  const firstOcrError = unreadImageMetas
    .map((m) => (typeof m.ocrError === "string" ? m.ocrError.trim() : ""))
    .find(Boolean);

  assistantMessage.annotations = (assistantMessage.annotations ?? []).filter(
    (item) =>
      !(typeof item === "object" && item !== null && (item as { type?: unknown }).type === "ocr_fallback_error"),
  );
  if (!ocrConfigured) {
    assistantMessage.annotations.push({
      type: "ocr_fallback_error",
      reason: "unconfigured",
    });
  } else {
    assistantMessage.annotations.push({
      type: "ocr_fallback_error",
      reason: "failed",
      message: firstOcrError || "OCR 模型未能提取图片内容，请检查场景模型配置后重试。",
    });
  }
}

export async function generateAnswer(
  conversation: Conversation,
  regenerateAtNodeId?: string,
  options: { engineTrigger?: { requestId: string }; retryOcr?: boolean } = {},
) {
  // R2-3:入口自带"先中止旧流"不变式。端点级守卫(send/edit/regenerate 的先 abort)挡不住
  // OCR 续体窗口:两条消息的续体先后异步触发本函数时,后者若直接 generating.set 会顶掉
  // 前者的 controller——前者成无主流,两路流式交错写同一节点(parts 交叉污染)、且无人能停。
  // 把端点级纪律下沉为编排器不变式:同会话已有登记流,先 abort 再接管(后到者胜,与端点
  // 语义一致)。completeConversationGeneration 按 controller 身份幂等,旧流收尾不会误删新登记。
  // 意图 replaced:接管即继续对话,旧流收尾不冻结队列。
  const capturedEpoch = getConversationRestoreEpoch();
  abortGeneration(conversation.id, "replaced");
  emitTaskNotificationClear(conversation.id);
  const controller = new AbortController();
  generating.set(conversation.id, controller);
  // DB-first:整个生成期持有引用(与 finally 的 release 恰好配对一次;
  // completeConversationGeneration 有多处幂等调用,release 不能放那里)。
  // generating 条件本身也挡 sweep,refs 是纵深防御(abort 后 generating 先被清的窗口)。
  checkoutConversation(conversation.id);
  pinConversationSelection(conversation);
  const assistant = conversationAssistant(conversation);
  const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
  // 路由在入口一次判定并贯穿本次生成(与 P1-4 配置快照同理):工作区可用即由工作区引擎接管,
  // 否则聊天引擎兜底(engines/index resolveEngine)。续跑/暂停语义读驱动的能力声明。
  const route = resolveEngine(conversation);
  const capabilities = route.driver.capabilities;
  const isRunAndSuspend = capabilities.resumeSemantics === "run-and-suspend";
  // 重新生成 ASSISTANT:调用方已在该 node 追加空占位 message 并把 selectIndex 指向它,
  // 直接复用,绕开 ensureAssistantGenerationNode(它会复用末尾 assistant 或新建 node,
  // 都不是"在指定 node 上新增分支")。find 不到时安全回退到默认逻辑。
  let assistantNode: MessageNode;
  if (regenerateAtNodeId) {
    const found = conversation.messages.find((n) => n.id === regenerateAtNodeId);
    assistantNode = found ?? ensureAssistantGenerationNode(conversation, picked.model);
  } else if (options.engineTrigger) {
    // 引擎发起的轮次接在上一条回答之后,另起一个回答节点(不复用末尾的助手消息)。
    assistantNode = appendAssistantGenerationNode(conversation, picked.model);
  } else {
    assistantNode = ensureAssistantGenerationNode(conversation, picked.model);
  }
  const currentMessage = assistantNode.messages[assistantNode.selectIndex];
  currentMessage.modelSnapshot = {
    modelId: picked.model.modelId,
    displayName: picked.model.displayName,
  };
  // Steer 边界节点分裂：本次生成的流式落点句柄。初始 = ai_1；steer 边界由 steerBoundary
  // 经 retarget 换绑到 ai_2。下方 sink/applyEvent/finalization/abort/失败/审批判定全部改读
  // session 当前值，不再硬编码 assistantNode/currentMessage——steer 后延续输出自然落进新节点。
  // 所有权记录(activeGenerationMessages)由 session 内部随落点维护。
  const session = createGenerationSession(conversation.id, { node: assistantNode, message: currentMessage });
  // P1-3:四条出口路径(pending/done/aborted/failed)的共同收尾序列。差异只在 parts 与
  // finishedAt 处理,由 applyParts 注入。completeConversationGeneration 幂等,finally 兜底。
  // 落点读 session 当前值:无 steer 时=ai_1,有 steer 时=ai_2——四条路径同正确。
  // 返回 false = 被接管守卫拦下(消息已易主,本流不收尾)。
  let finalizedBroadcastSent = false;
  const turnStartedAt = Date.now();
  let turnTerminalOutcome: "none" | "completed" | "error" | "aborted" | "pending_approval" | "superseded" = "none";
  let turnFailureText: string | null = null;
  let wasAwaitingUserFeedback = false;
  const finalizeOutcome = (applyParts: () => void): boolean => {
    // 恢复升代或会话删除中止守卫(修复 D-14):旧流在备份恢复清库后被微任务唤醒时,
    // 严禁落库或向 SSE 广播旧内存会话树覆盖刚恢复的新消息!
    if (!isConversationRestoreEpochCurrent(capturedEpoch) || abortReasonOf(controller.signal) === "deleted") {
      return false;
    }
    // 批6复审 G2:接管守卫——被新流接管且新流复用同一消息对象时,旧流的收尾若继续执行,
    // 会对新流正在写的回答做 transforms/盖 finishedAt/写估算 usage,失败分支甚至把
    // "请求失败"文本和 model_call_error 注解追加进去。此时静默退出(消息已易主,由新流
    // 负责收尾);新流用的是新消息对象时,旧流仍照常收尾自己的消息,行为不变。
    const owner = generating.get(conversation.id);
    if (owner && owner !== controller && activeGenerationMessages.get(conversation.id) === session.message) return false;
    applyOutputTransforms(session.message, assistant);
    finishReasoningParts(session.message);
    // #59 补完:工具卡与思维链同规则收口——本流终局仍无终点戳的已执行工具在此定格
    // (停止/失败路径的卡不走 applier 的 tool_result 终局,不补则前端按孤儿卡隐藏时长)。
    // pending 待审批卡由 finishToolParts 自行跳过(等待期间照走表)。
    finishToolParts(session.message);
    // 终局一律摘 loading 占位:正常路径由首个 delta 摘,但空回复 / 首个 delta 前中止 /
    // 删会话接管等路径没人摘,前端"打字点"会永久残留在已完结消息上。四条出口统一在此收口
    // (stop 端点因不经本函数仍自行摘除)。
    stripLoadingPlaceholder(session.message);
    applyParts();
    ensureUsage(session.message, conversation);
    conversation.updateAt = Date.now();
    completeConversationGeneration(conversation.id, controller);
    broadcastNodeUpdate(conversation, session.node);
    broadcastConversation(conversation);
    finalizedBroadcastSent = true;
    return true;
  };
  // T1:续跑语义读驱动声明——仅 pause-resume 引擎(聊天)有"整批暂停→逐卡批准→
  // 重触发续跑";run-and-suspend 引擎(pi)的工具审批由 approval-gate 挂起汇合,不重触发。
  const resumingApprovedTools = capabilities.resumeSemantics === "pause-resume" && hasResumableToolParts(currentMessage);
  // 引擎私有条目的写入方。入口复用了已有内容的助手消息时,这条消息本次不封存(engine-session 头注)。
  const sessionWriter = createEngineSessionWriter(getConversationsDb(), conversation.id, route.driver.kind, {
    reusedMessageId: currentMessage.parts.some((part) => part.type !== "loading") ? currentMessage.id : null,
  });
  currentMessage.finishedAt = null;
  // R7-2:重入生成(续写/重试复用同一消息对象)时清掉上一轮的失败标记,
  // 本轮成功后前端错误横幅不再残留;本轮再失败会在 catch 里重新落标记。
  // 异常数据容忍:annotations 缺失(手改/极老数据)不能让生成入口崩死整个会话——
  // 这里顺手自愈为数组,后续 push 同样安全(用户数据安全优先)。
  currentMessage.annotations = (currentMessage.annotations ?? []).filter(
    (item) =>
      !(
        typeof item === "object" &&
        item !== null &&
        ((item as { type?: unknown }).type === "model_call_error" ||
          (item as { type?: unknown }).type === "ocr_fallback_error")
      ),
  );
  // Allow createdAt to be re-stamped on the first content chunk of this generation pass —
  // supports regenerate, which reuses the same message object.
  streamStartedMessages.delete(currentMessage);
  if (!resumingApprovedTools) {
    // 专题11复审:非续跑的重入生成(重试等复用同一消息对象)清掉上一代 usage——
    // mergeTokenUsage 的“新值>0 才覆盖”会把上一代的 cachedTokens/completionTokens
    // 带进本轮统计。续跑(工具审批恢复)是同一请求的延续,保留。
    currentMessage.usage = null;
    currentMessage.lastUsage = null;
    currentMessage.stepCount = null;
    currentMessage.generationTimeMs = null;
    // Show a loading placeholder immediately so the UI has visual feedback during the
    // upstream first-token wait. addStreamText / replaceLoadingReasoningWithTool will
    // strip this placeholder as soon as the first real delta arrives.
    setMessageLoading(currentMessage);
  }
  conversation.updateAt = Date.now();
  broadcastNodeUpdate(conversation, assistantNode);
  try {
    if (resumingApprovedTools) {
      await resumeApprovedToolParts(conversation, assistant, currentMessage, assistantNode, false, controller.signal);
    } else {
      await backfillOcrBeforeGeneration(
        conversation,
        assistantNode,
        picked.model,
        options.retryOcr === true,
        controller.signal,
      );
      if (controller.signal.aborted) throw new DOMException("Generation stopped", "AbortError");
      if (!conversationStillExists(conversation.id) || getConversation(conversation.id) !== conversation) {
        completeConversationGeneration(conversation.id, controller);
        return;
      }
    }
    // 发往上游模型前异步兜底确保选中路径内的超限大图（含历史工具输出图片）已完成旁车衍生编码
    // （纯文本会话经同步快检零微任务拍点开销；合规日常图 <0.1ms 扫头直过）
    const selectedHistory = selectedConversationMessages(conversation);
    if (hasModelVisibleLocalImages(selectedHistory, picked.model)) {
      await ensureMessagesModelImagesReady(
        selectedHistory,
        picked.model,
        controller.signal,
      );
      if (controller.signal.aborted) throw new DOMException("Generation stopped", "AbortError");
    }
    // 工具执行闭包：把 server.ts 里的 executeToolCall 包装成 ToolExecutor 接口。
    // 这里保留对全局 state 的读写（如 saveToolBinaryContent），因为协调器仍然是唯一拥有
    // state 写权限的层；后续 Phase 会再把文件落盘拆到 files/ 模块。
    const executeTool: ToolExecutor = async (toolCall, context) => {
      // 注入生成级 signal(停止生成时随之中止)与当前会话生效模型/落点消息身份。
      const raw = await executeToolCall(toolCall, assistant, {
        ...context,
        conversationId: context?.conversationId ?? conversation.id,
        conversationTitle: context?.conversationTitle ?? conversation.title,
        messageNodeId: session.node.id,
        assistantMessageId: session.message.id,
        activeModelId: picked.model.id,
        signal: controller.signal,
      });
      // ask_user / MCP 审批等 pending 状态直接作为单 output 载荷返回，让协调器走暂停路径。
      if (isRecord(raw) && "pending" in raw) {
        return { output: [raw as unknown as ToolPendingOutput] };
      }
      const normalized = await toolResultToParts(raw);
      const output = await realizeToolResult(normalized);
      return { output };
    };
    // P2(pi 引擎):内联 applyEvent 抽取为共享应用器(conversations/generation-apply.ts,
    // 逐字搬迁行为零变)——聊天引擎与 pi 事件桥共用同一份"事件→parts"写入字典。
    // 落点 = session 活视图:steer 换绑后,后续事件自动应用到 ai_2(应用器每事件现读)。
    const applyEvent = createGenerationEventApplier({
      conversation,
      get node() {
        return session.node;
      },
      get message() {
        return session.message;
      },
    });
    const sink: GenerationEventSink = (event) => {
      // P5:引擎瞬态状态(压缩中/自动重试)不落库不产 part,直通会话 SSE 状态条;
      // 其余事件照走应用器。generateAnswer finally 兜底 busy:false,中途 abort 不挂条。
      if (event.kind === "engine_status") {
        broadcastEngineStatus(conversation.id, event.status);
        if (event.status.busy && event.status.phase === "awaiting_approval") {
          wasAwaitingUserFeedback = true;
          emitTaskNotification(
            buildAwaitingEngineNotificationEvent({
              conversation,
              assistant,
              messageId: session.message.id,
              status: event.status,
            }),
          );
        } else if (wasAwaitingUserFeedback) {
          wasAwaitingUserFeedback = false;
          emitTaskNotificationClear(conversation.id);
        }
        return;
      }
      applyEvent(event);
    };
    const content = await runGeneration(
      {
        conversation,
        target: session,
        assistant,
        provider: picked.provider,
        model: picked.model,
        executeTool,
        sessionWriter,
        // steering 轮边界(用户问题②):唯一装配点。聊天引擎在工具循环轮边界与最终轮调用;
        // pi 引擎在 turn_end 调用;未来引擎在「即将构建下一模型请求前」调用同一回调即自动
        // 继承分裂能力(收口当前节点、落库 steer user、新开 continuation 节点并换绑)。
        // 声明 steering:"none" 的引擎不下发——排水即分裂,不能注入的引擎不该有机会排水;
        // 其补发留在队列由收尾派发兜底。
        ...(capabilities.steering === "boundary" ? { onSteerBoundary: () => steerBoundary(conversation.id, session) } : {}),
        ...(options.engineTrigger ? { engineTrigger: options.engineTrigger } : {}),
      },
      route,
      sink,
      controller.signal,
    );
    // PF.5:收尾(输出变换、对账落库、快照、克隆)是一整段同步代码,入队的 SSE 字节要等事件循环转回来才写进套接字。
    // 先发掉挂在 33ms 合帧定时器里的最后一帧,再让出一个宏任务让它出门,然后才收尾——帧的种类与先后不变,
    // 最后几个字不再等落库。让出期间被接管、被删、被停的,由紧接着的中止判定照常处理。
    flushPendingNodeBroadcast(conversation, session.node);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (controller.signal.aborted) throw new DOMException("Generation stopped", "AbortError");
    if (capabilities.resumeSemantics === "pause-resume" && hasPendingToolApproval(session.message)) {
      // 注:hasPendingToolApproval 判定在 applyOutputTransforms 之前与旧实现一致——
      // 旧实现先 transform 再判定,但 transform 只改 text/reasoning parts,不触碰 tool
      // parts 的 approvalState,判定结果不受影响;两分支的 transform 都由 finalize 统一做。
      turnTerminalOutcome = "pending_approval";
      const finalizedPending = finalizeOutcome(() => {
        session.message.finishedAt = null;
      });
      if (finalizedPending) {
        emitTaskNotification(
          buildChatPendingToolNotificationEvent({
            conversation,
            assistant,
            message: session.message,
          }),
        );
      }
      return;
    }
    const finalized = finalizeOutcome(() => {
      if (session.message.parts.length === 0) {
        finishMessage(session.message, [{ type: "text", text: content }]);
      } else {
        const hasText = textFromParts(session.message.parts).trim().length > 0;
        if (!hasText && content && content !== "(empty response)") {
          appendTextPart(session.message, content);
        }
        session.message.finishedAt = new Date().toISOString();
      }
      maybeAttachOcrFallbackAnnotation(conversation, session.node, session.message, picked.model);
    });
    turnTerminalOutcome = finalized ? "completed" : "superseded";
    // 只有正常结束的轮次封存,且按收尾后的内容(输出变换会改正文)。
    if (finalized) sessionWriter.seal(conversation);
    const snapshot = buildPostGenerationSnapshot(conversation);
    void runPostGenerationTasks(conversation.id, snapshot, session.message.id, capturedEpoch);
    // 语音模式回复通道:本条若源自「等回复的排队生成」,把该轮 assistant 文本交付等待方。
    // 空正文交付 null(语音模式据此跳过播报)。已交付集合防「同消息被接管重跑」重复交付。
    const replySourceId = queuedGenerationSource.get(conversation.id);
    if (replySourceId && !deliveredQueuedGenerations.has(replySourceId)) {
      deliveredQueuedGenerations.add(replySourceId);
      deliverQueuedReply(conversation.id, replySourceId, textFromParts(session.message.parts));
    }
  } catch (err) {
    if (!conversationStillExists(conversation.id)) {
      turnTerminalOutcome = "superseded";
      completeConversationGeneration(conversation.id, controller);
      return;
    }
    // 批6复审 G3:abort 意图支配错误分类——部分 fetch 实现/上游在 abort 时抛的是普通
    // 网络错误而非 AbortError,若走失败分支会给用户主动停止的回答追加"请求失败"+错误
    // 注解并弹全局错误。只要本流已被要求中止,一律按中止收尾。
    if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      turnTerminalOutcome = "aborted";
      // 终局三态之 Interrupted:本流以中止收尾。队列命运由中止方声明的意图决定(见
      // generation-state GenerationAbortReason):interrupted(用户 stop)→ 冻结,等显式
      // resume(对齐 Codex Interrupted 不派发);replaced(写入口接管)→ 不冻结,新流收尾
      // 照常派发(对齐 Codex 新输入开 turn 后 Completed 续跑);deleted → 队列随会话已清,
      // 无事可做。无意图的中止(外部/未知来源)按最保守的 interrupted 处理——宁停勿乱跑。
      // 此前靠「登记在册是否另一个 controller」推断接管,在 OCR 续体窗口里旧流的 catch
      // 会抢在新流登记前执行,把接管误判成打断并冻结队列(2026-09-20 用户测试 1 症状)。
      const reason = abortReasonOf(controller.signal) ?? "interrupted";
      if (reason === "interrupted") {
        holdMessageQueue(conversation.id);
        broadcastQueueState(conversation.id);
      }
      const finalizedAbort = finalizeOutcome(() => {
        session.message.finishedAt = new Date().toISOString();
      });
      if (finalizedAbort) {
        void externalizeConversationInlineImages(conversation.id, session.message.id).catch((extErr) => {
          console.warn("[conv-image] 中止收尾内联图片外部化失败", conversation.id, extErr);
        });
      }
      return;
    }
    // 匿名遥测:只记"发生了一次 provider 失败",不采集错误内容/模型/服务商。
    bumpAnalyticsErrCount();
    const rawContent = err instanceof Error ? err.message : String(err);
    // P7.2.6:引擎宿主进程中途没了(崩溃、卡死被强杀、连续失败放弃)。监管器已经弹过提示(engines/index),
    // 这里只把它的原文落到本条消息的错误卡上,不再按供应商错误上报一遍。
    const engineHostGone = err instanceof CodedError && (err.errorCode === ENGINE_HOST_EXITED || err.errorCode === ENGINE_HOST_GAVE_UP);
    const proxyHint = engineHostGone ? null : classifyProxyError(err, state.settings.proxyConfig);
    const failureText =
      (engineHostGone ? rawContent : null)
      ?? proxyHint
      ?? classifyContextOverflowError(err)
      ?? classifyOutputCapError(err)
      // 限流排在凭证失效之前:refresh 撞上游 429 时,错误串同时含 "OAuth refresh failed"
      // 与 "429",此刻"稍后重试"比"重新登录"准确(transient 不该引导重登)。
      ?? classifyRateLimitError(err)
      ?? classifyOAuthCredentialError(err)
      ?? `请求失败：${rawContent}`;
    // P2-1(N-7 归宿):失败文本除了落在消息注解上(仅会话内可见),还上报全局通道——
    // 用户不在该会话页时也能收到通知(批2 接前端 toast)。
    if (!engineHostGone) reportError("provider", "error", failureText, err);
    // 消息发送队列:失败自动暂停(保留全部排队项,待用户手动 resume 续跑)。对齐 APP
    // onGenerationFinished(cause != null) → pause。仅真失败暂停——用户主动 stop/中止在上面
    // 已 return,不会到这;故 stop 不会暂停队列,只停在「无下一条自动点火」。
    pauseMessageQueue(conversation.id);
    broadcastQueueState(conversation.id);
    turnTerminalOutcome = "error";
    turnFailureText = failureText;
    const finalizedFailure = finalizeOutcome(() => {
      // 错误零污染正文(对齐 Android addError):失败详情只活在 model_call_error 注解的
      // message 字段,由前端错误卡呈现;正文保留半截真实产出。既无正文也无错误的流
      // (中止/纯失败)不会走到这里——中止分支已先行返回。
      session.message.finishedAt = new Date().toISOString();
      // R7-2:结构化错误标记——前端错误卡由它驱动,详情取注解的 message 字段,
      // 不再对正文做关键词正则(讨论 HTTP 状态码/超时的正常回答不误报)。
      session.message.annotations.push({ type: "model_call_error", message: failureText });
    });
    if (!finalizedFailure) turnTerminalOutcome = "superseded";
  } finally {
    // 语音模式回复通道兜底:成功路径已交付;走到 finally 仍未交付 = 本条排队生成以
    // abort/失败/被接管收尾(均无可播报回复),交付 null 让语音模式跳过播报、直接重开麦。
    const replySourceId = queuedGenerationSource.get(conversation.id);
    if (replySourceId && !deliveredQueuedGenerations.has(replySourceId)) {
      deliveredQueuedGenerations.add(replySourceId);
      deliverQueuedReply(conversation.id, replySourceId, null);
    }
    // 消息发送队列续跑的归属:被 replaced(写入口接管)的旧流不派发——接管方自己的收尾
    // 负责续跑(compress 无新流,其端点 finally 显式续跑)。若旧流在此派发,慢 OCR 窗口里
    // 会抢在接管方登记之前点火队首,把排队消息排到用户刚发/刚编辑的消息之前。deleted
    // 同理无事可做(队列已随会话清除)。interrupted/正常/失败收尾照常尝试派发,由
    // dispatchMessageQueue 的门控(占用/压缩/失败暂停/打断冻结)各自停稳。
    const abortReason = controller.signal.aborted ? abortReasonOf(controller.signal) ?? "interrupted" : null;
    const invalidatedByRestoreOrDelete = !isConversationRestoreEpochCurrent(capturedEpoch) || abortReason === "deleted";
    const continuationOwnedByReplacer = abortReason === "replaced" || invalidatedByRestoreOrDelete;
    // P5:生成终局兜底清引擎状态条——压缩/重试进行中 abort/失败时,end 事件可能永远
    // 不来,不清会挂死"压缩中"。幂等,聊天引擎路径广播空集合无副作用。T1:判定改读
    // resumeSemantics——只有 run-and-suspend 引擎(pi)会发瞬态状态条,聊天引擎不发。
    if (isRunAndSuspend && !invalidatedByRestoreOrDelete) broadcastEngineStatus(conversation.id, { busy: false });
    if (wasAwaitingUserFeedback) {
      wasAwaitingUserFeedback = false;
      emitTaskNotificationClear(conversation.id);
    }
    // 域4-1:审批等待注册表兜底清除——gateToolApproval 的正常路径(决定/中止)已注销,
    // 这里是"生成终局但审批仍挂着"的防御(引擎 run 因故结束而 execute 未走到注销)。
    // 幂等(delete 不存在键无副作用),与 busy:false 同点收口。「引擎无响应」登记同理。
    if (!invalidatedByRestoreOrDelete) {
      awaitingApproval.delete(conversation.id);
      engineUnresponsive.delete(conversation.id);
      clearSteeringChannel(conversation.id);
      if (!finalizedBroadcastSent && conversationStillExists(conversation.id)) {
        broadcastNodeUpdate(conversation, session.node);
        broadcastConversation(conversation);
      }
      completeConversationGeneration(conversation.id, controller);
    } else if (generating.get(conversation.id) === controller) {
      generating.delete(conversation.id);
      activeGenerationMessages.delete(conversation.id);
    }
    releaseConversation(conversation.id);
    // 生成真正结束(登记已清)→ 派发队列下一条。终局三态门控(对齐 Codex
    // ThreadIdleCause):失败已在 catch 里 pause、用户中止已在 abort 分支 hold——
    // dispatchMessageQueue 的门控让它们各自停稳;正常收尾则接续点火。被接管时跳过
    // (接管方自会续跑)。审批暂停(pause-resume 引擎的 pending 工具卡)也拦住:
    // 审批中的 turn 在 Codex 语义里仍是 active turn(start_turn_if_idle 返回 NotIdle),
    // 用户批准/拒绝后重触发的 generateAnswer 再走到这里时续派发。pi 引擎的审批在
    // execute 内挂起(generating 仍在册),generating 门已天然拦住,不到此判。
    if (!continuationOwnedByReplacer && !hasPendingToolApproval(session.message)) dispatchMessageQueue(conversation.id);
    // 任务/对话完成桌面提醒事件:仅在真正终局(非用户主动中止、非流接管/已删、非审批挂起、且消息队列未立即续跑下一条)时推送。
    if (
      !continuationOwnedByReplacer &&
      (turnTerminalOutcome === "completed" || turnTerminalOutcome === "error") &&
      !hasPendingToolApproval(session.message) &&
      !generating.has(conversation.id) &&
      conversationStillExists(conversation.id)
    ) {
      emitTaskNotification(
        buildTaskCompletedEvent({
          conversation,
          assistant,
          message: session.message,
          status: turnTerminalOutcome,
          failureText: turnFailureText,
          startedAt: turnStartedAt,
        }),
      );
    }
  }
}

export function ensureAssistantGenerationNode(conversation: Conversation, modelOrId: Model | string): MessageNode {
  const modelId = typeof modelOrId === "string" ? modelOrId : modelOrId.id;
  const snapshot = typeof modelOrId === "string"
    ? undefined
    : { modelId: modelOrId.modelId, displayName: modelOrId.displayName };
  const last = conversation.messages[conversation.messages.length - 1];
  if (last?.messages[last.selectIndex]?.role === "ASSISTANT") {
    const msg = last.messages[last.selectIndex];
    msg.modelId = modelId;
    if (snapshot) msg.modelSnapshot = snapshot;
    return last;
  }
  return appendAssistantGenerationNode(conversation, modelOrId);
}

function appendAssistantGenerationNode(conversation: Conversation, modelOrId: Model | string): MessageNode {
  const modelId = typeof modelOrId === "string" ? modelOrId : modelOrId.id;
  const msg = message("ASSISTANT", [], modelId);
  if (typeof modelOrId !== "string") {
    msg.modelSnapshot = { modelId: modelOrId.modelId, displayName: modelOrId.displayName };
  }
  const assistantNode: MessageNode = {
    id: id(),
    messages: [msg],
    selectIndex: 0,
  };
  conversation.messages.push(assistantNode);
  // 新节点立即标脏:节点创建到第一个 chunk 之间存在窗口,若此窗口内导出/统计(DB-first
  // 读活库)或进程崩溃,未标脏的节点不在任何落库计划里。标脏后 flushConvDirtyNow 可见,
  // 与旧"读内存必含该节点"行为对齐。
  markMessageNodeDirty(conversation.id, assistantNode.id);
  scheduleThrottledConvFlush();
  return assistantNode;
}
