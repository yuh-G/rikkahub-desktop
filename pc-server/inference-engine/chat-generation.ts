// inference-engine/chat-generation.ts — 聊天引擎一轮生成:按供应商类型分发到各家客户端与流式工具循环
//
// 从 conversations/orchestrator.ts 原样搬出(P2.4):聊天驱动(engines/chat-driver)直接调用它,
// 注册表不再需要编排器注入生成函数。新增供应商类型时改这里的两个分发函数。

import type { Assistant, Conversation, Model, Provider } from "../foundation/types";
import type { GenerationEventSink, GenerationTarget, StreamHooksWithSink, ToolExecutor } from "./events";
import { state } from "../persistence/json-store";
import { applyCustomBody, applyRequestHeaders, effectiveProviderForModel, findModel } from "../model-providers";
import { applyShaping, forceRefreshProviderAuthForProvider, resolveProviderAuthForProvider } from "../model-providers/auth";
import { endpointFor } from "../model-providers/checks";
import { openAiMaxTokensField } from "../model-providers/request-dialect";
import { requiredOutputCap } from "../model-providers/model-limits";
import {
  encodeReasoningPayload,
  isSamplingAllowedForSpec,
  resolveModelSpec,
} from "../model-providers/model-spec";
import { claudePromptCachingEnabled } from "../model-providers/prompt-cache-defaults";
import {
  claudeCacheControlEphemeral,
  claudeMessagesFromUiMessages,
  claudeSystemContent,
  claudeToolsFromOpenAiTools,
  hostOfProvider,
  openAiChatCompletionsModalities,
  openAiChatMessagesFromUiMessages,
  responseApiBuiltInTools,
  responseApiFunctionTool,
  responseApiIncludeForProvider,
  responseApiReasoningForProvider,
  supportsAbility,
} from "./message-builder";
import {
  buildGoogleRequestBody,
  conversationResponseApiInputFromPrepared,
  prepareConversationForApi,
  shapingContextFromPrepared,
} from "./conversation-encoding";
import {
  fetchClaudeTextWithTools,
  fetchOpenAiText,
  fetchOpenAiTextStreaming,
  fetchText,
  modelsDevCache,
  streamClaudeChatWithTools,
  streamGoogleChatWithTools,
} from "./providers";
import { buildInteractionsRequestBody, streamInteractionsChatWithTools } from "./interactions";
import { conversationFunctionTools } from "../tools/bound";
import { conversationAssistant } from "../conversations/helpers";

/** 生成入口一次性解析的配置快照（P1-4）。流式生成横跨多个 await 点，用户中途改配置
 *  （换模型/改工具集/删助手）时，updateSettings 会整体替换 state.settings——持有入口
 *  时刻的引用即天然快照（旧对象不会被原地修改），保证同一次生成读到同一代配置。 */
export interface GenerationSnapshot {
  assistant: Assistant;
  provider: Provider;
  model: Model;
}

function isInitialUpstream401Error(err: unknown, providerName: string): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.startsWith(`${providerName} 401:`);
}

async function refreshSnapshotAfterOAuth401(
  assistant: Assistant,
  providerItem: Provider,
  modelItem: Model,
  signal?: AbortSignal,
): Promise<GenerationSnapshot | null> {
  if (providerItem.authMode !== "oauth" || !providerItem.oauth) return null;
  const storedBefore = state?.settings?.providers?.find((p) => p.id === providerItem.id);
  if (!storedBefore?.oauth) return null;
  const failedToken =
    typeof providerItem.oauth.credential?.access === "string"
      ? providerItem.oauth.credential.access.trim()
      : undefined;
  try {
    await forceRefreshProviderAuthForProvider(providerItem, {
      signal,
      failedAccessToken: failedToken || undefined,
    });
  } catch {
    return null;
  }
  const latestStored = state?.settings?.providers?.find((p) => p.id === providerItem.id);
  if (!latestStored?.oauth) return null;
  return {
    assistant,
    provider: effectiveProviderForModel(latestStored, modelItem),
    model: modelItem,
  };
}

export async function callProvider(
  conversation: Conversation,
  signal?: AbortSignal,
  hooks?: StreamHooksWithSink,
  snapshot?: GenerationSnapshot,
): Promise<string> {
  const assistant = snapshot?.assistant ?? conversationAssistant(conversation);
  const picked = snapshot
    ? { provider: snapshot.provider, model: snapshot.model }
    : findModel(assistant.chatModelId ?? state.settings.chatModelId);
  try {
    return await callProviderOnce(conversation, signal, hooks, {
      assistant,
      provider: picked.provider,
      model: picked.model,
    });
  } catch (err) {
    if (isInitialUpstream401Error(err, picked.provider.name)) {
      const refreshedSnapshot = await refreshSnapshotAfterOAuth401(
        assistant,
        picked.provider,
        picked.model,
        signal,
      );
      if (refreshedSnapshot) {
        return await callProviderOnce(conversation, signal, hooks, refreshedSnapshot);
      }
    }
    throw err;
  }
}

async function callProviderOnce(
  conversation: Conversation,
  signal?: AbortSignal,
  hooks?: StreamHooksWithSink,
  snapshot?: GenerationSnapshot,
) {
  const assistant = snapshot?.assistant ?? conversationAssistant(conversation);
  const picked = snapshot
    ? { provider: snapshot.provider, model: snapshot.model }
    : findModel(assistant.chatModelId ?? state.settings.chatModelId);
  const providerItem = picked.provider;
  const selectedModel = picked.model.modelId === "auto" ? "gpt-4o-mini" : picked.model.modelId;
  // 订阅供应商:凭据在服务端 oauth 里,apiKey 恒空——先经 resolveProviderAuthForProvider
  // 解析(可能触发锁内刷新),后续注入点统一用 resolvedCredentialHeaders 而非裸 apiKey。
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal });
  const credentialHeaders = resolvedAuth.headers;
  // 消息端点在凭据解析后拼:订阅供应商的 baseUrl 可能由凭证派生(Copilot 的 proxy-ep)。
  const url = endpointFor(providerItem, resolvedAuth.baseUrl);
  const headers = applyRequestHeaders({ "Content-Type": "application/json", ...credentialHeaders }, assistant, providerItem, picked.model, conversation.id);
  // 单次会话富化:模板/提醒/世界书与模式注入/窗口截断/notice 展开全链路只跑一次,
  // 五条协议与 OAuth shapingContext 共享同一份 PreparedConversation。
  const prepared = prepareConversationForApi(conversation, assistant, picked);
  const shapingContext = shapingContextFromPrepared(prepared);
  let body: Record<string, any>;
  // 订阅供应商整形(§13.3 全路径覆盖,与辅助调用同一时机):body 定稿后、applyCustomBody 前。
  const shaped = (draft: Record<string, any>) => {
    if (providerItem.authMode === "oauth" && providerItem.oauth) {
      applyShaping(providerItem.oauth.flow, headers, draft, providerItem.oauth.credential, shapingContext);
    }
    return draft;
  };

  if (providerItem.type === "google") {
    // Gemini 鉴权走 x-goog-api-key 头（与安卓非 Vertex 路径一致）。
    // 订阅供应商:google 暂无 oauth 形态,apiKey 恒空时 credentialHeaders 已含解析头。
    if (providerItem.authMode !== "oauth") headers["x-goog-api-key"] = providerItem.apiKey;
    const baseUrl = providerItem.baseUrl;
    // Interactions API 开关(APP 2.5.6 2cd62ad2,GA 2026-06):google 型供应商级开关,默认关走 generateContent。
    if (providerItem.useInteractionsApi === true && hooks?.message != null) {
      const functionTools = supportsAbility(picked.model, "TOOL")
        ? conversationFunctionTools(assistant, picked.model)
        : [];
      body = buildInteractionsRequestBody(
        prepared.systemText,
        prepared.messages,
        picked.model,
        assistant,
        functionTools,
        providerItem,
      );
      return streamInteractionsChatWithTools(baseUrl, headers, selectedModel, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks);
    }
    body = buildGoogleRequestBody(prepared.systemText, prepared.messages, picked.model, assistant, providerItem);
    const finalBody = applyCustomBody(shaped(body), assistant, picked.model);
    // 有 hooks（来自会话）时走 SSE 流式 + 工具循环；辅助调用无 hooks 时退回非流式。
    if (hooks?.message != null) {
      return streamGoogleChatWithTools(baseUrl, headers, selectedModel, finalBody, providerItem, assistant, signal, hooks);
    }
    const googleUrl = `${baseUrl.replace(/\/+$/, "")}/models/${selectedModel}:generateContent`;
    return fetchText(googleUrl, headers, finalBody, providerItem, (raw) => raw.candidates?.[0]?.content?.parts?.map((part: any) => part?.text ?? "").join("") ?? "", signal);
  }

  if (providerItem.type === "claude") {
    // 订阅供应商(Kimi/Claude):oauth 轨已在 credentialHeaders 注入 Authorization: Bearer;
    // apiKey 轨保持 x-api-key。互斥,不双发。
    if (providerItem.authMode !== "oauth") headers["x-api-key"] = providerItem.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    const functionTools = supportsAbility(picked.model, "TOOL")
      ? conversationFunctionTools(assistant, picked.model)
      : [];
    const claudeTools = claudeToolsFromOpenAiTools(functionTools, providerItem);
    const claudeSpec = resolveModelSpec(modelsDevCache, providerItem, picked.model);
    const maxTokensCap = requiredOutputCap(modelsDevCache, providerItem, picked.model.modelId, assistant.maxTokens);
    const encodedReasoning = encodeReasoningPayload(claudeSpec, assistant.reasoningLevel, { maxTokens: maxTokensCap });
    const reasoningActive = !encodedReasoning.effectiveReasoningOff;
    const allowClaudeSampling = isSamplingAllowedForSpec(claudeSpec, assistant.reasoningLevel);
    // Always stream when invoked from a conversation (hooks present). The streaming path handles
    // text + thinking + tool_use deltas live, matching Android (ClaudeProvider.streamText). The
    // non-streaming fallback only runs for auxiliary calls without hooks (title/translate, etc.).
    const canStream = hooks?.message != null;
    body = {
      model: selectedModel,
      // 上限四级(requiredOutputCap 单源,与工作区引擎同一函数):助手设置 > 目录真实
      // 输出上限(按端点身份查,拒 output≥context 的占位行)> 方言兜底,再收进窗口。
      max_tokens: maxTokensCap,
      stream: canStream,
      system: claudeSystemContent(prepared.systemText, providerItem),
      messages: claudeMessagesFromUiMessages(prepared.messages, providerItem, picked.model, reasoningActive),
      // 顶层 cache_control: 让 Anthropic 自动管理缓存断点
      // 对齐安卓 ClaudeProvider.kt:275-278 (commit d2e52106)
      ...(claudePromptCachingEnabled(providerItem)
        ? { cache_control: claudeCacheControlEphemeral(providerItem) }
        : {}),
      ...(assistant.temperature != null && allowClaudeSampling ? { temperature: assistant.temperature } : {}),
      ...(assistant.topP != null && allowClaudeSampling ? { top_p: assistant.topP } : {}),
      ...encodedReasoning.payload,
      ...(claudeTools.length ? { tools: claudeTools } : {}),
    };
    if (canStream) {
      return streamClaudeChatWithTools(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks!);
    }
    return fetchClaudeTextWithTools(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks);
  }

  if (providerItem.authMode !== "oauth") headers.Authorization = `Bearer ${providerItem.apiKey}`;
  // 台账 §7.4,对齐安卓 ChatCompletionsAPI.kt:262 —— OpenRouter 在请求体发 session_id(非
  // 头;网关据此把同会话路由到同一上游实例,前缀缓存更可能命中)。仅 chat-completions 形态
  // 有此事;responses 形态安卓无对应。conversation.id 即会话身份(与 prompt_cache_key 同物)。
  const openRouterSessionId =
    hostOfProvider(providerItem) === "openrouter.ai" ? conversation.id : undefined;
  const openAiSpec = resolveModelSpec(modelsDevCache, providerItem, picked.model);
  const allowOpenAiSampling = isSamplingAllowedForSpec(openAiSpec, assistant.reasoningLevel);
  if (providerItem.useResponseApi) {
    const functionTools = supportsAbility(picked.model, "TOOL") ? conversationFunctionTools(assistant, picked.model) : [];
    const builtInTools = responseApiBuiltInTools(picked.model);
    const reasoning = responseApiReasoningForProvider(providerItem, picked.model, assistant.reasoningLevel);
    const include = responseApiIncludeForProvider(providerItem, picked.model, assistant.reasoningLevel);
    body = {
      model: selectedModel,
      stream: false,
      store: false,
      ...(prepared.systemText ? { instructions: prepared.systemText } : {}),
      input: conversationResponseApiInputFromPrepared(prepared),
      ...(allowOpenAiSampling ? { temperature: assistant.temperature ?? undefined } : {}),
      ...(allowOpenAiSampling ? { top_p: assistant.topP ?? undefined } : {}),
      ...(assistant.maxTokens != null ? { max_output_tokens: assistant.maxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(include ? { include } : {}),
      ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
      tools: [
        ...functionTools.map(responseApiFunctionTool),
        ...builtInTools,
      ].filter(Boolean),
    };
    if (!body.tools.length) delete body.tools;
    // 订阅供应商整形:Codex 需 include reasoning.encrypted_content、不识别 max_output_tokens。
    return fetchText(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, (raw) => raw.output_text ?? raw.output?.flatMap((item: any) => item.content ?? []).map((item: any) => item.text ?? "").join("\n"), signal);
  }
  const tools = supportsAbility(picked.model, "TOOL") ? conversationFunctionTools(assistant, picked.model) : [];
  const includeHistoryReasoning = providerItem.includeHistoryReasoning !== false;
  const encodedChatReasoning = encodeReasoningPayload(openAiSpec, assistant.reasoningLevel);
  const requireEmptyReasoning =
    openAiSpec.replay.requireEmptyReasoningOnToolCall && !encodedChatReasoning.effectiveReasoningOff;
  body = {
    model: selectedModel,
    messages: openAiChatMessagesFromUiMessages(
      prepared.systemText,
      prepared.messages,
      picked.model,
      includeHistoryReasoning,
      requireEmptyReasoning,
    ),
    temperature: allowOpenAiSampling ? assistant.temperature ?? undefined : undefined,
    top_p: allowOpenAiSampling ? assistant.topP ?? undefined : undefined,
    // 上限字段名走统一请求方言（model-providers/request-dialect）：官方 OpenAI 口
    // max_completion_tokens（o 系硬要求），其余 max_tokens（第三方对未知字段静默忽略）。
    ...(assistant.maxTokens != null ? { [openAiMaxTokensField(hostOfProvider(providerItem))]: assistant.maxTokens } : {}),
    ...(providerItem.type === "openai" ? { modalities: openAiChatCompletionsModalities(picked.model, providerItem) } : {}),
    ...encodedChatReasoning.payload,
    tools: tools.length ? tools : undefined,
    tool_choice: tools.length ? "auto" : undefined,
    ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
    ...(openRouterSessionId ? { session_id: openRouterSessionId } : {}),
  };
  return fetchOpenAiText(url, headers, applyCustomBody(shaped(body), assistant, picked.model), providerItem, assistant, signal, hooks);
}

export async function callProviderStreaming(
  conversation: Conversation,
  target: GenerationTarget,
  ctx: { signal?: AbortSignal; sink: GenerationEventSink; executeTool: ToolExecutor; snapshot?: GenerationSnapshot; onSteerBoundary?: () => string[] },
): Promise<string> {
  const assistant = ctx.snapshot?.assistant ?? conversationAssistant(conversation);
  const picked = ctx.snapshot
    ? { provider: ctx.snapshot.provider, model: ctx.snapshot.model }
    : findModel(assistant.chatModelId ?? state.settings.chatModelId);
  try {
    return await callProviderStreamingOnce(conversation, target, {
      ...ctx,
      snapshot: { assistant, provider: picked.provider, model: picked.model },
    });
  } catch (err) {
    if (isInitialUpstream401Error(err, picked.provider.name)) {
      const refreshedSnapshot = await refreshSnapshotAfterOAuth401(
        assistant,
        picked.provider,
        picked.model,
        ctx.signal,
      );
      if (refreshedSnapshot) {
        return await callProviderStreamingOnce(conversation, target, {
          ...ctx,
          snapshot: refreshedSnapshot,
        });
      }
    }
    throw err;
  }
}

async function callProviderStreamingOnce(
  conversation: Conversation,
  target: GenerationTarget,
  ctx: { signal?: AbortSignal; sink: GenerationEventSink; executeTool: ToolExecutor; snapshot?: GenerationSnapshot; onSteerBoundary?: () => string[] },
): Promise<string> {
  const assistant = ctx.snapshot?.assistant ?? conversationAssistant(conversation);
  const picked = ctx.snapshot
    ? { provider: ctx.snapshot.provider, model: ctx.snapshot.model }
    : findModel(assistant.chatModelId ?? state.settings.chatModelId);
  const providerItem = picked.provider;
  // hooks 的 message/node 是活视图:工具循环骨架与 provider reader 直接读 hooks.message
  // (usage 合并 / 思维链收口 / 快照模式的可见文本回读 / 下一轮编码取 reasoning),
  // steer 分裂换绑后这些读写必须落到新节点,所以不能在这里取值缓存。
  const hooks: StreamHooksWithSink = {
    get message() {
      return target.message;
    },
    get node() {
      return target.node;
    },
    conversation,
    sink: ctx.sink,
    executeTool: ctx.executeTool,
    onSteerBoundary: ctx.onSteerBoundary,
  };
  if (providerItem.type !== "openai") {
    // 非 OpenAI 路径直接进入 callProvider 统一执行一次鉴权解析与一次会话富化,避免双遍执行。
    return callProvider(conversation, ctx.signal, hooks, { assistant, provider: picked.provider, model: picked.model });
  }

  const selectedModel = picked.model.modelId === "auto" ? "gpt-4o-mini" : picked.model.modelId;
  // 订阅供应商:凭据在服务端 oauth 里,apiKey 恒空——先解析(可能触发锁内刷新),
  // Authorization 由 credentialHeaders 供给,不再裸拼 apiKey。
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal: ctx.signal });
  // 消息端点在凭据解析后拼:订阅供应商的 baseUrl 可能由凭证派生(Copilot 的 proxy-ep)。
  const url = endpointFor(providerItem, resolvedAuth.baseUrl);
  const headers = applyRequestHeaders(
    { "Content-Type": "application/json", ...resolvedAuth.headers },
    assistant,
    providerItem,
    picked.model,
    conversation.id,
  );
  const openRouterSessionId =
    hostOfProvider(providerItem) === "openrouter.ai" ? conversation.id : undefined;
  const prepared = prepareConversationForApi(conversation, assistant, picked);
  const tools = supportsAbility(picked.model, "TOOL") ? conversationFunctionTools(assistant, picked.model) : [];
  const shapingContext = shapingContextFromPrepared(prepared);
  // 订阅供应商整形(§13.3 全路径覆盖):body 定稿后、applyCustomBody 前。
  const shaped = (draft: Record<string, any>) => {
    if (providerItem.authMode === "oauth" && providerItem.oauth) {
      applyShaping(providerItem.oauth.flow, headers, draft, providerItem.oauth.credential, shapingContext);
    }
    return draft;
  };

  const streamSpec = resolveModelSpec(modelsDevCache, providerItem, picked.model);
  const allowStreamSampling = isSamplingAllowedForSpec(streamSpec, assistant.reasoningLevel);

  if (providerItem.useResponseApi) {
    const responseTools = [
      ...tools.map(responseApiFunctionTool),
      ...responseApiBuiltInTools(picked.model),
    ];
    const reasoning = responseApiReasoningForProvider(providerItem, picked.model, assistant.reasoningLevel);
    const include = responseApiIncludeForProvider(providerItem, picked.model, assistant.reasoningLevel);
    const body = applyCustomBody(shaped({
      model: selectedModel,
      stream: true,
      store: false,
      ...(prepared.systemText ? { instructions: prepared.systemText } : {}),
      input: conversationResponseApiInputFromPrepared(prepared),
      ...(allowStreamSampling ? { temperature: assistant.temperature ?? undefined } : {}),
      ...(allowStreamSampling ? { top_p: assistant.topP ?? undefined } : {}),
      ...(assistant.maxTokens != null ? { max_output_tokens: assistant.maxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(include ? { include } : {}),
      ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
      tools: responseTools.length ? responseTools : undefined,
    }), assistant, picked.model);
    // 订阅供应商整形:Codex 需 include reasoning.encrypted_content、不识别 max_output_tokens。
    return fetchOpenAiTextStreaming(url, headers, body, providerItem, assistant, hooks, ctx.signal);
  }
  const includeHistoryReasoning = providerItem.includeHistoryReasoning !== false;
  const encodedStreamReasoning = encodeReasoningPayload(streamSpec, assistant.reasoningLevel);
  const requireEmptyStreamReasoning =
    streamSpec.replay.requireEmptyReasoningOnToolCall && !encodedStreamReasoning.effectiveReasoningOff;
  const body = applyCustomBody(shaped({
    model: selectedModel,
    messages: openAiChatMessagesFromUiMessages(
      prepared.systemText,
      prepared.messages,
      picked.model,
      includeHistoryReasoning,
      requireEmptyStreamReasoning,
    ),
    temperature: allowStreamSampling ? assistant.temperature ?? undefined : undefined,
    top_p: allowStreamSampling ? assistant.topP ?? undefined : undefined,
    // 上限字段名走统一请求方言（与非流式路径同一行注释所指）。
    ...(assistant.maxTokens != null ? { [openAiMaxTokensField(hostOfProvider(providerItem))]: assistant.maxTokens } : {}),
    ...(providerItem.type === "openai" ? { modalities: openAiChatCompletionsModalities(picked.model, providerItem) } : {}),
    ...encodedStreamReasoning.payload,
    tools: tools.length ? tools : undefined,
    tool_choice: tools.length ? "auto" : undefined,
    ...(providerItem.promptCacheKey === true ? { prompt_cache_key: conversation.id } : {}),
    ...(openRouterSessionId ? { session_id: openRouterSessionId } : {}),
    stream: true,
    stream_options: hostOfProvider(providerItem) === "api.mistral.ai" ? undefined : { include_usage: true },
  }), assistant, picked.model);
  return fetchOpenAiTextStreaming(url, headers, body, providerItem, assistant, hooks, ctx.signal);
}
