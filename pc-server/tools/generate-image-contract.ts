// tools/generate-image-contract.ts — 纯浏览器安全(零 node: / bun: 依赖)的对话生图工具 Schema 与结构化结果契约
// 供 pc-server(tools/definitions、tools/image-tool、api/handlers/conversations)与 web-ui(@server/tools/generate-image-contract)同源共享。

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

export interface NormalizedGenerateImageToolInput {
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
  referenceFileIds: number[];
  workspaceImagePath: string;
}

export interface GenerateImageSucceededItem {
  id: string;
  file_id: number;
  width?: number;
  height?: number;
  revised_prompt?: string;
  /** 仅在绑定了工作区的会话中返回本地磁盘路径，便于编码 Agent 将生成资产复制进工程目录。 */
  local_file_path?: string;
}

export interface GenerateImageSucceededPayload {
  status: "succeeded";
  model: string;
  provider?: string;
  aspect_ratio: GenerateImageToolAspectRatio;
  source_image: GenerateImageSourceMode;
  images: GenerateImageSucceededItem[];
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
  "Generate or edit an image inline in the conversation.",
  "Call this tool whenever the user asks to draw, illustrate, design, create, or visually edit an image.",
  "- Write a rich, concrete visual `prompt` describing subject, composition, lighting, and style (or precise edit instructions when modifying a reference image).",
  "- Set `source_image` to `latest_user_image` to edit image(s) attached by the user (works even if your chat model only sees `<image_file_ocr>` or `<attached_image>` text instead of raw pixels), or `latest_generated_image` to refine the latest generated image.",
  "- To edit a specific earlier generated image from an older turn, pass its numeric `file_id` in `reference_file_ids`. In Workspace sessions, you may also pass `workspace_image_path` to reference an existing image file inside the workspace.",
  "- The conversation UI renders the generated artwork card (or an interactive setup/retry card if unavailable) directly inline; do NOT output duplicate markdown image tags.",
].join("\n");

export function generateImageToolParametersSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description:
          "Detailed visual description for image generation, or specific visual modification instructions when editing a source image.",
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
          "Reference image source: 'none' for text-to-image (default), 'latest_user_image' to edit the user's attached image(s), or 'latest_generated_image' to refine the most recently generated image in this conversation.",
      },
      reference_file_ids: {
        type: "array",
        items: { type: "integer" },
        description:
          "Optional explicit file_id list from earlier `generate_image` results in this conversation when the user asks to modify a specific older generated image rather than the latest one.",
      },
      workspace_image_path: {
        type: "string",
        description:
          "Optional (Workspace sessions only): path to an existing image file inside the workspace directory to use as a reference image.",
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
  const exact = String(raw ?? "").trim();
  return ASPECT_RATIO_SET.has(exact) ? (exact as GenerateImageToolAspectRatio) : "1:1";
}

export function normalizeGenerateImageSourceMode(raw: unknown): GenerateImageSourceMode {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  return SOURCE_MODE_SET.has(trimmed) ? (trimmed as GenerateImageSourceMode) : "none";
}

function normalizeReferenceFileIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const ids: number[] = [];
  for (const item of raw) {
    const num = typeof item === "number" ? Math.floor(item) : Number(item);
    if (Number.isInteger(num) && num > 0 && !ids.includes(num)) {
      ids.push(num);
    }
  }
  return ids.slice(0, 16);
}

export function parseGenerateImageToolInput(raw: unknown): NormalizedGenerateImageToolInput {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = {};
      }
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  return {
    prompt: typeof obj.prompt === "string" ? obj.prompt.trim() : "",
    aspectRatio: normalizeGenerateImageAspectRatio(obj.aspect_ratio ?? obj.aspectRatio),
    sourceImage: normalizeGenerateImageSourceMode(obj.source_image ?? obj.sourceImage),
    referenceFileIds: normalizeReferenceFileIds(obj.reference_file_ids ?? obj.referenceFileIds),
    workspaceImagePath:
      typeof (obj.workspace_image_path ?? obj.workspaceImagePath) === "string"
        ? String(obj.workspace_image_path ?? obj.workspaceImagePath).trim()
        : "",
  };
}

export function buildGenerateImageSucceededPayload(input: {
  model: string;
  provider?: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
  images: GenerateImageSucceededItem[];
}): GenerateImageSucceededPayload {
  return {
    status: "succeeded",
    model: input.model,
    ...(input.provider ? { provider: input.provider } : {}),
    aspect_ratio: input.aspectRatio,
    source_image: input.sourceImage,
    images: input.images,
    instruction:
      "The generated image card is already rendered inline in the conversation UI. Do not output duplicate markdown image tags unless explicitly requested.",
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
      "No image generation model is configured. An interactive setup-and-generate card preserving your prompt has already been rendered inline for the user. Continue completing the remaining parts of the user's request normally without stopping or apologizing repeatedly.",
  };
}

export function buildGenerateImageFailedPayload(input: {
  code: GenerateImageFailureCode;
  error: string;
  prompt: string;
  aspectRatio: GenerateImageToolAspectRatio;
  sourceImage: GenerateImageSourceMode;
}): GenerateImageFailedPayload {
  const instruction =
    input.code === "REFERENCE_IMAGE_NOT_FOUND"
      ? "No user-attached reference image was found in this conversation. Politely remind the user to attach the image they want to edit, and continue answering any other parts of their message."
      : input.code === "WORKSPACE_IMAGE_ERROR"
        ? "Could not load the requested workspace reference image. Verify the path inside the workspace (or ask the user to attach the image in chat) and continue your response."
        : "Image generation failed on the upstream provider. An inline retry card preserving your prompt has already been rendered for the user. Proceed with any remaining tasks in your response.";
  return {
    status: "failed",
    code: input.code,
    error: input.error,
    ui_state: "inline_retry_card_rendered",
    preserved_prompt: input.prompt,
    aspect_ratio: input.aspectRatio,
    source_image: input.sourceImage,
    instruction,
  };
}

export function parseGenerateImageToolOutput(output: readonly unknown[] | undefined | null): {
  payload: GenerateImageToolPayload | null;
  imageEntries: Array<{
    url: string;
    metadata?: Record<string, unknown>;
  }>;
  legacyError: string | null;
} {
  if (!Array.isArray(output) || output.length === 0) {
    return { payload: null, imageEntries: [], legacyError: null };
  }

  let payload: GenerateImageToolPayload | null = null;
  let legacyError: string | null = null;
  const imageEntries: Array<{ url: string; metadata?: Record<string, unknown> }> = [];

  for (const item of output) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error.trim() && rec.type === undefined) {
      legacyError = rec.error.trim();
      continue;
    }
    if (rec.type === "image" && typeof rec.url === "string" && rec.url.trim()) {
      imageEntries.push({
        url: rec.url.trim(),
        ...(rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
          ? { metadata: rec.metadata as Record<string, unknown> }
          : {}),
      });
      continue;
    }
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      try {
        const parsed = JSON.parse(rec.text);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          (parsed.status === "succeeded" || parsed.status === "skipped" || parsed.status === "failed")
        ) {
          payload = parsed as GenerateImageToolPayload;
        }
      } catch {
        // Ignore plain non-JSON text
      }
    }
  }

  return { payload, imageEntries, legacyError };
}
