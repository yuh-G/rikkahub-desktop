// model-providers/model-spec/normalize.ts — 工业级模型 ID 归一化与主机提取纯函数。
//
// 职责：
// 1. 仅服务于本地目录查表与家族代数匹配，绝不改动发往上游网关的原始 model.modelId；
// 2. 分级生成由严到宽的候选键：exact → sizedStripped（保留 :20b 等尺寸标签防跨规模误配）→
//    stripped（剥路径前缀、AWS Bedrock 区域/版本包装、聚合商连字符前缀、量化/思维尾缀）→
//    dateTrimmed（剥合法月日校验的日期快照）→ versionFolded（4.5 ↔ 4-5 双向版本折叠）。

import type { ModelReasoningControlMode, ModelReasoningOverride, Provider, ReasoningEffortLevel } from "../../foundation/types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export const ORDERED_REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const EFFORT_LEVEL_SET = new Set<string>(ORDERED_REASONING_EFFORT_LEVELS);
const CONTROL_MODE_SET = new Set<string>(["effort", "budget", "toggle", "none"]);

export interface NormalizedModelCandidates {
  /** 原始小写 ID 与仅剥离非尺寸 `:variant` / `@version` 的精确键。 */
  exact: string[];
  /** 保留 `:20b` → `-20b` 尺寸区分度的剥前缀候选键（防止 `model:20b` 误命中同家族 `120b`）。 */
  sizedStripped: string[];
  /** 剥除路径前缀、Bedrock 包装、聚合前缀、量化/思维装饰后缀后的主干键。 */
  stripped: string[];
  /** 剥除尾部合法日期快照后的基名键。 */
  dateTrimmed: string[];
  /** 版本点号与连字符双向折叠键（`claude-sonnet-4.5` ↔ `claude-sonnet-4-5`）。 */
  versionFolded: string[];
}

export function hostOfUrl(baseUrl: string | null | undefined): string {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return "";
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function hostOfProvider(provider: Pick<Provider, "baseUrl"> | null | undefined): string {
  return hostOfUrl(provider?.baseUrl);
}

/** 剥掉路径前缀（`openai/gpt-6.3-astra` / `Pro/deepseek-ai/DeepSeek-V4-Flash` → 末段）。 */
export function stripPathPrefix(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

/** 剥除 AWS Bedrock 跨区前缀与 `-v1:0` 版本尾缀（`us.anthropic.claude-sonnet-4-5-20250929-v1:0` → `claude-sonnet-4-5-20250929`）。 */
export function stripBedrockWrapper(id: string): string {
  return id
    .replace(/^(?:us|eu|apac|global|ca|ap|sa|me|us-gov)\.(?:anthropic|amazon|meta|mistral|deepseek|cohere|qwen|google)\./, "")
    .replace(/-v\d+:\d+$/, "");
}

/** 剥掉 `:free` / `:thinking` / `:extended` 等冒号变体后缀及 Vertex `@20250514` 后缀。 */
export function stripVariantSuffix(id: string): string {
  return id.replace(/:[^:/]+$/, "").replace(/@[0-9a-z._-]+$/i, "");
}

/** 若冒号后缀是参数规模（如 `qwen3:32b` / `gpt-oss:20b-free`），提取并保留为 `-32b` / `-20b`。 */
function convertColonSizeSuffix(id: string): string | null {
  const withoutAt = id.replace(/@[0-9a-z._-]+$/i, "");
  const match = /^([^:]+):(\d+(?:\.\d+)?b)(?:-[a-z0-9._-]+)?$/i.exec(withoutAt);
  if (!match) return null;
  return `${match[1]}-${match[2]}`;
}

/** 剥除聚合平台常见连字符厂商前缀（如 `zai-org-glm-5.3` → `glm-5.3`）。 */
function stripAggregatorHyphenPrefix(id: string): string {
  return id.replace(
    /^(?:siliconflow|zai-org|deepseek-ai|moonshotai|minimaxai|x-ai|qwen|anthropic|openai|google)-(?=(?:gpt|o[134]|claude|gemini|gemma|deepseek|qwen|qwq|qvq|glm|kimi|minimax|grok|mimo|doubao|step|hy|hunyuan|longcat)\b)/,
    "",
  );
}

/** 不动点剥离量化与非型号本体装饰后缀（`-fp8` / `-bf16` / `-awq` / `-int4` / `-gguf` / `-nothink`）。 */
function stripQuantAndModeDecorators(id: string, stripThinkingTag: boolean): string {
  let current = id;
  for (let i = 0; i < 4; i += 1) {
    let next = current.replace(/-(?:fp8|fp16|bf16|int4|int8|awq|gptq|gguf|mlx|NVFP4)$/i, "");
    if (stripThinkingTag) {
      next = next.replace(/-(?:thinking|think|nothink|non-thinking)$/i, "");
    } else {
      next = next.replace(/-(?:nothink|non-thinking)$/i, "");
    }
    if (next === current || !next) break;
    current = next;
  }
  return current;
}

/** 剥掉末尾合法月日日期/快照段（`-2025-09-29` / `-20250929` / `-260731` / `-0731` / `-ga-260731`）。 */
export function stripTrailingDate(id: string): string {
  return id
    .replace(/-ga-(?:20)?\d{6}$/, "")
    .replace(/-(?:20\d{2})[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])$/, "")
    .replace(/-(?:2[3-9]|3\d)(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "")
    .replace(/-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "");
}

/** 版本号点号转连字符（`4.5` → `4-5`）。 */
export function foldVersionDots(id: string): string {
  return id.replace(/(\d)\.(\d)/g, "$1-$2");
}

/** 单数字小版本连字符转点号（`glm-5-3` → `glm-5.3`、`claude-sonnet-4-5` → `claude-sonnet-4.5`，不触碰多位数日期或 `30b-a3b`）。 */
function unfoldVersionHyphens(id: string): string {
  return id.replace(/([a-z]-?\d)-(\d)(?=$|-[a-z])/g, "$1.$2");
}

/** 剥除企业/中转网关（OneAPI / NewAPI 等）常见的前置渠道徽标、尾随中文营销标签并折叠空白/下划线为标准连字符，
 *  同时对无歧义裸 Claude 档次名（如 `Opus 5.5` / `Fable 5.2 尝鲜`）补全 `claude-` 前缀。
 *  仅用于本地目录查表与家族代数匹配，绝不改动发往上游的原始 `modelId`。 */
export function canonicalizeModelIdForMatch(rawModelId: string | null | undefined): string {
  if (typeof rawModelId !== "string") return "";
  let s = rawModelId.trim().toLowerCase();
  if (!s) return "";

  // 1. 剥除前置渠道/分组方括号与圆括号徽标（如 `[VIP] `、`【官转】`、`(渠道A) `）
  for (let i = 0; i < 2; i += 1) {
    const next = s
      .replace(/^(?:\[[^\]\r\n]{1,24}\]|【[^】\r\n]{1,24}】|（[^）\r\n]{1,24}）|\([^)\r\n]{1,24}\))\s*/, "")
      .trim();
    if (next && next !== s) s = next;
    else break;
  }

  // 2. 剥除尾部目录/渠道括注噪音（如 `(latest)`、`（尝鲜）`、`【满血】`、`[高速]`、`(官转)`）
  for (let i = 0; i < 2; i += 1) {
    const next = s
      .replace(/\s*(?:【[^】\r\n]{1,24}】|（[^）\r\n]{1,24}）|\[[^\]\r\n]{1,24}\])\s*$/, "")
      .replace(
        /\s*\((?:latest|preview|beta|alpha|free|vip|official|[^)\r\n]*[\u4e00-\u9fff][^)\r\n]*)\)\s*$/i,
        "",
      )
      .trim();
    if (next && next !== s) s = next;
    else break;
  }

  // 3. 剥除紧跟在西文型号后的中文营销/渠道尾缀（如 `Fable 5.2 尝鲜`、`gpt-6.1-sol-满血版`、`claude-opus-4-6-逆向`）
  const withoutCjkSuffix = s.replace(/(?:[\s\-_:]+[\u4e00-\u9fff][\u4e00-\u9fff0-9a-z]*)+$/i, "").trim();
  if (withoutCjkSuffix && /[a-z0-9]/i.test(withoutCjkSuffix)) {
    s = withoutCjkSuffix;
  }

  // 4. 规整斜杠两侧空白并将空白/下划线折叠为单连字符（`Claude Sonnet 5` → `claude-sonnet-5`）
  s = s
    .replace(/\s*\/\s*/g, "/")
    .replace(/[\s_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");

  // 5. 无歧义裸 Claude 档次前缀补全（保留路径前缀时仅转换末段：`Opus 5.5` → `claude-opus-5.5`，`Fable 5.1` → `claude-fable-5.1`）
  const slashIdx = s.lastIndexOf("/");
  const prefix = slashIdx >= 0 ? s.slice(0, slashIdx + 1) : "";
  const stem = slashIdx >= 0 ? s.slice(slashIdx + 1) : s;
  if (/^(?:opus|sonnet|haiku|fable|mythos)-(?=\d)/i.test(stem)) {
    return `${prefix}claude-${stem}`;
  }
  return s;
}

/** 生成 Anthropic 版本与档次双向词序候选（`claude-4.6-opus` ↔ `claude-opus-4.6`、`claude-3.7-sonnet` ↔ `claude-sonnet-3.7`）。 */
function swapAnthropicTierVersionOrder(stem: string): string | null {
  const verFirst = /^claude-(\d+(?:[.-]\d+)?)-(opus|sonnet|haiku|fable|mythos)(?=$|-)(.*)$/i.exec(stem);
  if (verFirst) {
    return `claude-${verFirst[2]}-${verFirst[1]}${verFirst[3] ?? ""}`;
  }
  const tierFirst = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+(?:[.-]\d+)?)(?=$|-)(.*)$/i.exec(stem);
  if (tierFirst) {
    return `claude-${tierFirst[2]}-${tierFirst[1]}${tierFirst[3] ?? ""}`;
  }
  return null;
}

function pushUnique(target: string[], value: string | null | undefined): void {
  if (value && !target.includes(value)) target.push(value);
}

/** 生成有序的精确查询键与归一化候选键（越靠前越精确）。 */
export function normalizeModelLookupCandidates(modelId: string | null | undefined): NormalizedModelCandidates {
  if (typeof modelId !== "string") {
    return { exact: [], sizedStripped: [], stripped: [], dateTrimmed: [], versionFolded: [] };
  }
  const lower = modelId.trim().toLowerCase();
  if (!lower) {
    return { exact: [], sizedStripped: [], stripped: [], dateTrimmed: [], versionFolded: [] };
  }
  const canonical = canonicalizeModelIdForMatch(modelId);

  const exact: string[] = [lower];
  if (canonical && canonical !== lower) {
    pushUnique(exact, canonical);
  }
  const colonSizedFull = convertColonSizeSuffix(canonical || lower);
  if (!colonSizedFull) {
    pushUnique(exact, stripVariantSuffix(lower));
    if (canonical && canonical !== lower) {
      pushUnique(exact, stripVariantSuffix(canonical));
    }
  }

  const baseForStem = canonical || lower;
  const sizedStripped: string[] = [];
  const bedrockStripped = stripBedrockWrapper(stripPathPrefix(baseForStem));
  const colonSizedStem = convertColonSizeSuffix(bedrockStripped);
  if (colonSizedFull) pushUnique(sizedStripped, colonSizedFull);
  if (colonSizedStem) {
    pushUnique(sizedStripped, colonSizedStem);
    pushUnique(sizedStripped, stripAggregatorHyphenPrefix(colonSizedStem));
  }

  const stripped: string[] = [];
  const pushStrippedWithClaudeSwap = (val: string) => {
    pushUnique(stripped, val);
    const swapped = swapAnthropicTierVersionOrder(val);
    if (swapped) pushUnique(stripped, swapped);
  };

  pushStrippedWithClaudeSwap(bedrockStripped);
  const noVariant = stripVariantSuffix(bedrockStripped);
  pushStrippedWithClaudeSwap(noVariant);
  const noAggPrefix = stripAggregatorHyphenPrefix(noVariant);
  pushStrippedWithClaudeSwap(noAggPrefix);
  const noQuant = stripQuantAndModeDecorators(noAggPrefix, false);
  pushStrippedWithClaudeSwap(noQuant);
  const noThinkingTag = stripQuantAndModeDecorators(noAggPrefix, true);
  pushStrippedWithClaudeSwap(noThinkingTag);

  const dateTrimmed: string[] = [];
  for (const cand of [...exact, ...sizedStripped, ...stripped]) {
    const trimmed = stripTrailingDate(cand);
    if (trimmed !== cand) {
      pushUnique(dateTrimmed, trimmed);
      const swappedTrimmed = swapAnthropicTierVersionOrder(trimmed);
      if (swappedTrimmed) pushUnique(dateTrimmed, swappedTrimmed);
      const postQuant = stripQuantAndModeDecorators(trimmed, true);
      if (postQuant !== trimmed) {
        pushUnique(dateTrimmed, postQuant);
        const swappedPostQuant = swapAnthropicTierVersionOrder(postQuant);
        if (swappedPostQuant) pushUnique(dateTrimmed, swappedPostQuant);
      }
    }
  }

  const versionFolded: string[] = [];
  for (const cand of [...sizedStripped, ...stripped, ...dateTrimmed]) {
    const dashFolded = foldVersionDots(cand);
    if (dashFolded !== cand) pushUnique(versionFolded, dashFolded);
    const dotUnfolded = unfoldVersionHyphens(cand);
    if (dotUnfolded !== cand) pushUnique(versionFolded, dotUnfolded);
  }

  return { exact, sizedStripped, stripped, dateTrimmed, versionFolded };
}

/** 清洗校验用户持久化的 `Model.reasoningOverride`：非法结构一律退回 `undefined`（自动识别）。 */
export function normalizeModelReasoningOverride(raw: unknown): ModelReasoningOverride | undefined {
  if (!isRecord(raw)) return undefined;
  const mode = String(raw.mode ?? "").trim().toLowerCase();
  if (!CONTROL_MODE_SET.has(mode)) return undefined;
  const typedMode = mode as ModelReasoningControlMode;
  if (typedMode === "none") return { mode: "none" };
  if (typedMode === "toggle") return { mode: "toggle", canDisable: true };
  if (typedMode === "budget") {
    return {
      mode: "budget",
      ...(typeof raw.canDisable === "boolean" ? { canDisable: raw.canDisable } : {}),
    };
  }
  const rawLevels = Array.isArray(raw.levels) ? raw.levels : [];
  const validSet = new Set<ReasoningEffortLevel>();
  for (const item of rawLevels) {
    const lower = String(item ?? "").trim().toLowerCase();
    if (EFFORT_LEVEL_SET.has(lower)) validSet.add(lower as ReasoningEffortLevel);
  }
  const ordered = ORDERED_REASONING_EFFORT_LEVELS.filter((lvl) => validSet.has(lvl));
  if (ordered.length === 0) return undefined;
  return {
    mode: "effort",
    levels: ordered,
    ...(typeof raw.canDisable === "boolean" ? { canDisable: raw.canDisable } : {}),
  };
}
