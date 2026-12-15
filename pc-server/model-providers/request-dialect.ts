/** 统一请求方言（request dialect）——跨引擎基础协议常量与代际谓词单源。
 *
 *  说明：
 *  - 模型思考强度挡位、预算区间、采样策略与线上协议方言合成已整体升级至
 *    `model-providers/model-spec/`（基于 models.dev + 随包目录五级解析，零 SKU 死名单）；
 *  - 本模块专注承载跨引擎共享的基础协议不变量（官方 OpenAI 主机判定、system 角色约束、
 *    max_tokens 字段名、Responses 历史思考回传门控、一手文档核实的 OUTPUT_LIMIT_FACTS 输出上限表、
 *    标准思考预算阶梯与精简模型代际谓词）。 */

import { canonicalizeModelIdForMatch } from "./model-spec/normalize";

/** 官方 OpenAI 系主机（api.openai.com / Azure OpenAI）。 */
export function isOfficialOpenAiHost(host: string): boolean {
  return host === "api.openai.com" || host.endsWith(".openai.azure.com");
}

/** 方言事实：系统提示词永不使用 "developer" 角色，恒发 "system"。 */
export const OPENAI_DEVELOPER_ROLE_ALLOWED = false;

/** 方言事实：chat completions 的输出上限字段名（官方口 max_completion_tokens，其余 max_tokens）。 */
export function openAiMaxTokensField(host: string): "max_tokens" | "max_completion_tokens" {
  return isOfficialOpenAiHost(host) ? "max_completion_tokens" : "max_tokens";
}

/** 方言事实：Responses API 的历史 reasoning 项仅对官方 OpenAI 主机回传。 */
export function responsesHistoryReasoningAllowed(host: string): boolean {
  return isOfficialOpenAiHost(host);
}

// ===== Kimi（Moonshot）代际谓词 =====

const KIMI_K3_RE = /(kimi[-._/]?|^)k[-._]?3(?![0-9])/i;
const KIMI_K2_7_RE = /(kimi[-._/]?|^)k[-._]?2[-._]7(?![0-9])/i;
const KIMI_K2_6_RE = /(kimi[-._/]?|^)k[-._]?2[-._]6(?![0-9])/i;
const KIMI_SAMPLING_LOCKED_RE = /(kimi[-._/]?|^)k[-._]?(3|2[-._][567])(?![0-9])/i;

export function isKimiK3Model(modelId: string): boolean {
  return KIMI_K3_RE.test(canonicalizeModelIdForMatch(modelId) || modelId);
}
export function isKimiK27Model(modelId: string): boolean {
  return KIMI_K2_7_RE.test(canonicalizeModelIdForMatch(modelId) || modelId);
}
export function isKimiK26Model(modelId: string): boolean {
  return KIMI_K2_6_RE.test(canonicalizeModelIdForMatch(modelId) || modelId);
}
export function isKimiSamplingLockedModel(modelId: string): boolean {
  return KIMI_SAMPLING_LOCKED_RE.test(canonicalizeModelIdForMatch(modelId) || modelId);
}
export function isKimiReasoningModel(modelId: string): boolean {
  return KIMI_SAMPLING_LOCKED_RE.test(canonicalizeModelIdForMatch(modelId) || modelId);
}

/** 标准思考预算阶梯（token）：对话引擎与工作区引擎共用。 */
export const THINKING_BUDGET_BY_LEVEL: Readonly<Record<string, number>> = {
  off: 0,
  low: 1_000,
  medium: 2_000,
  high: 8_000,
  xhigh: 16_000,
  max: 32_000,
};

export function budgetTokensFor(level: string): number {
  return THINKING_BUDGET_BY_LEVEL[level] ?? 8_000;
}

/** 输出上限的最终兜底（Anthropic max_tokens 必填；工作区 pi 模型配置必填）。 */
export const DEFAULT_OUTPUT_TOKENS = 64_000;

export interface OutputLimitFact {
  match: (modelId: string) => boolean;
  cap: number;
  source: string;
}

export const OUTPUT_LIMIT_FACTS: readonly OutputLimitFact[] = [
  {
    match: isZhipuGlm53Model,
    cap: 131_072,
    source:
      "docs.bigmodel.cn GLM-5.3 模型页「支持 1M 上下文窗口，最大输出 Tokens 为 128K」" +
      " + 上游报文 [1210][max_tokens参数非法：限制数值范围[1,131072]](2026-09-09 核实)",
  },
  {
    match: (id) => /gpt[-._]?5[.-]6/i.test(id) || /gpt[-._]?6/i.test(id),
    cap: 128_000,
    source: "OpenAI 官方模型页(gpt-6-astra / gpt-5.6-sol/terra/luna)「Max output 128K · Context 1.05M」(2026-09-17 官方截图直证)",
  },
  {
    match: (id) => /claude-(opus|sonnet)[-._]?5([.-]5)?\b/i.test(id) || /claude-(opus|sonnet)-5-5/i.test(id),
    cap: 128_000,
    source:
      "platform.claude.com/docs/en/about-claude/models/overview「Claude Opus 5.5 / Sonnet 5.5 Context 1M · Max output 128K」(2026-10-04 直抓)",
  },
  {
    match: (id) => /claude-opus-4[.-]8/i.test(id),
    cap: 128_000,
    source: "platform.claude.com/docs/en/models/opus-4-8/overview「Context 1M · Max output 128K」(2026-09-17 直抓)",
  },
  {
    match: (id) => /gemini-3[.-]5[.-]?flash/i.test(id) || /gemini-3[.-]5(?!.*pro)/i.test(id),
    cap: 65_536,
    source: "ai.google.dev/gemini-api/docs/models「Gemini 3.5 Flash Output token limit 65,536」(2026-09-17 直抓)",
  },
  {
    match: (id) => /deepseek.*(v[-._]?4[-._]?1|flash)/i.test(id) || /^deepseek-flash/i.test(id),
    cap: 384_000,
    source: "api-docs.deepseek.com/quick_start/pricing「MAXIMUM: 384K · Context 1M」(2026-09-17 直抓)",
  },
  {
    match: (id) => /glm-5\.2/i.test(id),
    cap: 131_072,
    source: "docs.z.ai/guides/llm/glm-5.2「Maximum supported max_tokens: 131,072」(2026-09-17 直抓)",
  },
  {
    match: isKimiK3Model,
    cap: 131_072,
    source: "platform.kimi.com/docs/api/chat「此值为期望返回的 Token 长度,默认 131072」(2026-09-17 直抓)",
  },
  {
    match: (id) => /minimax[-._/]?m[-._]?3/i.test(id),
    cap: 512_000,
    source: "minimax.io/models/text/m3 + platform.minimax.io「max_tokens Max: 512000 · 1M context」(2026-09-17 直抓)",
  },
  {
    match: (id) => /step[-._]?3[.-]7[.-]?flash/i.test(id),
    cap: 262_144,
    source: "help.aliyun.com/model-studio/step-3-7-flash「各上限统一 262,144」(2026-09-17 直抓)",
  },
  {
    match: (id) => /longcat[-._]?2/i.test(id),
    cap: 131_072,
    source: "longcat.chat 官方 API 文档「max output 128K · context 1M」(2026-09-17 直抓)",
  },
  {
    match: (id) => /qwen[-._]?3[.-]8[.-]?max/i.test(id),
    cap: 131_072,
    source: "help.aliyun.com/zh/model-studio/qwen3-8-max「最大输出长度 131,072 · 上下文 1M」(2026-09-17 直抓)",
  },
];

export function registeredOutputLimit(modelId: string): number | null {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  for (const fact of OUTPUT_LIMIT_FACTS) {
    if (fact.match(canonical)) return fact.cap;
  }
  return null;
}

/** 档位值域归一化（统一小写，off/none 归并 off）。 */
export function reasoningLevelNormalized(level: string | null | undefined): string {
  const normalized = String(level ?? "").toLowerCase();
  return normalized === "off" || normalized === "none" ? "off" : normalized;
}

// ===== 厂商主机与模型代际谓词（供 model-spec/ 事实合成与离线兜底消费）=====

export function isZhipuOfficialHost(host: string): boolean {
  return host === "open.bigmodel.cn" || host === "api.z.ai";
}

export function isZhipuEffortModel(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  const m = /glm[-._]?(\d+)(?:\.(\d+))?/i.exec(canonical);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 2);
}

export function isZhipuGlm53Model(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return /glm[-._]?5[.-]3(?![0-9])/i.test(canonical);
}

export function isZhipuForcedThinkingModel(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return (
    isZhipuGlm53Model(canonical) ||
    /glm[-._]?4[.-]7(?![0-9])/i.test(canonical) ||
    /glm[-._]?4[.-]5v(?![0-9a-z])/i.test(canonical)
  );
}

export function isArkSeed2Model(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return /doubao-seed-[2-9]/i.test(canonical);
}

export function isDashScopeEffortQwenModel(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  const m = /qwen[-._]?(\d+)(?:\.(\d+))?/i.exec(canonical);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > 3 || (major === 3 && minor >= 8);
}

export function isMiMoOfficialHost(host: string): boolean {
  return host === "api.xiaomimimo.com" || host.endsWith(".xiaomimimo.com");
}

// ===== Gemini 3.x / 4.x thinkingLevel 档位事实 =====

const GEMINI3_PRO_THINKING_LEVEL_BY_LEVEL = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "high",
} as const;

const GEMINI3_THINKING_LEVEL_BY_LEVEL = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
} as const;

export function isGemini3ProModel(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return /gemini-3(?:[.-]\d+)?-pro/i.test(canonical);
}

export function isThinkingLevelGeminiModel(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return /\bgemini[-._]?[34]\b/i.test(canonical);
}

export function gemini3ThinkingLevelFor(modelId: string, level: string, allowXhigh = false): string {
  if (allowXhigh && (level === "xhigh" || level === "max")) return "xhigh";
  const table = isGemini3ProModel(modelId) ? GEMINI3_PRO_THINKING_LEVEL_BY_LEVEL : GEMINI3_THINKING_LEVEL_BY_LEVEL;
  return (table as Record<string, string>)[level] ?? "high";
}

// ===== 基础采样参数永久锁定谓词 =====

export function isSamplingLockedModel(modelId: string): boolean {
  const canonical = canonicalizeModelIdForMatch(modelId) || modelId;
  return /(^o\d|[/:_-]o\d)/i.test(canonical) || /^gpt[-._]?5$/i.test(canonical) || isKimiSamplingLockedModel(canonical);
}
