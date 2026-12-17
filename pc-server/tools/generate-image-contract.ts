// tools/generate-image-contract.ts — 对话生图工具 (generate_image) 的 Schema 与结构化结果契约
//
// 纯浏览器安全(零 node: / bun: 依赖):pc-server(定义 / 执行 / 重试路由)与 web-ui(内联卡片)同源共享。
//
// 契约纪律(为备份恢复、跨机器、「对话 ↔ 工作区」互转铺路):
// 1. Schema 在两种会话模式下恒定——工具列表不随模式或设置变化,多轮 KV 缓存与历史回放永远一致;
//    工作区专属参数(workspace_image_path / save_to)在执行时按会话当前运行时判定,不可用即软失败。
// 2. 写进历史的载荷只含「与模式无关、与机器无关」的事实:作品句柄 `images[].id`(会话内冻结)、尺寸、
//    以及已发生的动作结果 `saved_to`(工作区相对路径)。绝不写全局自增 file_id 或本机绝对路径。

export const GENERATE_IMAGE_TOOL_NAME = "generate_image" as const;

export const GENERATE_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
] as const;

export type GenerateImageToolAspectRatio = (typeof GENERATE_IMAGE_ASPECT_RATIOS)[number];

export const GENERATE_IMAGE_SOURCE_MODES = [
  "none",
  "latest_user_image",
  "latest_generated_image",
] as const;

export type GenerateImageSourceMode = (typeof GENERATE_IMAGE_SOURCE_MODES)[number];

const MAX_REFERENCE_IMAGES = 16;

export interface NormalizedGenerateImageToolInput {
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
  /** 历史 generate_image 结果中的作品句柄 `images[].id`。 */
  referenceImageIds: string[];
  /** 兼容旧版载荷暴露过的 `file_id`(仅在当前会话选中路径内匹配)。 */
  legacyReferenceFileIds: number[];
  workspaceImagePath: string;
  saveTo: string;
}

export interface GenerateImageSucceededItem {
  /** 作品句柄:后续轮次通过 `reference_image_ids` 精确引用这张图。 */
  id: string;
  width?: number;
  height?: number;
  revised_prompt?: string;
  /** 工作区会话中按 `save_to` 实际写入的工作区相对路径。 */
  saved_to?: string;
}

export interface GenerateImageSucceededPayload {
  status: "succeeded";
  model: string;
  provider?: string;
  aspect_ratio: GenerateImageToolAspectRatio;
  source_image: GenerateImageSourceMode;
  images: GenerateImageSucceededItem[];
  /** 非致命提示(如 save_to 在当前会话不可用 / 写入失败),图片本身已成功生成。 */
  warnings?: string[];
  instruction: string;
}

export interface GenerateImageSkippedPayload {
  status: "skipped";
  code: "IMAGE_MODEL_UNCONFIGURED";
  ui_state: "inline_setup_card_rendered";
  preserved_prompt: string;
  aspect_ratio: GenerateImageToolAspectRatio;
  source_image: GenerateImageSourceMode;
  instruction: string;
}

export type GenerateImageFailureCode =
  | "UPSTREAM_GENERATION_ERROR"
  | "INVALID_ARGUMENTS"
  | "REFERENCE_IMAGE_NOT_FOUND"
  | "WORKSPACE_IMAGE_ERROR";

export interface GenerateImageFailedPayload {
  status: "failed";
  code: GenerateImageFailureCode;
  error: string;
  ui_state: "inline_retry_card_rendered";
  preserved_prompt: string;
  aspect_ratio: GenerateImageToolAspectRatio;
  source_image: GenerateImageSourceMode;
  instruction: string;
}

export type GenerateImageToolPayload =
  | GenerateImageSucceededPayload
  | GenerateImageSkippedPayload
  | GenerateImageFailedPayload;

export const GENERATE_IMAGE_TOOL_DESCRIPTION = [
  "Generate a new image or edit an existing one. The result is rendered inline in the conversation UI.",
  "",
  "When to use: the user asks to draw, illustrate, design, render, or visually modify an image.",
  "",
  "Parameters:",
  "- `prompt`: a concrete visual description (subject, composition, lighting, style), or precise edit instructions when reference images are used.",
  "- `source_image` (optional): `latest_user_image` uses the image(s) from the most recent user message that contains images (this works even if you only see `<attached_image>` or `<image_file_ocr>` text instead of pixels); `latest_generated_image` uses the most recent image generated in this conversation.",
  "- `reference_image_ids` (optional): `images[].id` values from earlier `generate_image` results, to edit a specific older image.",
  "- `workspace_image_path` (optional, Workspace sessions only): an existing image file inside the workspace to use as a reference.",
  "- `save_to` (optional, Workspace sessions only): a workspace-relative file path where the generated image is also written, e.g. `assets/hero.png`.",
  "",
  "Do not repeat the generated image as Markdown; the UI already displays it.",
].join("\n");

export function generateImageToolParametersSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description:
          "Visual description for a new image, or specific modification instructions when editing reference images.",
      },
      aspect_ratio: {
        type: "string",
        enum: [...GENERATE_IMAGE_ASPECT_RATIOS],
        description: "Target aspect ratio. Defaults to '1:1'.",
      },
      source_image: {
        type: "string",
        enum: [...GENERATE_IMAGE_SOURCE_MODES],
        description:
          "Reference image source: 'none' (default) for text-to-image, 'latest_user_image' for the user's most recently attached image(s), 'latest_generated_image' for the most recently generated image in this conversation.",
      },
      reference_image_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional `images[].id` values from earlier `generate_image` results in this conversation, used as reference images.",
      },
      workspace_image_path: {
        type: "string",
        description:
          "Optional, Workspace sessions only: path of an existing image file inside the workspace to use as a reference image.",
      },
      save_to: {
        type: "string",
        description:
          "Optional, Workspace sessions only: workspace-relative destination path where the generated image is also written.",
      },
    },
    required: ["prompt"],
  };
}

const ASPECT_RATIO_SET = new Set<string>(GENERATE_IMAGE_ASPECT_RATIOS);
const SOURCE_MODE_SET = new Set<string>(GENERATE_IMAGE_SOURCE_MODES);

export function normalizeGenerateImageAspectRatio(raw: unknown): GenerateImageToolAspectRatio {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (trimmed === "landscape") return "16:9";
  if (trimmed === "portrait") return "9:16";
  if (trimmed === "square") return "1:1";
  return ASPECT_RATIO_SET.has(trimmed) ? (trimmed as GenerateImageToolAspectRatio) : "1:1";
}

export function normalizeGenerateImageSourceMode(raw: unknown): GenerateImageSourceMode {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  return SOURCE_MODE_SET.has(trimmed) ? (trimmed as GenerateImageSourceMode) : "none";
}

function normalizeImageIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    const id = String(item).trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids.slice(0, MAX_REFERENCE_IMAGES);
}

function normalizeLegacyFileIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const ids: number[] = [];
  for (const item of raw) {
    const num = typeof item === "number" ? Math.floor(item) : Number(item);
    if (Number.isInteger(num) && num > 0 && !ids.includes(num)) ids.push(num);
  }
  return ids.slice(0, MAX_REFERENCE_IMAGES);
}

function stringField(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return value.trim();
  }
  return "";
}

/** 宽容解析工具入参(字符串 JSON / 对象、snake_case / camelCase、旧版字段)。 */
export function parseGenerateImageToolInput(raw: unknown): NormalizedGenerateImageToolInput {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  return {
    prompt: stringField(obj, "prompt"),
    aspectRatio: normalizeGenerateImageAspectRatio(obj.aspect_ratio ?? obj.aspectRatio),
    sourceImage: normalizeGenerateImageSourceMode(obj.source_image ?? obj.sourceImage),
    referenceImageIds: normalizeImageIds(obj.reference_image_ids ?? obj.referenceImageIds),
    legacyReferenceFileIds: normalizeLegacyFileIds(obj.reference_file_ids ?? obj.referenceFileIds),
    workspaceImagePath: stringField(obj, "workspace_image_path", "workspaceImagePath"),
    saveTo: stringField(obj, "save_to", "saveTo"),
  };
}

export function buildGenerateImageSucceededPayload(input: {
  model: string;
  provider?: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
  images: GenerateImageSucceededItem[];
  warnings?: string[];
}): GenerateImageSucceededPayload {
  return {
    status: "succeeded",
    model: input.model,
    ...(input.provider ? { provider: input.provider } : {}),
    aspect_ratio: input.aspectRatio,
    source_image: input.sourceImage,
    images: input.images,
    ...(input.warnings && input.warnings.length > 0 ? { warnings: input.warnings } : {}),
    instruction:
      "The generated image is already displayed inline in the conversation UI. Do not output it again as Markdown. Use `images[].id` with `reference_image_ids` to edit this image later.",
  };
}

export function buildGenerateImageSkippedPayload(input: {
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
}): GenerateImageSkippedPayload {
  return {
    status: "skipped",
    code: "IMAGE_MODEL_UNCONFIGURED",
    ui_state: "inline_setup_card_rendered",
    preserved_prompt: input.prompt,
    aspect_ratio: input.aspectRatio,
    source_image: input.sourceImage,
    instruction:
      "No image generation model is configured. An inline card that preserves the prompt and lets the user pick a model and generate has been shown. Briefly mention this once, then continue with the rest of the user's request.",
  };
}

const FAILURE_INSTRUCTIONS: Record<GenerateImageFailureCode, string> = {
  UPSTREAM_GENERATION_ERROR:
    "The image provider returned an error. An inline retry card that preserves the prompt has been shown. Briefly mention the failure once, then continue with the rest of the user's request.",
  INVALID_ARGUMENTS:
    "The tool arguments were invalid. Fix the arguments described in `error` and call the tool again if the user still wants the image.",
  REFERENCE_IMAGE_NOT_FOUND:
    "The requested reference image could not be found in this conversation. Ask the user to attach the image (or clarify which image to use), then continue with the rest of the request.",
  WORKSPACE_IMAGE_ERROR:
    "The workspace reference image could not be loaded. Check the path described in `error`, or ask the user to attach the image in chat, then continue.",
};

export function buildGenerateImageFailedPayload(input: {
  code: GenerateImageFailureCode;
  error: string;
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
}): GenerateImageFailedPayload {
  return {
    status: "failed",
    code: input.code,
    error: input.error,
    ui_state: "inline_retry_card_rendered",
    preserved_prompt: input.prompt,
    aspect_ratio: input.aspectRatio,
    source_image: input.sourceImage,
    instruction: FAILURE_INSTRUCTIONS[input.code],
  };
}

export interface ParsedGenerateImageToolOutput {
  payload: GenerateImageToolPayload | null;
  imageEntries: Array<{ url: string; metadata?: Record<string, unknown> }>;
  /** 工具执行抛错(如用户中止)时由工具循环写入的 `{ error }` 载荷。 */
  legacyError: string | null;
}

export function parseGenerateImageToolOutput(
  output: readonly unknown[] | undefined | null,
): ParsedGenerateImageToolOutput {
  const result: ParsedGenerateImageToolOutput = { payload: null, imageEntries: [], legacyError: null };
  if (!Array.isArray(output)) return result;

  for (const item of output) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === undefined && typeof rec.error === "string" && rec.error.trim()) {
      result.legacyError = rec.error.trim();
    } else if (rec.type === "image" && typeof rec.url === "string" && rec.url.trim()) {
      const metadata =
        rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
          ? (rec.metadata as Record<string, unknown>)
          : undefined;
      result.imageEntries.push({ url: rec.url.trim(), ...(metadata ? { metadata } : {}) });
    } else if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      try {
        const parsed = JSON.parse(rec.text) as { status?: unknown } | null;
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed.status === "succeeded" || parsed.status === "skipped" || parsed.status === "failed")
        ) {
          result.payload = parsed as GenerateImageToolPayload;
        }
      } catch {
        // 非 JSON 文本忽略
      }
    }
  }
  return result;
}
