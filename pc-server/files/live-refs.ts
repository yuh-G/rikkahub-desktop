// files/live-refs.ts — 附件存活引用的单一权威 + 孤儿文件回收。
//
// 全系统对 state.files 的持有只有两种形态:
//   1. URL 引用 `/api/files/<id>/content`:会话消息 part / 工具输出、设置(助手头像等)、作品 url;
//   2. 纯数字引用:画室作品 generatedImages 的 fileId / maskFileId / sourceFileIds。
// 删除画室作品、删除会话、删除/截断消息、移除草稿附件都只「提名候选」,是否物理删除一律由
// collectLiveReferencedFileIds 统一裁决——任一持有方仍在引用即保留,杜绝跨域误删。

import { unlinkSync } from "node:fs";
import {
  collectAllPcFileRefs,
  collectPcFileRefsFromRawJsonColumn,
  comparablePhysicalPath,
} from "../backup/pc-snapshot/file-id-remap";
import { collectConversationReferencedFileIds, flushConvDirtyNow, getConversationsDb } from "../conversations";
import { collectAllQueuedMessageParts } from "../conversations/message-queue";
import type { GeneratedImage, MessageNode } from "../foundation/types";
import { saveState, state } from "../persistence/json-store";
import { purgeCachedImageArtifactsForFile } from "./image-cache";
import { extractedTextPath } from "./index";

/** 从任意消息 / 节点 / part 结构中提取文件引用（覆盖 `/api/files/<id>/content`、`metadata.fileId` 与 `generate_image` 数字字段）。 */
export function collectMessagePartFileIds(value: unknown): Set<number> {
  const ids = new Set<number>();
  if (value === undefined || value === null) return ids;
  if (typeof value === "string") {
    collectPcFileRefsFromRawJsonColumn(value, ids);
    return ids;
  }
  collectAllPcFileRefs(value, ids);
  return ids;
}

/** 画室作品持有的全部文件(产物 + 遮罩 + 参考底图)。 */
export function generatedImageFileIds(image: GeneratedImage): number[] {
  const ids: number[] = [];
  if (typeof image.fileId === "number" && image.fileId > 0) ids.push(image.fileId);
  if (typeof image.maskFileId === "number") ids.push(image.maskFileId);
  if (Array.isArray(image.sourceFileIds)) {
    for (const sid of image.sourceFileIds) if (typeof sid === "number") ids.push(sid);
  }
  return ids;
}

/**
 * 全系统仍在使用中的文件 ID 集合:画室作品数字引用 + 状态内一切 URL 引用(设置/作品 url 等)
 * + 会话库全部存活节点。files 账本本身、请求日志与统计不构成持有,扫描时剔除以控成本。
 */
export function collectLiveReferencedFileIds(): Set<number> {
  const keep = new Set<number>();
  for (const image of state.generatedImages ?? []) {
    for (const fid of generatedImageFileIds(image)) keep.add(fid);
  }
  const { files: _files, logs: _logs, stats: _stats, ...holders } = state;
  collectAllPcFileRefs(holders, keep);
  const queuedParts = collectAllQueuedMessageParts();
  if (queuedParts.length > 0) {
    collectAllPcFileRefs(queuedParts, keep);
  }
  const db = getConversationsDb();
  if (db) {
    try {
      // 先落盘 200ms 节流窗口内的会话脏写(刚出图的工具输出可能还没进库),再按库扫描。
      flushConvDirtyNow();
      collectConversationReferencedFileIds(db, keep);
    } catch {
      /* 会话库未初始化(纯内存单测):仅按内存态判断 */
    }
  }
  return keep;
}

/**
 * 对候选文件做引用裁决:不再被任何持有方引用的,从 files 账本移除并物理删除字节与抽取旁车。
 * 返回实际回收数量。历史去重条目可能共享同一路径,仅当无其余条目指向该路径时才删字节。
 */
export function releaseUnreferencedFileIds(candidateFileIds: Iterable<number>): number {
  const candidates = [...new Set(candidateFileIds)].filter((fid) => Number.isFinite(fid) && fid > 0);
  if (candidates.length === 0) return 0;
  const live = collectLiveReferencedFileIds();
  let released = 0;
  for (const fid of candidates) {
    if (live.has(fid)) continue;
    const entry = state.files.find((file) => file.id === fid);
    if (!entry) continue;
    state.files = state.files.filter((file) => file.id !== fid);
    released++;
    const entryKey = entry.path ? comparablePhysicalPath(entry.path) : "";
    const exclusivePath =
      Boolean(entryKey) &&
      !state.files.some((file) => Boolean(file.path) && comparablePhysicalPath(file.path) === entryKey);
    purgeCachedImageArtifactsForFile(fid, exclusivePath ? entry.path : null);
    if (exclusivePath && entry.path) {
      try {
        unlinkSync(entry.path);
      } catch {
        /* 已不存在或瞬时句柄占用:忽略 */
      }
    }
    try {
      unlinkSync(extractedTextPath(fid));
    } catch {
      /* 无抽取旁车 */
    }
  }
  if (released > 0) saveState();
  return released;
}

/**
 * 删除 / 截断 / 压缩消息后的孤儿文件回收:对比改动前后的消息集合(按消息 id),被移除消息引用过的文件
 * 交由单源裁决(同会话其他分支、其他会话、设置、画室作品仍引用的自动保留)。须在 persistConversation 之后调用。
 */
export function releaseFilesOfRemovedMessages(before: readonly MessageNode[], after: readonly MessageNode[]): number {
  const surviving = new Set(after.flatMap((node) => node.messages.map((msg) => msg.id)));
  const removed = before.flatMap((node) => node.messages.filter((msg) => !surviving.has(msg.id)));
  if (removed.length === 0) return 0;
  const candidates = collectMessagePartFileIds(removed.map((msg) => msg.parts));
  return candidates.size > 0 ? releaseUnreferencedFileIds(candidates) : 0;
}
