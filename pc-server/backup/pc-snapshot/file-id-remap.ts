// backup/pc-snapshot/file-id-remap.ts — 单源全栈 7 处 fileId 重映射、sha256 防串号虚条目与 pc_engine_entry 双门禁条件重封存
//
// 核心职责（第五章 §5.3 & 第四章 §4.3，根治 P1-4、D-7、D-12）：
//   1. 单遍并行全树重映射 `remapPcFileRefsInJson`（杜绝链式二次替换与裸数字漏改）：
//      - 站点 1：任意字符串中的 `/api/files/<id>/content`（含 `?thumb=1` 等查询串与 Markdown 嵌套链接）；
//      - 站点 2：消息部件 `part.metadata.fileId`（上传附件提取轮询与编辑删附件锚点）；
//      - 站点 3：设置 `assistants[].presetMessages[].parts[].metadata.fileId` 及任意嵌套 `metadata.fileId`；
//      - 站点 4：`generate_image` 工具部件（及 `pi` 原生 `toolCall` / `toolResult`）历史 JSON 载荷中的
//                `file_id`、`images[].file_id`、`reference_file_ids`；
//   2. 站点 5：专业画室账本 `GeneratedImage`（`url`、`fileId`、`sourceFileIds`、`sourcePaths`、`maskFileId`）；
//   3. 站点 6 & 7：`pc_engine_session.header` + `pc_engine_entry.payload` 重映射与双门禁条件重封存：
//      - 仅当 `row.digest !== null` 且导出前 `row.digest === engineVisibleDigest([preMsg])`（证明原本即为合法封存态）时，
//        才重算 `row.digest = engineVisibleDigest([postMsg])`，100% 保护工作区含图会话 `thinkingSignature` 且绝不伪造封存；
//   4. 跨机 `nextFileIdSafeFloor` 单调下界 + `sha256` 内容认领 + 未命中裸 `oldId` 强制分配无冲突虚条目（`path: ""`）
//      及后续 `[false, true]` 补导 `FILES` 时按 `sha256` 原地治愈裂图。

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { engineVisibleDigest } from "../../conversations/engine-entries";
import { filesDir } from "../../foundation/paths";
import type {
  Conversation,
  GeneratedImage,
  JsonValue,
  Message,
  PcEngineEntryRow,
  PcEngineSessionRow,
  PcEngineTablesRows,
  State,
  StoredFile,
} from "../../foundation/types";
import { isRecord } from "../../foundation/utils";
import { state as globalLiveState } from "../../persistence/json-store";
import { hashFileSha256 } from "../file-refs";

const PC_FILE_URL_RE = /\/api\/files\/(\d+)\/content(?![A-Za-z0-9_-])/g;
const SINGLE_PC_FILE_URL_RE = /\/api\/files\/(\d+)\/content(?![A-Za-z0-9_-])/;

/**
 * 判断父对象中的 `metadata.fileId` 是否属于当前对象承载的本地 `StoredFile` 引用：
 * - 父对象无 `url` 字符串或 `url` 为空串（纯附件元数据/草稿态）：属于本地附件引用；
 * - 父对象同级含 `url` 字符串：仅当 `url` 本身指向同编号的 `/api/files/<rawFid>/content` 时才归属本地附件，
 *   避免将外部链接（如 `https://example.org/doc`）或第三方 MCP 工具载荷里的同名字段误判为本地文件编号。
 */
function shouldTrackSiblingMetadataFileId(
  parentObj: Record<string, unknown>,
  rawFid: number,
): boolean {
  if (typeof parentObj.url !== "string") return true;
  const trimmedUrl = parentObj.url.trim();
  if (trimmedUrl.length === 0) return true;
  const m = SINGLE_PC_FILE_URL_RE.exec(trimmedUrl);
  if (!m) return false;
  return Number(m[1]) === rawFid;
}

function parsePositiveIntId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

/**
 * 计算恢复时新文件 ID 的单调安全下界（绝不重置为 1，绝不碰撞本机内存账本或磁盘既有文件）。
 */
export function nextFileIdSafeFloor(
  filesDirPath: string = filesDir,
  liveState: Pick<State, "nextFileId" | "files"> | undefined = globalLiveState,
): number {
  let floor = 1;
  if (liveState && typeof liveState.nextFileId === "number" && Number.isFinite(liveState.nextFileId) && liveState.nextFileId > floor) {
    floor = Math.trunc(liveState.nextFileId);
  }
  for (const entry of Array.isArray(liveState?.files) ? liveState.files : []) {
    if (entry && typeof entry.id === "number" && Number.isFinite(entry.id) && entry.id + 1 > floor) {
      floor = Math.trunc(entry.id) + 1;
    }
  }
  try {
    for (const name of readdirSync(filesDirPath)) {
      const m =
        /^(\d+)(?:\.|$)/.exec(name) ??
        /^(?:convimg|studioref|generated|reference|wsref|restored)-\d+-(\d+)(?:[-.]|$)/.exec(name);
      if (!m) continue;
      const candidate = Number(m[1]) + 1;
      if (Number.isFinite(candidate) && candidate > floor) {
        floor = Math.trunc(candidate);
      }
    }
  } catch {
    /* filesDir 尚未创建时以内存账本为准 */
  }
  return floor;
}

/**
 * 归一化物理磁盘路径用于跨条目身份比对（对齐 `workspace/index.ts` `comparablePath`）：
 * Windows NTFS/ReFS 大小写不敏感且可能混用 `/` 与 `\` 或盘符大小写，必须 `resolve` + 小写化后再进 `Set` 判重，
 * 彻底杜绝将零拷贝复用的存活文件误判为孤儿物理删除。
 */
export function comparablePhysicalPath(rawPath: string): string {
  const resolved = resolve(rawPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 解析本机 `StoredFile` 的真实可读物理路径（兼容 `dataDir` 整体迁移后的相对回退；虚条目 `path: ""` 恒返回 `null`）。
 */
export function resolveStoredFilePhysicalPath(
  entry: Pick<StoredFile, "id" | "path" | "fileName">,
  filesDirPath: string = filesDir,
): string | null {
  if (!entry.path || !entry.path.trim()) return null;
  if (existsSync(entry.path)) {
    try {
      if (statSync(entry.path).isFile()) return entry.path;
    } catch {
      /* fall through */
    }
  }
  const byBase = join(filesDirPath, basename(entry.path));
  if (existsSync(byBase)) {
    try {
      if (statSync(byBase).isFile()) return byBase;
    } catch {
      /* fall through */
    }
  }
  const ext = extname(entry.fileName || "") || extname(entry.path || "") || "";
  const byId = join(filesDirPath, `${entry.id}${ext}`);
  if (existsSync(byId)) {
    try {
      if (statSync(byId).isFile()) return byId;
    } catch {
      /* fall through */
    }
  }
  return null;
}

// ── 引用收集器（防未登记裸 oldId 漏网劫持本机同号文件）────────────────────────

function collectGenerateImageJsonRefs(parsed: Record<string, unknown>, into: Set<number>): void {
  const topFileId = parsePositiveIntId(parsed.file_id);
  if (topFileId !== null) into.add(topFileId);

  if (Array.isArray(parsed.reference_file_ids)) {
    for (const item of parsed.reference_file_ids) {
      const fid = parsePositiveIntId(item);
      if (fid !== null) into.add(fid);
    }
  }
  if (Array.isArray(parsed.images)) {
    for (const img of parsed.images) {
      if (!isRecord(img)) continue;
      const fid = parsePositiveIntId(img.file_id);
      if (fid !== null) into.add(fid);
    }
  }
}

function tryCollectJsonStringGenerateImageRefs(rawText: string, into: Set<number>): void {
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith("{")) return;
  try {
    const parsed = JSON.parse(rawText);
    if (isRecord(parsed)) {
      collectGenerateImageJsonRefs(parsed, into);
      collectAllPcFileRefs(parsed, into);
    }
  } catch {
    /* 非 JSON 文本忽略 */
  }
}

function isGenerateImageToolContainer(obj: Record<string, unknown>): boolean {
  if (obj.toolName === "generate_image") return true;
  if (obj.type === "toolCall" && obj.name === "generate_image") return true;
  return false;
}

/**
 * O(1) 内存单行原始 JSON 文本文件引用扫描器（供 SQLite `stmt.iterate()` Pass 1 游标使用）：
 * - 99% 纯文本/代码/思考轮次仅做子串判断，零 `JSON.parse` 开销；
 * - 含 `/api/files/` 时正则提取 URL ID；
 * - 含结构化数字字段特征词 `"fileId"` 或 `"generate_image"` 时仅对该单行做一次局部 `JSON.parse`
 *   并复用 `collectAllPcFileRefs`，当轮循环结束立即由新生代 GC 回收，结果与全树扫描 100% 逐元素恒等。
 */
export function collectPcFileRefsFromRawJsonColumn(
  rawText: string | null | undefined,
  into: Set<number> = new Set<number>(),
): Set<number> {
  if (!rawText) return into;
  if (rawText.includes("/api/files/")) {
    for (const m of rawText.matchAll(PC_FILE_URL_RE)) {
      const id = Number(m[1]);
      if (Number.isInteger(id) && id > 0) into.add(id);
    }
  }
  if (rawText.includes("fileId") || rawText.includes("generate_image")) {
    try {
      collectAllPcFileRefs(JSON.parse(rawText), into);
    } catch {
      /* 损坏 JSON 交由 Pass 2 统一计入 messageNodesUnreadable */
    }
  }
  return into;
}

/**
 * 递归扫描任意 JSON 结构中引用的全部 `fileId`（覆盖 URL、`metadata.fileId` 与历史 `generate_image` 数字字段）。
 */
export function collectAllPcFileRefs(value: unknown, into: Set<number> = new Set<number>()): Set<number> {
  if (typeof value === "string") {
    for (const m of value.matchAll(PC_FILE_URL_RE)) {
      const id = Number(m[1]);
      if (Number.isInteger(id) && id > 0) into.add(id);
    }
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllPcFileRefs(item, into);
    return into;
  }
  if (isRecord(value)) {
    if (isRecord(value.metadata)) {
      const metaFileId = parsePositiveIntId(value.metadata.fileId);
      if (metaFileId !== null && shouldTrackSiblingMetadataFileId(value, metaFileId)) {
        into.add(metaFileId);
      }
    }
    if (isGenerateImageToolContainer(value)) {
      if (typeof value.input === "string") {
        tryCollectJsonStringGenerateImageRefs(value.input, into);
      }
      if (isRecord(value.arguments)) {
        collectGenerateImageJsonRefs(value.arguments, into);
      }
      const blocks = Array.isArray(value.output)
        ? value.output
        : Array.isArray(value.content)
          ? value.content
          : null;
      if (blocks) {
        for (const block of blocks) {
          if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
            tryCollectJsonStringGenerateImageRefs(block.text, into);
          }
        }
      }
    }
    for (const child of Object.values(value)) {
      collectAllPcFileRefs(child, into);
    }
  }
  return into;
}

export function collectGeneratedImagesFileRefs(
  images: readonly GeneratedImage[] | undefined,
  into: Set<number> = new Set<number>(),
): Set<number> {
  if (!Array.isArray(images)) return into;
  for (const img of images) {
    if (!img || typeof img !== "object") continue;
    const fid = parsePositiveIntId(img.fileId);
    if (fid !== null) into.add(fid);
    const maskId = parsePositiveIntId(img.maskFileId);
    if (maskId !== null) into.add(maskId);
    if (Array.isArray(img.sourceFileIds)) {
      for (const sid of img.sourceFileIds) {
        const parsedSid = parsePositiveIntId(sid);
        if (parsedSid !== null) into.add(parsedSid);
      }
    }
    collectAllPcFileRefs(img.url, into);
  }
  return into;
}

// ── 单源全树重映射器（单遍并行查表，零链式覆盖风险）──────────────────────────

function remapUrlString(str: string, idMap: ReadonlyMap<number, number>): string {
  if (!str.includes("/api/files/")) return str;
  return str.replace(PC_FILE_URL_RE, (whole, idStr: string) => {
    const mapped = idMap.get(Number(idStr));
    return mapped === undefined ? whole : `/api/files/${mapped}/content`;
  });
}

function remapGenerateImageRecord(
  parsed: Record<string, unknown>,
  idMap: ReadonlyMap<number, number>,
): { value: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const base = remapPcFileRefsInJson(parsed, idMap);
  if (base !== parsed) changed = true;
  const out: Record<string, unknown> = { ...base };

  const topFid = parsePositiveIntId(out.file_id);
  if (topFid !== null && idMap.has(topFid)) {
    const nextFid = idMap.get(topFid)!;
    if (nextFid !== topFid) {
      out.file_id = nextFid;
      changed = true;
    }
  }

  if (Array.isArray(out.reference_file_ids)) {
    let refChanged = false;
    const nextRefs = out.reference_file_ids.map((item) => {
      const fid = parsePositiveIntId(item);
      if (fid !== null && idMap.has(fid)) {
        const mapped = idMap.get(fid)!;
        if (mapped !== fid) refChanged = true;
        return mapped;
      }
      return item;
    });
    if (refChanged) {
      out.reference_file_ids = nextRefs;
      changed = true;
    }
  }

  if (Array.isArray(out.images)) {
    let imgsChanged = false;
    const nextImages = out.images.map((img) => {
      if (!isRecord(img)) return img;
      const fid = parsePositiveIntId(img.file_id);
      if (fid !== null && idMap.has(fid)) {
        const mapped = idMap.get(fid)!;
        if (mapped !== fid) {
          imgsChanged = true;
          return { ...img, file_id: mapped };
        }
      }
      return img;
    });
    if (imgsChanged) {
      out.images = nextImages;
      changed = true;
    }
  }

  return { value: changed ? out : parsed, changed };
}

function remapGenerateImageJsonText(rawText: string, idMap: ReadonlyMap<number, number>): string {
  const urlRewritten = remapUrlString(rawText, idMap);
  const trimmed = urlRewritten.trimStart();
  if (!trimmed.startsWith("{")) return urlRewritten;
  try {
    const parsed = JSON.parse(urlRewritten);
    if (!isRecord(parsed)) return urlRewritten;
    const { value, changed } = remapGenerateImageRecord(parsed, idMap);
    return changed ? JSON.stringify(value) : urlRewritten;
  } catch {
    return urlRewritten;
  }
}

/**
 * 递归改写任意 JSON 值中的文件引用（站点 1~4）：
 * - `/api/files/<id>/content` URL 字符串；
 * - 任意层级 `metadata.fileId` 裸数字（消息附件、预设消息附件、工具输出图片元数据）；
 * - `generate_image` 工具调用/结果的 JSON 文本或参数对象内的 `file_id` / `images[].file_id` / `reference_file_ids`。
 */
export function remapPcFileRefsInJson<T>(value: T, idMap: ReadonlyMap<number, number>): T {
  if (idMap.size === 0 || value === null || value === undefined) return value;

  if (typeof value === "string") {
    return remapUrlString(value, idMap) as unknown as T;
  }

  if (Array.isArray(value)) {
    let anyChanged = false;
    const mapped = value.map((item) => {
      const next = remapPcFileRefsInJson(item, idMap);
      if (next !== item) anyChanged = true;
      return next;
    });
    return (anyChanged ? mapped : value) as unknown as T;
  }

  if (isRecord(value)) {
    const isGenImageTool = isGenerateImageToolContainer(value);
    let anyChanged = false;
    const out: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(value)) {
      if (k === "metadata" && isRecord(v)) {
        const nextMeta = remapPcFileRefsInJson(v, idMap);
        const rawFid = parsePositiveIntId(nextMeta.fileId);
        if (
          rawFid !== null &&
          idMap.has(rawFid) &&
          shouldTrackSiblingMetadataFileId(value, rawFid)
        ) {
          const mappedFid = idMap.get(rawFid)!;
          if (mappedFid !== rawFid) {
            out[k] = { ...nextMeta, fileId: mappedFid };
            anyChanged = true;
            continue;
          }
        }
        if (nextMeta !== v) anyChanged = true;
        out[k] = nextMeta;
        continue;
      }

      if (isGenImageTool && k === "input" && typeof v === "string") {
        const nextInput = remapGenerateImageJsonText(v, idMap);
        if (nextInput !== v) anyChanged = true;
        out[k] = nextInput;
        continue;
      }

      if (isGenImageTool && k === "arguments" && isRecord(v)) {
        const { value: nextArgs, changed } = remapGenerateImageRecord(v, idMap);
        if (changed) anyChanged = true;
        out[k] = nextArgs;
        continue;
      }

      if (isGenImageTool && (k === "output" || k === "content") && Array.isArray(v)) {
        let blockChanged = false;
        const nextBlocks = v.map((block) => {
          const remappedBlock = remapPcFileRefsInJson(block, idMap);
          if (remappedBlock !== block) blockChanged = true;
          if (isRecord(remappedBlock) && remappedBlock.type === "text" && typeof remappedBlock.text === "string") {
            const nextText = remapGenerateImageJsonText(remappedBlock.text, idMap);
            if (nextText !== remappedBlock.text) {
              blockChanged = true;
              return { ...remappedBlock, text: nextText };
            }
          }
          return remappedBlock;
        });
        if (blockChanged) anyChanged = true;
        out[k] = blockChanged ? nextBlocks : v;
        continue;
      }

      const nextVal = remapPcFileRefsInJson(v, idMap);
      if (nextVal !== v) anyChanged = true;
      out[k] = nextVal;
    }

    return (anyChanged ? out : value) as unknown as T;
  }

  return value;
}

/**
 * 站点 5：专业画室账本 `GeneratedImage[]` 重映射（同步更新 `url`、`fileId`、`sourceFileIds`、`sourcePaths`、`maskFileId`）。
 */
export function remapGeneratedImagesLedger(
  images: readonly GeneratedImage[],
  idMap: ReadonlyMap<number, number>,
): GeneratedImage[] {
  if (idMap.size === 0 || images.length === 0) return [...images];
  return images.map((raw) => {
    const rewritten = remapPcFileRefsInJson(raw, idMap);
    const nextFileId =
      typeof rewritten.fileId === "number" && idMap.has(rewritten.fileId)
        ? idMap.get(rewritten.fileId)!
        : rewritten.fileId;
    const nextSourceIds = Array.isArray(rewritten.sourceFileIds)
      ? rewritten.sourceFileIds.map((sid) => (typeof sid === "number" && idMap.has(sid) ? idMap.get(sid)! : sid))
      : [];
    const nextMaskId =
      typeof rewritten.maskFileId === "number" && idMap.has(rewritten.maskFileId)
        ? idMap.get(rewritten.maskFileId)!
        : rewritten.maskFileId;
    return {
      ...rewritten,
      fileId: nextFileId,
      sourceFileIds: nextSourceIds,
      sourcePaths: nextSourceIds.length > 0 ? nextSourceIds.join(",") : "",
      ...(nextMaskId !== undefined ? { maskFileId: nextMaskId } : {}),
    };
  });
}

function indexConversationMessages(conversations: readonly Conversation[]): Map<string, Message> {
  const index = new Map<string, Message>();
  for (const conv of conversations) {
    for (const node of conv.messages ?? []) {
      for (const msg of node.messages ?? []) {
        if (msg?.id) {
          index.set(`${conv.id}\u0000${msg.id}`, msg);
        }
      }
    }
  }
  return index;
}

export function remapJsonTextPayload(rawJsonText: string, idMap: ReadonlyMap<number, number>): string {
  if (idMap.size === 0 || !rawJsonText) return rawJsonText;
  if (
    !rawJsonText.includes("/api/files/") &&
    !rawJsonText.includes("fileId") &&
    !rawJsonText.includes("generate_image")
  ) {
    return rawJsonText;
  }
  try {
    const parsed = JSON.parse(rawJsonText) as JsonValue;
    const remapped = remapPcFileRefsInJson(parsed, idMap);
    return remapped === parsed ? rawJsonText : JSON.stringify(remapped);
  } catch {
    return remapUrlString(rawJsonText, idMap);
  }
}

/**
 * 站点 6 & 7：重映射全部会话节点与引擎私有表（`pc_engine_session.header` & `pc_engine_entry.payload`），
 * 并按「双门禁」条件重封存 `pc_engine_entry.digest`（修复 P1-4）：
 *   1. `row.digest === null` → 保持 `null`（绝不给未封存半截轮次伪造封存）；
 *   2. `row.digest !== null` → 仅当 `preMsg && postMsg && row.digest === engineVisibleDigest([preMsg])`
 *      （证明导出前即处于合法封存态）时，更新为 `engineVisibleDigest([postMsg])`！
 */
export function remapConversationsAndResealEngineTables(
  conversations: readonly Conversation[],
  engineTables: PcEngineTablesRows | undefined,
  idMap: ReadonlyMap<number, number>,
): {
  conversations: Conversation[];
  engineTables: PcEngineTablesRows | undefined;
  resealedEntries: number;
} {
  if (idMap.size === 0) {
    return {
      conversations: [...conversations],
      engineTables,
      resealedEntries: 0,
    };
  }

  const preMsgByKey = engineTables ? indexConversationMessages(conversations) : null;
  const remappedConversations = remapPcFileRefsInJson(conversations, idMap) as Conversation[];
  if (!engineTables) {
    return {
      conversations: remappedConversations,
      engineTables: undefined,
      resealedEntries: 0,
    };
  }

  const postMsgByKey = indexConversationMessages(remappedConversations);
  const preDigestCache = new Map<string, string>();
  const postDigestCache = new Map<string, string>();

  const getPreDigest = (key: string, msg: Message): string => {
    let d = preDigestCache.get(key);
    if (d === undefined) {
      d = engineVisibleDigest([msg]);
      preDigestCache.set(key, d);
    }
    return d;
  };

  const getPostDigest = (key: string, msg: Message): string => {
    let d = postDigestCache.get(key);
    if (d === undefined) {
      d = engineVisibleDigest([msg]);
      postDigestCache.set(key, d);
    }
    return d;
  };

  const nextSessions: PcEngineSessionRow[] = engineTables.sessions.map((row) => ({
    ...row,
    header: remapJsonTextPayload(row.header, idMap),
  }));

  let resealedEntries = 0;
  const nextEntries: PcEngineEntryRow[] = engineTables.entries.map((row) => {
    const nextPayload = remapJsonTextPayload(row.payload, idMap);
    let nextDigest = row.digest;
    if (row.digest !== null && preMsgByKey) {
      const key = `${row.conversation_id}\u0000${row.anchor_message_id}`;
      const preMsg = preMsgByKey.get(key);
      const postMsg = postMsgByKey.get(key);
      if (preMsg && postMsg && row.digest === getPreDigest(key, preMsg)) {
        const computedPost = getPostDigest(key, postMsg);
        if (computedPost !== row.digest) {
          resealedEntries += 1;
        }
        nextDigest = computedPost;
      }
    }
    return {
      ...row,
      payload: nextPayload,
      digest: nextDigest,
    };
  });

  return {
    conversations: remappedConversations,
    engineTables: {
      sessions: nextSessions,
      entries: nextEntries,
    },
    resealedEntries,
  };
}

// ── 本机存活文件与待补齐虚条目的 SHA-256 索引器 ──────────────────────────────

export interface LocalFilesContentIndex {
  /** 按文件字节尺寸分组的本机可读实体文件候选（惰性计算 SHA-256，避免无碰撞大库全盘重算哈希）。 */
  findPhysicalBySizeAndSha256(size: number, sha256: string): StoredFile | undefined;
  /** 直接按 SHA-256 查找本机可读实体文件（用于无物理包体的 `[true, false]` 纯指纹认领）。 */
  findPhysicalBySha256(sha256: string): StoredFile | undefined;
  /** 按 SHA-256 查找本机尚未治愈的 `path === ""` 待补齐虚条目（供 `[false, true]` 补导 `FILES` 时逐个原地回填治愈）。 */
  findPlaceholderBySha256(sha256: string, excludeIds?: ReadonlySet<number>): StoredFile | undefined;
}

export function buildLocalFilesContentIndex(
  liveFiles: readonly StoredFile[],
  filesDirPath: string = filesDir,
): LocalFilesContentIndex {
  const physicalEntries: Array<{ entry: StoredFile; physicalPath: string; diskSize: number; cachedHash?: string }> = [];
  const bySize = new Map<number, Array<{ entry: StoredFile; physicalPath: string; cachedHash?: string }>>();
  const placeholdersBySha256 = new Map<string, StoredFile[]>();

  for (const entry of liveFiles) {
    if (!entry || typeof entry.id !== "number") continue;
    const normalizedSha = typeof entry.sha256 === "string" && entry.sha256.trim()
      ? entry.sha256.trim().toLowerCase()
      : undefined;
    const physicalPath = resolveStoredFilePhysicalPath(entry, filesDirPath);
    if (!physicalPath) {
      if (!entry.path && normalizedSha) {
        const list = placeholdersBySha256.get(normalizedSha) ?? [];
        list.push(entry);
        placeholdersBySha256.set(normalizedSha, list);
      }
      continue;
    }
    let diskSize = entry.size;
    try {
      diskSize = statSync(physicalPath).size;
    } catch {
      continue;
    }
    const item = { entry, physicalPath, diskSize, cachedHash: normalizedSha };
    physicalEntries.push(item);
    const list = bySize.get(diskSize) ?? [];
    list.push(item);
    bySize.set(diskSize, list);
  }

  const computeHashOnce = (item: { physicalPath: string; cachedHash?: string }): string | undefined => {
    if (item.cachedHash !== undefined) return item.cachedHash || undefined;
    const computed = hashFileSha256(item.physicalPath)?.toLowerCase() ?? "";
    item.cachedHash = computed;
    return computed || undefined;
  };

  let fullPhysicalHashIndex: Map<string, StoredFile> | null = null;

  return {
    findPhysicalBySizeAndSha256(size: number, sha256: string): StoredFile | undefined {
      const target = sha256.trim().toLowerCase();
      if (!target) return undefined;
      const candidates = bySize.get(size);
      if (!candidates || candidates.length === 0) return undefined;
      for (const item of candidates) {
        if (computeHashOnce(item) === target) return item.entry;
      }
      return undefined;
    },
    findPhysicalBySha256(sha256: string): StoredFile | undefined {
      const target = sha256.trim().toLowerCase();
      if (!target) return undefined;
      if (!fullPhysicalHashIndex) {
        fullPhysicalHashIndex = new Map<string, StoredFile>();
        for (const item of physicalEntries) {
          const h = computeHashOnce(item);
          if (h && !fullPhysicalHashIndex.has(h)) {
            fullPhysicalHashIndex.set(h, item.entry);
          }
        }
      }
      return fullPhysicalHashIndex.get(target);
    },
    findPlaceholderBySha256(sha256: string, excludeIds?: ReadonlySet<number>): StoredFile | undefined {
      const target = sha256.trim().toLowerCase();
      if (!target) return undefined;
      const list = placeholdersBySha256.get(target);
      if (!list || list.length === 0) return undefined;
      if (!excludeIds || excludeIds.size === 0) return list[0];
      return list.find((item) => !excludeIds.has(item.id));
    },
  };
}
