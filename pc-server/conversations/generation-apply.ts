// conversations/generation-apply.ts — GenerationEvent → 消息 parts 的唯一写入字典
//
// P2(pi 引擎)抽取自 generateAnswer 的内联 applyEvent,逐字搬迁、行为零变。
// 抽取动机:这是"生成事件如何落到 Message.parts + 持久化/SSE"的权威语义,聊天引擎
// (orchestrator 的 sink)与 pi 事件桥(pi-engine/event-bridge → 本应用器)必须同源——
// 两套写入逻辑必然漂移,漂移即渲染/落库分叉。桥契约测试也经本模块回放,测的是真实写入。
//
// 纪律:本模块只写传入的 message/conversation/node 与 touchStream(标脏+节流落库+合帧
// 广播),不碰全局 state、不直接落库、不直接广播——与原 applyEvent 完全一致。

import type { Conversation, JsonValue, StreamHooks } from "../foundation/types";
import type { GenerationEvent, GenerationEventSink, GenerationTarget, StreamHooksWithSink } from "../inference-engine/events";
import { isRecord } from "../foundation/utils";
import { touchStream } from "../api/sse";
import { fillContextLimit } from "../inference-engine/providers";
import { mergeTokenUsage } from "../inference-engine/tool-loop";
import {
  addStreamImage,
  addStreamText,
  appendReasoningDelta,
  finishReasoningParts,
  replaceLoadingReasoningWithTool,
} from "../inference-engine/parts";

/** 应用目标 = 会话 + 活落点。node/message 是活视图(GenerationTarget):steer 边界分裂
 *  换绑后,后续事件必须落进新节点——所以下面每个事件都现读 target,不缓存。 */
export interface GenerationApplyTarget extends GenerationTarget {
  readonly conversation: Conversation;
}

/** 构造把 GenerationEvent 应用到指定消息的应用器。语义与 generateAnswer 原内联
 *  applyEvent 逐字一致(含各 case 的幂等与"只升不降"审批规则),见各分支注释。 */
export function createGenerationEventApplier(target: GenerationApplyTarget): GenerationEventSink {
  return (event: GenerationEvent) => {
    // 每事件现读落点。曾在此处创建时解构一次,导致 steer 分裂后延续输出继续写进已定格
    // 的 ai_1、ai_2 空到收尾才被整段回填(2026-09-20 用户实测 2-1/2-2)。
    const { conversation, node, message: currentMessage } = target;
    const streamHooks: StreamHooks = { message: currentMessage, conversation, node };
    switch (event.kind) {
      // 文本/思维链/图片增量写入内存后必须 touchStream(标脏 + 200ms 节流落库 + 33ms 节流
      // 广播),与下方三个 tool case 对齐。5.3g 搬迁时该调用曾丢失(收官审查 P0-2):无工具
      // 会话全程无增量帧、无增量落库,流式中崩溃丢整段回答。
      case "text_delta":
        addStreamText(streamHooks, event.text);
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "reasoning_delta":
        appendReasoningDelta(streamHooks as StreamHooksWithSink, event.text, event.metadata);
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "image_delta":
        addStreamImage(streamHooks, event.url, event.metadata);
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "tool_call_created": {
        finishReasoningParts(currentMessage);
        // 幂等化:OpenAI 系流内建卡(参数未齐的下界)后,循环层读完整轮还会发一次
        // 终局建卡事件——已有同 id 卡时改为更新参数与审批态(只升不降:auto/pending
        // 可被终局覆盖,用户已决定的 approved/denied 不回写),不再追加重复卡。
        const exists = currentMessage.parts.some(
          (part) => isRecord(part) && part.type === "tool" && part.toolCallId === event.toolCallId,
        );
        if (exists) {
          currentMessage.parts = currentMessage.parts.map((part) => {
            if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
            const current = isRecord(part.approvalState) ? String(part.approvalState.type ?? "") : "";
            return {
              ...part,
              ...(event.input ? { input: event.input } : {}),
              ...(current === "auto" || current === "pending" ? { approvalState: event.approvalState } : {}),
              // 签名类载荷(Interactions step 签名)随终局建卡补挂——只合并不删。
              ...(event.metadata && Object.keys(event.metadata).length > 0
                ? { metadata: { ...(isRecord(part.metadata) ? part.metadata : {}), ...event.metadata } }
                : {}),
            };
          });
        } else {
          const startedAt = new Date().toISOString();
          replaceLoadingReasoningWithTool(currentMessage, {
            type: "tool",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            output: [],
            approvalState: event.approvalState,
            startedAt,
            // issue #59 & Android UIMessagePart.Tool.startedAt 双轨:同时写顶层 startedAt 与
            // metadata.toolStartedAt,确保新旧前端读取与跨端备份均 100% 精确。
            metadata: {
              toolStartedAt: startedAt,
              ...(event.metadata ?? {}),
            },
          });
        }
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      }
      case "tool_input_delta":
        currentMessage.parts = currentMessage.parts.map((part) => {
          if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
          return { ...part, input: event.input };
        });
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "tool_approval_updated":
        // 审批态上调同步(流内建卡的无参数下界 → 参数齐备后的终局)。只改 auto/pending
        // 态的卡,绝不回写用户已决定的 approved/denied。
        currentMessage.parts = currentMessage.parts.map((part) => {
          if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
          const current = isRecord(part.approvalState) ? String(part.approvalState.type ?? "") : "";
          if (current !== "auto" && current !== "pending") return part;
          return { ...part, approvalState: event.approvalState };
        });
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "tool_result":
        currentMessage.parts = currentMessage.parts.map((original) => {
          if (!isRecord(original) || original.type !== "tool" || original.toolCallId !== event.toolCallId) return original;
          // 结果附带的卡片信息(如插件否决的署名)与建卡时一样只合并不删。
          const part = event.metadata
            ? { ...original, metadata: { ...(isRecord(original.metadata) ? original.metadata : {}), ...event.metadata } }
            : original;
          // issue #59:终局结果(final 缺省视为终局)落每工具计时终点;partial 中间帧
          // 只刷新 output 不动戳,流式输出期间秒数继续走表。只补不覆盖——已定格的
          // 终点不因后续同 id 帧回退(审批恢复重发终局时保首次定格)。
          if (event.final === false) return { ...part, output: event.output };
          // pending 哨兵(ask_user/MCP 审批挂起)非终局:卡在等用户,秒数必须继续走,
          // 真实结果由 resume 路径落地时才定格。
          if (event.output.length === 1 && isRecord(event.output[0]) && "pending" in event.output[0]) {
            return { ...part, output: event.output };
          }
          const meta = (isRecord(part.metadata) ? part.metadata : {}) as Record<string, JsonValue>;
          const existingFinish =
            typeof part.finishedAt === "string"
              ? part.finishedAt
              : typeof meta.toolFinishedAt === "string"
                ? meta.toolFinishedAt
                : null;
          if (existingFinish != null) {
            return {
              ...part,
              output: event.output,
              finishedAt: existingFinish,
              metadata: meta.toolFinishedAt != null ? meta : { ...meta, toolFinishedAt: existingFinish },
            };
          }
          const finishedAt = new Date().toISOString();
          return {
            ...part,
            output: event.output,
            finishedAt,
            metadata: { ...meta, toolFinishedAt: finishedAt },
          };
        });
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "usage": {
        // P1-3:多轮工具调用时每轮都发 usage 事件,merge 防后轮缺字段清零已知值。
        currentMessage.usage = mergeTokenUsage(currentMessage.usage, event.usage);
        // P5 统计对齐:pi 路径的 usage 不经 providers 的填充点,在应用器统一补
        // contextLimit(分母);已填则内部跳过,chat 路径幂等。
        fillContextLimit(currentMessage);
        // 对齐 Android UIMessage.{stepCount, lastUsage, generationTimeMs}:
        // 每收到一轮模型完成 usage 事件即计一步,并记录该步独立上下文快照与累计纯生成耗时。
        currentMessage.stepCount =
          (typeof currentMessage.stepCount === "number" && currentMessage.stepCount > 0
            ? currentMessage.stepCount
            : 0) + 1;
        if (isRecord(event.usage)) {
          const genMs = Number(event.usage.generationMs ?? 0);
          if (Number.isFinite(genMs) && genMs > 0) {
            currentMessage.generationTimeMs = Math.round(genMs);
          }
          const pTok = Number(event.usage.promptTokens ?? 0) || 0;
          const cTok = Number(event.usage.completionTokens ?? 0) || 0;
          if (pTok + cTok > 0) {
            const mergedRec = isRecord(currentMessage.usage) ? currentMessage.usage : null;
            const contextLimit =
              event.usage.contextLimit !== undefined
                ? event.usage.contextLimit
                : mergedRec?.contextLimit;
            currentMessage.lastUsage = {
              ...event.usage,
              ...(contextLimit !== undefined ? { contextLimit } : {}),
            };
          }
        }
        break;
      }
      // engine_status:瞬态状态不落库不产 part,由协调器 sink 包装直通 SSE(P5)。
      case "engine_status":
        break;
      // finished/error/abort:终局语义由生成入口(generateAnswer / pi runner 的返回与
      // 抛错)承载,不经应用器——与原内联 applyEvent 一致(其 switch 亦无这三个 case)。
      case "finished":
      case "error":
      case "abort":
        break;
    }
  };
}
