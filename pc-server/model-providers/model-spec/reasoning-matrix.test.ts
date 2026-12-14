// model-providers/model-spec/reasoning-matrix.test.ts
// 四维笛卡尔组合回归矩阵：
//   维度 1（引擎模式）：Chat 对话模式 vs Workspace (pi) 工作区 onPayload 整形（字节级同源平价）
//   维度 2（供应商形态）：一线官方端点 × 云厂商托管 × 聚合网关 × 未知第三方透传中转
//   维度 3（传输协议）：OpenAI Chat × OpenAI Responses × Anthropic Messages × Google Gemini / Interactions
//   维度 4（模型代际 × 7 级思考强度 × 采样策略 × 多轮工具思考回放 × HTTP 400 单次自愈）

import { describe, expect, test } from "bun:test";
import type { Api, Model as PiModel } from "../../../pi/packages/ai/src/types.ts";
import type { Assistant, Message, Model, Provider } from "../../foundation/types";
import { message } from "../../foundation/utils";
import { modelGrantFor } from "../../engines/model-grant";
import {
  claudeThinkingPayload,
  googleGenerationConfig,
  isModelAllowTemperature,
  openAiChatMessagesFromUiMessages,
  reasoningPayloadForProvider,
  responseApiIncludeForProvider,
  responseApiReasoningForProvider,
} from "../../inference-engine/message-builder";
import { buildInteractionsRequestBody } from "../../inference-engine/interactions";
import { compactAssistantToolMessage } from "../../inference-engine/providers";
import { mapGrantToPi, shapePiOutboundPayload } from "../../pi-engine/model-bridge";
import { model as makeModel, provider as makeProvider } from "../index";
import {
  applyReasoningToBody,
  applySamplingToBody,
  resolveModelSpec,
  stripRejectedReasoningParamsFromBody,
  withReasoningParamFallback,
} from "./index";

function mkProvider(
  baseUrl: string,
  opts: Partial<Provider> = {},
): Provider {
  return makeProvider({
    id: opts.id ?? "p-matrix",
    name: opts.name ?? "MatrixProvider",
    baseUrl,
    apiKey: "sk-matrix",
    type: opts.type ?? "openai",
    ...opts,
  });
}

function mkReasoningModel(modelId: string, extra: Partial<Model> = {}): Model {
  const base = makeModel(modelId);
  if (!base.abilities.includes("REASONING")) base.abilities.push("REASONING");
  return { ...base, ...extra };
}

function mkPiModel(p: Provider, m: Model): PiModel<Api> {
  const api: Api =
    p.type === "claude"
      ? "anthropic-messages"
      : p.type === "google"
        ? "google-generative-ai"
        : p.useResponseApi
          ? "openai-responses"
          : "openai-completions";
  return {
    id: m.modelId,
    name: m.displayName || m.modelId,
    api,
    provider: p.id,
    baseUrl: p.type === "claude" ? p.baseUrl.replace(/\/v1\/?$/, "") : p.baseUrl,
    reasoning: m.abilities.includes("REASONING"),
    input: m.inputModalities.includes("IMAGE") ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 256_000,
    maxTokens: 64_000,
  } as PiModel<Api>;
}

const LEVELS = ["off", "auto", "low", "medium", "high", "xhigh", "max"] as const;

describe("四维矩阵 1: Chat 与 Workspace (pi onPayload) 跨渠道 × 跨协议 × 全挡位字节级同源平价", () => {
  test("OpenAI Chat Completions 矩阵：11 类主机 × 代表模型 × 7 挡位在两引擎产出完全相同的思考与采样字段", () => {
    const cases: Array<{ name: string; provider: Provider; model: Model }> = [
      { name: "OpenAI 官方 GPT-5.6", provider: mkProvider("https://api.openai.com/v1"), model: mkReasoningModel("gpt-5.6") },
      { name: "OpenAI 官方 GPT-5.2 (四挡上限 xhigh)", provider: mkProvider("https://api.openai.com/v1"), model: mkReasoningModel("gpt-5.2") },
      { name: "OpenAI 官方 o3 (三挡不可关+禁温度)", provider: mkProvider("https://api.openai.com/v1"), model: mkReasoningModel("o3") },
      { name: "Moonshot Kimi K3 (窄枚举不可关)", provider: mkProvider("https://api.moonshot.cn/v1"), model: mkReasoningModel("kimi-k3") },
      { name: "Moonshot Kimi K2.7-Code (常驻思考不发参)", provider: mkProvider("https://api.moonshot.cn/v1"), model: mkReasoningModel("kimi-k2.7-code") },
      { name: "Moonshot Kimi K2.6 (keep:all)", provider: mkProvider("https://api.moonshot.cn/v1"), model: mkReasoningModel("kimi-k2.6") },
      { name: "Kimi Code OpenAI 通道 kimi-for-coding", provider: mkProvider("https://api.kimi.com/coding/v1"), model: mkReasoningModel("kimi-for-coding") },
      { name: "智谱官方 GLM-5.3-Flash", provider: mkProvider("https://open.bigmodel.cn/api/paas/v4"), model: mkReasoningModel("glm-5.3-flash") },
      { name: "智谱官方 GLM-5.2", provider: mkProvider("https://open.bigmodel.cn/api/paas/v4"), model: mkReasoningModel("glm-5.2") },
      { name: "智谱官方 GLM-4.7 (强制思考无 effort)", provider: mkProvider("https://open.bigmodel.cn/api/paas/v4"), model: mkReasoningModel("glm-4.7") },
      { name: "DeepSeek 官方 V4 (xhigh→high, max→max)", provider: mkProvider("https://api.deepseek.com/v1"), model: mkReasoningModel("deepseek-v4") },
      { name: "阿里云百炼 Qwen3.8-Max (三挡 effort)", provider: mkProvider("https://dashscope.aliyuncs.com/compatible-mode/v1"), model: mkReasoningModel("qwen3.8-max") },
      { name: "阿里云百炼直供 Kimi K3", provider: mkProvider("https://dashscope.aliyuncs.com/compatible-mode/v1"), model: mkReasoningModel("kimi-k3") },
      { name: "阿里云百炼 Qwen3-Max (budget)", provider: mkProvider("https://dashscope.aliyuncs.com/compatible-mode/v1"), model: mkReasoningModel("qwen3-max") },
      { name: "SiliconFlow DeepSeek-V4", provider: mkProvider("https://api.siliconflow.cn/v1"), model: mkReasoningModel("Pro/deepseek-ai/DeepSeek-V4-Pro") },
      { name: "SiliconFlow 未曾硬编码的新推理模型 Qwen3.6-Thinking", provider: mkProvider("https://api.siliconflow.cn/v1"), model: mkReasoningModel("Qwen/Qwen3-235B-A22B-Thinking-2507") },
      { name: "火山方舟 Doubao Seed 2.0", provider: mkProvider("https://ark.cn-beijing.volces.com/api/v3"), model: mkReasoningModel("doubao-seed-2-0-pro-260215") },
      { name: "小米官方 MiMo-V2-Pro (纯开关)", provider: mkProvider("https://api.xiaomimimo.com/v1"), model: mkReasoningModel("mimo-v2-pro") },
      { name: "OpenRouter 聚合网关", provider: mkProvider("https://openrouter.ai/api/v1"), model: mkReasoningModel("z-ai/glm-5.3-flash") },
      { name: "未知中转站 + Kimi K3", provider: mkProvider("https://api.packy-relay.example.com/v1"), model: mkReasoningModel("kimi-k3") },
      { name: "未知中转站 + Gemini 3.5 Flash", provider: mkProvider("https://api.packy-relay.example.com/v1"), model: mkReasoningModel("gemini-3.5-flash") },
      { name: "未知中转站 + 未知 Day-0 推理模型", provider: mkProvider("https://api.packy-relay.example.com/v1"), model: mkReasoningModel("brand-new-reasoner-x1") },
    ];

    for (const { name, provider, model } of cases) {
      const spec = resolveModelSpec(null, provider, model);
      const piModel = mkPiModel(provider, model);
      const grant = modelGrantFor(provider, model);
      expect(grant, name).not.toBeNull();
      expect(mapGrantToPi(grant!).ok, name).toBe(true);

      for (const level of LEVELS) {
        // Chat 侧构造
        const chatBody: Record<string, unknown> = {
          model: model.modelId,
          messages: [{ role: "user", content: "hi" }],
          temperature: 0.7,
          top_p: 0.9,
          ...reasoningPayloadForProvider(provider, model, level),
        };
        if (!isModelAllowTemperature(model, provider, level)) {
          delete chatBody.temperature;
          delete chatBody.top_p;
        }

        // Workspace pi 侧模拟：pi 默认把 auto 变成 medium 塞进请求体，再过 shapePiOutboundPayload
        const piSimulatedRaw: Record<string, unknown> = {
          model: model.modelId,
          messages: [{ role: "user", content: "hi" }],
          temperature: 0.7,
          top_p: 0.9,
          reasoning_effort: level === "auto" ? "medium" : level,
        };
        const piShaped = shapePiOutboundPayload(piSimulatedRaw, piModel, spec, level, true) as Record<string, unknown>;

        expect(piShaped, `${name} @ level=${level}`).toEqual(chatBody);
      }
    }
  });

  test("OpenAI Responses 矩阵：官方端点保留 summary/encrypted_content，第三方中转与火山/xAI 彻底剥离防 400，auto 非破坏性对齐", () => {
    const official = mkProvider("https://api.openai.com/v1", { useResponseApi: true });
    const relay = mkProvider("https://api.opendesign.example.com/v1", { useResponseApi: true });
    const ark = mkProvider("https://ark.cn-beijing.volces.com/api/v3", { useResponseApi: true });
    const gpt56 = mkReasoningModel("gpt-5.6");
    const glm53 = mkReasoningModel("GLM-5.3-Flash");

    for (const [label, p, m] of [
      ["OpenAI 官方 GPT-5.6", official, gpt56],
      ["第三方 Responses 中转 GPT-5.6", relay, gpt56],
      ["第三方 Responses 中转 GLM-5.3-Flash", relay, glm53],
      ["火山方舟 Responses GLM-5.3-Flash", ark, glm53],
    ] as const) {
      const spec = resolveModelSpec(null, p, m);
      const piModel = mkPiModel(p, m);
      for (const level of LEVELS) {
        const reasoning = responseApiReasoningForProvider(p, m, level);
        const include = responseApiIncludeForProvider(p, m, level);
        const allowTemp = isModelAllowTemperature(m, p, level);
        const chatBody: Record<string, unknown> = {
          model: m.modelId,
          input: [{ role: "user", content: "hi" }],
          ...(allowTemp ? { temperature: 0.6, top_p: 0.95 } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(include ? { include } : {}),
        };

        // 模拟 pi openai-responses 原始构建（pi 默认恒加 summary:"auto"、effort:"medium" 及 encrypted_content）
        const piRaw: Record<string, unknown> = {
          model: m.modelId,
          input: [{ role: "user", content: "hi" }],
          temperature: 0.6,
          top_p: 0.95,
          reasoning: { effort: "medium", summary: "auto" },
          include: ["reasoning.encrypted_content"],
        };
        const piShaped = shapePiOutboundPayload(piRaw, piModel, spec, level, true) as Record<string, unknown>;
        expect(piShaped, `${label} @ level=${level}`).toEqual(chatBody);
      }
    }
  });

  test("Anthropic Messages 矩阵：Claude ≤4.5 走 budget、4.6 走四挡 adaptive、4.7+/5.x 走五挡且锁温度、Sonnet 5.5 off→between_tools、国内 /anthropic 端点安全隔离", () => {
    const anthropic = mkProvider("https://api.anthropic.com/v1", { type: "claude" });
    const moonshotAnthropic = mkProvider("https://api.moonshot.cn/anthropic", { type: "claude" });
    const zhipuAnthropic = mkProvider("https://open.bigmodel.cn/api/anthropic", { type: "claude" });
    const deepseekAnthropic = mkProvider("https://api.deepseek.com/anthropic", { type: "claude" });

    const cases: Array<{ label: string; provider: Provider; model: Model }> = [
      { label: "Claude Sonnet 4.5 (budget)", provider: anthropic, model: mkReasoningModel("claude-sonnet-4-5") },
      { label: "Claude Opus 4.6 (4-tier adaptive)", provider: anthropic, model: mkReasoningModel("claude-opus-4-6") },
      { label: "Claude Opus 5 (5-tier adaptive, locked temp)", provider: anthropic, model: mkReasoningModel("claude-opus-5") },
      { label: "Claude Sonnet 5.5 (off -> between_tools)", provider: anthropic, model: mkReasoningModel("claude-sonnet-5-5") },
      { label: "Moonshot /anthropic + Kimi K3 (anthropic-effort)", provider: moonshotAnthropic, model: mkReasoningModel("kimi-k3") },
      { label: "智谱 /anthropic + GLM-5.3 (安全基线 anthropic-budget, 不发 adaptive)", provider: zhipuAnthropic, model: mkReasoningModel("glm-5.3") },
      { label: "DeepSeek /anthropic + DeepSeek-V4 (anthropic-effort)", provider: deepseekAnthropic, model: mkReasoningModel("deepseek-v4") },
    ];

    for (const { label, provider, model } of cases) {
      const spec = resolveModelSpec(null, provider, model);
      const piModel = mkPiModel(provider, model);

      for (const level of LEVELS) {
        const allowTemp = isModelAllowTemperature(model, provider, level);
        const chatBody: Record<string, unknown> = {
          model: model.modelId,
          max_tokens: 16_000,
          messages: [{ role: "user", content: "hi" }],
          ...(allowTemp ? { temperature: 0.7 } : {}),
          ...claudeThinkingPayload(model, level, provider, 16_000),
        };

        const piRaw: Record<string, unknown> = {
          model: model.modelId,
          max_tokens: 16_000,
          messages: [{ role: "user", content: "hi" }],
          temperature: 0.7,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
        };
        const piShaped = shapePiOutboundPayload(piRaw, piModel, spec, level, true) as Record<string, unknown>;
        expect(piShaped, `${label} @ level=${level}`).toEqual(chatBody);
      }
    }

    // 专项断言：智谱 /anthropic 绝不发 Claude 专属 adaptive；Claude Sonnet 5.5 off 发 between_tools
    expect(claudeThinkingPayload(mkReasoningModel("glm-5.3"), "high", zhipuAnthropic, 16_000)).toEqual({
      thinking: { type: "enabled", budget_tokens: 8_000 },
    });
    expect(claudeThinkingPayload(mkReasoningModel("claude-sonnet-5-5"), "off", anthropic, 16_000)).toEqual({
      thinking: { type: "between_tools" },
    });
    // 专项断言：auto 挡在两引擎均不强塞 output_config.effort:"medium"
    expect(claudeThinkingPayload(mkReasoningModel("claude-opus-5"), "auto", anthropic, 16_000)).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
    });
  });

  test("Google Gemini generateContent 与 Interactions 矩阵：Gemini 3/4 剥温度 + auto 不强锁 medium + SDK 大写枚举对齐", () => {
    const google = mkProvider("https://generativelanguage.googleapis.com/v1beta", { type: "google" });
    const g3Pro = mkReasoningModel("gemini-3-pro-preview");
    const g35Flash = mkReasoningModel("gemini-3.5-flash");
    const g25Flash = mkReasoningModel("gemini-2.5-flash");

    for (const m of [g3Pro, g35Flash, g25Flash]) {
      const spec = resolveModelSpec(null, google, m);
      const piModel = mkPiModel(google, m);
      for (const level of LEVELS) {
        const assistant = { temperature: 0.8, topP: 0.9, reasoningLevel: level } as unknown as Assistant;
        const chatGenCfg = googleGenerationConfig(m, assistant, google);
        const expectedPiCfg: Record<string, unknown> = structuredClone(chatGenCfg);
        if (
          typeof (expectedPiCfg.thinkingConfig as Record<string, unknown> | undefined)?.thinkingLevel === "string"
        ) {
          (expectedPiCfg.thinkingConfig as Record<string, unknown>).thinkingLevel = String(
            (expectedPiCfg.thinkingConfig as Record<string, unknown>).thinkingLevel,
          ).toUpperCase();
        }

        const piRaw = {
          model: m.modelId,
          contents: [],
          config: {
            temperature: 0.8,
            topP: 0.9,
            thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
          },
        };
        const piShaped = shapePiOutboundPayload(piRaw, piModel, spec, level, true) as { config: Record<string, unknown> };
        expect(piShaped.config, `${m.modelId} @ level=${level}`).toEqual(expectedPiCfg);
      }
    }

    // Interactions API 同样对 Gemini 3/4 自动剥除被锁定的 temperature / top_p
    const interactionsBody = buildInteractionsRequestBody(
      "sys",
      [message("USER", [{ type: "text", text: "hi" }])],
      g35Flash,
      { id: "a", mcpServers: [], temperature: 0.7, topP: 0.9, reasoningLevel: "auto" } as unknown as Assistant,
      [],
      { ...google, useInteractionsApi: true },
    );
    expect(interactionsBody.generation_config).toEqual({ thinking_summaries: "auto" });
  });
});

describe("四维矩阵 2: 交错思考模型 (Interleaved) 多轮工具调用空思考保底回放", () => {
  test("Kimi K3 / GLM-5.3 / DeepSeek-V4 / MiMo 在思考开启且历史 assistant 含 tool_calls 但无思考文本时保底回传 reasoning_content:\"\"", () => {
    const history: Message[] = [
      message("USER", [{ type: "text", text: "查一下天气" }]),
      message("ASSISTANT", [
        // 模型直接发起工具调用、未吐出任何 reasoning 文本
        {
          type: "tool",
          toolCallId: "call_weather_1",
          toolName: "get_weather",
          input: '{"city":"Shanghai"}',
          output: [{ type: "text", text: "22C sunny" }],
          approvalState: { type: "auto" },
        },
        { type: "text", text: "上海今天 22 度晴。" },
      ]),
      message("USER", [{ type: "text", text: "那北京呢？" }]),
    ];

    for (const [baseUrl, modelId] of [
      ["https://api.moonshot.cn/v1", "kimi-k3"],
      ["https://open.bigmodel.cn/api/paas/v4", "glm-5.3-flash"],
      ["https://api.deepseek.com/v1", "deepseek-v4"],
      ["https://api.xiaomimimo.com/v1", "mimo-v2-pro"],
    ] as const) {
      const p = mkProvider(baseUrl);
      const m = mkReasoningModel(modelId);
      const spec = resolveModelSpec(null, p, m);
      expect(spec.replay.requireEmptyReasoningOnToolCall, modelId).toBe(true);

      const wireOn = openAiChatMessagesFromUiMessages("sys", history, m, true, true);
      const toolAssistantTurn = wireOn.find((item) => Array.isArray(item.tool_calls))!;
      expect(toolAssistantTurn.reasoning_content).toBe("");

      // 最终纯文本 assistant 段（无 tool_calls）不强塞多余空串
      const finalAssistantTurn = wireOn.filter((item) => item.role === "assistant").at(-1)!;
      expect("reasoning_content" in finalAssistantTurn).toBe(false);

      // 单轮内工具循环续传 (compactAssistantToolMessage) 同样保底发空串
      const loopTurn = compactAssistantToolMessage("", [{ id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }], "", true);
      expect(loopTurn.reasoning_content).toBe("");
    }

    // 普通非交错模型（如 GPT-4.1）不注入空 reasoning_content
    const gpt41Spec = resolveModelSpec(null, mkProvider("https://api.openai.com/v1"), makeModel("gpt-4.1"));
    expect(gpt41Spec.replay.requireEmptyReasoningOnToolCall).toBe(false);
    const wireNormal = openAiChatMessagesFromUiMessages("sys", history, makeModel("gpt-4.1"), true, false);
    const normalToolTurn = wireNormal.find((item) => Array.isArray(item.tool_calls))!;
    expect("reasoning_content" in normalToolTurn).toBe(false);
  });
});

describe("四维矩阵 3: withReasoningParamFallback HTTP 400 精准单次自愈与非推理错误零误伤", () => {
  test("当未知/老旧中转站对推理控制参数返回 HTTP 400 时，剥离推理字段并单次自动重试成功", async () => {
    const errorPayloads = [
      // OpenAI 标准结构化 param 错误
      JSON.stringify({ error: { message: "Unknown parameter: 'reasoning_effort'.", type: "invalid_request_error", param: "reasoning_effort" } }),
      // FastAPI / vLLM / Pydantic v2 extra_forbidden 错误
      JSON.stringify({ detail: [{ type: "extra_forbidden", loc: ["body", "thinking"], msg: "Extra inputs are not permitted" }] }),
      // Anthropic / 国内网关拒收 adaptive 或 output_config
      JSON.stringify({ error: { type: "invalid_request_error", message: "thinking.type: Input should be 'enabled' or 'disabled', 'adaptive' is not supported" } }),
      // Google Interactions / generateContent fieldViolations
      JSON.stringify({
        error: {
          code: 400,
          message: "Invalid JSON payload received.",
          details: [{ fieldViolations: [{ field: "generationConfig.thinkingConfig.thinkingLevel", description: "Cannot find field." }] }],
        },
      }),
      // 第三方 Responses 网关拒收 encrypted_content
      JSON.stringify({ error: { param: "include[0]", message: "Unsupported value: 'reasoning.encrypted_content' is not supported" } }),
    ];

    for (const errJson of errorPayloads) {
      const seenBodies: Array<Record<string, unknown>> = [];
      const fakeFetch = (async (_input: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        seenBodies.push(parsed);
        if (seenBodies.length === 1) {
          return new Response(errJson, { status: 400, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;

      const wrapped = withReasoningParamFallback(fakeFetch);
      const initialBody = {
        model: "custom-model",
        messages: [{ role: "user", content: "hello" }],
        reasoning_effort: "high",
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        include: ["reasoning.encrypted_content"],
        generationConfig: { temperature: 0.5, thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
      };

      const res = await wrapped("https://legacy-relay.example.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(initialBody),
      });

      expect(res.status, errJson).toBe(200);
      expect(seenBodies).toHaveLength(2);
      expect(seenBodies[1]).toEqual({
        model: "custom-model",
        messages: [{ role: "user", content: "hello" }],
        generationConfig: { temperature: 0.5 },
      });
    }
  });

  test("非推理参数引起的业务 400 / 401 / 429 / 500 绝不触发重试，100% 原样透传", async () => {
    const nonReasoningErrors: Array<{ status: number; body: string }> = [
      { status: 400, body: JSON.stringify({ error: { message: "Model 'foo' does not exist", param: "model" } }) },
      { status: 400, body: JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens.", param: "messages" } }) },
      { status: 400, body: JSON.stringify({ error: { message: "max_tokens:限制数值范围[1,131072]", param: "max_tokens" } }) },
      { status: 400, body: JSON.stringify({ error: { message: "Invalid schema for function 'search': unsupported keyword", param: "tools" } }) },
      { status: 401, body: JSON.stringify({ error: { message: "Invalid API key" } }) },
      { status: 429, body: JSON.stringify({ error: { message: "Rate limit exceeded on reasoning_effort tier" } }) },
      { status: 500, body: "Internal Server Error" },
    ];

    for (const { status, body } of nonReasoningErrors) {
      let calls = 0;
      const fakeFetch = (async () => {
        calls += 1;
        return new Response(body, { status });
      }) as unknown as typeof fetch;

      const wrapped = withReasoningParamFallback(fakeFetch);
      const res = await wrapped("https://relay.example.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "foo", messages: [], reasoning_effort: "high" }),
      });

      expect(res.status).toBe(status);
      expect(calls, body).toBe(1);
    }

    // 请求体本身未携带任何推理字段时，即便错误文本碰巧提到 thinking 也不重试
    expect(
      stripRejectedReasoningParamsFromBody(
        JSON.stringify({ model: "foo", messages: [{ role: "user", content: "what is thinking?" }] }),
        400,
        JSON.stringify({ error: { message: "thinking parameter is not supported" } }),
      ),
    ).toBeNull();
  });

  test("applyReasoningToBody + applySamplingToBody 组合幂等校验", () => {
    const p = mkProvider("https://api.openai.com/v1");
    const m = mkReasoningModel("o3");
    const spec = resolveModelSpec(null, p, m);
    const body: Record<string, unknown> = {
      model: "o3",
      messages: [],
      temperature: 0.7,
      top_p: 0.9,
    };
    const encoded = applyReasoningToBody(body, spec, "xhigh");
    applySamplingToBody(body, spec, encoded.effectiveReasoningOff);
    expect(body).toEqual({
      model: "o3",
      messages: [],
      reasoning_effort: "high",
    });
  });
});
