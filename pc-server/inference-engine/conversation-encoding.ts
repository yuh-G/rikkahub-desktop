// inference-engine/conversation-encoding.ts — 会话单次富化与请求编码入口
// 纪律:单次完成系统提示词组装、消息富化(message-enrichment)与 notice 原位展开,
// 产出协议无关的 PreparedConversation,供五条协议一跳直出消费(彻底废除二次富化与 OpenAI 中转层)。

import type { Assistant, Conversation, JsonValue, Message, Model, Provider } from "../foundation/types";
import type { ShapingContext } from "../model-providers/auth/shaping";
import { applyPlaceholders, cloneJson, getStringArray, isRecord, message, renderTemplate, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { frozenContextBlocks } from "./context-snapshots";
import { buildSearchContext } from "../search";
import { findModel } from "../model-providers";
import { listSkills } from "../tools/skills";
import { conversationFunctionTools } from "../tools/bound";
import {
  GOOGLE_SAFETY_SETTINGS,
  googleContentsFromUiMessages,
  googleFunctionDeclarations,
  googleGenerationConfig,
  hasBuiltInTool,
  hostOfProvider,
  openAiChatMessagesFromUiMessages,
  responseApiMessagesFromUiMessages,
  supportsAbility,
  supportsInputModality,
  supportsOutputModality,
} from "./message-builder";
import { responsesHistoryReasoningAllowed } from "../model-providers/request-dialect";
import { isEmptyAssistantPlaceholder } from "./parts";
import { enrichMessages, templateVariables } from "./message-enrichment";
import { expandNotices } from "./notices";

export interface PreparedConversation {
  /** 完整组装后的系统提示词(人设模板 + skills + search + 冻结记忆快照 + before/after 系统位注入);无内容时为 "" */
  systemText: string;
  /** 富化、窗口截断与 notice 原位展开后的非 SYSTEM 消息序列(仅 USER / ASSISTANT / TOOL) */
  messages: Message[];
  provider: Provider;
  model: Model;
}

function buildSkillsContext(assistant: Assistant) {
  const enabled = new Set(getStringArray(assistant.enabledSkills));
  const available = listSkills().filter((skill) => enabled.has(skill.name));
  if (available.length === 0) return "";
  const body = available
    .map((skill) => `  <skill>\n    <name>${skill.name}</name>\n    <description>${skill.description}</description>\n  </skill>`)
    .join("\n");
  return `**Skills**
You have access to the following skills. Use the \`use_skill\` tool to load a skill's instructions when the user's request matches.
<available_skills>
${body}
</available_skills>`;
}

export function buildGoogleRequestBody(
  systemText: string,
  messages: Message[],
  modelItem: Model,
  assistant: Assistant,
  providerItem?: Provider,
) {
  const hasImageOutput = supportsOutputModality(modelItem, "IMAGE");
  const functionTools = supportsAbility(modelItem, "TOOL")
    ? conversationFunctionTools(assistant, modelItem)
    : [];
  const functionDeclarations = googleFunctionDeclarations(functionTools);
  // 内置工具（googleSearch/urlContext）目前与函数工具互斥，优先内置工具，镜像安卓
  // buildCompletionRequestBody:446-468（model.tools 覆盖 functionDeclarations）。
  const builtInTools: Record<string, JsonValue>[] = [];
  if (hasBuiltInTool(modelItem, "search")) builtInTools.push({ googleSearch: {} });
  if (hasBuiltInTool(modelItem, "url_context") || hasBuiltInTool(modelItem, "urlContext")) {
    builtInTools.push({ urlContext: {} });
  }
  const tools = builtInTools.length
    ? builtInTools
    : functionDeclarations.length
      ? [{ functionDeclarations }]
      : undefined;
  const body: Record<string, JsonValue> = {
    // system 在图片输出模型上不发送，对齐安卓 buildCompletionRequestBody:352。
    ...(systemText && !hasImageOutput
      ? { systemInstruction: { parts: [{ text: systemText }] } }
      : {}),
    generationConfig: googleGenerationConfig(modelItem, assistant, providerItem),
    contents: googleContentsFromUiMessages(messages, modelItem),
    ...(tools ? { tools } : {}),
    safetySettings: GOOGLE_SAFETY_SETTINGS,
  };
  return body;
}

/** 单次会话富化出口:选路 + system 装配 + 空占位剔除 + enrichMessages + expandNotices。
 *  单轮生成在入口只调用一次,五条协议与 OAuth shapingContext 共享同一份 PreparedConversation。 */
export function prepareConversationForApi(
  conversation: Conversation,
  assistant: Assistant,
  pickedOverride?: { provider: Provider; model: Model },
): PreparedConversation {
  const picked = pickedOverride ?? findModel(assistant.chatModelId ?? state.settings.chatModelId);
  // 1.5.0 跟进安卓 Migration_16_17:truncateIndex("清除上下文"分割线)机制废弃,
  // 上下文裁剪只剩两条正交机制——助手级 contextMessageLimit 切片 + 压缩对话历史。
  const visibleNodes = conversation.messages;
  // 剔除尾部"正在生成"的空 ASSISTANT 占位后再富化,见 isEmptyAssistantPlaceholder
  // 的说明(issue #16 + 工具恢复兼容)。
  const contextNodes = visibleNodes.filter((node, index) => {
    if (index !== visibleNodes.length - 1) return true;
    const selected = node.messages[node.selectIndex] ?? node.messages[0];
    return !isEmptyAssistantPlaceholder(selected);
  });
  const selectedMessages = contextNodes
    .map((node) => node.messages[node.selectIndex] ?? node.messages[0])
    .filter(Boolean)
    .map((msg) => cloneJson(msg));

  const conversationSystemPrompt = assistant.allowConversationSystemPrompt
    ? String(conversation.systemPrompt ?? "").trim()
    : "";
  const effectiveSystemPrompt = conversationSystemPrompt || String(assistant.systemPrompt ?? "").trim();
  // 专题11-P1-2:system 各区块按"稳定→易变"排列。专题12 进一步把记忆/最近会话
  // 冻结为会话级快照(context-snapshots.ts)。
  const systemParts = [
    effectiveSystemPrompt
      ? renderTemplate(effectiveSystemPrompt, templateVariables("", "system", assistant, picked.model))
      : "",
    buildSkillsContext(assistant),
    buildSearchContext(),
    ...frozenContextBlocks(assistant, conversation.id),
  ].filter(Boolean);

  const systemMessage = systemParts.length
    ? message("SYSTEM", [{ type: "text", text: systemParts.join("\n\n") }])
    : null;

  const enriched = enrichMessages(selectedMessages, {
    conversation,
    assistant,
    model: picked.model,
    // 聊天引擎无持久摘要,无压缩切点锚;工作区引擎路径传 effectiveEngineCompaction 切点(P9)。
    timeReminderAnchor: systemMessage ?? undefined,
  });

  // 系统位注入(before/after_system_prompt)并入 system 面:before 在前、after 在后,
  // 与安卓 PromptInjectionTransformer 的 system 位语义一致;无 system 时注入单独成条。
  const rawSystemText = [
    enriched.systemInjectionBefore,
    systemMessage ? textFromParts(systemMessage.parts) : "",
    enriched.systemInjectionAfter,
  ].filter(Boolean).join("\n");

  const systemText = rawSystemText
    ? applyPlaceholders(
        rawSystemText,
        templateVariables(rawSystemText, "system", assistant, picked.model),
      )
    : "";

  // notice 在输入变换之后拆开(照 APP):变换不碰它,前缀不变。
  const messages = expandNotices(enriched.messages);
  return {
    systemText,
    messages,
    provider: picked.provider,
    model: picked.model,
  };
}

/** 从单次富化产物派生 OAuth 请求整形上下文(服务 Copilot X-Initiator / Copilot-Vision-Request),
 *  无需把磁盘图片提前读成 base64。 */
export function shapingContextFromPrepared(prepared: PreparedConversation): ShapingContext {
  const last = prepared.messages[prepared.messages.length - 1];
  let lastMessageRole: string | undefined;
  if (!last) {
    lastMessageRole = prepared.systemText ? "system" : undefined;
  } else if (last.role === "USER") {
    lastMessageRole = "user";
  } else if (last.role === "TOOL") {
    lastMessageRole = "tool";
  } else {
    const lastPart = last.parts[last.parts.length - 1];
    lastMessageRole = isRecord(lastPart) && lastPart.type === "tool" ? "tool" : "assistant";
  }

  const stripImageForOcr = !supportsInputModality(prepared.model, "IMAGE");
  const hasImages = prepared.messages.some((msg) => {
    if (msg.role === "ASSISTANT") return false;
    return msg.parts.some((part) => {
      if (!isRecord(part) || part.type !== "image") return false;
      const url = String(part.url ?? "").trim();
      if (!url) return false;
      if (stripImageForOcr) {
        const metadata = isRecord(part.metadata) ? part.metadata : {};
        if (String(metadata.ocrText ?? "").trim()) return false;
      }
      return true;
    });
  });

  return { lastMessageRole, hasImages };
}

export function conversationMessagesForApi(
  conversation: Conversation,
  assistant: Assistant,
  includeHistoryReasoning: boolean = true,
) {
  const prepared = prepareConversationForApi(conversation, assistant);
  return openAiChatMessagesFromUiMessages(
    prepared.systemText,
    prepared.messages,
    prepared.model,
    includeHistoryReasoning,
  );
}

export function conversationResponseApiInputFromPrepared(prepared: PreparedConversation) {
  // 历史思考项回传方言：仅官方 OpenAI 主机（第三方 Responses 端点形态各异，火山
  // 直接 400，见 responsesHistoryReasoningAllowed 头注）；另尊重 provider 级
  // includeHistoryReasoning 开关。
  const includeReasoningItems =
    responsesHistoryReasoningAllowed(hostOfProvider(prepared.provider)) &&
    prepared.provider.includeHistoryReasoning !== false;
  return responseApiMessagesFromUiMessages(prepared.messages, prepared.model, includeReasoningItems);
}

export function conversationResponseApiInput(conversation: Conversation, assistant: Assistant) {
  return conversationResponseApiInputFromPrepared(prepareConversationForApi(conversation, assistant));
}

export function conversationResponseApiInstructions(conversation: Conversation, assistant: Assistant) {
  return prepareConversationForApi(conversation, assistant).systemText;
}
