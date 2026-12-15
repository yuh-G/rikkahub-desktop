import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Model, Provider } from "../../foundation/types";
import { PC_AVATAR_TYPE_TO_ANDROID, rewriteAvatarsInSettings } from "../../backup/export";
import { enrichModel, inferModelAbilities, provider } from "../index";
import {
  type ModelCatalog,
  applyReasoningToBody,
  applySamplingToBody,
  canonicalizeModelIdForMatch,
  clearRuntimeModelMetadata,
  encodeReasoningPayload,
  normalizeModelLookupCandidates,
  normalizeModelReasoningOverride,
  projectEffortLevel,
  registerRuntimeModelMetadata,
  resolveModelSpec,
} from "./index";

function makeProvider(overrides: Partial<Provider> & Pick<Provider, "baseUrl">): Provider {
  return provider({
    id: overrides.id ?? "test-provider",
    name: overrides.name ?? "Test Provider",
    type: overrides.type ?? "openai",
    apiKey: overrides.apiKey ?? "sk-test",
    ...overrides,
  });
}

function makeModel(modelId: string, overrides?: Partial<Model>): Model {
  return {
    id: `uuid-${modelId}`,
    modelId,
    displayName: modelId,
    type: "CHAT",
    inputModalities: ["TEXT"],
    outputModalities: ["TEXT"],
    abilities: ["TOOL", "REASONING"],
    tools: [],
    ...overrides,
  };
}

const SAMPLE_CATALOG: ModelCatalog = {
  openai: {
    models: {
      "gpt-6.3-astra": {
        name: "GPT-6.3 Astra",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
        tool_call: true,
        structured_output: true,
        temperature: false,
        modalities: { input: ["text", "image", "pdf", "audio"], output: ["text"] },
        limit: { context: 1_050_000, output: 128_000 },
      },
      "gpt-5.6": {
        name: "GPT-5.6",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_050_000, output: 128_000 },
      },
    },
  },
  anthropic: {
    models: {
      "claude-opus-4-6": {
        name: "Claude Opus 4.6",
        reasoning: true,
        reasoning_options: [
          { type: "toggle" },
          { type: "effort", values: ["low", "medium", "high", "max"] },
          { type: "budget_tokens", min: 1024 },
        ],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 1_000_000, output: 128_000 },
      },
      "claude-opus-5-5": {
        name: "Claude Opus 5.5",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
        tool_call: true,
        temperature: false,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 1_000_000, output: 128_000 },
      },
      "claude-sonnet-5-5": {
        name: "Claude Sonnet 5.5",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
        tool_call: true,
        temperature: false,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 1_000_000, output: 128_000 },
      },
    },
  },
  google: {
    models: {
      "gemini-2.5-pro": {
        name: "Gemini 2.5 Pro",
        reasoning: true,
        reasoning_options: [{ type: "budget_tokens", min: 128, max: 32_768 }],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text", "image", "audio", "video", "pdf"], output: ["text"] },
        limit: { context: 1_048_576, output: 65_536 },
      },
      "gemini-3.1-pro-preview": {
        name: "Gemini 3.1 Pro Preview",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text", "image", "video", "audio", "pdf"], output: ["text"] },
        limit: { context: 1_048_576, output: 65_536 },
      },
    },
  },
  "minimax-cn": {
    api: "https://api.minimax.cn/anthropic/v1",
    models: {
      "MiniMax-M2.7": {
        name: "MiniMax-M2.7",
        reasoning: true,
        reasoning_options: [],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text"], output: ["text"] },
        limit: { context: 204_800, output: 131_072 },
      },
      "MiniMax-M3.1-Flash": {
        name: "MiniMax-M3.1-Flash",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_000_000, output: 512_000 },
      },
    },
  },
  xiaomi: {
    api: "https://api.xiaomimimo.com/v1",
    models: {
      "mimo-v2.6-pro": {
        name: "MiMo V2.6 Pro",
        reasoning: true,
        reasoning_options: [{ type: "toggle" }],
        tool_call: true,
        temperature: true,
        interleaved: { field: "reasoning_content" },
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 262_144, output: 65_536 },
      },
    },
  },
  zhipuai: {
    api: "https://open.bigmodel.cn/api/paas/v4",
    models: {
      "glm-5.3": {
        name: "GLM-5.3",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        tool_call: true,
        temperature: true,
        interleaved: { field: "reasoning_content" },
        modalities: { input: ["text"], output: ["text"] },
        limit: { context: 1_000_000, output: 131_072 },
      },
    },
  },
  "moonshotai-cn": {
    api: "https://api.moonshot.cn/v1",
    models: {
      "kimi-k3": {
        name: "Kimi K3",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        tool_call: true,
        temperature: false,
        interleaved: { field: "reasoning_content" },
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_048_576, output: 131_072 },
      },
    },
  },
  "alibaba-cn": {
    api: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: {
      "qwen3.8-max": {
        name: "Qwen3.8 Max",
        reasoning: true,
        reasoning_options: [
          { type: "toggle" },
          { type: "effort", values: ["low", "medium", "xhigh"] },
        ],
        tool_call: true,
        temperature: true,
        interleaved: { field: "reasoning_content" },
        modalities: { input: ["text", "image", "video", "pdf"], output: ["text"] },
        limit: { context: 1_000_000, output: 131_072 },
      },
    },
  },
  "siliconflow-cn": {
    api: "https://api.siliconflow.cn/v1",
    models: {
      "Pro/deepseek-ai/DeepSeek-R1": {
        reasoning: true,
        reasoning_options: [{ type: "budget_tokens", min: 128, max: 32_768 }],
        tool_call: true,
        temperature: true,
      },
      "Pro/deepseek-ai/DeepSeek-V3.2": {
        reasoning: true,
        reasoning_options: [{ type: "toggle" }],
        tool_call: true,
        temperature: true,
      },
    },
  },
};

afterEach(() => {
  clearRuntimeModelMetadata();
});

describe("normalizeModelLookupCandidates 工业级模型 ID 归一化", () => {
  test("剥除 AWS Bedrock 区域包装与 -v1:0 后缀，并提取日期前主干", () => {
    const c = normalizeModelLookupCandidates("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
    expect(c.stripped).toContain("claude-sonnet-4-5-20250929");
    expect(c.dateTrimmed).toContain("claude-sonnet-4-5");
    expect(c.versionFolded).toContain("claude-sonnet-4.5");
  });

  test("保留 :20b 参数量标签防跨规模误撞，同时剥除 :free / :thinking / -fp8 / -awq 装饰", () => {
    const sized = normalizeModelLookupCandidates("openai/gpt-oss:20b-free");
    expect(sized.sizedStripped).toContain("gpt-oss-20b");
    expect(sized.sizedStripped).not.toContain("gpt-oss");

    const quant = normalizeModelLookupCandidates("accounts/fireworks/models/DeepSeek-V4-Flash-20260731-FP8:thinking");
    expect(quant.dateTrimmed).toContain("deepseek-v4-flash");
  });

  test("单调上取整挡位投影 projectEffortLevel 覆盖全跳挡模型", () => {
    expect(projectEffortLevel("minimal", ["low", "high", "max"])).toBe("low");
    expect(projectEffortLevel("medium", ["low", "high", "max"])).toBe("high");
    expect(projectEffortLevel("xhigh", ["low", "high", "max"])).toBe("max");
    expect(projectEffortLevel("xhigh", ["low", "high", "max"], "api.deepseek.com")).toBe("high");
    expect(projectEffortLevel("high", ["low", "medium", "xhigh"])).toBe("xhigh");
    expect(projectEffortLevel("max", ["low", "medium", "xhigh"])).toBe("xhigh");
  });
});

describe("resolveModelSpec — 正交 (Wire Dialect × Model Capability) 合成", () => {
  test("MiniMax-M2.7 在 /anthropic 端点：虽 models.dev reasoning_options=[]，因预算方言自动赋予完整 5 挡预算且绝不误发 adaptive", () => {
    const minimax = makeProvider({
      type: "claude",
      baseUrl: "https://api.minimax.cn/anthropic/v1",
    });
    const spec = resolveModelSpec(SAMPLE_CATALOG, minimax, makeModel("MiniMax-M2.7"));
    expect(spec.reasoning.dialect).toBe("anthropic-budget");
    expect(spec.reasoning.isBudgetStyle).toBe(true);
    expect(spec.reasoning.selectableLevels).toEqual(["off", "auto", "low", "medium", "high", "xhigh", "max"]);

    const highEncoded = encodeReasoningPayload(spec, "high", { maxTokens: 32_000 });
    expect(highEncoded.payload).toEqual({
      thinking: { type: "enabled", budget_tokens: 8_000 },
    });
    const offEncoded = encodeReasoningPayload(spec, "off", { maxTokens: 32_000 });
    expect(offEncoded.payload).toEqual({
      thinking: { type: "disabled" },
    });
  });

  test("MiniMax-M3.1-Flash 在 /anthropic 端点：models.dev 含 effort.values，走 anthropic-effort + output_config", () => {
    const minimax = makeProvider({
      type: "claude",
      baseUrl: "https://api.minimax.cn/anthropic/v1",
    });
    const spec = resolveModelSpec(SAMPLE_CATALOG, minimax, makeModel("MiniMax-M3.1-Flash"));
    expect(spec.reasoning.dialect).toBe("anthropic-effort");
    expect(spec.reasoning.canDisable).toBe(false);
    expect(spec.reasoning.selectableLevels).toEqual(["auto", "low", "medium", "high", "xhigh", "max"]);
    expect(encodeReasoningPayload(spec, "xhigh").payload).toEqual({
      thinking: { type: "enabled" },
      output_config: { effort: "xhigh" },
    });
  });

  test("Claude 分代精确性：4.5 走 budget_tokens；4.6 走 adaptive 且禁 xhigh；Opus 5.5 常驻禁关思考；Sonnet 5.5 off 发 between_tools", () => {
    const anthropic = makeProvider({
      type: "claude",
      baseUrl: "https://api.anthropic.com/v1",
    });

    const s45 = resolveModelSpec(SAMPLE_CATALOG, anthropic, makeModel("claude-sonnet-4-5"));
    expect(s45.reasoning.dialect).toBe("anthropic-budget");
    expect(encodeReasoningPayload(s45, "medium", { maxTokens: 16_000 }).payload).toEqual({
      thinking: { type: "enabled", budget_tokens: 2_000 },
    });

    const o46 = resolveModelSpec(SAMPLE_CATALOG, anthropic, makeModel("claude-opus-4-6"));
    expect(o46.reasoning.dialect).toBe("anthropic-adaptive");
    expect(o46.reasoning.selectableLevels).toEqual(["off", "auto", "low", "medium", "high", "max"]);
    // 用户历史存着 xhigh 时，线上自动收拢至 max，绝不发非法 xhigh 报 400
    expect(encodeReasoningPayload(o46, "xhigh").payload).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "max" },
    });

    const o55 = resolveModelSpec(SAMPLE_CATALOG, anthropic, makeModel("claude-opus-5-5"));
    expect(o55.reasoning.canDisable).toBe(false);
    expect(o55.reasoning.selectableLevels).toEqual(["auto", "low", "medium", "high", "xhigh", "max"]);
    expect(o55.sampling).toBe("never");
    // 历史 off 不发 disabled 防 400，钳至最低合法挡 low
    expect(encodeReasoningPayload(o55, "off").payload).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low" },
    });

    const s55 = resolveModelSpec(SAMPLE_CATALOG, anthropic, makeModel("claude-sonnet-5-5"));
    expect(s55.reasoning.canDisable).toBe(true);
    expect(encodeReasoningPayload(s55, "off").payload).toEqual({
      thinking: { type: "between_tools" },
    });
  });

  test("OpenAI 代际与采样策略：GPT-6.3 Astra 常驻思考+禁温度+细粒度模态；GPT-5.6 仅关思考时保留采样参数", () => {
    const openai = makeProvider({
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      useResponseApi: true,
    });

    const astra = resolveModelSpec(SAMPLE_CATALOG, openai, makeModel("gpt-6.3-astra"));
    expect(astra.reasoning.canDisable).toBe(false);
    expect(astra.sampling).toBe("never");
    expect(astra.modalities.input).toEqual(["TEXT", "IMAGE", "PDF", "AUDIO"]);

    const bodyAstra: Record<string, unknown> = { temperature: 0.7, top_p: 0.9 };
    const encAstra = applyReasoningToBody(bodyAstra, astra, "off");
    applySamplingToBody(bodyAstra, astra, encAstra.effectiveReasoningOff);
    expect(bodyAstra).toEqual({
      reasoning: { summary: "auto", effort: "low" },
      include: ["reasoning.encrypted_content"],
    });

    const gpt56 = resolveModelSpec(SAMPLE_CATALOG, openai, makeModel("gpt-5.6"));
    expect(gpt56.reasoning.canDisable).toBe(true);
    expect(gpt56.sampling).toBe("only-when-reasoning-off");

    const bodyOn: Record<string, unknown> = { temperature: 0.6, top_p: 0.95 };
    const encOn = applyReasoningToBody(bodyOn, gpt56, "high");
    applySamplingToBody(bodyOn, gpt56, encOn.effectiveReasoningOff);
    expect(bodyOn.temperature).toBeUndefined();
    expect(bodyOn.top_p).toBeUndefined();

    const bodyOff: Record<string, unknown> = { temperature: 0.6, top_p: 0.95 };
    const encOff = applyReasoningToBody(bodyOff, gpt56, "off");
    applySamplingToBody(bodyOff, gpt56, encOff.effectiveReasoningOff);
    expect(bodyOff.temperature).toBe(0.6);
    expect(bodyOff.top_p).toBe(0.95);
    expect(bodyOff.reasoning).toEqual({ summary: "auto", effort: "none" });
  });

  test("xAI 与第三方 Responses 端点：省略 OpenAI 私有 reasoning.summary 与 include，Grok-4 不发 effort", () => {
    const xai = makeProvider({
      type: "openai",
      baseUrl: "https://api.x.ai/v1",
      useResponseApi: true,
    });
    const grok4 = resolveModelSpec(SAMPLE_CATALOG, xai, makeModel("grok-4"));
    expect(grok4.reasoning.dialect).toBe("none");
    expect(encodeReasoningPayload(grok4, "high").payload).toEqual({});

    const grok3Mini = resolveModelSpec(SAMPLE_CATALOG, xai, makeModel("grok-3-mini"));
    const body: Record<string, unknown> = {};
    applyReasoningToBody(body, grok3Mini, "high");
    expect(body).toEqual({ reasoning: { effort: "high" } });
    expect(body.include).toBeUndefined();
  });

  test("小米 MiMo 纯开关、未知中转站 Kimi K3 / GLM-5.3 跨渠道原厂事实回退与 interleaved 回放标记", () => {
    const mimoProv = makeProvider({ baseUrl: "https://api.xiaomimimo.com/v1" });
    const mimo = resolveModelSpec(SAMPLE_CATALOG, mimoProv, makeModel("mimo-v2.6-pro"));
    expect(mimo.reasoning.selectableLevels).toEqual(["off", "auto"]);
    expect(mimo.replay.requireEmptyReasoningOnToolCall).toBe(true);
    expect(encodeReasoningPayload(mimo, "high").payload).toEqual({ thinking: { type: "enabled" } });

    const relay = makeProvider({ baseUrl: "https://unknown-relay.example.com/v1" });
    const relayGlm = resolveModelSpec(SAMPLE_CATALOG, relay, makeModel("zai-org/GLM-5.3:thinking"));
    expect(relayGlm.reasoning.selectableLevels).toEqual(["auto", "low", "high", "max"]);
    expect(relayGlm.replay.requireEmptyReasoningOnToolCall).toBe(true);
    expect(encodeReasoningPayload(relayGlm, "medium").payload).toEqual({ reasoning_effort: "high" });
    expect(encodeReasoningPayload(relayGlm, "off").payload).toEqual({ reasoning_effort: "low" });
  });

  test("SiliconFlow 无死名单：R1 常驻思考仅发 thinking_budget 不发 enable_thinking；V3.2 纯开关发 enable_thinking", () => {
    const sf = makeProvider({ baseUrl: "https://api.siliconflow.cn/v1" });
    const r1 = resolveModelSpec(SAMPLE_CATALOG, sf, makeModel("Pro/deepseek-ai/DeepSeek-R1"));
    expect(r1.reasoning.canDisable).toBe(false);
    expect(r1.reasoning.isBudgetStyle).toBe(true);
    expect(encodeReasoningPayload(r1, "high").payload).toEqual({ thinking_budget: 8_000 });
    expect(encodeReasoningPayload(r1, "auto").payload).toEqual({});

    const v32 = resolveModelSpec(SAMPLE_CATALOG, sf, makeModel("Pro/deepseek-ai/DeepSeek-V3.2"));
    expect(v32.reasoning.canDisable).toBe(true);
    expect(v32.reasoning.selectableLevels).toEqual(["off", "auto"]);
    expect(encodeReasoningPayload(v32, "auto").payload).toEqual({ enable_thinking: true });
    expect(encodeReasoningPayload(v32, "off").payload).toEqual({ enable_thinking: false });
  });

  test("五级优先级：用户 reasoningOverride > Live /v1/models 元数据 > models.dev，且保留 autoSummary", () => {
    const relay = makeProvider({ id: "prov-live", baseUrl: "https://relay.example.com/v1" });
    registerRuntimeModelMetadata("prov-live", "custom-reasoner-x", {
      supportsReasoning: true,
      effortLevels: ["low", "max"],
      canDisable: false,
      supportsTemperature: false,
    });

    const fromLive = resolveModelSpec(SAMPLE_CATALOG, relay, makeModel("custom-reasoner-x"));
    expect(fromLive.reasoning.source).toBe("live");
    expect(fromLive.reasoning.selectableLevels).toEqual(["auto", "low", "max"]);
    expect(fromLive.sampling).toBe("never");

    const overridden = resolveModelSpec(
      SAMPLE_CATALOG,
      relay,
      makeModel("custom-reasoner-x", {
        reasoningOverride: { mode: "toggle" },
      }),
    );
    expect(overridden.reasoning.source).toBe("user");
    expect(overridden.reasoning.selectableLevels).toEqual(["off", "auto"]);
    expect(overridden.reasoning.autoSummary).toContain("low / max");

    expect(normalizeModelReasoningOverride({ mode: "effort", levels: ["max", "low", "invalid"] })).toEqual({
      mode: "effort",
      levels: ["low", "max"],
    });
    expect(normalizeModelReasoningOverride({ mode: "effort", levels: [] })).toBeUndefined();
  });

  test("未知中转站回退查表：自训原厂目录严格优先于多厂商云市场(azure/vertex/bedrock)托管副本", () => {
    const mixedCatalog: ModelCatalog = {
      azure: {
        api: "https://resource.openai.azure.com/openai/v1",
        models: {
          "fw-kimi-k3": {
            id: "fw-kimi-k3",
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "max"] }],
          },
        },
      },
      "moonshotai-cn": {
        api: "https://api.moonshot.cn/v1",
        models: {
          "kimi-k3": {
            id: "kimi-k3",
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
          },
        },
      },
    };
    const unknownRelay = makeProvider({ baseUrl: "https://api.unknown-relay.example/v1" });
    const spec = resolveModelSpec(mixedCatalog, unknownRelay, makeModel("[VIP]moonshotai/kimi-k3-0905"));
    expect(spec.reasoning.selectableLevels).toEqual(["auto", "low", "high", "max"]);

    // 但当用户真实直连 Azure 端点时，主梯队仍精确采信 Azure 目录事实
    const azureDirect = makeProvider({ baseUrl: "https://my-resource.openai.azure.com/openai/v1" });
    const azureSpec = resolveModelSpec(mixedCatalog, azureDirect, makeModel("fw-kimi-k3"));
    expect(azureSpec.reasoning.selectableLevels).toEqual(["auto", "low", "medium", "high", "max"]);
  });

  test("企业/OneAPI 中转站真实异形模型 ID（空格展示名、裸 Claude 档次名、中文营销尾缀、反序词序与 Gemini 4 xhigh）", () => {
    const relayCatalog: ModelCatalog = {
      anthropic: {
        models: {
          "claude-sonnet-5": {
            id: "claude-sonnet-5",
            name: "Claude Sonnet 5",
            reasoning: true,
            tool_call: true,
            reasoning_options: [
              { type: "toggle" },
              { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
            ],
          },
          "claude-opus-5-5": {
            id: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
          },
          "claude-fable-5-2": {
            id: "claude-fable-5-2",
            name: "Claude Fable 5.2",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
          },
          "claude-sonnet-4-5": {
            id: "claude-sonnet-4-5",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "toggle" }, { type: "budget_tokens", min: 1_024, max: 32_000 }],
          },
        },
      },
      google: {
        models: {
          "gemini-4-hydrogen": {
            id: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high", "xhigh"] }],
          },
          "gemini-4-argon": {
            id: "gemini-4-argon",
            name: "Gemini 4 Argon",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high"] }],
          },
        },
      },
      deepseek: {
        api: "https://api.deepseek.com",
        models: {
          "deepseek-v4-flash": {
            id: "deepseek-v4-flash",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
          },
        },
      },
      "siliconflow-cn": {
        api: "https://api.siliconflow.cn/v1",
        models: {
          // 多厂商云市场使用 HuggingFace 完整前缀作为 exact key 且只暴露残缺 2 挡
          "deepseek-ai/deepseek-v4-flash": {
            id: "deepseek-ai/deepseek-v4-flash",
            reasoning: true,
            tool_call: true,
            reasoning_options: [{ type: "effort", values: ["high", "max"] }],
          },
        },
      },
      agentrouter: {
        api: "https://agentrouter.org/v1",
        models: {
          // 半收录中转站仅声明了 limit/reasoning，缺失 reasoning_options
          "claude-sonnet-5": {
            id: "claude-sonnet-5",
            reasoning: true,
            limit: { context: 1_000_000, output: 128_000 },
          },
        },
      },
    };

    expect(canonicalizeModelIdForMatch("Claude Sonnet 5")).toBe("claude-sonnet-5");
    expect(canonicalizeModelIdForMatch("Opus 5.5")).toBe("claude-opus-5.5");
    expect(canonicalizeModelIdForMatch("Fable 5.2 尝鲜")).toBe("claude-fable-5.2");
    expect(canonicalizeModelIdForMatch("[VIP] gpt-6.1-sol-满血版 (官转)")).toBe("gpt-6.1-sol");

    const oneApi = makeProvider({ baseUrl: "https://oneapi.enterprise.internal/v1", type: "openai" });

    // 1. 空格展示名与反序词序命中 anthropic 原厂 5 挡
    expect(inferModelAbilities("Claude Sonnet 5", { catalog: relayCatalog })).toEqual(["TOOL", "REASONING"]);
    const sonnet5 = resolveModelSpec(relayCatalog, oneApi, "Claude Sonnet 5");
    expect(sonnet5.reasoning.source).toBe("catalog");
    expect(sonnet5.reasoning.selectableLevels).toEqual(["off", "auto", "low", "medium", "high", "xhigh", "max"]);

    const swappedSonnet5 = resolveModelSpec(relayCatalog, oneApi, "[VIP] Claude-5-Sonnet (官转)");
    expect(swappedSonnet5.reasoning.selectableLevels).toEqual(["off", "auto", "low", "medium", "high", "xhigh", "max"]);

    // 2. 裸档次名 + 中文营销后缀命中 Opus 5.5 / Fable 5.2（常驻思考无 off）
    expect(inferModelAbilities("Opus 5.5", { catalog: relayCatalog })).toEqual(["TOOL", "REASONING"]);
    expect(resolveModelSpec(relayCatalog, oneApi, "Opus 5.5").reasoning.selectableLevels).toEqual([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveModelSpec(relayCatalog, oneApi, "Fable 5.2 尝鲜").reasoning.selectableLevels).toEqual([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    // 3. Anthropic 协议中转站遇到空格/裸档次名仍精确识别为 anthropic-adaptive
    const anthropicRelay = makeProvider({ baseUrl: "https://anthropic-relay.example/v1", type: "claude" });
    expect(resolveModelSpec(relayCatalog, anthropicRelay, "Opus 5.5").reasoning.dialect).toBe("anthropic-adaptive");

    // 4. Gemini 4 Hydrogen 保留 xhigh 4 挡，Gemini 4 Argon 保持 3 挡
    const gem4H = resolveModelSpec(relayCatalog, oneApi, "Gemini 4 Hydrogen");
    expect(gem4H.reasoning.selectableLevels).toEqual(["auto", "low", "medium", "high", "xhigh"]);
    expect(encodeReasoningPayload(gem4H, "xhigh").payload).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true, thinking_level: "xhigh" } } },
    });
    expect(resolveModelSpec(relayCatalog, oneApi, "Gemini 4 Argon").reasoning.selectableLevels).toEqual([
      "auto",
      "low",
      "medium",
      "high",
    ]);

    // 5. 未知中转站收到 HuggingFace 前缀 ID 时优先命中自训原厂 deepseek 而非 siliconflow-cn 的 exact 残缺行
    const dsRelay = resolveModelSpec(relayCatalog, oneApi, "deepseek-ai/DeepSeek-V4-Flash");
    expect(dsRelay.reasoning.selectableLevels).toEqual(["off", "auto", "low", "high", "max"]);

    // 6. 半收录中转站缺失 reasoning_options 时自动借用自训原厂挡位定义
    const halfIndexed = makeProvider({ baseUrl: "https://agentrouter.org/v1", type: "openai" });
    expect(resolveModelSpec(relayCatalog, halfIndexed, "claude-sonnet-5").reasoning.selectableLevels).toEqual([
      "off",
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    // 7. 预算原生 Claude 4.5 经 OpenAI 兼容网关暴露时提供标准三挡 reasoning_effort
    expect(resolveModelSpec(relayCatalog, oneApi, "claude-sonnet-4-5").reasoning.selectableLevels).toEqual([
      "off",
      "auto",
      "low",
      "medium",
      "high",
    ]);

    // 8. 百度文心 ERNIE 代数保底识别
    expect(inferModelAbilities("ERNIE-5.5-Flash-Preview", { catalog: null })).toEqual(["TOOL", "REASONING"]);
    expect(resolveModelSpec(null, oneApi, "ERNIE-Light-DT-1.0").reasoning.selectableLevels).toEqual([
      "off",
      "auto",
      "low",
      "high",
      "max",
    ]);
  });

  test("enrichModel 尊重用户显式关闭的 disabledAbilities，且 PC→APP 导出自动剥离该 PC-only 字段", () => {
    const legacyUnenriched: Model = {
      id: "m-1",
      modelId: "Claude Sonnet 5",
      displayName: "Claude Sonnet 5",
      type: "CHAT",
      inputModalities: ["TEXT"],
      outputModalities: ["TEXT"],
      abilities: ["TOOL"],
      tools: [],
    };
    // 历史漏标 REASONING 的存量模型在升级启动后自动点亮 REASONING 与 IMAGE
    const autoUpgraded = enrichModel(legacyUnenriched, undefined, { catalog: null });
    expect(autoUpgraded.abilities).toContain("REASONING");
    expect(autoUpgraded.inputModalities).toContain("IMAGE");

    // 用户显式手动关闭 REASONING 后，重启规范化与重拉列表永久保持关闭
    const userDisabled = enrichModel(
      { ...legacyUnenriched, disabledAbilities: ["REASONING"] },
      undefined,
      { catalog: null },
    );
    expect(userDisabled.abilities).toEqual(["TOOL"]);
    expect(userDisabled.disabledAbilities).toEqual(["REASONING"]);

    // PC→APP 导出时剥离 disabledAbilities 与 reasoningOverride，保证移动端 kotlinx 反序列化零超界
    const exported = rewriteAvatarsInSettings(
      {
        providers: [
          makeProvider({
            baseUrl: "https://oneapi.example.com/v1",
            models: [
              {
                ...userDisabled,
                reasoningOverride: { mode: "effort", levels: ["low", "high"] },
              },
            ],
          }),
        ],
      },
      PC_AVATAR_TYPE_TO_ANDROID,
      "to-android",
    );
    expect("disabledAbilities" in exported.providers[0].models[0]).toBe(false);
    expect("reasoningOverride" in exported.providers[0].models[0]).toBe(false);
  });

  test("真实 pc-data/models-dev-cache.json 冒烟（存在时自动验证查询延迟 < 0.05ms）", () => {
    const cachePath = join(import.meta.dir, "..", "..", "..", "pc-data", "models-dev-cache.json");
    if (!existsSync(cachePath)) return;
    const realCatalog = JSON.parse(readFileSync(cachePath, "utf8")) as ModelCatalog;
    const relay = makeProvider({ baseUrl: "https://my-relay.example.com/v1" });

    const first = resolveModelSpec(realCatalog, relay, makeModel("openai/gpt-6.3-astra"));
    expect(first.limits.contextWindow).toBe(1_050_000);
    expect(first.reasoning.canDisable).toBe(false);

    const start = performance.now();
    for (let i = 0; i < 1_000; i += 1) {
      resolveModelSpec(realCatalog, relay, makeModel("openai/gpt-6.3-astra"));
    }
    const avgMs = (performance.now() - start) / 1_000;
    expect(avgMs).toBeLessThan(0.05);
  });
});
