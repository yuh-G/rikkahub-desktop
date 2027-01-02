// inference-engine/message-builder 纯路径单元测试（5.5 测试补强）。
// 消息编码是发给上游 Provider 的最终形状（OpenAI chat / Response API / Claude），
// 契约冻结：text 折叠、tool 边界分组、OCR 降级、data: URL 透传。
// 注：document part 路径会触 state.files（运行时状态），由端到端 smoke 覆盖，此处不测。
import { describe, expect, test } from "bun:test";

import {
  NON_VISION_ATTACHED_IMAGE_PLACEHOLDER,
  apiContentFromParts,
  claudeBlocksFromUiParts,
  claudeMessagesFromUiMessages,
  dataUrlForMessageUrl,
  documentPartsFirst,
  googleContentsFromUiMessages,
  groupAssistantPartsByToolBoundary,
  googleFunctionDeclarations,
  isModelAllowTemperature,
  materializeMessageParts,
  normalizeClaudeToolUseId,
  openAiChatMessagesFromUiMessages,
  reasoningPayloadForProvider,
  responseApiContentFromUiParts,
  responseApiFunctionTool,
  responseApiMessagesFromUiMessages,
  responseApiReasoningForProvider,
  shouldUseExternalWebSearch,
  supportsInputModality,
} from "./message-builder";
import { buildInteractionsRequestBody } from "./interactions";
import { userInputsFor } from "./prompt-input";
import { prepareImageForModelWire, sniffImageHeader } from "../foundation/image-wire";
import type { Assistant, Message, MessagePart, Model, Provider } from "../foundation/types";
import { message, parseDataUrl } from "../foundation/utils";

const textModel = { inputModalities: ["TEXT"] } as unknown as Model;
const visionModel = { inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;

describe("dataUrlForMessageUrl / parseDataUrl", () => {
  test("data: 与 http(s) URL 直接透传，不查文件表", () => {
    expect(dataUrlForMessageUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(dataUrlForMessageUrl("https://x.com/a.png")).toBe("https://x.com/a.png");
    expect(dataUrlForMessageUrl("")).toBe("");
  });

  test("parseDataUrl 解析 mime 与 base64 数据", () => {
    expect(parseDataUrl("data:image/png;base64,QUJD")).toEqual({ mime: "image/png", data: "QUJD" });
    expect(parseDataUrl("not-a-data-url")).toBeNull();
  });
});

describe("apiContentFromParts", () => {
  test("空 parts 返回 fallback，单 text 折叠为字符串", () => {
    expect(apiContentFromParts([], "fallback")).toBe("fallback");
    expect(apiContentFromParts([{ type: "text", text: "hi" }])).toBe("hi");
  });

  test("多 part 返回数组，空 text 被丢弃", () => {
    const content = apiContentFromParts([
      { type: "text", text: "a" },
      { type: "text", text: "" },
      { type: "image", url: "data:image/png;base64,AA" },
    ]);
    expect(content).toEqual([
      { type: "text", text: "a" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
    ]);
  });

  test("模型不支持 IMAGE 且有 OCR 文本时，图片替换为 OCR 文本（Android OcrTransformer 对齐）", () => {
    const parts: MessagePart[] = [
      { type: "image", url: "data:image/png;base64,AA", metadata: { ocrText: "scanned" } },
    ];
    const stripped = apiContentFromParts(parts, "", textModel);
    expect(stripped).toBe("<image_file_ocr>\nscanned\n</image_file_ocr>");
    const kept = apiContentFromParts(parts, "", visionModel) as Array<{ type: string }>;
    expect(kept.map((p) => p.type)).toEqual(["image_url", "text"]);
  });

  test("模型不支持 IMAGE 且无 OCR 文本（未配 OCR / 纯图像无字 / 视觉模型发图后热切到纯文本模型）时，剥离原始 image_url 并降级为附图提示，绝不触发 400", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "把这张照片改成水彩风" },
      { type: "image", url: "data:image/png;base64,AA" },
    ];
    const encoded = apiContentFromParts(parts, "", textModel) as Array<{ type: string; text?: string }>;
    expect(encoded).toEqual([
      { type: "text", text: "把这张照片改成水彩风" },
      { type: "text", text: NON_VISION_ATTACHED_IMAGE_PLACEHOLDER },
    ]);
    expect(JSON.stringify(encoded)).not.toContain("image_url");
  });

  test("audio/video 降级为文本占位", () => {
    expect(apiContentFromParts([{ type: "audio", url: "u" }])).toBe("[audio: u]");
  });
});

describe("documentPartsFirst", () => {
  test("issue6:文档 part 前置(对齐安卓 add(0, prompt)),其余保持稳定顺序", () => {
    const question = { type: "text", text: "问题" };
    const doc1 = { type: "document", url: "/api/files/1/content", fileName: "a.txt" };
    const doc2 = { type: "document", url: "/api/files/2/content", fileName: "b.txt" };
    const image = { type: "image", url: "data:image/png;base64,AA" };
    expect(documentPartsFirst([question, doc1, image, doc2])).toEqual([doc1, doc2, question, image]);
  });

  test("无文档时原样返回(同一引用,零开销)", () => {
    const parts = [{ type: "text", text: "hi" }];
    expect(documentPartsFirst(parts)).toBe(parts);
  });
});

describe("groupAssistantPartsByToolBoundary", () => {
  test("以 tool part 为边界切分 content/tools 组，保持顺序", () => {
    const groups = groupAssistantPartsByToolBoundary([
      { type: "text", text: "before" },
      { type: "tool", toolCallId: "1", toolName: "t", input: "{}", output: [], approvalState: { type: "auto" } },
      { type: "tool", toolCallId: "2", toolName: "t", input: "{}", output: [], approvalState: { type: "auto" } },
      { type: "text", text: "after" },
    ]);
    expect(groups.map((g) => g.kind)).toEqual(["content", "tools", "content"]);
    expect((groups[1] as { tools: unknown[] }).tools).toHaveLength(2);
  });

  test("空输入返回空组", () => {
    expect(groupAssistantPartsByToolBoundary([])).toEqual([]);
  });
});

describe("responseApiContentFromUiParts", () => {
  test("单 text 折叠为字符串，多 part 按角色映射 input_text/output_text", () => {
    expect(responseApiContentFromUiParts([{ type: "text", text: "q" }], "user")).toBe("q");
    expect(responseApiContentFromUiParts([{ type: "text", text: "a" }], "assistant")).toBe("a");
    const multi = responseApiContentFromUiParts(
      [{ type: "text", text: "q" }, { type: "text", text: "r" }],
      "user",
    );
    expect(multi).toEqual([
      { type: "input_text", text: "q" },
      { type: "input_text", text: "r" },
    ]);
  });

  test("已是 API 形状的 image_url part 透传为 input_image", () => {
    const content = responseApiContentFromUiParts(
      [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }],
      "user",
    );
    expect(content).toEqual([{ type: "input_image", image_url: "data:image/png;base64,AA" }]);
  });

  test("未知 part 被过滤", () => {
    expect(responseApiContentFromUiParts([{ type: "mystery" }, "junk"], "user")).toEqual([]);
  });
});

describe("claudeMessagesFromUiMessages — 用户消息图片与脏块净化", () => {
  const claudeOff = { type: "claude", promptCaching: false } as unknown as Provider;

  test("data-url 图片转 Claude base64 source，text 保留", () => {
    const encoded = claudeMessagesFromUiMessages(
      [
        message("USER", [
          { type: "text", text: "look" },
          { type: "image", url: "data:image/jpeg;base64,QUJD" },
        ]),
      ],
      claudeOff,
      visionModel,
    );
    expect(encoded[0]!.content).toEqual([
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
    ]);
  });

  test("非 data-url 远程图片降级为文本占位，空白文本与未知脏 part 安全忽略（严禁 JSON.stringify）", () => {
    const encoded = claudeMessagesFromUiMessages(
      [
        message("USER", [
          { type: "image", url: "https://x/a.png" },
          { type: "text", text: "   " },
          { type: "weird", x: 1 } as unknown as MessagePart,
        ]),
      ],
      claudeOff,
      visionModel,
    );
    expect(encoded[0]!.content).toEqual([{ type: "text", text: "[Image: https://x/a.png]" }]);
  });
});

describe("supportsInputModality", () => {
  test("大小写不敏感，缺省为空数组", () => {
    expect(supportsInputModality(visionModel, "image")).toBe(true);
    expect(supportsInputModality(textModel, "IMAGE")).toBe(false);
    expect(supportsInputModality({} as Model, "TEXT")).toBe(false);
  });
});

// Gemini functionDeclarations.parameters 是 OpenAPI 子集,只认少数 JSON Schema 关键字;
// 开源 MCP 工具 schema 越来越常用高级校验关键字(安卓 4391d5a5 加 propertyNames,#1935),
// 逐个补齐清单并锁行为——清单缺一个,撞上的工具就整条请求 400。
describe("googleFunctionDeclarations — 不兼容 schema 关键字剥离", () => {
  const mcpTool = (parameters: unknown) => ({
    type: "function",
    function: { name: "run_job", description: "d", parameters },
  });

  test("propertyNames/const/format/additionalProperties/enum 等全清单递归剥除;properties/items 下行", () => {
    const declarations = googleFunctionDeclarations([
      mcpTool({
        type: "object",
        properties: {
          trigger: { type: "string", minLength: 3 },
          nested: {
            type: "object",
            properties: { key: { type: "string", format: "date-time" } },
            propertyNames: { type: "string", pattern: "^[a-z]+$" },
            additionalProperties: false,
          },
          items: { type: "array", items: { type: "string", const: "fixed" } },
          amount: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10 },
        },
        enum: ["a", "b"],
      }),
    ]);
    const params = declarations[0]!.parameters as Record<string, any>;
    expect(params.propertyNames).toBeUndefined();
    expect(params.enum).toBeUndefined();
    expect(params.properties.nested.propertyNames).toBeUndefined();
    expect(params.properties.nested.additionalProperties).toBeUndefined();
    expect(params.properties.nested.properties.key.format).toBeUndefined();
    expect(params.properties.items.items.const).toBeUndefined();
    expect(params.properties.amount.exclusiveMinimum).toBeUndefined();
    expect(params.properties.amount.exclusiveMaximum).toBeUndefined();
    // 兼容关键字原样保留:模型仍能看到类型与约束语义。
    expect(params.properties.trigger).toEqual({ type: "string", minLength: 3 });
    expect(params.properties.nested.properties.key.type).toBe("string");
  });

  test("无关键字命中的 schema 原样透传;无 parameters 工具落空 schema", () => {
    const clean = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
    const declarations = googleFunctionDeclarations([mcpTool(clean), { type: "function", function: { name: "no_args", description: "d" } }]);
    expect((declarations[0] as any).parameters).toEqual(clean);
    expect((declarations[1] as any).parameters).toEqual({ type: "object", properties: {} });
  });
});

// issue10:Gemini 经 OpenAI 兼容层(官方 /openai 端点、各类中转网关)时,必须显式
// 请求 extra_body.google.thinking_config.include_thoughts,否则上游不回传思维链。
describe("reasoningPayloadForProvider — Gemini via OpenAI 兼容层", () => {
  const relay = { type: "openai", baseUrl: "https://my-relay.example.com/v1", apiKey: "k" } as unknown as Provider;
  const gemini25 = { modelId: "gemini-2.5-pro", abilities: ["REASONING"] } as unknown as Model;
  const gemini25Flash = { modelId: "gemini-2.5-flash", abilities: ["REASONING"] } as unknown as Model;
  const gemini3 = { modelId: "gemini-3-pro-preview", abilities: ["REASONING"] } as unknown as Model;

  test("auto 档也要发 include_thoughts(思维链默认回传是本修复的核心)", () => {
    expect(reasoningPayloadForProvider(relay, gemini25, "auto")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true } } },
    });
  });

  test("2.5 系用 thinking_budget;gemini-3 用 thinking_level", () => {
    expect(reasoningPayloadForProvider(relay, gemini25, "high")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true, thinking_budget: 8000 } } },
    });
    expect(reasoningPayloadForProvider(relay, gemini3, "low")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true, thinking_level: "low" } } },
    });
  });

  test("gemini-3 档位按型号查表(对齐 pi getThinkingLevel):Pro 仅 low/high,非 Pro 全值域", () => {
    const gemini35Flash = { modelId: "gemini-3.5-flash", abilities: ["REASONING"] } as unknown as Model;
    const levelOf = (m: Model, level: string) =>
      (reasoningPayloadForProvider(relay, m, level) as any).extra_body.google.thinking_config.thinking_level;
    // Pro:minimal 收 low、medium 收 high(此前 minimal 倒挂映 high、medium 原样发出值域外)。
    expect(levelOf(gemini3, "minimal")).toBe("low");
    expect(levelOf(gemini3, "medium")).toBe("high");
    expect(levelOf(gemini3, "max")).toBe("high");
    // 非 Pro:官方全值域原样。
    expect(levelOf(gemini35Flash, "minimal")).toBe("minimal");
    expect(levelOf(gemini35Flash, "medium")).toBe("medium");
    expect(levelOf(gemini35Flash, "xhigh")).toBe("high");
    // off 思考不可关:取该型号最少档。
    expect(levelOf(gemini3, "off")).toBe("low");
    expect(levelOf(gemini35Flash, "off")).toBe("minimal");
  });

  test("off:flash 关预算,pro 不可关(与原生路径 googleGenerationConfig 一致)", () => {
    expect(reasoningPayloadForProvider(relay, gemini25Flash, "off")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: false, thinking_budget: 0 } } },
    });
    expect(reasoningPayloadForProvider(relay, gemini25, "off")).toEqual({
      extra_body: { google: { thinking_config: { include_thoughts: true } } },
    });
  });

  test("非 Gemini 模型不受影响,仍走 reasoning_effort 兜底", () => {
    const other = { modelId: "some-model", abilities: ["REASONING"] } as unknown as Model;
    expect(reasoningPayloadForProvider(relay, other, "high")).toEqual({ reasoning_effort: "high" });
  });

  test("OpenRouter 等已知 host 分支优先,不走 extra_body", () => {
    const openrouter = { type: "openai", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k" } as unknown as Provider;
    expect(reasoningPayloadForProvider(openrouter, gemini25, "high")).toEqual({ reasoning: { effort: "high" } });
  });
});

// Kimi K3 请求格式收紧(官方"思考模型/模型参数参考"文档):K3 移除 thinking 参数,改用
// 顶层 reasoning_effort(仅 low/high/max);K2.7-code 传 disabled 报 400,一律不发;
// K2.6 开思考需显式 keep:"all" 才保留历史思考(#1586);K2.5 起采样参数官方固定禁发。
describe("reasoningPayloadForProvider — Moonshot Kimi 代际", () => {
  const moonshot = { type: "openai", baseUrl: "https://api.moonshot.cn/v1", apiKey: "k" } as unknown as Provider;
  const m = (modelId: string) => ({ modelId, abilities: ["REASONING"] }) as unknown as Model;

  test("K3:不发 thinking,档位收拢为顶层 reasoning_effort(low/high/max)", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "medium")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "xhigh")).toEqual({ reasoning_effort: "max" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "max")).toEqual({ reasoning_effort: "max" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "low")).toEqual({ reasoning_effort: "low" });
  });

  test("K3:off 无法关思考,映射 low(官方 FAQ);auto 不发字段用服务端默认", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "off")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3"), "auto")).toEqual({});
  });

  test("K3 变体:裸 k3(安卓 KIMI_K3_ALIAS)/带前缀/k3.5 同代延续;k30 不误伤", () => {
    expect(reasoningPayloadForProvider(moonshot, m("k3"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("moonshotai/Kimi-K3"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k3.5"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k30"), "high")).toEqual({ thinking: { type: "enabled" } });
  });

  test("K2.7-code:始终思考且传 disabled 会 400,一律不发 thinking", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.7-code"), "high")).toEqual({});
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.7-code-highspeed"), "off")).toEqual({});
  });

  test("K2.6:开思考补 keep:'all' 保留历史思考(#1586);关思考只发 type", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.6"), "high")).toEqual({
      thinking: { type: "enabled", keep: "all" },
    });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.6"), "off")).toEqual({ thinking: { type: "disabled" } });
  });

  test("K2.5/kimi-latest 维持 thinking{type} 开关(现状不回归)", () => {
    expect(reasoningPayloadForProvider(moonshot, m("kimi-k2.5"), "high")).toEqual({ thinking: { type: "enabled" } });
    expect(reasoningPayloadForProvider(moonshot, m("kimi-latest"), "off")).toEqual({ thinking: { type: "disabled" } });
  });

  test("K3 经透传型中转(未知 host)同样收拢档位——K3 事实是模型级、跨渠道成立", () => {
    const relay = { type: "openai", baseUrl: "https://relay.example.com/v1", apiKey: "k" } as unknown as Provider;
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "medium")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "xhigh")).toEqual({ reasoning_effort: "max" });
    // K3 官方不收 none:off 仍映 low(此判定先于下方 none 放行,K3 例外不受影响)。
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "off")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(relay, m("kimi-k3"), "auto")).toEqual({});
    // 非 K3 模型经中转不受影响,档位原样透传(既有兜底行为)。
    expect(reasoningPayloadForProvider(relay, m("some-model"), "medium")).toEqual({ reasoning_effort: "medium" });
  });

  test("completions off→none 原样传,不再钳 low(官方 GPT-5.1+ 起收 none;安卓 40426e93 同步)", () => {
    const relay = { type: "openai", baseUrl: "https://relay.example.com/v1", apiKey: "k" } as unknown as Provider;
    expect(reasoningPayloadForProvider(relay, m("some-model"), "off")).toEqual({ reasoning_effort: "none" });
    expect(reasoningPayloadForProvider(relay, m("some-model"), "auto")).toEqual({});
    expect(reasoningPayloadForProvider(relay, m("some-model"), "max")).toEqual({ reasoning_effort: "max" });
  });

  test("温度禁发:K2.5+ 采样参数官方固定(跨 host 生效);旧 kimi 与其他模型不受影响", () => {
    const locked = ["kimi-k3", "k3", "kimi-k3.5", "kimi-k2.5", "kimi-k2.6", "kimi-k2.7-code", "Pro/moonshotai/Kimi-K2.5"];
    for (const id of locked) {
      expect(isModelAllowTemperature({ modelId: id } as unknown as Model)).toBe(false);
    }
    const allowed = ["kimi-latest", "moonshot-v1-8k", "kimi-k2", "gpt-4o"];
    for (const id of allowed) {
      expect(isModelAllowTemperature({ modelId: id } as unknown as Model)).toBe(true);
    }
    // 既有规则回归:o 系与精确 "gpt-5" 仍禁温度
    expect(isModelAllowTemperature({ modelId: "o3" } as unknown as Model)).toBe(false);
    expect(isModelAllowTemperature({ modelId: "gpt-5" } as unknown as Model)).toBe(false);
  });
});

// 2026-09 厂商新格式方言(官方文档口径):智谱 GLM-5.2+/火山 Seed 2.x 的 effort 增强、
// 强制思考型号的 off 防御、DeepSeek v4 收拢表、硅基 V4 系 effort、百炼 K3 budget 防御。
describe("reasoningPayloadForProvider — 2026-09 新格式方言", () => {
  const mk = (baseUrl: string) => ({ type: "openai", baseUrl, apiKey: "k" }) as unknown as Provider;
  const model = (modelId: string) => ({ modelId, abilities: ["REASONING"] }) as unknown as Model;
  const zhipu = mk("https://open.bigmodel.cn/api/paas/v4");
  const ark = mk("https://ark.cn-beijing.volces.com/api/v3");
  const deepseek = mk("https://api.deepseek.com/v1");
  const siliconflow = mk("https://api.siliconflow.cn/v1");
  const dashscope = mk("https://dashscope.aliyuncs.com/compatible-mode/v1");

  test("智谱 GLM-5.3:effort 查窄表并发;off 不发 disabled(强制思考,官方 400)", () => {
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.3"), "MAX")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.3-flash"), "medium")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.3"), "off")).toEqual({});
    expect(reasoningPayloadForProvider(zhipu, model("glm-4.7"), "off")).toEqual({});
    const zai = mk("https://api.z.ai/api/paas/v4");
    expect(reasoningPayloadForProvider(zai, model("glm-5.3-flash"), "medium")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
  });

  test("Issue #69: GLM-5.3-Flash 经第三方透传中转(Chat Completions 与 Responses API)均收拢至 low/high/max", () => {
    const relay = mk("https://api.opendesign.example.com/v1");
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "auto")).toEqual({});
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "off")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "minimal")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "low")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "medium")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "high")).toEqual({ reasoning_effort: "high" });
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "xhigh")).toEqual({ reasoning_effort: "max" });
    expect(reasoningPayloadForProvider(relay, model("GLM-5.3-Flash"), "max")).toEqual({ reasoning_effort: "max" });

    // 第三方 Responses 端点不发 OpenAI 私有 summary:"auto"(防第三方网关 400);官方端点仍发 summary:"auto"。
    expect(responseApiReasoningForProvider(relay, model("GLM-5.3-Flash"), "auto")).toBeUndefined();
    expect(responseApiReasoningForProvider(relay, model("GLM-5.3-Flash"), "medium")).toEqual({ effort: "high" });
    expect(responseApiReasoningForProvider(relay, model("GLM-5.3-Flash"), "off")).toEqual({ effort: "low" });
    expect(responseApiReasoningForProvider(relay, model("GLM-5.3-Flash"), "xhigh")).toEqual({ effort: "max" });
    const officialOpenAi = mk("https://api.openai.com/v1");
    expect(responseApiReasoningForProvider(officialOpenAi, model("GLM-5.3-Flash"), "auto")).toEqual({ summary: "auto" });
    expect(responseApiReasoningForProvider(officialOpenAi, model("GLM-5.3-Flash"), "medium")).toEqual({
      summary: "auto",
      effort: "high",
    });
  });

  test("智谱 GLM-5.2:effort 收拢至官方 [high, max](docs.z.ai / models.dev 核实);可关思考", () => {
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.2"), "xhigh")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.2"), "high")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(zhipu, model("glm-5.2"), "off")).toEqual({
      thinking: { type: "disabled" },
    });
  });

  test("智谱 GLM-5.1 及以下:仅 thinking 开关,不发 effort(现状保持)", () => {
    expect(reasoningPayloadForProvider(zhipu, model("glm-5"), "max")).toEqual({
      thinking: { type: "enabled" },
    });
  });

  test("火山 Doubao Seed 2.x:effort 查 seed2 表(minimal 档映 low,xhigh/max 收 high);老系不发", () => {
    expect(reasoningPayloadForProvider(ark, model("doubao-seed-2-0-pro-260215"), "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(ark, model("doubao-seed-2-0-mini"), "minimal")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
    expect(reasoningPayloadForProvider(ark, model("doubao-seed-2-0-pro-260215"), "off")).toEqual({
      thinking: { type: "disabled" },
    });
    expect(reasoningPayloadForProvider(ark, model("doubao-1.5-thinking-pro"), "max")).toEqual({
      thinking: { type: "enabled" },
    });
  });

  test("DeepSeek 官方:v4 收拢表 xhigh→high(2026-09 口径,与 K3 表拆分)", () => {
    expect(reasoningPayloadForProvider(deepseek, model("deepseek-v4-pro"), "xhigh")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(deepseek, model("deepseek-v4-pro"), "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
  });

  test("SiliconFlow:原生 effort 型号收拢并发 enable_thinking+reasoning_effort;预算型号发 enable_thinking+thinking_budget(零 SKU 死名单)", () => {
    expect(reasoningPayloadForProvider(siliconflow, model("Pro/deepseek-ai/DeepSeek-V4-Pro"), "xhigh")).toEqual({
      enable_thinking: true,
      reasoning_effort: "max",
    });
    expect(reasoningPayloadForProvider(siliconflow, model("Qwen/Qwen3.5-397B-A17B"), "high")).toEqual({
      enable_thinking: true,
      thinking_budget: 8000,
    });
    expect(reasoningPayloadForProvider(siliconflow, model("Qwen/Qwen3.5-397B-A17B"), "auto")).toEqual({
      enable_thinking: true,
    });
  });

  test("百炼分代:qwen3.8 走 reasoning_effort;直供 kimi-k3 开关+effort;旧系 enable_thinking+budget", () => {
    // qwen3.8 系(2026-10 官方):effort 推荐控制面,档位收拢(max/high→xhigh、minimal→low),
    // off 发 none(这代思考可关),auto 不发;旧参数与 effort 互斥,绝不并发。
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-max"), "max")).toEqual({ reasoning_effort: "xhigh" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-flash"), "minimal")).toEqual({ reasoning_effort: "low" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-2.4t-a95b"), "medium")).toEqual({ reasoning_effort: "medium" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-max"), "off")).toEqual({ reasoning_effort: "none" });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.8-max"), "auto")).toEqual({});
    // 直供 kimi-k3:enable_thinking 开关(官方支持 false 关思考)+effort 档位(max/high/low)。
    expect(reasoningPayloadForProvider(dashscope, model("kimi-k3"), "high")).toEqual({
      enable_thinking: true,
      reasoning_effort: "high",
    });
    expect(reasoningPayloadForProvider(dashscope, model("kimi-k3"), "off")).toEqual({ enable_thinking: false });
    // Qwen3~3.7/VL 混合思考系:文档未废弃旧参数,维持 enable_thinking+thinking_budget。
    expect(reasoningPayloadForProvider(dashscope, model("qwen3-max"), "high")).toEqual({
      enable_thinking: true,
      thinking_budget: 8000,
    });
    expect(reasoningPayloadForProvider(dashscope, model("qwen3.5-397b-a17b"), "low")).toEqual({
      enable_thinking: true,
      thinking_budget: 1000,
    });
  });
});

describe("responseApiMessagesFromUiMessages — 历史 reasoning 项方言（2026-09-05 内测火山 400）", () => {
  const twoRoundMessages = [
    { id: "u1", role: "USER", parts: [{ type: "text", text: "第一问" }], annotations: [], createdAt: 1 },
    {
      id: "a1",
      role: "ASSISTANT",
      parts: [
        { type: "reasoning", reasoning: "历史思考", createdAt: "2026-09-05T14:00:00Z" },
        { type: "tool", toolCallId: "call_1", toolName: "lookup", input: "{}", output: [{ type: "text", text: "r" }], approvalState: { type: "auto" } },
        { type: "text", text: "第一答" },
      ],
      annotations: [],
      createdAt: 2,
    },
    { id: "u2", role: "USER", parts: [{ type: "text", text: "第二问" }], annotations: [], createdAt: 3 },
  ] as never[];

  test("默认（官方语义）回传 reasoning 项，fc/out/text 完整", () => {
    const input = responseApiMessagesFromUiMessages(twoRoundMessages) as Array<Record<string, unknown>>;
    expect(input.map((item) => String(item.type ?? item.role))).toEqual([
      "user", "reasoning", "function_call", "function_call_output", "assistant", "user",
    ]);
  });

  test("includeReasoningItems=false（第三方端点）剥除 reasoning 项，其余项不受影响", () => {
    const input = responseApiMessagesFromUiMessages(twoRoundMessages, undefined, false) as Array<Record<string, unknown>>;
    expect(input.map((item) => String(item.type ?? item.role))).toEqual([
      "user", "function_call", "function_call_output", "assistant", "user",
    ]);
    // 火山报障核心断言：任何项都不缺 role/type 判别字段，序列化无 null
    expect(JSON.parse(JSON.stringify(input)).every((item: unknown) => item !== null)).toBe(true);
  });

  // 2026-09-07 内测报障:第二问必报 MissingParameter input.arguments。历史库里可能残留
  // 空参工具卡(旧版 Responses 双 id 串台产的幽灵卡),历史编码必须把它归一成 "{}" 而不是
  // 原样发空串——否则老会话每问必炸,且用户无从修复(卡已落库)。
  test("历史里的空参工具卡回传时归一成 \"{}\"（严格端点必填校验）", () => {
    const withEmptyArgs = [
      {
        id: "a1",
        role: "ASSISTANT",
        parts: [
          { type: "tool", toolCallId: "call_ghost", toolName: "lookup", input: "", output: [], approvalState: { type: "auto" } },
          { type: "text", text: "答" },
        ],
        annotations: [],
        createdAt: 1,
      },
      { id: "u2", role: "USER", parts: [{ type: "text", text: "第二问" }], annotations: [], createdAt: 2 },
    ] as never[];
    const input = responseApiMessagesFromUiMessages(withEmptyArgs) as Array<Record<string, unknown>>;
    const call = input.find((item) => item.type === "function_call")!;
    expect(call.arguments).toBe("{}");
    // 配对的结果项同样不能是空串（同类必填校验）。
    const output = input.find((item) => item.type === "function_call_output")!;
    expect(String(output.output ?? "").length).toBeGreaterThan(0);
  });

  test("空结果的 tool_result 在 Claude 侧不产空 text block（Anthropic 拒空块）", () => {
    const blocks = claudeBlocksFromUiParts([]);
    expect(blocks).toHaveLength(1);
    expect(String((blocks[0] as { text?: string }).text ?? "").length).toBeGreaterThan(0);
  });

  test("chat-completions 历史同纪律：空参 tool_calls 也归一成 \"{}\"", () => {
    const items = openAiChatMessagesFromUiMessages(
      "",
      [
        message("ASSISTANT", [
          { type: "tool", toolCallId: "call_ghost", toolName: "lookup", input: "", output: [], approvalState: { type: "auto" } },
        ]),
      ],
      undefined,
      true,
    );
    const assistantTurn = items.find((item) => Array.isArray(item.tool_calls))!;
    const toolCalls = assistantTurn.tool_calls as Array<{ function: { arguments: string } }>;
    expect(toolCalls[0]!.function.arguments).toBe("{}");
  });
});

// Responses 函数工具显式关 strict(安卓 a6dbb8cd 同步,#1990):不带 strict 时
// Responses 按严格模式处理,schema 可选字段全变必填,模型硬填默认值致参数校验失败。
// 单源投影 responseApiFunctionTool(orchestrator 流式/非流式两出口共用)。
describe("responseApiFunctionTool — strict:false 显式声明", () => {
  test("声明带 strict:false,四个字段齐备", () => {
    const tool = responseApiFunctionTool({
      function: {
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    });
    expect(tool).toEqual({
      type: "function",
      name: "get_weather",
      description: "Get weather",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      strict: false,
    });
  });

  test("参数缺省时兜底空 schema,不因 undefined 出线(Responses 拒非法 parameters)", () => {
    const tool = responseApiFunctionTool({ function: { name: "noop" } });
    expect(tool.parameters).toEqual({ type: "object", properties: {} });
    expect(tool.strict).toBe(false);
  });
});

// 防双搜裁决(对齐安卓 ChatToolFactory.kt:21):外挂 search_web 与模型内置搜索互斥。
// 这是外挂搜索注入源(openAiSearchTools)的唯一门控,聊天/pi/未来引擎同口消费,
// 谓词回归会直接打破 Responses 路的内置/外挂互斥 → 双搜。
describe("shouldUseExternalWebSearch — 内置/外挂搜索互斥", () => {
  const builtInSearchModel = { tools: ["search"] } as unknown as Model;
  const builtInSearchObjModel = { tools: [{ type: "search" }] } as unknown as Model;
  const plainModel = { tools: [] } as unknown as Model;

  test("模型带内置 search(字符串或对象形态)→ 外挂让位,无视全局开关", () => {
    expect(shouldUseExternalWebSearch(true, builtInSearchModel)).toBe(false);
    expect(shouldUseExternalWebSearch(true, builtInSearchObjModel)).toBe(false);
    // 大小写不敏感(与 hasBuiltInTool 同口径)。
    expect(shouldUseExternalWebSearch(true, { tools: ["Search"] } as unknown as Model)).toBe(false);
  });

  test("模型无内置 search → 跟随全局开关", () => {
    expect(shouldUseExternalWebSearch(true, plainModel)).toBe(true);
    expect(shouldUseExternalWebSearch(false, plainModel)).toBe(false);
    // 无 tools 字段 / null 模型 → 视为无内置搜索,不阻断外挂。
    expect(shouldUseExternalWebSearch(true, {} as Model)).toBe(true);
    expect(shouldUseExternalWebSearch(true, null)).toBe(true);
    expect(shouldUseExternalWebSearch(true, undefined)).toBe(true);
  });

  test("全局开关关闭时,任何模型都不注入外挂", () => {
    expect(shouldUseExternalWebSearch(false, builtInSearchModel)).toBe(false);
    expect(shouldUseExternalWebSearch(false, null)).toBe(false);
  });
});

describe("一跳强类型协议编码与跨供应商边界护栏", () => {
  const claudeProvider = { type: "claude", promptCaching: false } as unknown as Provider;
  const claudeModelA = { id: "model-claude-a", modelId: "claude-sonnet-4-6", inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;
  const claudeModelB = { id: "model-claude-b", modelId: "claude-opus-4-7", inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;
  const geminiModelA = { id: "model-gemini-a", modelId: "gemini-2.5-pro", inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;
  const geminiModelB = { id: "model-gemini-b", modelId: "gemini-2.5-flash", inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;

  test("materializeMessageParts 显式忽略 loading/未知脏块，绝不 JSON.stringify 泄漏", () => {
    const materialized = materializeMessageParts(
      [
        { type: "loading", label: "生成中" },
        { type: "unknown_future_part", rawBase64: "VERY_LARGE_PAYLOAD" } as unknown as MessagePart,
        { type: "text", text: "正常提问" },
      ],
      visionModel,
    );
    expect(materialized).toEqual([{ kind: "text", text: "正常提问" }]);
  });

  test("护栏 1:Claude 历史 thinking 三条件门控(同模型 + 当前启用思考 + 非空 signature)", () => {
    const signedAssistant: Message = {
      ...message("ASSISTANT", [
        { type: "reasoning", reasoning: "内部推演", createdAt: "2026-01-01T00:00:00Z", metadata: { signature: "sig_valid" } },
        { type: "text", text: "最终回答" },
      ]),
      modelId: claudeModelA.id,
    };
    const unsignedAssistant: Message = {
      ...message("ASSISTANT", [
        { type: "reasoning", reasoning: "无签名兼容端点推演", createdAt: "2026-01-01T00:00:00Z" },
        { type: "text", text: "回答2" },
      ]),
      modelId: claudeModelA.id,
    };
    const nextUser = message("USER", [{ type: "text", text: "追问" }]);

    // 三条件全满足 -> 回放 thinking + signature
    const kept = claudeMessagesFromUiMessages([signedAssistant, nextUser], claudeProvider, claudeModelA, true);
    expect(kept[0]!.content).toEqual([
      { type: "thinking", thinking: "内部推演", signature: "sig_valid" },
      { type: "text", text: "最终回答" },
    ]);

    // 切到不同模型 -> 安全剥离，防跨模型签名校验 400
    const switchedModel = claudeMessagesFromUiMessages([signedAssistant, nextUser], claudeProvider, claudeModelB, true);
    expect(switchedModel[0]!.content).toEqual([{ type: "text", text: "最终回答" }]);

    // 当前请求关闭思考 -> 安全剥离，防 thinking disabled 400
    const thinkingOff = claudeMessagesFromUiMessages([signedAssistant, nextUser], claudeProvider, claudeModelA, false);
    expect(thinkingOff[0]!.content).toEqual([{ type: "text", text: "最终回答" }]);

    // 无签名历史思考 -> 安全剥离，防 signature required 400
    const noSig = claudeMessagesFromUiMessages([unsignedAssistant, nextUser], claudeProvider, claudeModelA, true);
    expect(noSig[0]!.content).toEqual([{ type: "text", text: "回答2" }]);
  });

  test("护栏 2:Claude 跨供应商历史长管道符 toolCallId 确定性收口且 tool_use/tool_result 严格配对", () => {
    expect(normalizeClaudeToolUseId("toolu_01NativeId-OK")).toBe("toolu_01NativeId-OK");

    const foreignIdA = `call_${"a".repeat(45)}|fc_${"b".repeat(40)}_1`;
    const foreignIdB = `call_${"a".repeat(45)}|fc_${"b".repeat(40)}_2`;
    const normA = normalizeClaudeToolUseId(foreignIdA);
    const normB = normalizeClaudeToolUseId(foreignIdB);
    expect(normA).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(normB).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(normA).not.toBe(normB);

    const history: Message[] = [
      message("USER", [{ type: "text", text: "q1" }]),
      message("ASSISTANT", [
        {
          type: "tool",
          toolCallId: foreignIdA,
          toolName: "read_data",
          input: '{"k":1}',
          output: [{ type: "text", text: "ok" }],
          approvalState: { type: "auto" },
        },
        { type: "text", text: "done" },
      ]),
    ];
    const encoded = claudeMessagesFromUiMessages(history, claudeProvider, claudeModelA, false);
    const toolUse = (encoded[1]!.content[0] as { id: string });
    const toolResult = (encoded[2]!.content[0] as { tool_use_id: string });
    expect(toolUse.id).toBe(normA);
    expect(toolResult.tool_use_id).toBe(normA);
  });

  test("护栏 3:Gemini generateContent 并行工具结果合并单条 user 消息 + thoughtSignature 同模型门控", () => {
    const history: Message[] = [
      message("USER", [{ type: "text", text: "同时查两项" }]),
      {
        ...message("ASSISTANT", [
          {
            type: "tool",
            toolCallId: "g1",
            toolName: "fetch_a",
            input: '{"x":1}',
            output: [{ type: "text", text: "resA" }],
            approvalState: { type: "auto" },
            metadata: { thoughtSignature: "tsig_1" },
          },
          {
            type: "tool",
            toolCallId: "g2",
            toolName: "fetch_b",
            input: '{"y":2}',
            output: [{ type: "text", text: "resB" }],
            approvalState: { type: "auto" },
          },
          { type: "text", text: "汇总完毕" },
        ]),
        modelId: geminiModelA.id,
      },
      message("USER", [{ type: "text", text: "下一问" }]),
    ];

    const sameModelContents = googleContentsFromUiMessages(history, geminiModelA);
    // 严格交替: user(q1) -> model(2 functionCalls) -> user(2 functionResponses 合一) -> model(汇总) -> user(q2)
    expect(sameModelContents.map((c) => c.role)).toEqual(["user", "model", "user", "model", "user"]);
    expect(sameModelContents[1]!.parts).toEqual([
      { functionCall: { name: "fetch_a", args: { x: 1 } }, thoughtSignature: "tsig_1" },
      { functionCall: { name: "fetch_b", args: { y: 2 } } },
    ]);
    expect((sameModelContents[2]!.parts as unknown[])).toHaveLength(2);

    // 跨模型切换后自动剥离旧模型 thoughtSignature
    const crossModelContents = googleContentsFromUiMessages(history, geminiModelB);
    expect(crossModelContents[1]!.parts).toEqual([
      { functionCall: { name: "fetch_a", args: { x: 1 } } },
      { functionCall: { name: "fetch_b", args: { y: 2 } } },
    ]);
  });

  test("Responses 视觉模型带 ocrText 时保留图片并同步附带 <image_file_ocr>", () => {
    const userWithOcr = message("USER", [
      { type: "image", url: "data:image/png;base64,QUJD", metadata: { ocrText: "发票金额 100" } },
    ]);
    const items = responseApiMessagesFromUiMessages([userWithOcr], visionModel);
    expect(items).toHaveLength(1);
    expect(items[0]!.content).toEqual([
      { type: "input_image", image_url: "data:image/png;base64,QUJD" },
      { type: "input_text", text: "<image_file_ocr>\n发票金额 100\n</image_file_ocr>" },
    ]);
  });

  test("openAiChatMessagesFromUiMessages 直接产出无私货字段的线上消息", () => {
    const history: Message[] = [
      message("USER", [{ type: "text", text: "hi" }]),
      message("ASSISTANT", [
        {
          type: "tool",
          toolCallId: "call_clean",
          toolName: "search_web",
          input: "{}",
          output: [{ type: "image", url: "data:image/png;base64,AAAA" }, { type: "text", text: "ok" }],
          approvalState: { type: "auto" },
        },
        { type: "text", text: "done" },
      ]),
    ];
    const wire = openAiChatMessagesFromUiMessages("sys", history, visionModel, true);
    const toolTurn = wire.find((m) => m.role === "tool")!;
    expect(toolTurn).toEqual({ role: "tool", tool_call_id: "call_clean", content: "ok" });
    expect(JSON.stringify(toolTurn)).not.toContain("_rikkahub");
  });

  test("Issue #97 回归锁: 多轮累计超过 24 MiB Base64（第 1 轮 4 张 + 第 2 轮 3 张 3.125 MiB PNG，总计 ~29.17 MiB Base64），第 3 轮追问时全部 6 条出站链路 100% 完整携带 7 张图片（0 静默删图、跨轮字节恒等）", () => {
    // 单张 3.125 MiB 原字节对应 4,369,068 个 Base64 字符（7 张合计 30,583,476 字节 ≈ 29.17 MiB > 旧 24 MiB 阈值）
    const perImageBase64Len = Math.ceil((3.125 * 1024 * 1024) / 3) * 4;
    const makeBigDataUrl = (ch: string) => `data:image/png;base64,${ch.repeat(perImageBase64Len)}`;

    const turn1Urls = ["A", "B", "C", "D"].map(makeBigDataUrl);
    const turn2Urls = ["E", "F", "G"].map(makeBigDataUrl);

    const turn1User = message("USER", [
      { type: "text", text: "第一轮发 4 张设计稿" },
      ...turn1Urls.map((url) => ({ type: "image" as const, url })),
    ]);
    const turn1Assistant = message("ASSISTANT", [{ type: "text", text: "已收到前 4 张。" }]);
    const turn2User = message("USER", [
      { type: "text", text: "第二轮补 3 张设计稿" },
      ...turn2Urls.map((url) => ({ type: "image" as const, url })),
    ]);
    const turn2Assistant = message("ASSISTANT", [{ type: "text", text: "已收到后 3 张。" }]);
    const turn3User = message("USER", [{ type: "text", text: "请对比第 1 张和第 7 张的配色差异" }]);

    const historyTurn2 = [turn1User, turn1Assistant, turn2User];
    const historyTurn3 = [turn1User, turn1Assistant, turn2User, turn2Assistant, turn3User];
    const claudeProvider = { id: "c", name: "Claude", type: "claude", baseUrl: "https://api.anthropic.com/v1" } as Provider;
    const stubAssistant = { temperature: null, topP: null, maxTokens: null, reasoningLevel: "off" } as unknown as Assistant;

    // 1) OpenAI Chat Completions: 7 张 image_url 完整在列
    const openAiWire = openAiChatMessagesFromUiMessages("sys", historyTurn3, visionModel);
    const openAiImages = openAiWire.flatMap((m) =>
      Array.isArray(m.content) ? m.content.filter((c: any) => c.type === "image_url") : [],
    );
    expect(openAiImages).toHaveLength(7);

    // 2) OpenAI Responses API: 7 张 input_image 完整在列
    const respWire = responseApiMessagesFromUiMessages(historyTurn3, visionModel);
    const respImages = respWire.flatMap((m: any) =>
      Array.isArray(m.content) ? m.content.filter((c: any) => c.type === "input_image") : [],
    );
    expect(respImages).toHaveLength(7);

    // 3) Anthropic Claude: 7 张 image block 完整在列，且第 2 轮与第 3 轮中第 1 轮图片的 Base64 逐字恒等
    const claudeTurn2 = claudeMessagesFromUiMessages(historyTurn2, claudeProvider, visionModel);
    const claudeTurn3 = claudeMessagesFromUiMessages(historyTurn3, claudeProvider, visionModel);
    const claudeImages = claudeTurn3.flatMap((m) => m.content.filter((b) => b.type === "image"));
    expect(claudeImages).toHaveLength(7);
    expect((claudeTurn3[0]!.content[1] as any).source.data).toBe((claudeTurn2[0]!.content[1] as any).source.data);

    // 4) Google Gemini generateContent: 7 张 inlineData 完整在列
    const googleWire = googleContentsFromUiMessages(historyTurn3, visionModel);
    const googleImages = googleWire.flatMap((m: any) =>
      Array.isArray(m.parts) ? m.parts.filter((p: any) => Boolean(p.inlineData)) : [],
    );
    expect(googleImages).toHaveLength(7);

    // 5) Google Interactions API: 7 张 image 元素完整在列
    const interactionsBody = buildInteractionsRequestBody("sys", historyTurn3, visionModel, stubAssistant, []);
    const interactionsImages = ((interactionsBody.input as any[]) ?? []).flatMap((step: any) =>
      Array.isArray(step.content) ? step.content.filter((el: any) => el.type === "image") : [],
    );
    expect(interactionsImages).toHaveLength(7);

    // 6) 工作区 userInputsFor: 4 + 3 = 7 张图片完整进入引擎输入
    const wsInputs = userInputsFor(historyTurn3, visionModel);
    expect(wsInputs[turn1User.id]!.images).toHaveLength(4);
    expect(wsInputs[turn2User.id]!.images).toHaveLength(3);
  });

  test("Claude 25 张 4K 大图多图协议锁: 25 张 3840×2160 图像经线规收敛后全部 <= 2000×2000 且 0 丢图", async () => {
    const { loadPhoton } = await import("../foundation/image-wire");
    const photon = await loadPhoton();
    const rgba = new Uint8Array(2400 * 1350 * 4).fill(42);
    const img = new photon.PhotonImage(rgba, 2400, 1350);
    const oversizedPng = img.get_bytes();
    img.free();

    const prepared = await prepareImageForModelWire(oversizedPng, "image/png");
    expect(prepared.width).toBe(2000);
    expect(prepared.height).toBe(1125);
    const wireDataUrl = `data:${prepared.mime};base64,${Buffer.from(prepared.bytes).toString("base64")}`;

    const history: Message[] = [];
    for (let i = 0; i < 25; i++) {
      history.push(
        message("USER", [
          { type: "text", text: `第 ${i + 1} 张高清截图` },
          { type: "image", url: wireDataUrl },
        ]),
      );
      history.push(message("ASSISTANT", [{ type: "text", text: `已确认第 ${i + 1} 张。` }]));
    }
    history.push(message("USER", [{ type: "text", text: "汇总全部 25 张截图结论" }]));

    const claudeProvider = { id: "c", name: "Claude", type: "claude", baseUrl: "https://api.anthropic.com/v1" } as Provider;
    const wire = claudeMessagesFromUiMessages(history, claudeProvider, visionModel);
    const imageBlocks = wire.flatMap((m) => m.content.filter((b): b is Extract<typeof b, { type: "image" }> => b.type === "image"));
    expect(imageBlocks).toHaveLength(25);
    for (const block of imageBlocks) {
      const header = sniffImageHeader(Uint8Array.from(Buffer.from(block.source.data, "base64")));
      expect(header).not.toBeNull();
      expect(header!.width).toBeLessThanOrEqual(2000);
      expect(header!.height).toBeLessThanOrEqual(2000);
    }
  });
});
