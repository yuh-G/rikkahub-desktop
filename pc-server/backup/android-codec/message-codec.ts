// backup/android-codec/message-codec.ts — UIMessage ↔ PC Message 双向无损编解码器 + 会话摘要/压缩物化
//
// 核心契约（第六章 §6.3 & §6.5，修复 P0-5、D-6、C3）：
//   1. 全字段无损互通：完整保真 `isContextCheckpoint`、`modelSnapshot`、`lastUsage`、`generationTimeMs`、
//      `stepCount`、`ToolApprovalState.auto_approved`、`ToolPart.{startedAt, finishedAt}`、`ServerToolPart`、`NoticePart`；
//   2. `PC → APP` 严格清洗：
//      - `id` 强制合法 UUID，`role` 转小写（`user|assistant|system|tool`）；
//      - `UIMessage.{createdAt, finishedAt}` 转为无时区尾缀的 `LocalDateTime`（非空 `createdAt` 绝不写 `null`）；
//      - `UIMessagePart.{createdAt, startedAt, finishedAt}` 转为带 `Z`/偏移的 ISO `Instant`；
//      - 工作区 `read/write/edit/bash` 适配为 Android 原生 `workspace_*` 形状，`generate_image` 剥离本机路径与 `file_id`，
//        无判别符工具输出包装为 `text` part，`loading` 过滤、未知 part 降级为可读占位文本、PC-only 注解过滤；
//      - 工作区会话若含最新 `engineCompactions` 且对应边界尚未存在 `isContextCheckpoint`，仅在导出给 Android 的副本中
//        物化一条 `isContextCheckpoint: true` 节点（绝不改动 PC 活库），防手机续聊长工作区会话爆穿上下文；
//      - `computeAndroidConversationPreview` 100% 复刻 `Conversation.kt:302-313`（跳过检查点、剥离 Markdown 噪音、截 100 字）；
//   3. `APP → PC` 跨代自愈：
//      - 支持 V2 旧类名归一与旧 `ToolCall` / `ToolResult` / `TOOL` 独立节点自动合并为现代 `ToolPart`（对齐 `Message.kt:405-571`）；
//      - 重写 `file:///.../upload/<name>` 为 `/api/files/<pcId>/content` 并同步挂载 `metadata.fileId`。

import { createHash } from "node:crypto";
import { parseEngineCompactions } from "../../conversations/engine-compactions";
import {
  ANDROID_ANNOTATION_TYPES,
  ANDROID_MESSAGE_PART_TYPES,
  ANDROID_MESSAGE_ROLES,
  ANDROID_REASONING_TYPES,
  ANDROID_SERVER_TOOL_STATUSES,
  ANDROID_TOOL_APPROVAL_STATES,
  PC_ONLY_ANNOTATION_TYPES,
  PC_ONLY_MESSAGE_PART_TYPES,
} from "../../foundation/types/android-contract";
import type {
  Conversation,
  JsonValue,
  Message,
  MessageNode,
  MessagePart,
} from "../../foundation/types";
import { isRecord } from "../../foundation/utils";
import { adaptWorkspaceToolPartForAndroid } from "./workspace-tool-adapter";
import { migrateLegacyAndroidPartsArray, replaceLoneSurrogates } from "./json-migrator";

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const ANDROID_UPLOAD_URI_PREFIX = "file:///data/user/0/me.rerere.rikkahub/files/upload/";

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/**
 * 将非空业务标识符无损映射为合法的 RFC-4122 UUID：
 * - 已是合法 UUID → 原样返回（保留原大小写/连字符结构）；
 * - 空串、`null`、`undefined` 或 `"auto"` 哨兵 → 返回 `null`；
 * - 历史非 UUID 字符串 ID（如自定义插件/测试 ID `"smoke-model"`）→ 基于 SHA-256 派生 100% 确定性 v5 形态 UUID，
 *   既保证 Android `Uuid.parse` 零崩溃，又保证跨表/跨字段引用（如 `Model.id` ↔ `Assistant.chatModelId` ↔ `Message.modelId`）恒等一致！
 */
export function toDeterministicUuidOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return null;
  if (UUID_RE.test(trimmed)) return trimmed;
  const hex = createHash("sha256").update(`rikkahub-android-uuid:${trimmed}`).digest("hex");
  const timeLow = hex.slice(0, 8);
  const timeMid = hex.slice(8, 12);
  const timeHiAndVersion = `5${hex.slice(13, 16)}`;
  const clockSeqHi = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, "0");
  const clockSeqLow = hex.slice(18, 20);
  const node = hex.slice(20, 32);
  return `${timeLow}-${timeMid}-${timeHiAndVersion}-${clockSeqHi}${clockSeqLow}-${node}`;
}

export function toDeterministicUuid(value: unknown, fallback?: string): string {
  return toDeterministicUuidOrNull(value) ?? fallback ?? crypto.randomUUID();
}

const ISO_LOCAL_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/;

function parseTimestampToIsoInstant(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const normalizedSpace = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
  const candidate =
    /Z$/i.test(normalizedSpace) || /[+-]\d{2}:\d{2}$/.test(normalizedSpace)
      ? normalizedSpace
      : `${normalizedSpace}Z`;
  const parsed = Date.parse(candidate);
  if (!Number.isFinite(parsed)) return undefined;
  // 若原串已符合 ISO-8601 Instant 精确格式（可能带纳秒），保留原精度；否则用标准毫秒 ISO
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.test(candidate)) {
    return candidate.replace(/z$/, "Z");
  }
  return new Date(parsed).toISOString();
}

function formatDateAsLocalDateTime(d: Date): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  const ms = d.getMilliseconds();
  return ms > 0
    ? `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}.${pad3(ms)}`
    : `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}`;
}

/**
 * Android `kotlinx.datetime.LocalDateTime`（`Message.kt:23`：`Clock.System.now().toLocalDateTime(TimeZone.currentSystemDefault())`）
 * 不接受末尾 `Z` 或 `+08:00` 偏移，且语义为**本地墙上时钟时间**：
 * - 若入参已是无时区尾缀的 `LocalDateTime`（如从 APP 导入的原始时间串），原样保留零漂移；
 * - 若入参带 `Z`、显式时区偏移或为毫秒时间戳（如 PC 新建消息/压缩检查点的 UTC `toISOString()`），
 *   按本机时区转换为墙上时钟 `LocalDateTime`，确保手机端 `showDateTimeInMessage` 与 `checkpoint.createdAt > message.createdAt` 比较准确无误。
 */
export function toAndroidLocalDateTime(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const normalizedSpace = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
    if (ISO_LOCAL_DATE_TIME_RE.test(normalizedSpace)) {
      return normalizedSpace;
    }
  }
  const instant = parseTimestampToIsoInstant(value);
  if (!instant) return undefined;
  const epoch = Date.parse(instant);
  if (!Number.isFinite(epoch)) return undefined;
  return formatDateAsLocalDateTime(new Date(epoch));
}

/**
 * Android `kotlin.time.Instant` 要求合法 ISO-8601 且末尾带 `Z` 或显式时区偏移。
 */
export function toAndroidInstant(value: unknown): string | undefined {
  return parseTimestampToIsoInstant(value);
}

/**
 * 把无 `type` 判别符的历史工具输出对象（如 `{ error }` / `{ pending }`）包成标准 `text` part，
 * 防止 Android `List<UIMessagePart>` 多态解码抛 `SerializationException`。
 */
export function wrapToolOutputEntriesForAndroid(output: unknown[]): unknown[] {
  return output.map((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as { type?: unknown }).type !== "string"
      ? { type: "text", text: JSON.stringify(entry) }
      : entry,
  );
}

/**
 * PC → Android 导出净化：剥离历史 `generate_image` 工具载荷与元数据中的本机磁盘路径与裸数字 `file_id`/`fileId`。
 */
export function adaptGenerateImageToolPartForAndroid(part: Record<string, unknown>): Record<string, unknown> {
  if (part.type !== "tool" || part.toolName !== "generate_image" || !Array.isArray(part.output)) {
    return part;
  }
  let mutated = false;
  const cleanedOutput = part.output.map((entry) => {
    if (!isRecord(entry)) return entry;
    if (entry.type === "text" && typeof entry.text === "string") {
      try {
        const parsed = JSON.parse(entry.text);
        if (!isRecord(parsed)) return entry;
        let payloadChanged = false;
        const nextPayload: Record<string, unknown> = { ...parsed };
        if ("local_file_path" in nextPayload) {
          delete nextPayload.local_file_path;
          payloadChanged = true;
        }
        if ("file_id" in nextPayload) {
          delete nextPayload.file_id;
          payloadChanged = true;
        }
        if (Array.isArray(nextPayload.images)) {
          let itemChanged = false;
          const nextImages = nextPayload.images.map((item) => {
            if (!isRecord(item)) return item;
            if (!("local_file_path" in item) && !("file_id" in item)) return item;
            itemChanged = true;
            const { local_file_path: _lfp, file_id: _fid, ...rest } = item;
            return rest;
          });
          if (itemChanged) {
            nextPayload.images = nextImages;
            payloadChanged = true;
          }
        }
        if (!payloadChanged) return entry;
        mutated = true;
        return { ...entry, text: JSON.stringify(nextPayload) };
      } catch {
        return entry;
      }
    }
    if (entry.type === "image" && isRecord(entry.metadata)) {
      const meta = entry.metadata;
      if (!("fileId" in meta) && !("local_file_path" in meta) && !("localFilePath" in meta)) {
        return entry;
      }
      mutated = true;
      const { fileId: _fid, local_file_path: _lfp, localFilePath: _lfp2, ...restMeta } = meta;
      return Object.keys(restMeta).length > 0 ? { ...entry, metadata: restMeta } : { type: "image", url: entry.url };
    }
    return entry;
  });
  return mutated ? { ...part, output: cleanedOutput } : part;
}

export function downgradeUnknownPartForAndroid(part: Record<string, unknown>): Record<string, unknown> {
  const type = String(part.type ?? "unknown");
  const summary =
    typeof part.text === "string" && part.text.trim()
      ? part.text
      : typeof part.reasoning === "string" && String(part.reasoning).trim()
        ? String(part.reasoning)
        : typeof part.toolName === "string"
          ? `[工具调用 ${part.toolName}]`
          : typeof part.url === "string"
            ? `[附件 ${part.url}]`
            : "";
  return {
    type: "text",
    text: `[此内容(${type})暂不支持在 APP 端显示]${summary ? `\n${summary}` : ""}`,
  };
}

function sanitizePartMetadataForAndroid(meta: unknown): Record<string, unknown> | undefined {
  if (!isRecord(meta)) return undefined;
  if (!("fileId" in meta) && !("local_file_path" in meta) && !("localFilePath" in meta)) {
    return meta;
  }
  const { fileId: _fid, local_file_path: _lfp, localFilePath: _lfp2, ...rest } = meta;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function sanitizeToolApprovalStateForAndroid(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return { type: "auto" };
  }
  const t = raw.type.trim();
  if (!ANDROID_TOOL_APPROVAL_STATES.has(t)) {
    return { type: "auto" };
  }
  if (t === "auto" || t === "approved") {
    return { type: t };
  }
  if (t === "answered") {
    return {
      type: "answered",
      answer: typeof raw.answer === "string" ? raw.answer : String(raw.answer ?? ""),
    };
  }
  // pending / auto_approved / denied: `val reason: String = ""`（非空 String，禁传 null）
  return {
    type: t,
    reason: typeof raw.reason === "string" ? raw.reason : "",
  };
}

/**
 * 按 `UIMessagePart.kt` 12 个密封子类执行 100% 正向白名单编码，杜绝缺无默认值属性或 `null` 触发 `JsonInstant` 反序列化异常。
 */
function sanitizeSinglePartForAndroid(
  rawPart: Record<string, unknown>,
  pcOnlyTypes: ReadonlySet<string>,
  counter?: { downgraded: number },
): Record<string, unknown> {
  const partType = String(rawPart.type ?? "");
  if (!ANDROID_MESSAGE_PART_TYPES.has(partType)) {
    if (counter) counter.downgraded += 1;
    return downgradeUnknownPartForAndroid(rawPart);
  }

  const metadata = sanitizePartMetadataForAndroid(rawPart.metadata);
  const withMeta = (base: Record<string, unknown>): Record<string, unknown> =>
    metadata ? { ...base, metadata } : base;

  switch (partType) {
    case "text":
      return withMeta({
        type: "text",
        text: typeof rawPart.text === "string" ? rawPart.text : String(rawPart.text ?? ""),
      });

    case "image":
    case "video":
    case "audio":
      return withMeta({
        type: partType,
        url: typeof rawPart.url === "string" ? rawPart.url : String(rawPart.url ?? ""),
      });

    case "document":
      return withMeta({
        type: "document",
        url: typeof rawPart.url === "string" ? rawPart.url : String(rawPart.url ?? ""),
        fileName:
          typeof rawPart.fileName === "string" && rawPart.fileName
            ? rawPart.fileName
            : "document",
        mime:
          typeof rawPart.mime === "string" && rawPart.mime ? rawPart.mime : "text/*",
      });

    case "reasoning": {
      const createdAt = toAndroidInstant(rawPart.createdAt);
      // 注意：Android `UIMessagePart.Reasoning.finishedAt` 的 Kotlin 默认值是 `Clock.System.now()` 而非 `null`！
      // 若省略 `finishedAt`，手机恢复时会填入当前恢复时刻，导致历史思考块显示跨数天/数月的离谱思考耗时。
      const finishedAt =
        rawPart.finishedAt === null
          ? null
          : rawPart.finishedAt !== undefined
            ? (toAndroidInstant(rawPart.finishedAt) ?? createdAt ?? null)
            : (createdAt ?? null);
      const rawRt = typeof rawPart.reasoningType === "string" ? rawPart.reasoningType.trim() : "";
      const reasoningType = ANDROID_REASONING_TYPES.has(rawRt) ? rawRt : "reasoning_text";
      return withMeta({
        type: "reasoning",
        reasoning:
          typeof rawPart.reasoning === "string"
            ? rawPart.reasoning
            : String(rawPart.reasoning ?? ""),
        ...(createdAt ? { createdAt } : {}),
        finishedAt,
        reasoningType,
      });
    }

    case "search":
      return withMeta({ type: "search" });

    case "notice":
      return withMeta({
        type: "notice",
        title: typeof rawPart.title === "string" ? rawPart.title : String(rawPart.title ?? ""),
        text: typeof rawPart.text === "string" ? rawPart.text : String(rawPart.text ?? ""),
      });

    case "server_tool": {
      const rawStatus = String(rawPart.status ?? "completed").trim().toLowerCase();
      const status = ANDROID_SERVER_TOOL_STATUSES.has(rawStatus) ? rawStatus : "completed";
      return withMeta({
        type: "server_tool",
        toolCallId:
          typeof rawPart.toolCallId === "string"
            ? rawPart.toolCallId
            : String(rawPart.toolCallId ?? ""),
        toolName:
          typeof rawPart.toolName === "string" && rawPart.toolName
            ? rawPart.toolName
            : "server_tool",
        ...(rawPart.input !== undefined ? { input: (rawPart.input ?? null) as JsonValue } : {}),
        ...(rawPart.output !== undefined ? { output: (rawPart.output ?? null) as JsonValue } : {}),
        status,
      });
    }

    case "tool_call":
      return withMeta({
        type: partType,
        toolCallId:
          typeof rawPart.toolCallId === "string"
            ? rawPart.toolCallId
            : String(rawPart.toolCallId ?? ""),
        toolName:
          typeof rawPart.toolName === "string" && rawPart.toolName ? rawPart.toolName : "tool",
        arguments:
          typeof rawPart.arguments === "string"
            ? rawPart.arguments
            : JSON.stringify(rawPart.arguments ?? {}),
        approvalState: sanitizeToolApprovalStateForAndroid(rawPart.approvalState),
      });

    case "tool_result":
      return withMeta({
        type: partType,
        toolCallId:
          typeof rawPart.toolCallId === "string"
            ? rawPart.toolCallId
            : String(rawPart.toolCallId ?? ""),
        toolName:
          typeof rawPart.toolName === "string" && rawPart.toolName ? rawPart.toolName : "tool",
        content: (rawPart.content ?? "") as JsonValue,
        arguments: (rawPart.arguments ?? {}) as JsonValue,
      });

    case "tool": {
      let adapted = adaptWorkspaceToolPartForAndroid({ ...rawPart });
      adapted = adaptGenerateImageToolPartForAndroid(adapted);
      const cleanedMeta = sanitizePartMetadataForAndroid(adapted.metadata);
      const rawOutput = Array.isArray(adapted.output)
        ? filterMessagePartsForAndroid(
            wrapToolOutputEntriesForAndroid(adapted.output),
            pcOnlyTypes,
            counter,
          )
        : [];
      const out: Record<string, unknown> = {
        type: "tool",
        toolCallId:
          typeof adapted.toolCallId === "string"
            ? adapted.toolCallId
            : String(adapted.toolCallId ?? ""),
        toolName:
          typeof adapted.toolName === "string" && adapted.toolName ? adapted.toolName : "tool",
        input:
          typeof adapted.input === "string"
            ? adapted.input
            : adapted.input !== undefined
              ? JSON.stringify(adapted.input)
              : "{}",
        output: rawOutput,
        approvalState: sanitizeToolApprovalStateForAndroid(adapted.approvalState),
        startedAt: adapted.startedAt != null ? (toAndroidInstant(adapted.startedAt) ?? null) : null,
        finishedAt: adapted.finishedAt != null ? (toAndroidInstant(adapted.finishedAt) ?? null) : null,
      };
      return cleanedMeta ? { ...out, metadata: cleanedMeta } : out;
    }

    default:
      if (counter) counter.downgraded += 1;
      return downgradeUnknownPartForAndroid(rawPart);
  }
}

export function filterMessagePartsForAndroid(
  parts: unknown[],
  pcOnlyTypes: ReadonlySet<string> = PC_ONLY_MESSAGE_PART_TYPES,
  counter?: { downgraded: number },
): unknown[] {
  if (!Array.isArray(parts)) return [];
  return parts
    .filter((p): p is Record<string, unknown> => isRecord(p) && typeof p.type === "string" && !pcOnlyTypes.has(p.type))
    .map((p) => sanitizeSinglePartForAndroid(p, pcOnlyTypes, counter));
}

export function filterAnnotationsForAndroid(
  annotations: unknown,
  pcOnlyTypes: ReadonlySet<string> = PC_ONLY_ANNOTATION_TYPES,
): unknown[] {
  if (!Array.isArray(annotations)) return [];
  const out: Record<string, unknown>[] = [];
  for (const a of annotations) {
    if (!isRecord(a) || typeof a.type !== "string") continue;
    if (pcOnlyTypes.has(a.type) || !ANDROID_ANNOTATION_TYPES.has(a.type)) continue;
    if (a.type === "url_citation") {
      const url = typeof a.url === "string" ? a.url.trim() : "";
      if (!url) continue;
      out.push({
        type: "url_citation",
        title: typeof a.title === "string" ? a.title : String(a.title ?? ""),
        url,
      });
    }
  }
  return out;
}

/**
 * 将助手 `presetMessages` 转换为 Android `UIMessage` 严格正向白名单兼容形状（对齐 A-1 契约）：
 * - 必填字段 `role`（小写四枚举）与 `parts`（经 `filterMessagePartsForAndroid` 清洗）始终输出；
 * - 具有 Kotlin 默认值的非空字段（`id`、`createdAt`、`annotations`、`isContextCheckpoint`）仅在合法时携带，
 *   非法或 `null` 时删键走 Kotlin 默认（避免 `JsonInstant` 收到 `null`/非法 UUID 崩溃，同时保持精简 preset 形状）。
 */
export function toAndroidPresetMessage(
  pm: unknown,
  counter?: { downgraded: number },
): Record<string, unknown> | null {
  if (!isRecord(pm)) return null;
  const rawRole = typeof pm.role === "string" ? pm.role.trim().toLowerCase() : "user";
  const role = ANDROID_MESSAGE_ROLES.has(rawRole) ? rawRole : "user";

  const hasParts = Array.isArray(pm.parts);
  const hasContent = typeof pm.content === "string";
  let rawParts: unknown[];
  if (hasContent && (!hasParts || (pm.parts as unknown[]).every((p) => isRecord(p) && p.type === "text"))) {
    rawParts = pm.content ? [{ type: "text", text: pm.content }] : [];
  } else if (hasParts) {
    rawParts = pm.parts as unknown[];
  } else {
    rawParts = [];
  }

  const out: Record<string, unknown> = {
    ...(isValidUuid(pm.id) ? { id: pm.id.trim() } : {}),
    role,
    parts: filterMessagePartsForAndroid(rawParts, PC_ONLY_MESSAGE_PART_TYPES, counter),
  };

  if (Array.isArray(pm.annotations)) {
    const cleanedAnnotations = filterAnnotationsForAndroid(pm.annotations);
    if (cleanedAnnotations.length > 0) out.annotations = cleanedAnnotations;
  }
  const createdAt = toAndroidLocalDateTime(pm.createdAt);
  if (createdAt) out.createdAt = createdAt;
  const finishedAt = toAndroidLocalDateTime(pm.finishedAt);
  if (finishedAt) out.finishedAt = finishedAt;
  const modelId = toDeterministicUuidOrNull(pm.modelId);
  if (modelId) out.modelId = modelId;
  if (
    isRecord(pm.modelSnapshot) &&
    typeof pm.modelSnapshot.modelId === "string" &&
    typeof pm.modelSnapshot.displayName === "string"
  ) {
    out.modelSnapshot = {
      modelId: pm.modelSnapshot.modelId,
      displayName: pm.modelSnapshot.displayName,
    };
  }
  const usage = sanitizeTokenUsageForAndroid(pm.usage);
  if (usage) out.usage = usage;
  if (typeof pm.generationTimeMs === "number" && Number.isFinite(pm.generationTimeMs) && pm.generationTimeMs >= 0) {
    out.generationTimeMs = Math.trunc(pm.generationTimeMs);
  }
  const lastUsage = sanitizeTokenUsageForAndroid(pm.lastUsage);
  if (lastUsage) out.lastUsage = lastUsage;
  if (typeof pm.stepCount === "number" && Number.isFinite(pm.stepCount) && pm.stepCount > 0) {
    out.stepCount = Math.trunc(pm.stepCount);
  }
  if (typeof pm.translation === "string" && pm.translation) {
    out.translation = pm.translation;
  }
  if (pm.isContextCheckpoint === true) {
    out.isContextCheckpoint = true;
  }

  return out;
}

function sanitizeTokenUsageForAndroid(raw: unknown): Record<string, number> | null {
  if (!isRecord(raw)) return null;
  const promptTokens = typeof raw.promptTokens === "number" && Number.isFinite(raw.promptTokens)
    ? Math.max(0, Math.trunc(raw.promptTokens))
    : 0;
  const completionTokens = typeof raw.completionTokens === "number" && Number.isFinite(raw.completionTokens)
    ? Math.max(0, Math.trunc(raw.completionTokens))
    : 0;
  const totalTokens = typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens)
    ? Math.max(0, Math.trunc(raw.totalTokens))
    : promptTokens + completionTokens;
  const cachedTokens = typeof raw.cachedTokens === "number" && Number.isFinite(raw.cachedTokens)
    ? Math.max(0, Math.trunc(raw.cachedTokens))
    : 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
  };
}

/**
 * 将单条 PC `Message` 编码为 100% 符合 Android `UIMessage.kt` 的 JSON 对象（纯函数）。
 */
export function encodePcMessageForAndroid(
  m: Message | Record<string, unknown>,
  counter?: { downgraded: number },
): Record<string, unknown> {
  const raw = m as Record<string, unknown>;
  const rawRole = typeof raw.role === "string" ? raw.role.trim().toLowerCase() : "user";
  const role = ANDROID_MESSAGE_ROLES.has(rawRole) ? rawRole : "user";

  const out: Record<string, unknown> = {
    id: toDeterministicUuid(raw.id),
    role,
    parts: filterMessagePartsForAndroid(
      Array.isArray(raw.parts) ? raw.parts : [],
      PC_ONLY_MESSAGE_PART_TYPES,
      counter,
    ),
    annotations: filterAnnotationsForAndroid(raw.annotations),
    finishedAt: toAndroidLocalDateTime(raw.finishedAt) ?? null,
    modelId: toDeterministicUuidOrNull(raw.modelId),
    modelSnapshot:
      isRecord(raw.modelSnapshot) &&
      typeof raw.modelSnapshot.modelId === "string" &&
      typeof raw.modelSnapshot.displayName === "string"
        ? {
            modelId: raw.modelSnapshot.modelId,
            displayName: raw.modelSnapshot.displayName,
          }
        : null,
    usage: sanitizeTokenUsageForAndroid(raw.usage),
    generationTimeMs:
      typeof raw.generationTimeMs === "number" && Number.isFinite(raw.generationTimeMs) && raw.generationTimeMs >= 0
        ? Math.trunc(raw.generationTimeMs)
        : null,
    lastUsage: sanitizeTokenUsageForAndroid(raw.lastUsage),
    stepCount:
      typeof raw.stepCount === "number" && Number.isFinite(raw.stepCount) && raw.stepCount > 0
        ? Math.trunc(raw.stepCount)
        : null,
    translation: typeof raw.translation === "string" ? raw.translation : null,
    isContextCheckpoint: raw.isContextCheckpoint === true,
  };

  const createdAt = toAndroidLocalDateTime(raw.createdAt);
  if (createdAt) {
    out.createdAt = createdAt;
  }

  return out;
}

/**
 * 将 JSON 文本中的 `/api/files/<id>/content`（含可选 `?thumb=1` 查询串）重写为 Android `file:///.../upload/<name>` URI。
 */
export function rewritePcUrlsToAndroidUpload(
  jsonText: string,
  backupNameById: ReadonlyMap<number, string>,
): string {
  if (backupNameById.size === 0 || !jsonText.includes("/api/files/")) return jsonText;
  return jsonText.replace(
    /\/api\/files\/(\d+)\/content(?:\?[^"'\s\\)]*)?(?![A-Za-z0-9_-])/g,
    (whole, idStr: string) => {
      const name = backupNameById.get(Number(idStr));
      if (name === undefined) return whole;
      return `${ANDROID_UPLOAD_URI_PREFIX}${JSON.stringify(name).slice(1, -1)}`;
    },
  );
}

/**
 * 在导出给 Android 的副本中，将工作区会话的 `engineCompactions` 最新有效摘要物化为一条 `isContextCheckpoint: true` 节点
 *（第六章 §6.5.3：不改动 PC 数据库，仅保护手机端续聊不爆上下文）。
 */
export function materializeWorkspaceCompactionForAndroidNodes(
  nodes: readonly MessageNode[],
  engineCompactions: Conversation["engineCompactions"],
  conversationId?: string,
): MessageNode[] {
  if (!Array.isArray(engineCompactions) || engineCompactions.length === 0 || nodes.length === 0) {
    return [...nodes];
  }
  // 若选中分支已经存在显式 isContextCheckpoint 节点，不重复物化
  const hasExplicitCheckpoint = nodes.some((node) => {
    const active = node.messages[node.selectIndex ?? 0] ?? node.messages[0];
    return active?.isContextCheckpoint === true;
  });
  if (hasExplicitCheckpoint) return [...nodes];

  // 优先按正式契约 EngineCompactionRecord (cutMessageId + summary) 逆序匹配当前主干消息节点
  const parsedRecords = parseEngineCompactions(engineCompactions);
  for (let i = parsedRecords.length - 1; i >= 0; i -= 1) {
    const rec = parsedRecords[i]!;
    const summary = rec.summary.trim();
    if (!summary) continue;

    const insertIndex = nodes.findIndex((n) => {
      const active = n.messages[n.selectIndex ?? 0] ?? n.messages[0];
      return active?.id === rec.cutMessageId || n.messages.some((m) => m.id === rec.cutMessageId);
    });
    if (insertIndex < 0) continue;

    const createdAt =
      typeof rec.createdAt === "string" && rec.createdAt.trim()
        ? rec.createdAt.trim()
        : new Date().toISOString();

    // 必须按会话（或会话内唯一的 targetNode.id）隔离确定性主键种子，杜绝 fork 工作区会话共用 cutMessageId 导致跨会话主键抢占！
    const scopeKey = conversationId?.trim() || nodes[insertIndex]!.id;
    const checkpointId = toDeterministicUuid(`ws-compaction:${scopeKey}:${rec.cutMessageId}`);
    const checkpointMsgId = toDeterministicUuid(`ws-compaction-msg:${scopeKey}:${rec.cutMessageId}`);
    const checkpointNode: MessageNode = {
      id: checkpointId,
      selectIndex: 0,
      messages: [
        {
          id: checkpointMsgId,
          role: "USER",
          parts: [{ type: "text", text: summary }],
          annotations: [],
          createdAt,
          finishedAt: createdAt,
          modelId: null,
          usage: null,
          translation: null,
          isContextCheckpoint: true,
        },
      ],
    };

    return [
      ...nodes.slice(0, insertIndex),
      checkpointNode,
      ...nodes.slice(insertIndex),
    ];
  }

  return [...nodes];
}

// ── 会话列表摘要计算（100% 对齐 Conversation.kt:290-313 computePreview）──────

const PREVIEW_MAX_LENGTH = 100;
const PREVIEW_MARKDOWN_NOISE_RE =
  /```[\w-]*|`|\*\*|__|~~|^\s{0,3}#{1,6}\s+|^\s{0,3}>\s?|!?\[([^\]]*)\]\([^)]*\)/gm;

function toPreviewLine(rawText: string): string {
  return rawText
    .slice(0, PREVIEW_MAX_LENGTH * 20)
    .replace(PREVIEW_MARKDOWN_NOISE_RE, (_m, g1?: string) => g1 ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PREVIEW_MAX_LENGTH);
}

export function extractSingleNodeAndroidPreview(node: MessageNode | null | undefined): string {
  if (!node || !Array.isArray(node.messages) || node.messages.length === 0) return "";
  const idx =
    typeof node.selectIndex === "number" && node.selectIndex >= 0 && node.selectIndex < node.messages.length
      ? node.selectIndex
      : 0;
  const msg = node.messages[idx];
  if (!msg) return "";
  const roleUpper = String(msg.role ?? "").toUpperCase();
  if ((roleUpper !== "USER" && roleUpper !== "ASSISTANT") || msg.isContextCheckpoint === true) {
    return "";
  }
  const text = (msg.parts ?? [])
    .filter(
      (p): p is { type: "text"; text: string } =>
        isRecord(p) && p.type === "text" && typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n");
  const line = toPreviewLine(text);
  return line.length > 0 ? replaceLoneSurrogates(line) : "";
}

export function computeAndroidConversationPreview(nodes: readonly MessageNode[]): string {
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const line = extractSingleNodeAndroidPreview(nodes[i]);
    if (line.length > 0) return line;
  }
  return "";
}

// ── APP → PC 消息解码与历史 ToolCall / ToolResult 自愈 ──────────────────────

function rewriteAndroidPartUrlsToPc(
  parts: unknown[],
  androidFilenameToPcId?: ReadonlyMap<string, number>,
  allocateUnmappedUploadPlaceholder?: (uploadFileName: string) => number | undefined,
): MessagePart[] {
  return parts.map((rawPart) => {
    if (!isRecord(rawPart)) return rawPart as unknown as MessagePart;
    const copy: Record<string, unknown> = { ...rawPart };

    if (typeof copy.url === "string") {
      const match = copy.url.match(/(?:^|[/\\])upload[/\\]([^/\\?#]+)/);
      if (match) {
        const lookupName = match[1]!;
        let decodedLookup = lookupName;
        if (lookupName.includes("%")) {
          try {
            decodedLookup = decodeURIComponent(lookupName);
          } catch {
            /* ignore malformed URI escape */
          }
        }
        let pcId =
          androidFilenameToPcId?.get(lookupName) ??
          (decodedLookup !== lookupName ? androidFilenameToPcId?.get(decodedLookup) : undefined);
        if (pcId === undefined && allocateUnmappedUploadPlaceholder) {
          pcId = allocateUnmappedUploadPlaceholder(decodedLookup);
        }
        if (pcId !== undefined) {
          copy.url = `/api/files/${pcId}/content`;
          const prevMeta = isRecord(copy.metadata) ? copy.metadata : {};
          copy.metadata = { ...prevMeta, fileId: pcId };
        }
      }
    }

    if (copy.type === "tool" && Array.isArray(copy.output)) {
      copy.output = rewriteAndroidPartUrlsToPc(
        copy.output,
        androidFilenameToPcId,
        allocateUnmappedUploadPlaceholder,
      );
    }
    return copy as unknown as MessagePart;
  });
}

function convertLegacyToolCallPart(part: Record<string, unknown>): Record<string, unknown> {
  if (part.type !== "tool_call") return part;
  return {
    type: "tool",
    toolCallId: typeof part.toolCallId === "string" ? part.toolCallId : crypto.randomUUID(),
    toolName: typeof part.toolName === "string" ? part.toolName : "tool",
    input: typeof part.arguments === "string" ? part.arguments : JSON.stringify(part.arguments ?? {}),
    output: [],
    approvalState: isRecord(part.approvalState) ? part.approvalState : { type: "auto" },
    ...(isRecord(part.metadata) ? { metadata: part.metadata } : {}),
  };
}

function mergeSameMessageLegacyToolParts(parts: unknown[]): unknown[] {
  const resultByCallId = new Map<string, string>();
  let hasToolResult = false;
  for (const p of parts) {
    if (isRecord(p) && p.type === "tool_result" && typeof p.toolCallId === "string") {
      hasToolResult = true;
      const contentVal = p.content;
      resultByCallId.set(
        p.toolCallId,
        typeof contentVal === "string" ? contentVal : JSON.stringify(contentVal ?? ""),
      );
    }
  }
  const converted = parts.map((p) => (isRecord(p) ? convertLegacyToolCallPart(p) : p));
  if (!hasToolResult) return converted;

  const consumedIds = new Set<string>();
  const merged = converted.map((p) => {
    if (
      isRecord(p) &&
      p.type === "tool" &&
      typeof p.toolCallId === "string" &&
      Array.isArray(p.output) &&
      p.output.length === 0 &&
      resultByCallId.has(p.toolCallId)
    ) {
      consumedIds.add(p.toolCallId);
      return {
        ...p,
        output: [{ type: "text", text: resultByCallId.get(p.toolCallId)! }],
      };
    }
    return p;
  });

  return merged.filter(
    (p) => !(isRecord(p) && p.type === "tool_result" && typeof p.toolCallId === "string" && consumedIds.has(p.toolCallId)),
  );
}

/**
 * 将单条 Android `UIMessage` JSON 对象解码为 PC `Message`（完整保留检查点与扩展指标）。
 */
export function decodeAndroidMessageToPc(
  raw: unknown,
  androidFilenameToPcId?: ReadonlyMap<string, number>,
  allocateUnmappedUploadPlaceholder?: (uploadFileName: string) => number | undefined,
): Message | null {
  if (!isRecord(raw)) return null;

  const rawRole = typeof raw.role === "string" ? raw.role.trim().toUpperCase() : "USER";
  const allowedRoles: Message["role"][] = ["USER", "ASSISTANT", "SYSTEM", "TOOL"];
  const role: Message["role"] = (allowedRoles as string[]).includes(rawRole)
    ? (rawRole as Message["role"])
    : "USER";

  const migratedRawParts = Array.isArray(raw.parts)
    ? role === "TOOL"
      ? migrateLegacyAndroidPartsArray(raw.parts)
      : mergeSameMessageLegacyToolParts(migrateLegacyAndroidPartsArray(raw.parts))
    : [];

  const parts =
    (androidFilenameToPcId && androidFilenameToPcId.size > 0) || allocateUnmappedUploadPlaceholder
      ? rewriteAndroidPartUrlsToPc(
          migratedRawParts,
          androidFilenameToPcId,
          allocateUnmappedUploadPlaceholder,
        )
      : (migratedRawParts as unknown as MessagePart[]);

  const msg: Message = {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : Bun.randomUUIDv7(),
    role,
    parts,
    annotations: Array.isArray(raw.annotations) ? (raw.annotations as JsonValue[]) : [],
    createdAt: typeof raw.createdAt === "string" && raw.createdAt.trim()
      ? raw.createdAt.trim()
      : new Date().toISOString(),
    finishedAt: typeof raw.finishedAt === "string" && raw.finishedAt.trim() ? raw.finishedAt.trim() : null,
    modelId: typeof raw.modelId === "string" && raw.modelId.trim() ? raw.modelId.trim() : null,
    usage: (raw.usage ?? null) as JsonValue | null,
    translation: typeof raw.translation === "string" ? raw.translation : null,
  };

  if (
    isRecord(raw.modelSnapshot) &&
    typeof raw.modelSnapshot.modelId === "string" &&
    typeof raw.modelSnapshot.displayName === "string"
  ) {
    msg.modelSnapshot = {
      modelId: raw.modelSnapshot.modelId,
      displayName: raw.modelSnapshot.displayName,
    };
  }
  if (raw.lastUsage !== undefined && raw.lastUsage !== null) {
    msg.lastUsage = raw.lastUsage as JsonValue;
  }
  if (typeof raw.generationTimeMs === "number" && Number.isFinite(raw.generationTimeMs)) {
    msg.generationTimeMs = Math.trunc(raw.generationTimeMs);
  }
  if (typeof raw.stepCount === "number" && Number.isFinite(raw.stepCount)) {
    msg.stepCount = Math.trunc(raw.stepCount);
  }
  if (raw.isContextCheckpoint === true) {
    msg.isContextCheckpoint = true;
  }

  return msg;
}

/**
 * 单槽前瞻折叠纯函数（对齐 `Message.kt:495` `migrateToolNodes`）：
 * 若 `next` 是远古 `TOOL` 角色结果节点，且 `prev` 含 `ASSISTANT` 角色消息并成功提取出 `tool_result`，
 * 返回合并后的新节点（游标调用方保持在 `pendingNode` 不立即刷盘，以便继续吸收后续第 2、第 3 个连续 `TOOL` 节点）；
 * 不可合并时返回 `null`。
 */
export function tryFoldLegacyAndroidToolNode(
  prev: MessageNode,
  next: MessageNode,
): MessageNode | null {
  const isToolNode = next.messages.some((m) => m.role === "TOOL");
  if (!isToolNode) return null;
  const hasAssistant = prev.messages.some((m) => m.role === "ASSISTANT");
  if (!hasAssistant) return null;

  const toolResults = new Map<string, string>();
  for (const tm of next.messages) {
    for (const p of tm.parts) {
      if (
        isRecord(p) &&
        (p as { type?: unknown }).type === "tool_result" &&
        typeof (p as { toolCallId?: unknown }).toolCallId === "string"
      ) {
        const contentVal = (p as { content?: unknown }).content;
        toolResults.set(
          (p as { toolCallId: string }).toolCallId,
          typeof contentVal === "string" ? contentVal : JSON.stringify(contentVal ?? ""),
        );
      }
    }
  }
  if (toolResults.size === 0) return null;

  return {
    ...prev,
    messages: prev.messages.map((am) => {
      if (am.role !== "ASSISTANT") return am;
      return {
        ...am,
        parts: am.parts.map((part) => {
          if (part.type === "tool" && part.output.length === 0 && toolResults.has(part.toolCallId)) {
            return {
              ...part,
              output: [{ type: "text", text: toolResults.get(part.toolCallId)! }],
            };
          }
          return part;
        }),
      };
    }),
  };
}

/**
 * 迁移远古 Android `TOOL` 角色结果节点至前序 `ASSISTANT` 节点的 `ToolPart.output`（对齐 `Message.kt:495` `migrateToolNodes`）。
 */
export function mergeLegacyAndroidToolNodes(nodes: MessageNode[]): MessageNode[] {
  if (!nodes.some((n) => n.messages.some((m) => m.role === "TOOL"))) {
    return nodes;
  }

  const out: MessageNode[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (out.length > 0) {
      const folded = tryFoldLegacyAndroidToolNode(out[out.length - 1]!, node);
      if (folded) {
        out[out.length - 1] = folded;
        continue;
      }
    }
    out.push(node);
  }
  return out;
}
