// model-providers/checks.ts — Provider 连通性测试、模型列表与余额拉取
// 纪律：纯搬迁自 server.ts（阶段 5.3a），行为不变。依赖注入见 imports；不反向依赖 ../server。

import { updateSettings } from "../app-config";
import { fetchWithTimeout, readWithIdleTimeout } from "../foundation/net";
import { balanceEndpointOf, balanceValueOf, ParseError } from "./usage/balance-endpoint";
import { usageFetchJsonIn } from "./usage/http";
import { capturePassiveProviderUsageHeaders } from "./usage/passive-headers";
import { balanceAxisSupportedFor } from "./usage/probe-meta";
import type { Assistant, Model, Provider } from "../foundation/types";
import { state } from "../persistence/json-store";
import { addLog } from "../api/logs";
import { findAssistant } from "../assistants";
import { applyCustomBody, effectiveProviderForModel, jsonBody, normalizeFetchedModels, applyRequestHeaders, providerCustomHeaderRecords, providerTestCorePassed, providerTestModel, resolveModelsEndpointCandidates, textBody } from "./index";
import {
  canNegotiateClaudeBearer,
  cleanProviderApiKey,
  fetchClaudeMessagesWithBearerFallback,
  hasAuthorizationHeader,
  toClaudeBearerOnlyHeaders,
} from "./claude-auth";
import {
  applyShaping,
  discoverOAuthProviderModels,
  forceRefreshProviderAuthForProvider,
  isOAuthProvider,
  resolveProviderAuthForProvider,
  shapingFor,
} from "./auth";
import { hostOfProvider } from "../inference-engine/message-builder";
import { deltaReasoningContent, deltaTextContent, modelsDevCache, parseSseChunks, responseEventToDelta, upstreamHttpError } from "../inference-engine/providers";
import { internalOutputCap } from "./model-limits";
import { isUnclaimedDisplayName, officialDisplayNameFor } from "./display-names";

/** 连通性测试的输出预算(我们的探测,不是用户的选择;经 internalOutputCap 收进模型上限)。 */
const PROVIDER_TEST_OUTPUT_TOKENS = 4096;

/** 消息端点 URL。baseUrlOverride:订阅供应商凭据派生的 baseUrl 接力(Copilot 的
 *  toAuth().baseUrl 由 access token 的 proxy-ep / 企业域名推导,可能与预置默认不同)。 */
export function endpointFor(providerItem: Provider, baseUrlOverride?: string) {
  const base = (baseUrlOverride?.trim() || providerItem.baseUrl).replace(/\/+$/, "");
  if (providerItem.type === "openai") {
    // responsesPath 留空回落 /responses(对齐安卓 §2.3,适配 Azure/网关非标准路径)。
    return providerItem.useResponseApi
      ? `${base}${providerItem.responsesPath?.trim() || "/responses"}`
      : `${base}${providerItem.chatCompletionsPath || "/chat/completions"}`;
  }
  // claude 拼接标准化(A):剥尾部 /v1 再拼全路径 /v1/messages——与 pi 引擎 piBaseUrlFor
  // 同款归一化,用户填 https://api.anthropic.com 或 .../v1 都能工作。此前 `${base}/messages`
  // 要求 baseUrl 必须带 /v1,漏填即 404,且同一配置工作区(pi 剥 /v1 由 SDK 拼)能跑、
  // 聊天挂——引擎间行为分歧。设置页 Base URL 预览(settings/providers/common.ts endpointPreview)同步同款规则。
  if (providerItem.type === "claude") return `${base.replace(/\/v1$/, "")}/v1/messages`;
  return `${base}/models/{model}:generateContent`;
}

/** 订阅供应商的凭据解析:oauth 轨走 resolveProviderAuthForProvider(锁内刷新),
 *  apiKey 轨保持原 providerHeaders(行为逐字节不变)。返回扁平 headers 供注入。
 *  供应商级自定义请求头(#1952 三层链的最底层)在这里叠加——models/balance 是仅有的
 *  两条不经 applyRequestHeaders 汇聚函数的出线路,安卓的 listModels/getBalance 同样
 *  带 providerSetting.customHeaders。导出供 usage/ 探针体系复用同一凭据链。 */
export async function headersForProvider(providerItem: Provider): Promise<Record<string, string>> {
  const resolved = await resolveProviderAuthForProvider(providerItem);
  const headers: Record<string, string> = { ...resolved.headers };
  for (const header of providerCustomHeaderRecords(providerItem)) {
    const name = String(header.name ?? header.key ?? "").trim();
    if (name) headers[name] = String(header.value ?? "");
  }
  return headers;
}

/** 官方显示名填充:对未认领(displayName === modelId)的行查 models.dev 官方名。
 *  前端收到的列表第一帧即规整(启发式兜底在渲染层),这里让保存落库的也是官方真值,
 *  两层各司其职(见 display-names.ts 头注的分层契约)。缓存未加载时静默跳过——
 *  启动窗口期的列表先以启发式形态展示,随后的启动回填会把官方名补上。 */
function applyOfficialDisplayNames(providerItem: Provider, models: Model[]): Model[] {
  if (!modelsDevCache) return models;
  const host = hostOfProvider(providerItem);
  return models.map((modelItem) =>
    isUnclaimedDisplayName(modelItem)
      ? { ...modelItem, displayName: officialDisplayNameFor(modelsDevCache, host, modelItem.modelId) ?? modelItem.displayName }
      : modelItem,
  );
}

export async function fetchProviderModels(providerItem: Provider) {
  // 订阅供应商:已登录且登记了官方模型发现端点的 flow(如 ChatGPT / ChatGPT Codex)优先探测上游账号实时模型
  // 并与随包目录求并集(Issue #71),失败静默回退随包目录;无模型列表端点的 flow(Kimi Code 等)及未登录态零网络直返随包目录。
  if (isOAuthProvider(providerItem)) {
    const discovered = await discoverOAuthProviderModels(providerItem);
    return {
      ...discovered,
      models: applyOfficialDisplayNames(providerItem, discovered.models),
    };
  }
  const candidates = resolveModelsEndpointCandidates(providerItem.type, providerItem.baseUrl);
  const started = Date.now();
  const baseHeaders = await headersForProvider(providerItem);
  const cleanedKey = cleanProviderApiKey(providerItem.apiKey);

  let endpoint = candidates[0]!.endpoint;
  let usedHeaders: Record<string, string> = { ...baseHeaders };
  let response!: Response;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    endpoint = candidate.endpoint;
    const preferBearer =
      candidate.requiresBearerAuth &&
      providerItem.type === "claude" &&
      providerItem.authMode !== "oauth" &&
      !hasAuthorizationHeader(baseHeaders) &&
      cleanedKey.length > 0;
    usedHeaders = preferBearer ? toClaudeBearerOnlyHeaders(baseHeaders, cleanedKey) : { ...baseHeaders };

    try {
      response = await fetchWithTimeout(endpoint, { headers: usedHeaders });
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: false,
        status: 0,
        kind: "provider:models",
        durationMs: Date.now() - started,
        method: "GET",
        requestHeaders: usedHeaders,
        error: detail,
      });
      throw new Error(`获取模型列表失败：请求未能发送到供应商。\n${detail}\n\n请检查 Base URL、API Key、代理、防火墙或供应商服务状态。`);
    }

    // 第三方 Claude 中转站（OpenAI 路由中间件系网关、OneAPI 衍生站等）常把 /v1/models 挂在 OpenAI Bearer 路由下，
    // 仅发 x-api-key 会报 401「未提供令牌」。非官方域且非 sk-ant- 密钥遇 401/403 时自动改发纯 Bearer 重试一次。
    if (
      (response.status === 401 || response.status === 403) &&
      !preferBearer &&
      canNegotiateClaudeBearer(providerItem, baseHeaders)
    ) {
      response.body?.cancel().catch(() => {
        // 已关闭的响应体 cancel 可能抛错，安全忽略。
      });
      usedHeaders = toClaudeBearerOnlyHeaders(baseHeaders, cleanedKey);
      try {
        response = await fetchWithTimeout(endpoint, { headers: usedHeaders });
      } catch (err) {
        const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        addLog({
          providerId: providerItem.id,
          providerName: providerItem.name,
          url: endpoint,
          ok: false,
          status: 0,
          kind: "provider:models",
          durationMs: Date.now() - started,
          method: "GET",
          requestHeaders: usedHeaders,
          error: detail,
        });
        throw new Error(`获取模型列表失败：请求未能发送到供应商。\n${detail}\n\n请检查 Base URL、API Key、代理、防火墙或供应商服务状态。`);
      }
    }

    if (response.ok) break;

    if ((response.status === 404 || response.status === 405) && i < candidates.length - 1) {
      response.body?.cancel().catch(() => {
        // 丢弃 404/405 响应体，继续尝试下一个剥离兼容子路径后的候选端点。
      });
      continue;
    }
    break;
  }

  const text = await response.text();
  let raw: any = {};
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    raw = { text };
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url: endpoint,
    ok: response.ok,
    status: response.status,
    kind: "provider:models",
    durationMs: Date.now() - started,
    method: "GET",
    requestHeaders: usedHeaders,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  if (!response.ok) {
    if (response.status === 404 && providerItem.models.length > 0) {
      return {
        endpoint,
        models: providerItem.models,
        preview: `The provider did not expose a model-list endpoint at ${endpoint}; using the configured local model templates.`,
      };
    }
    // B:404 形态诊断——报文带最终 URL(模型列表 404 是 Base URL 形态错误的高频信号)。
    throw upstreamHttpError(providerItem, endpoint, response.status, text || response.statusText);
  }
  return { endpoint, models: applyOfficialDisplayNames(providerItem, normalizeFetchedModels(providerItem, raw)), preview: textBody(text) };
}

/** 余额专用密钥(#balanceApiKey)覆盖:供应商的余额接口要求与聊天不同的凭据时
 *  (如 OpenRouter 的 Management Key——推理 key 查 /credits 必 403,管理密钥又不能做
 *  推理,两把钥匙互斥),非空则覆盖标准鉴权头。仅余额出线路调用:模型列表/连通性测试
 *  仍用主 apiKey(管理类密钥调不了推理端点,反之亦然)。openai 型余额的鉴权头恒为
 *  Authorization: Bearer(providerHeaders),故只覆盖这一头。纯函数,导出供行为锁测试。 */
export function applyBalanceApiKeyOverride(providerItem: Provider, headers: Record<string, string>): void {
  const key = cleanProviderApiKey(providerItem.balanceApiKey).trim();
  if (key) headers.Authorization = `Bearer ${key}`;
}

/** 余额/自定义接口通用鉴权头补全：
 *  1) 先应用 balanceApiKey 覆盖（若有）；
 *  2) 对非 OpenAI 格式（Claude 仅带 x-api-key、Google 仅带 x-goog-api-key）自动补齐
 *     Authorization: Bearer <apiKey>（若自定义头未显式设置 Authorization），
 *     解除全协议查账限制。 */
export function ensureUsageAuthHeaders(providerItem: Provider, headers: Record<string, string>): void {
  applyBalanceApiKeyOverride(providerItem, headers);
  if (providerItem.authMode === "oauth") return;
  const hasAuthHeader = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
  if (hasAuthHeader) return;
  const apiKey = cleanProviderApiKey(providerItem.apiKey).trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
}

export async function fetchProviderBalance(providerItem: Provider) {
  const option = providerItem.balanceOption ?? { enabled: false, apiPath: "", resultPath: "" };
  if (!option.enabled) throw new Error("余额查询未启用");
  if (!balanceAxisSupportedFor(providerItem)) throw new Error("订阅供应商不支持自定义余额接口");
  const apiPath = String(option.apiPath ?? "").trim();
  if (!apiPath) throw new Error("余额 API Path 为空");
  const endpoint = balanceEndpointOf(providerItem.baseUrl, apiPath);
  const headers = await headersForProvider(providerItem);
  ensureUsageAuthHeaders(providerItem, headers);
  // 统一复用 usage/http 出站层（redirect:"error" 防凭据泄露、1 MiB 体量上限、不污染模型统计）。
  const response = await usageFetchJsonIn(providerItem, endpoint, { headers, logKind: "provider:balance" });
  if (!response.ok) {
    throw new Error(`余额查询失败：${response.status} ${response.text.slice(0, 500) || ""}`.trim());
  }
  const raw = response.json ?? { text: response.text };
  // 余额取值走表达式 DSL（对齐 APP JsonExpression）：支持路径 a.b / a[0] 与 + - * / ++ 运算。
  const resultPath = String(option.resultPath ?? "").trim();
  let value: string;
  try {
    value = balanceValueOf(resultPath, raw);
  } catch (err) {
    if (err instanceof ParseError) throw new Error(`余额结果路径表达式无效：${resultPath || "(空)"}（${err.message}）`);
    throw err;
  }
  // 数值一律两位小数展示；取不到值（空串）视为路径没命中，报错引导用户检查。
  const numeric = Number(value);
  const formatted = value.trim() !== "" && Number.isFinite(numeric) ? numeric.toFixed(2) : value.trim();
  if (!formatted) throw new Error(`余额结果路径没有取到值：${resultPath || "(root)"}`);
  return { status: "ok", endpoint, value: formatted, preview: textBody(response.text) };
}

function providerTestAssistant(modelItem?: Model): Assistant {
  return {
    ...findAssistant(state.settings.assistants, state.settings.assistantId),
    systemPrompt: "",
    temperature: null,
    topP: null,
    maxTokens: null,
    reasoningLevel: "off",
    customHeaders: [],
    customBodies: [],
    chatModelId: modelItem?.id ?? null,
  } as Assistant;
}

function providerTestPayload(
  providerItem: Provider,
  mode: "non_stream" | "stream" | "tools",
  selectedModel: string,
  baseUrlOverride?: string,
  forceStreamWire = false,
) {
  const streamWire = mode === "stream" || forceStreamWire;
  if (providerItem.type === "google") {
    const body: any = {
      contents: [{ role: "user", parts: [{ text: mode === "tools" ? "Use the get_current_time tool." : "hello" }] }],
      systemInstruction: { parts: [{ text: "You are a helpful assistant" }] },
    };
    if (mode === "tools") {
      body.tools = [{ functionDeclarations: [{ name: "get_current_time", description: "Get the current date and time.", parameters: { type: "object", properties: {} } }] }];
    }
    const suffix = streamWire ? "streamGenerateContent?alt=sse" : "generateContent";
    return { url: `${(baseUrlOverride?.trim() || providerItem.baseUrl).replace(/\/+$/, "")}/models/${selectedModel}:${suffix}`, body };
  }
  if (providerItem.type === "claude") {
    const body: any = {
      model: selectedModel,
      // Anthropic 协议 max_tokens 必填。连通性测试只要一句 "hello",4096 是我们给这个
      // 探测定的预算(不是用户的选择)——经 internalOutputCap 收进模型真实上限,否则对
      // 输出上限低于 4096 的模型(目录里有 cohere command-r 系 4000)测试会假失败。
      max_tokens: internalOutputCap(modelsDevCache, providerItem, selectedModel, PROVIDER_TEST_OUTPUT_TOKENS),
      stream: streamWire,
      system: "You are a helpful assistant",
      messages: [{ role: "user", content: mode === "tools" ? "Use the get_current_time tool." : "hello" }],
    };
    if (mode === "tools") {
      body.tools = [{ name: "get_current_time", description: "Get the current date and time.", input_schema: { type: "object", properties: {} } }];
      body.tool_choice = { type: "tool", name: "get_current_time" };
    }
    return { url: endpointFor(providerItem, baseUrlOverride), body };
  }
  if (providerItem.useResponseApi) {
    const body: any = {
      model: selectedModel,
      input: [
        { role: "system", content: "You are a helpful assistant" },
        { role: "user", content: mode === "tools" ? "Use the get_current_time tool." : "hello" },
      ],
      stream: streamWire,
      store: false,
    };
    if (mode === "tools") {
      body.tools = [{ type: "function", name: "get_current_time", description: "Get the current date and time.", parameters: { type: "object", properties: {} } }];
      body.tool_choice = { type: "function", name: "get_current_time" };
    }
    return { url: endpointFor(providerItem, baseUrlOverride), body };
  }
  const body: any = {
    model: selectedModel,
    messages: [
      { role: "system", content: "You are a helpful assistant" },
      { role: "user", content: mode === "tools" ? "Use the get_current_time tool." : "hello" },
    ],
    stream: streamWire,
  };
  if (streamWire && hostOfProvider(providerItem) !== "api.mistral.ai") body.stream_options = { include_usage: true };
  if (mode === "tools") {
    body.tools = [{ type: "function", function: { name: "get_current_time", description: "Get the current date and time.", parameters: { type: "object", properties: {} } } }];
    // Use `"auto"` to match the live request path (conversations/orchestrator.ts) and the Android client
    // (which never sets tool_choice at all — same as auto by default). The previous shape
    // `{ type: "function", function: { name: ... } }` is the OpenAI "force this specific
    // function" format; Deepseek's API doesn't reliably emit standard tool_calls deltas
    // for that form when streaming, so the test would falsely fail. The user prompt
    // ("Use the get_current_time tool.") is explicit enough that any well-behaved model
    // will call the tool under "auto" mode.
    body.tool_choice = "auto";
  }
  return { url: endpointFor(providerItem, baseUrlOverride), body };
}

async function readProviderTestStream(response: Response, providerItem: Provider) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let buffer = "";
  let preview = "";
  let sawEvent = false;
  const appendPreview = (text: string) => {
    if (!text) return;
    preview += text;
    if (preview.length > 6000) preview = `${preview.slice(0, 6000)}...`;
  };
  // 120s between upstream chunks before declaring the connection dead. Was 10 minutes;
  // dropped to 2 minutes so a half-open TCP / Cloudflare hiccup releases the connection
  // (and its slot in the frontend's 6-per-host pool) much faster. Reasoning models can
  // pause 30+s mid-thought but rarely 2 min — well within tolerance.
  // 专题7:本地 Promise.race 实现去重,改用 foundation/net 的共用包装。
  const readChunk = () =>
    readWithIdleTimeout(() => reader.read(), 120_000, "流式测试超时：2 分钟内没有收到供应商的 SSE 数据");
  const consumePayload = (payload: string) => {
    if (!payload || payload === "[DONE]") return;
    sawEvent = true;
    try {
      const raw = JSON.parse(payload);
      if (providerItem.type === "google") {
        appendPreview(String(raw.candidates?.[0]?.content?.parts?.[0]?.text ?? ""));
        return;
      }
      if (providerItem.type === "claude") {
        appendPreview(String(raw.delta?.text ?? raw.content_block?.text ?? raw.message?.content?.[0]?.text ?? ""));
        return;
      }
      const delta = raw.choices?.[0]?.delta ?? raw.choices?.[0]?.message ?? responseEventToDelta(raw) ?? {};
      const text = deltaTextContent(delta);
      const reasoning = deltaReasoningContent(delta);
      if (text) appendPreview(text);
      else if (reasoning) appendPreview(`[reasoning] ${reasoning}`);
      else if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        const names = delta.tool_calls
          .map((call: any) => String(call?.function?.name ?? "").trim())
          .filter(Boolean)
          .join(", ");
        appendPreview(names ? `[tool_calls] ${names}` : "[tool_calls]");
      } else if (raw.usage) {
        appendPreview("[usage]");
      }
    } catch {
      appendPreview(payload);
    }
  };
  try {
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\n\n+/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        for (const payload of parseSseChunks(part)) consumePayload(payload);
      }
      if (sawEvent) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed by the provider.
    }
  }
  for (const payload of parseSseChunks(buffer)) consumePayload(payload);
  return preview.trim() || (sawEvent ? "已收到流式事件" : "已建立流式连接，供应商未返回可解析内容");
}

export async function runProviderCheck(providerItem: Provider, mode: "non_stream" | "stream" | "tools", selectedModel: string, fetchedModels: Model[] = []) {
  const modelItem = providerTestModel(providerItem, selectedModel, fetchedModels);
  const effectiveProvider = effectiveProviderForModel(providerItem, modelItem);
  const assistant = providerTestAssistant(modelItem);
  const started = Date.now();
  const isStreamingOnly =
    effectiveProvider.authMode === "oauth" &&
    effectiveProvider.oauth != null &&
    shapingFor(effectiveProvider.oauth.flow).streamingOnly === true;
  const useStreamWire = mode === "stream" || isStreamingOnly;

  const buildAttempt = (resolved: Awaited<ReturnType<typeof resolveProviderAuthForProvider>>, currentOAuth = effectiveProvider.oauth) => {
    const { url, body: rawBody } = providerTestPayload(
      effectiveProvider,
      mode,
      selectedModel,
      resolved.baseUrl,
      isStreamingOnly,
    );
    const body = applyCustomBody(rawBody, assistant, modelItem);
    const headers = applyRequestHeaders(
      {
        "Content-Type": "application/json",
        ...(useStreamWire ? { Accept: "text/event-stream" } : {}),
        ...resolved.headers,
      },
      assistant,
      effectiveProvider,
      modelItem,
    );
    if (effectiveProvider.authMode === "oauth" && currentOAuth) {
      applyShaping(currentOAuth.flow, headers, body, currentOAuth.credential);
    }
    return { url, body, headers };
  };

  // 先解析凭据(可能触发锁内刷新)再拼 URL:订阅供应商的 baseUrl 可能由凭证派生(Copilot)。
  const resolved = await resolveProviderAuthForProvider(effectiveProvider);
  let { url, body, headers } = buildAttempt(resolved);
  let response: Response;
  let usedHeaders = headers;

  const dispatchOnce = async (reqUrl: string, reqHeaders: Record<string, string>, reqBody: Record<string, any>) => {
    if (effectiveProvider.type === "claude") {
      return await fetchClaudeMessagesWithBearerFallback(effectiveProvider, reqHeaders, (effectiveHeaders) =>
        fetchWithTimeout(reqUrl, {
          method: "POST",
          headers: effectiveHeaders,
          body: JSON.stringify(reqBody),
          timeoutMs: useStreamWire ? 300_000 : 60_000,
        }),
      );
    }
    const res = await fetchWithTimeout(reqUrl, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(reqBody),
      // 流式测试响应体可合法慢速产出(下游另有 120s 空闲超时),总时长给 300s 上限;
      // 非流式/工具测试 60s 足够。
      timeoutMs: useStreamWire ? 300_000 : 60_000,
    });
    return { response: res, usedHeaders: reqHeaders };
  };

  try {
    const first = await dispatchOnce(url, headers, body);
    response = first.response;
    usedHeaders = first.usedHeaders;

    const storedProvider = state?.settings?.providers?.find((item) => item.id === providerItem.id);
    if (
      response.status === 401 &&
      effectiveProvider.authMode === "oauth" &&
      effectiveProvider.oauth != null &&
      storedProvider?.oauth != null
    ) {
      const failedToken = resolved.headers.Authorization?.replace(/^Bearer\s+/i, "").trim();
      response.body?.cancel().catch(() => {});
      try {
        const refreshedAuth = await forceRefreshProviderAuthForProvider(effectiveProvider, {
          failedAccessToken: failedToken,
        });
        const latestStored = state?.settings?.providers?.find((item) => item.id === providerItem.id);
        const rebuilt = buildAttempt(refreshedAuth, latestStored?.oauth ?? effectiveProvider.oauth);
        url = rebuilt.url;
        body = rebuilt.body;
        headers = rebuilt.headers;
        const retried = await dispatchOnce(url, headers, body);
        response = retried.response;
        usedHeaders = retried.usedHeaders;
      } catch {
        // 刷新失败维持 401 诊断返回
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: false,
      status: 0,
      kind: `provider:test:${mode}`,
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: usedHeaders,
      requestBody: jsonBody(body),
      responseBody: "",
      error: detail,
    });
    return {
      mode,
      ok: false,
      status: 0,
      endpoint: url,
      preview: `请求未能发送到供应商。\n${detail}\n\n请检查 Base URL、API 路径、代理、防火墙、证书或供应商服务状态。`,
    };
  }
  let text = "";
  if (response.ok) {
    capturePassiveProviderUsageHeaders(providerItem, response.headers);
  }
  try {
    text = useStreamWire && response.ok ? await readProviderTestStream(response, effectiveProvider) : await response.text();
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url,
      ok: false,
      status: response.status,
      kind: `provider:test:${mode}`,
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: usedHeaders,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(body),
      responseBody: textBody(text),
      error: detail,
    });
    return {
      mode,
      ok: false,
      status: response.status,
      endpoint: url,
      preview: `供应商已建立连接，但流式读取失败。\n${detail}`,
    };
  }
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url,
    ok: response.ok,
    status: response.status,
    kind: `provider:test:${mode}`,
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: usedHeaders,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  return {
    mode,
    ok: response.ok,
    status: response.status,
    endpoint: url,
    preview: textBody(text || (useStreamWire && response.ok ? "流式测试已收到事件" : "")),
  };
}

/** 全面审查 R5-3:凭据/端点字段是否变更。变更即旧测试结论失效——settings/provider 保存
 *  时撤销 testPassed;markProviderTestResult 落章前复核(测试飞行期间用户改了配置,
 *  结论属于旧配置,不能给新配置盖章)。
 *  balanceApiKey 刻意不参与:它是余额出线路的专用密钥,不影响任何聊天/模型列表连通性,
 *  改它不该撤销连通性结论(与 fields 里的 apiKey 不同,那个是全链路凭据)。
 *  订阅供应商:oauth 凭证本身变化(注销/刷新轮换)也视为凭据变更;登录(从无到有)是赋能
 *  而非配置退化,不撤销测试——旧配置若已验证,获得凭证后更有能力通过,结论仍成立。 */
export function providerAuthChanged(prev: Provider, next: Provider): boolean {
  const fields = ["type", "apiKey", "baseUrl", "chatCompletionsPath"] as const;
  if (fields.some((key) => String(prev[key] ?? "") !== String(next[key] ?? ""))) return true;
  if ((prev.useResponseApi === true) !== (next.useResponseApi === true)) return true;
  // 供应商级自定义请求头参与真实请求(#1952):变了则旧测试结论不再描述当前配置。
  // 浅比较即可——条目是 {name,value} 平面对象,编辑器整行替换。
  const headerKey = (list: unknown) => JSON.stringify(Array.isArray(list) ? list : []);
  if (headerKey(prev.customHeaders) !== headerKey(next.customHeaders)) return true;
  // oauth 凭据判同:注销(从有到无)或轮换(都有但 refresh 变)算变更;登录(从无到有)不算。
  const prevRefresh = prev.oauth?.credential?.refresh;
  const nextRefresh = next.oauth?.credential?.refresh;
  const prevHas = prev.oauth != null;
  const nextHas = next.oauth != null;
  if (prevHas && !nextHas) return true;
  if (prevHas && nextHas && prevRefresh !== nextRefresh) return true;
  return false;
}

export function markProviderTestResult(providerItem: Provider, checks: Array<{ mode: string; ok: boolean }>) {
  if (!providerTestCorePassed(checks)) return;
  updateSettings({
    ...state.settings,
    providers: state.settings.providers.map((item) =>
      // R5-3:providerItem 是测试开始时的快照;凭据/端点已被用户改动 → 不盖章。
      item.id === providerItem.id && !providerAuthChanged(item, providerItem)
        ? { ...item, testPassed: true, testPassedAt: Date.now() }
        : item,
    ),
  });
}
