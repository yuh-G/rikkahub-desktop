// foundation/list-insert.ts — 全局统一的有序列表「四态插入状态机」纯函数（前后端同源，零 Node/Bun 依赖）。
//
// 所有可排序设置列表（供应商 / 助手 / 搜索引擎 / MCP / 模式注入 / 世界书 / 快捷消息 / TTS / ASR）
// 共用同一套插入优先级规则，杜绝各页各自写 [...items, x] / [x, ...items] 造成的分裂：
//   态 ① duplicateAfterId — 右键「复制」：紧贴源项下一行（sourceIdx + 1）；
//   态 ② familyKey        — 「新建多开副本」：列表已有同族实例，紧贴该族最后一个实例之后（lastIdx + 1）；
//   态 ③ restoredPosition — 「删后重加归位」：列表无同族且有删除位置快照，按原邻居归位；
//   态 ④ companionParent  — 「伴随项归属插位」：如某家账号订阅（ChatGPT / Claude / Grok / Kimi Code）
//                           归属于对应官方供应商，紧跟在该宿主供应商（及其多开/已有伴随项）之后；
//                           若宿主不在场则自然回落至态 ⑤；
//   态 ⑤ anchorIds/isAnchor — 「全新首次添加 / 自定义新建」：紧贴在场常驻预置区之后（最新在前 LIFO）；
//                             无常驻锚点（或锚点全删）时自然退化为插在首位（下标 0，最新在前）。

export interface DeletedItemPosition {
  /** 删除前紧贴在它前面一项的 id；原本位于列表首位时为 null。 */
  afterId: string | null;
  /** 删除前紧贴在它后面一项的 id；原本位于列表末尾时为 null。 */
  beforeId: string | null;
  /** 删除前所在下标（当 afterId 与 beforeId 都已不在列表时的夹紧兜底）。 */
  index: number;
}

export interface ListInsertOptions<T> {
  getId: (item: T) => string;
  /** 同族识别键（如供应商的 presetId、搜索引擎/语音的 type）。 */
  getFamilyKey?: (item: T) => string | null | undefined;
  /**
   * 伴随归属父族键（如 ChatGPT / ChatGPT (Codex) → OpenAI 的 presetId）。
   * 首次添加时紧跟对应宿主（及其多开与已紧跟的同归属伴随项）之后；若宿主已被删除则回落到常驻锚点区后。
   */
  getCompanionParentKey?: (item: T) => string | null | undefined;
  /** 态 ①：右键复制时传入被复制项的 id。 */
  duplicateAfterId?: string | null;
  /** 态 ②：显式指定待插入项的同族键（缺省则用 getFamilyKey(newItem)）。 */
  familyKey?: string | null;
  /** 态 ③：删后重加时传入之前保存的删除位置快照。 */
  restoredPosition?: DeletedItemPosition | null;
  /** 态 ⑤：常驻预置锚点 id 集合（如核心 9 家供应商、System TTS、默认助手）。 */
  anchorIds?: ReadonlySet<string> | readonly string[];
  /** 态 ⑤：自定义锚点谓词（如搜索引擎按 type 判定内置 Bing / RikkaHub）。 */
  isAnchor?: (item: T) => boolean;
}

/**
 * 扫描从 idx 起连续属于同一族（及其紧跟其后的伴随子项）的最后一项下标，
 * 防止插入点把已有同族块（如 OpenAI, OpenAI-2, ChatGPT）从中间劈开。
 */
function endOfFamilyBlock<T>(
  items: readonly T[],
  idx: number,
  getFamilyKey?: (item: T) => string | null | undefined,
  getCompanionParentKey?: (item: T) => string | null | undefined,
): number {
  let end = idx;
  if (!getFamilyKey || idx < 0 || idx >= items.length) return end;
  const fk = getFamilyKey(items[idx]!);
  if (!fk) return end;
  while (end + 1 < items.length) {
    const next = items[end + 1]!;
    const sameFamily = getFamilyKey(next) === fk;
    const isCompanion = getCompanionParentKey ? getCompanionParentKey(next) === fk : false;
    if (!sameFamily && !isCompanion) break;
    end += 1;
  }
  return end;
}

/** 在删除 targetId 之前捕获它的相对位置快照（相邻前后 id + 原下标）。 */
export function captureDeletedPosition<T>(
  items: readonly T[],
  targetId: string,
  getId: (item: T) => string,
): DeletedItemPosition | null {
  const index = items.findIndex((item) => getId(item) === targetId);
  if (index < 0) return null;
  return {
    afterId: index > 0 ? getId(items[index - 1]!) : null,
    beforeId: index + 1 < items.length ? getId(items[index + 1]!) : null,
    index,
  };
}

/** 计算新条目在列表中的目标插入下标（优先级：①复制 > ②同族多开 > ③删后归位 > ④伴随宿主后 > ⑤常驻锚点后 LIFO）。 */
export function resolveInsertIndex<T>(
  items: readonly T[],
  newItem: T,
  options: ListInsertOptions<T>,
): number {
  const { getId, getFamilyKey, getCompanionParentKey, duplicateAfterId, restoredPosition, isAnchor } = options;

  // 态 ①：右键复制 → 紧跟被复制项下一行
  if (duplicateAfterId) {
    const sourceIdx = items.findIndex((item) => getId(item) === duplicateAfterId);
    if (sourceIdx >= 0) return sourceIdx + 1;
  }

  // 态 ②：同族多开 → 紧跟当前列表中同族最后一个实例之后
  const familyKey = options.familyKey !== undefined ? options.familyKey : getFamilyKey?.(newItem);
  if (familyKey && getFamilyKey) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (getFamilyKey(items[i]!) === familyKey) return i + 1;
    }
  }

  // 态 ③：删后重加归位（仅当列表无同族实例时才会走到此处）
  if (restoredPosition) {
    if (restoredPosition.afterId === null) return 0;
    const afterIdx = items.findIndex((item) => getId(item) === restoredPosition.afterId);
    if (afterIdx >= 0) return endOfFamilyBlock(items, afterIdx, getFamilyKey, getCompanionParentKey) + 1;
    if (restoredPosition.beforeId) {
      const beforeIdx = items.findIndex((item) => getId(item) === restoredPosition.beforeId);
      if (beforeIdx >= 0) return beforeIdx;
    }
    return Math.max(0, Math.min(restoredPosition.index, items.length));
  }

  // 态 ④：伴随归属宿主后（如各家 OAuth 订阅紧跟在对应官方供应商及其已有伴随项之后）
  const companionParent = getCompanionParentKey?.(newItem);
  if (companionParent) {
    let parentLastIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i]!;
      const key = getFamilyKey ? getFamilyKey(item) : getId(item);
      if (key === companionParent || getId(item) === companionParent) {
        parentLastIdx = i;
        break;
      }
    }
    if (parentLastIdx >= 0) {
      return endOfFamilyBlock(items, parentLastIdx, getFamilyKey, getCompanionParentKey) + 1;
    }
  }

  // 态 ⑤：常驻锚点区末尾（最新在前 LIFO）；无锚点或锚点全删则退化到 0（列表首位）
  const anchorSet = options.anchorIds
    ? options.anchorIds instanceof Set
      ? options.anchorIds
      : new Set(options.anchorIds)
    : null;
  if ((anchorSet && anchorSet.size > 0) || isAnchor) {
    let maxAnchorEnd = -1;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const matched = (anchorSet ? anchorSet.has(getId(item)) : false) || (isAnchor ? isAnchor(item) : false);
      if (matched) {
        const blockEnd = endOfFamilyBlock(items, i, getFamilyKey, getCompanionParentKey);
        if (blockEnd > maxAnchorEnd) maxAnchorEnd = blockEnd;
      }
    }
    if (maxAnchorEnd >= 0) return maxAnchorEnd + 1;
  }

  return 0;
}

/** 按四态状态机插入新条目（纯函数，不修改原数组）。 */
export function insertListItem<T>(
  items: readonly T[],
  newItem: T,
  options: ListInsertOptions<T>,
): T[] {
  const index = resolveInsertIndex(items, newItem, options);
  const next = items.slice();
  next.splice(index, 0, newItem);
  return next;
}

/** 按 id 原地更新；不存在时按四态状态机插入（编辑不跳位、新建走统一落位）。 */
export function upsertOrderedById<T>(
  items: readonly T[],
  item: T,
  options: ListInsertOptions<T>,
): { items: T[]; item: T; inserted: boolean } {
  const targetId = options.getId(item);
  const existingIdx = items.findIndex((entry) => options.getId(entry) === targetId);
  if (existingIdx >= 0) {
    const next = items.slice();
    next[existingIdx] = item;
    return { items: next, item, inserted: false };
  }
  return {
    items: insertListItem(items, item, options),
    item,
    inserted: true,
  };
}

/** 规范化持久化的 DeletedItemPosition 记录，过滤损坏字段。 */
export function normalizeDeletedPositions(
  raw: unknown,
): Record<string, DeletedItemPosition> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, DeletedItemPosition> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim();
    if (!k || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    const afterId = typeof rec.afterId === "string" && rec.afterId ? rec.afterId : null;
    const beforeId = typeof rec.beforeId === "string" && rec.beforeId ? rec.beforeId : null;
    const index = typeof rec.index === "number" && Number.isFinite(rec.index) && rec.index >= 0
      ? Math.floor(rec.index)
      : 0;
    result[k] = { afterId, beforeId, index };
  }
  return result;
}
