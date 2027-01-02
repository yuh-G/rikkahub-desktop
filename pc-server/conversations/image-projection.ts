// conversations/image-projection.ts — 作品库「来自对话」毫秒级只读投影 + 旧版双写账本幂等去重
//
// 单归属铁律:
// - 会话里生成的图片(generate_image 工具产物 + 助手顶层原生直出图)只存于 pc_message_node,绝不进 state.generatedImages;
// - 作品库通过 projectConversationGeneratedImages() 实时从存活会话的「当前选中分支 (selectIndex)」投射只读视图:
//   删会话、删消息、重新生成或切走分支后,作品库视图与原会话 1:1 同步消失/切换,零幽灵图;
// - 旧版升级或导入旧 PC 备份时,pruneDuplicatedChatImagesFromStudioLedger() 幂等剔除已被会话覆盖的旧双写记录,
//   原会话早已删除但文件仍存的孤本则归化为画室作品保留,绝不静默丢图。

import { existsSync } from "node:fs";
import { safeDataFilePath } from "../files";
import { collectMessagePartFileIds, releaseUnreferencedFileIds } from "../files/live-refs";
import type { GeneratedImage, JsonValue, State, StoredFile } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { parseLocalStoredFileId } from "../media/image-service";
import { findModel } from "../model-providers";
import { saveState, state } from "../persistence/json-store";
import { GENERATE_IMAGE_TOOL_NAME } from "../tools/generate-image-contract";
import { collectConversationReferencedFileIds, flushConvDirtyNow, getConversationsDb } from "./index";

const LOCAL_PATH_URL_RE = /(?:^|https?:\/\/[^/]+)\/api\/files\/path\/([^?#]+)/i;
const DATA_IMAGE_HEAD_RE = /^data:(image\/[a-z0-9.+-]+);base64,/i;

interface ProjectedNodeRow {
  conversationId: string;
  conversationTitle: string;
  conversationUpdateAt: number;
  nodeId: string;
  nodeIndex: number;
  selectIndex: number;
  messagesJson: string;
}

interface LiveAssetInfo {
  fileId: number;
  url: string;
  fileName: string;
  mime: string;
}

function resolveLiveProjectedAsset(
  rawUrl: string,
  filesById: ReadonlyMap<number, StoredFile>,
): LiveAssetInfo | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const localId = parseLocalStoredFileId(trimmed);
  if (localId !== null) {
    const stored = filesById.get(localId);
    if (!stored || !stored.path || !existsSync(stored.path)) return null;
    return {
      fileId: stored.id,
      url: `/api/files/${stored.id}/content`,
      fileName: stored.fileName,
      mime: stored.mime || "image/png",
    };
  }

  const pathMatch = trimmed.match(LOCAL_PATH_URL_RE);
  if (pathMatch) {
    const resolved = safeDataFilePath(pathMatch[1]!);
    if (!resolved) return null;
    return {
      fileId: 0,
      url: trimmed,
      fileName: resolved.split(/[\\/]/).pop() || "image.png",
      mime: "image/png",
    };
  }

  const dataMatch = trimmed.match(DATA_IMAGE_HEAD_RE);
  if (dataMatch) {
    return {
      fileId: 0,
      url: trimmed,
      fileName: "inline-image.png",
      mime: dataMatch[1]!.toLowerCase(),
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return {
      fileId: 0,
      url: trimmed,
      fileName: "remote-image.png",
      mime: "image/png",
    };
  }
  return null;
}

function stringField(record: Record<string, unknown> | null | undefined, key: string): string | undefined {
  const val = record?.[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function positiveNumberField(record: Record<string, unknown> | null | undefined, key: string): number | undefined {
  const val = record?.[key];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : undefined;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function resolveModelLabelFallback(
  modelUuid: string | undefined,
  cache: Map<string, { model: string; modelId: string; providerId?: string; providerName?: string }>,
): { model: string; modelId: string; providerId?: string; providerName?: string } {
  const key = modelUuid || "";
  const hit = cache.get(key);
  if (hit) return hit;
  let resolved = { model: modelUuid || "Image Model", modelId: modelUuid || "" };
  if (modelUuid) {
    try {
      const picked = findModel(modelUuid);
      resolved = {
        model: picked.model.displayName || picked.model.modelId,
        modelId: picked.model.id,
        ...(picked.provider ? { providerId: picked.provider.id, providerName: picked.provider.name } : {}),
      };
    } catch {
      /* 模型已从配置移除:保留原始 ID */
    }
  }
  cache.set(key, resolved);
  return resolved;
}

function inferToolGenerationType(
  meta: Record<string, unknown> | null,
  toolInput: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
): GeneratedImage["type"] {
  if (meta?.type === "image_edit" || meta?.type === "image_generation") return meta.type;
  const sourceImage = stringField(toolInput, "source_image") ?? stringField(payload, "source_image");
  if (sourceImage && sourceImage !== "none") return "image_edit";
  if (Array.isArray(toolInput?.reference_image_ids) && toolInput.reference_image_ids.length > 0) return "image_edit";
  if (Array.isArray(toolInput?.reference_file_ids) && toolInput.reference_file_ids.length > 0) return "image_edit";
  if (stringField(toolInput, "workspace_image_path")) return "image_edit";
  return "image_generation";
}

/**
 * 从存活会话库实时投射「来自对话」的只读作品视图:
 * - 先落盘 200ms 节流脏节点,确保刚生成的图片立即可见;
 * - 严格只读取每个节点的当前选中分支(selectIndex),且仅提取 ASSISTANT 的 generate_image 产物与顶层原生直出图
 *   (绝不混入 USER 附图、工作区 read 图片或 MCP 截图);
 * - 自动过滤底层磁盘字节已缺失的死引用,按 createdAt 倒序返回。
 */
export function projectConversationGeneratedImages(): GeneratedImage[] {
  const db = getConversationsDb();
  if (!db) return [];
  try {
    flushConvDirtyNow();
  } catch {
    /* 纯只读或未初始化场景安全忽略 */
  }

  const filesById = new Map<number, StoredFile>((state.files ?? []).map((f) => [f.id, f]));
  const modelCache = new Map<string, { model: string; modelId: string; providerId?: string; providerName?: string }>();
  const projected: GeneratedImage[] = [];

  let stmt;
  try {
    stmt = db.prepare(
      `SELECT
         n.conversation_id AS conversationId,
         c.title           AS conversationTitle,
         c.update_at       AS conversationUpdateAt,
         n.id              AS nodeId,
         n.node_index      AS nodeIndex,
         n.select_index    AS selectIndex,
         n.messages        AS messagesJson
       FROM pc_message_node n
       JOIN pc_conversation c ON c.id = n.conversation_id
       WHERE (n.messages LIKE '%"role":"ASSISTANT"%' OR n.messages LIKE '%"role":"assistant"%')
         AND (
           n.messages LIKE '%"generate_image"%'
           OR n.messages LIKE '%"native_inline_image"%'
           OR n.messages LIKE '%"type":"image"%'
         )
       ORDER BY c.update_at DESC, n.node_index DESC`,
    );
  } catch {
    return [];
  }

  try {
    for (const row of stmt.iterate() as Iterable<ProjectedNodeRow>) {
    let messages: unknown;
    try {
      messages = JSON.parse(row.messagesJson);
    } catch {
      continue;
    }
    if (!Array.isArray(messages) || messages.length === 0) continue;
    const selectIdx =
      typeof row.selectIndex === "number" && row.selectIndex >= 0 && row.selectIndex < messages.length
        ? row.selectIndex
        : 0;
    const activeMsg = messages[selectIdx];
    if (!isRecord(activeMsg) || String(activeMsg.role ?? "").toUpperCase() !== "ASSISTANT") continue;
    const parts = Array.isArray(activeMsg.parts) ? activeMsg.parts : [];
    if (parts.length === 0) continue;

    const messageId = stringField(activeMsg, "id") ?? `${row.nodeId}:${selectIdx}`;
    const msgModelUuid = stringField(activeMsg, "modelId");
    const msgTimestamp =
      parseTimestampMs(activeMsg.finishedAt) ??
      parseTimestampMs(activeMsg.createdAt) ??
      (typeof row.conversationUpdateAt === "number" ? row.conversationUpdateAt : 0);
    const origin = {
      surface: "chat" as const,
      conversationId: row.conversationId,
      ...(row.conversationTitle ? { conversationTitle: row.conversationTitle } : {}),
      messageId,
    };

    for (const [partIdx, part] of parts.entries()) {
      if (!isRecord(part)) continue;

      if (part.type === "tool" && part.toolName === GENERATE_IMAGE_TOOL_NAME && Array.isArray(part.output)) {
        const toolInput = parseJsonRecord(part.input);
        const firstOut = part.output[0];
        const payload = isRecord(firstOut) && firstOut.type === "text" ? parseJsonRecord(firstOut.text) : null;
        const payloadImages = Array.isArray(payload?.images) ? payload.images.filter(isRecord) : [];
        const partMeta = isRecord(part.metadata) ? part.metadata : null;
        const toolFinishedMs = parseTimestampMs(partMeta?.toolFinishedAt);

        let imageIdx = 0;
        for (const [outIdx, outEntry] of part.output.entries()) {
          if (!isRecord(outEntry) || outEntry.type !== "image" || typeof outEntry.url !== "string") continue;
          const payloadItem = payloadImages[imageIdx++];
          const asset = resolveLiveProjectedAsset(outEntry.url, filesById);
          if (!asset) continue;

          const meta = isRecord(outEntry.metadata) ? outEntry.metadata : null;
          const artworkId =
            stringField(meta, "artworkId") ??
            stringField(payloadItem, "id") ??
            `tool_${partIdx}_${outIdx}`;
          const fallbackModel = resolveModelLabelFallback(stringField(meta, "modelId") ?? msgModelUuid, modelCache);
          const prompt =
            stringField(meta, "prompt") ??
            stringField(toolInput, "prompt") ??
            row.conversationTitle?.trim() ??
            "";
          const aspectRatio =
            stringField(meta, "aspectRatio") ??
            stringField(toolInput, "aspect_ratio") ??
            stringField(payload, "aspect_ratio");
          const width = positiveNumberField(meta, "width") ?? positiveNumberField(payloadItem, "width");
          const height = positiveNumberField(meta, "height") ?? positiveNumberField(payloadItem, "height");
          const revisedPrompt =
            stringField(meta, "revisedPrompt") ?? stringField(payloadItem, "revised_prompt");
          const providerName =
            stringField(meta, "providerName") ?? stringField(payload, "provider") ?? fallbackModel.providerName;
          const providerId = stringField(meta, "providerId") ?? fallbackModel.providerId;
          const createdAt =
            parseTimestampMs(meta?.createdAt) ?? toolFinishedMs ?? msgTimestamp;

          projected.push({
            id: `chatproj:${row.conversationId}:${messageId}:${artworkId}`,
            prompt,
            fileId: asset.fileId,
            url: asset.url,
            fileName: asset.fileName,
            mime: stringField(meta, "mime") ?? asset.mime,
            model: stringField(meta, "model") ?? stringField(payload, "model") ?? fallbackModel.model,
            modelId: stringField(meta, "modelId") ?? fallbackModel.modelId,
            ...(providerId ? { providerId } : {}),
            ...(providerName ? { providerName } : {}),
            type: inferToolGenerationType(meta, toolInput, payload),
            sourceFileIds: [],
            origin,
            ...(aspectRatio ? { aspectRatio } : {}),
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
            ...(revisedPrompt ? { revisedPrompt } : {}),
            createdAt,
            readonly: true,
          });
        }
        continue;
      }

      if (part.type === "image" && typeof part.url === "string") {
        const asset = resolveLiveProjectedAsset(part.url, filesById);
        if (!asset) continue;
        const meta = isRecord(part.metadata) ? part.metadata : null;
        const artworkId = stringField(meta, "artworkId") ?? `img_${partIdx}`;
        const fallbackModel = resolveModelLabelFallback(stringField(meta, "modelId") ?? msgModelUuid, modelCache);
        const width = positiveNumberField(meta, "width");
        const height = positiveNumberField(meta, "height");
        const aspectRatio = stringField(meta, "aspectRatio");
        const providerId = stringField(meta, "providerId") ?? fallbackModel.providerId;
        const providerName = stringField(meta, "providerName") ?? fallbackModel.providerName;

        projected.push({
          id: `chatproj:${row.conversationId}:${messageId}:${artworkId}`,
          prompt: stringField(meta, "prompt") ?? row.conversationTitle?.trim() ?? "",
          fileId: asset.fileId,
          url: asset.url,
          fileName: asset.fileName,
          mime: stringField(meta, "mime") ?? asset.mime,
          model: stringField(meta, "model") ?? fallbackModel.model,
          modelId: stringField(meta, "modelId") ?? fallbackModel.modelId,
          ...(providerId ? { providerId } : {}),
          ...(providerName ? { providerName } : {}),
          type: "image_generation",
          sourceFileIds: [],
          origin,
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          createdAt: parseTimestampMs(meta?.createdAt) ?? msgTimestamp,
          readonly: true,
        });
      }
    }
  }
  } finally {
    stmt.finalize();
  }

  projected.sort((a, b) => b.createdAt - a.createdAt);
  return projected;
}

/**
 * 幂等清理旧版遗留在 state.generatedImages 中的 `origin.surface === "chat"` 双写条目:
 * - 若该图片的 fileId 或 (conversationId, messageId) 仍存在于存活会话中(已由只读投影接管),
 *   从画室账本剔除消除重影;若它曾是内联图额外解码出的冗余副本文件,顺手交由单源引用裁决回收;
 * - 若原会话早已在旧版删除、仅剩画室账本孤本且物理文件仍在,则将其归化为 `{ surface: "studio" }`
 *   作为普通画室作品保留,绝不静默丢图。
 */
export function pruneDuplicatedChatImagesFromStudioLedger(
  targetState: State = state,
  options?: { persist?: boolean },
): number {
  if (!Array.isArray(targetState.generatedImages) || targetState.generatedImages.length === 0) return 0;
  if (!targetState.generatedImages.some((img) => img.origin?.surface === "chat")) return 0;

  const convFileIds = new Set<number>();
  const liveMessageKeys = new Set<string>();
  const db = getConversationsDb();
  if (db) {
    try {
      flushConvDirtyNow();
      collectConversationReferencedFileIds(db, convFileIds);
      const nodeStmt = db.prepare(
        `SELECT conversation_id AS cid, messages
         FROM pc_message_node
         WHERE messages LIKE '%"generate_image"%'
            OR messages LIKE '%"type":"image"%'
            OR messages LIKE '%data:image/%'`,
      );
      try {
        for (const row of nodeStmt.iterate() as Iterable<{ cid: string; messages: string }>) {
          try {
            const parsed = JSON.parse(row.messages) as JsonValue;
            if (!Array.isArray(parsed)) continue;
            for (const msg of parsed) {
              if (isRecord(msg) && typeof msg.id === "string") {
                liveMessageKeys.add(`${row.cid}:${msg.id}`);
              }
            }
          } catch {
            /* 损坏单行忽略 */
          }
        }
      } finally {
        nodeStmt.finalize();
      }
    } catch {
      /* 会话库未初始化:仅按内存态判断 */
    }
  }
  if (Array.isArray(targetState.conversations)) {
    for (const fid of collectMessagePartFileIds(targetState.conversations)) convFileIds.add(fid);
    for (const conv of targetState.conversations) {
      for (const node of conv.messages ?? []) {
        for (const msg of node.messages ?? []) {
          if (msg?.id) liveMessageKeys.add(`${conv.id}:${msg.id}`);
        }
      }
    }
  }

  const filesById = new Map<number, StoredFile>((targetState.files ?? []).map((f) => [f.id, f]));
  const nextImages: GeneratedImage[] = [];
  const droppedCandidateFileIds: number[] = [];
  let changed = 0;

  for (const img of targetState.generatedImages) {
    if (img.origin?.surface !== "chat") {
      nextImages.push(img);
      continue;
    }
    const urlFileId = parseLocalStoredFileId(img.url);
    const effectiveFileId = typeof img.fileId === "number" && img.fileId > 0 ? img.fileId : urlFileId;
    const msgKey =
      img.origin.conversationId && img.origin.messageId
        ? `${img.origin.conversationId}:${img.origin.messageId}`
        : "";
    const coveredByConversation =
      (effectiveFileId !== null && convFileIds.has(effectiveFileId)) ||
      (msgKey !== "" && liveMessageKeys.has(msgKey));

    if (coveredByConversation) {
      if (effectiveFileId !== null) droppedCandidateFileIds.push(effectiveFileId);
      changed++;
      continue;
    }

    const stored = effectiveFileId !== null ? filesById.get(effectiveFileId) : undefined;
    if (stored && stored.path && existsSync(stored.path)) {
      nextImages.push({ ...img, origin: { surface: "studio" } });
      changed++;
    } else {
      changed++;
    }
  }

  if (changed === 0) return 0;
  targetState.generatedImages = nextImages;
  if (targetState === state) {
    const released = droppedCandidateFileIds.length > 0 ? releaseUnreferencedFileIds(droppedCandidateFileIds) : 0;
    if (options?.persist !== false && released === 0) saveState();
  }
  return changed;
}
