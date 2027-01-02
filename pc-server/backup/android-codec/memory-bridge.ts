// backup/android-codec/memory-bridge.ts — 100% 确定性零 LLM 跨端记忆双向桥 (修复 P0-1 & D-10, 冻结决策 1)
//
// 核心契约（第二章决策 1 & 第六章 §6.4）：
//   1. 全局记忆 `assistant_id` 双端恒为 `"__global__"`，`memory_file.path` 恒以 `/` 开头、`.md` 结尾；
//   2. `PC → APP`：
//      - 对 `sidecar.memoryFiles` 中非 `/profile.md` 文件做 `derivedEntries ⊆ liveSet` 集合差检验：
//        未删改则原样写回原路径并从 `liveSet` 扣除；若用户在 PC 删改了其中任一条，该旧文件作废不写回，
//        存活条目统一归入 `/profile.md`；
//      - 剩余 `liveSet` 严格复刻 Android `Migration_27_28.kt:52-64` `legacyMemoriesToProfile()` 生成 `/profile.md`；
//   3. `APP → PC`：
//      - 解析 YAML Frontmatter（取 `frontmatter.title?.trim() || memoryTitleOf(stem)`，修复 D-10 词干英文名误用）；
//      - `/profile.md` 无前缀，`/preferences.md` 无自定义 title 时默认 `[偏好] `，其余文件加 `[<title>] `；
//      - 纯顶层无序列表逐项剥离 `[stated]` 导入；含自由段落/标题/表格等非列表正文则整篇作为 1 条完整导入；
//      - 非 `/profile.md` 文件及其 `derivedEntries` 存入 `AndroidSidecarMemoryFile[]` 供往返零损还原。

import type { AssistantMemory } from "../../foundation/types";
import { uniqueStrings } from "../../foundation/utils";
import { GLOBAL_MEMORY_ID } from "../../memory";
import type { AndroidSidecarMemoryFile } from "./sidecar-store";

export const ANDROID_MEMORY_PROFILE_PATH = "/profile.md";
export const ANDROID_MEMORY_PREFERENCES_PATH = "/preferences.md";
const MAX_MEMORY_PATH_LENGTH = 128;

export interface AndroidMemoryFileRow {
  assistantId: string;
  path: string;
  content: string;
  updatedAt: number;
}

/**
 * 严格对齐 `MemoryFile.kt:64` `normalizePath(raw)`：
 * - 补前导 `/`，总长 `<= 128`，以 `.md` 结尾；
 * - 禁止控制字符、反斜杠 `\`、空段、首尾带空白的段或以 `.` 开头的隐藏/穿越段。
 */
export function normalizeAndroidMemoryPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withSlash.length > MAX_MEMORY_PATH_LENGTH || !withSlash.endsWith(".md")) {
    return null;
  }
  for (let i = 0; i < withSlash.length; i += 1) {
    const code = withSlash.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || withSlash[i] === "\\") {
      return null;
    }
  }
  const segments = withSlash.slice(1).split("/");
  for (const seg of segments) {
    if (!seg.trim() || seg !== seg.trim() || seg.startsWith(".")) {
      return null;
    }
  }
  return withSlash;
}

/**
 * 严格对齐 `MemoryFile.kt:89` `memoryTitleOf(name)`：
 * 把路径词干按 `-`、`_`、空格切词并将每词首字符转为大写/TitleCase。
 */
export function memoryTitleOf(stem: string): string {
  return stem
    .split(/[-_ ]+/)
    .filter((w) => w.length > 0)
    .map((word) => {
      const chars = Array.from(word);
      return chars[0]!.toUpperCase() + chars.slice(1).join("");
    })
    .join(" ");
}

export interface ParsedMemoryFrontmatter {
  hasValidFrontmatter: boolean;
  values: Record<string, string>;
  body: string;
}

function unquoteYamlScalar(raw: string): string {
  const val = raw.trim();
  if (val.length >= 2 && val.startsWith("\"") && val.endsWith("\"")) {
    return val
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, "\"")
      .replace(/\\\\/g, "\\");
  }
  if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

/**
 * 轻量确定性 Frontmatter 解析器（严格对齐 `SkillFrontmatterParser.kt` & `MemoryFile.kt:34` `editableBody` 容错契约）：
 * - 若不存在闭合 `---` 或内部存在非法未加引号语法，视作无有效 frontmatter，原文整体作为 `body` 保留，绝不吞用户正文。
 */
export function parseMemoryMarkdownFrontmatter(rawContent: string): ParsedMemoryFrontmatter {
  const content = rawContent.replace(/^\uFEFF/, "");
  if (!content.startsWith("---")) {
    return { hasValidFrontmatter: false, values: {}, body: content };
  }
  const restAfterOpen = content.slice(3);
  if (!/^(?:[ \t]*\r?\n)/.test(restAfterOpen)) {
    return { hasValidFrontmatter: false, values: {}, body: content };
  }

  const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(content.slice(3));
  if (!closeMatch) {
    return { hasValidFrontmatter: false, values: {}, body: content };
  }

  const yamlText = content.slice(3, 3 + closeMatch.index).trim();
  const bodyStart = 3 + closeMatch.index + closeMatch[0].length;
  const extractedBody = content.slice(bodyStart).replace(/^[\r\n]+/, "");

  if (!yamlText) {
    return { hasValidFrontmatter: false, values: {}, body: content };
  }

  const values: Record<string, string> = {};
  let currentListKey: string | null = null;
  const lines = yamlText.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (currentListKey && /^\s*-\s+/.test(rawLine)) {
      const itemVal = unquoteYamlScalar(rawLine.replace(/^\s*-\s+/, ""));
      values[currentListKey] = values[currentListKey]
        ? `${values[currentListKey]}, ${itemVal}`
        : itemVal;
      continue;
    }
    currentListKey = null;

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!kvMatch) {
      // 非法 YAML 行：对齐 MemoryFile.editableBody 退回整段原文作正文
      return { hasValidFrontmatter: false, values: {}, body: content };
    }
    const key = kvMatch[1]!;
    const rawVal = kvMatch[2]!.trim();

    if (!rawVal) {
      currentListKey = key;
      values[key] = "";
      continue;
    }

    // 检查未加引号却含多余 `: ` 的损坏行（SnakeYAML 会抛扫描异常）
    if (
      !rawVal.startsWith("\"") &&
      !rawVal.startsWith("'") &&
      !rawVal.startsWith("[") &&
      /:\s/.test(rawVal)
    ) {
      return { hasValidFrontmatter: false, values: {}, body: content };
    }

    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      values[key] = inner
        ? inner
            .split(",")
            .map((s) => unquoteYamlScalar(s))
            .filter(Boolean)
            .join(", ")
        : "";
    } else {
      values[key] = unquoteYamlScalar(rawVal);
    }
  }

  if (Object.keys(values).length === 0) {
    return { hasValidFrontmatter: false, values: {}, body: content };
  }

  return {
    hasValidFrontmatter: true,
    values,
    body: extractedBody,
  };
}

const STATED_LIST_MARKER_RE = /^(\s*[-*+]\s+)\[stated\]\s*/gim;
const TOP_BULLET_LINE_RE = /^[-*+]\s+(.*)$/;
const INDENTED_CONTINUATION_RE = /^[ \t]+\S/;

function stripStatedFromSingleItem(text: string): string {
  return text.replace(/^\[stated\]\s*/i, "").trim();
}

function resolveMemoryEntryPrefix(normalizedPath: string, explicitTitle: string | undefined): string {
  if (normalizedPath === ANDROID_MEMORY_PROFILE_PATH) {
    return "";
  }
  const cleanExplicit = explicitTitle?.replace(/\s+/g, " ").trim() ?? "";
  if (normalizedPath === ANDROID_MEMORY_PREFERENCES_PATH) {
    if (cleanExplicit && cleanExplicit.toLowerCase() !== "preferences") {
      return `[${cleanExplicit}] `;
    }
    return "[偏好] ";
  }
  const stem = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const title = cleanExplicit || memoryTitleOf(stem);
  return title ? `[${title}] ` : "";
}

/**
 * 将单个 Android `memory_file` 解析为 0~N 条扁平记忆字符串：
 * - 纯顶层无序列表（允许空行及缩进续行）→ 逐条剥离 `[stated]` 并挂载路径标题前缀；
 * - 含自由段落 / Markdown 标题 / 代码围栏 / 表格等非无序列表顶层行 → 整篇去除 `[stated]` 后作为 1 条完整记忆。
 */
export function extractFlatEntriesFromAndroidMemoryFile(
  normalizedPath: string,
  content: string,
): string[] {
  const parsed = parseMemoryMarkdownFrontmatter(content);
  const prefix = resolveMemoryEntryPrefix(
    normalizedPath,
    parsed.hasValidFrontmatter ? parsed.values.title : undefined,
  );
  const normalizedBody = parsed.body.replace(/\r\n/g, "\n").trim();
  if (!normalizedBody) return [];

  const lines = normalizedBody.split("\n");
  const bullets: string[] = [];
  let isPureBulletList = true;

  for (const line of lines) {
    if (!line.trim()) continue;
    const bulletMatch = TOP_BULLET_LINE_RE.exec(line);
    if (bulletMatch) {
      const cleaned = stripStatedFromSingleItem(bulletMatch[1]!);
      if (cleaned) {
        bullets.push(cleaned);
      }
      continue;
    }
    if (INDENTED_CONTINUATION_RE.test(line) && bullets.length > 0) {
      const cont = line.trim().replace(/^[-*+]\s+(?:\[stated\]\s*)?/i, "").trim();
      if (cont) {
        bullets[bullets.length - 1] = `${bullets[bullets.length - 1]} ${cont}`;
      }
      continue;
    }
    isPureBulletList = false;
    break;
  }

  if (isPureBulletList && bullets.length > 0) {
    return bullets.map((item) => `${prefix}${item}`);
  }

  // 自由段落模式：保留换行排版，仅剥离列表项前的 [stated] 内部标记
  const displayBody = normalizedBody.replace(STATED_LIST_MARKER_RE, "$1").trim();
  if (!displayBody) return [];
  return [`${prefix}${displayBody}`];
}

/**
 * `APP → PC`：将 Room v28~v36 `memory_file` 表行转换为 PC `AssistantMemory[]` 与非 `/profile.md` 旁车记录。
 */
export function parseAndroidMemoryFilesToPc(
  rows: readonly AndroidMemoryFileRow[],
): {
  memories: AssistantMemory[];
  sidecarFiles: AndroidSidecarMemoryFile[];
} {
  const memories: AssistantMemory[] = [];
  const sidecarFiles: AndroidSidecarMemoryFile[] = [];
  let seq = 1;

  for (const row of rows) {
    const normalizedPath = normalizeAndroidMemoryPath(row.path);
    if (!normalizedPath) continue;
    const assistantId =
      typeof row.assistantId === "string" && row.assistantId.trim() && row.assistantId.trim() !== "global"
        ? row.assistantId.trim()
        : GLOBAL_MEMORY_ID;
    const ts =
      typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) && row.updatedAt > 0
        ? Math.trunc(row.updatedAt)
        : Date.now();

    const derivedEntries = extractFlatEntriesFromAndroidMemoryFile(normalizedPath, row.content);
    for (const content of derivedEntries) {
      memories.push({
        id: seq++,
        assistantId,
        content,
        createdAt: ts,
        updatedAt: ts,
      });
    }

    if (normalizedPath !== ANDROID_MEMORY_PROFILE_PATH) {
      sidecarFiles.push({
        id: `${assistantId}:${normalizedPath}`,
        assistantId,
        path: normalizedPath,
        content: row.content,
        derivedEntries,
        createdAt: ts,
        updatedAt: ts,
      });
    }
  }

  return { memories, sidecarFiles };
}

/**
 * 严格复刻 Android `Migration_27_28.kt:52-64` `legacyMemoriesToProfile(contents)`：
 * 把逐条扁平记忆折叠单行空白并拼成标准 `/profile.md`。
 */
export function legacyMemoriesToProfile(contents: readonly string[]): string | null {
  const lines = contents
    .map((item) =>
      item
        .split(/\r?\n/)
        .map((line) => line.trim())
        .join(" ")
        .trim(),
    )
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const out = [
    "---",
    "name: profile",
    "description: Who the user is",
    "---",
    "",
    ...lines.map((line) => `- [stated] ${line}`),
    "",
  ];
  return out.join("\n");
}

function normalizeMemoryCompareKey(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/**
 * `PC → APP`：将 PC 当前记忆集合与可选的 `sidecar.memoryFiles` 合成为 Room v36 `memory_file` 行：
 * - 对同一 `assistantId` 下非 `/profile.md` 旁车文件执行多重集包含检验（`derivedEntries ⊆ liveMultiset`）：
 *   若每一条衍生记忆均仍在 PC 存活，则原路径、原内容、原时间戳无损写回，并从 `liveMultiset` 中扣除对应次数；
 * - 任何剩余或已在 PC 新增/编辑过的记忆，统一按 `legacyMemoriesToProfile` 写入该 `assistantId` 的 `/profile.md`。
 */
export function buildAndroidMemoryFilesFromPc(
  flatMemories: readonly Pick<AssistantMemory, "assistantId" | "content" | "updatedAt">[],
  sidecarFiles?: readonly AndroidSidecarMemoryFile[] | null,
  nowMs: number = Date.now(),
  validAssistantIds?: ReadonlySet<string>,
): AndroidMemoryFileRow[] {
  const liveByAssistant = new Map<
    string,
    Array<{ raw: string; key: string; updatedAt: number; consumed: boolean }>
  >();

  for (const m of flatMemories) {
    const raw = typeof m.content === "string" ? m.content.trim() : "";
    if (!raw) continue;
    const aid =
      typeof m.assistantId === "string" && m.assistantId.trim() && m.assistantId.trim() !== "global"
        ? m.assistantId.trim()
        : GLOBAL_MEMORY_ID;
    const list = liveByAssistant.get(aid) ?? [];
    // 同作用域相同文本去重（对齐旧 insertMemoriesIntoDb 去重语义，防重复行膨胀）
    const key = normalizeMemoryCompareKey(raw);
    if (!list.some((item) => item.key === key)) {
      list.push({
        raw,
        key,
        updatedAt:
          typeof m.updatedAt === "number" && Number.isFinite(m.updatedAt) && m.updatedAt > 0
            ? Math.trunc(m.updatedAt)
            : nowMs,
        consumed: false,
      });
      liveByAssistant.set(aid, list);
    }
  }

  const emittedRows: AndroidMemoryFileRow[] = [];
  const usedKeySet = new Set<string>();

  if (Array.isArray(sidecarFiles) && sidecarFiles.length > 0) {
    for (const sf of sidecarFiles) {
      const normalizedPath = normalizeAndroidMemoryPath(sf.path);
      if (!normalizedPath || normalizedPath === ANDROID_MEMORY_PROFILE_PATH) continue;
      const aid =
        typeof sf.assistantId === "string" && sf.assistantId.trim() && sf.assistantId.trim() !== "global"
          ? sf.assistantId.trim()
          : GLOBAL_MEMORY_ID;
      const pk = `${aid}\u0000${normalizedPath}`;
      if (usedKeySet.has(pk)) continue;

      const liveItems = liveByAssistant.get(aid) ?? [];
      // 与上方 liveItems 单集去重语义严格对称：对同一文件内的重复列表项先去重再做 `⊆` 集合检验
      const requiredKeys = uniqueStrings(
        sf.derivedEntries
          .map((e: string) => normalizeMemoryCompareKey(e))
          .filter((k: string) => k.length > 0),
      );
      if (
        requiredKeys.length === 0 &&
        aid !== GLOBAL_MEMORY_ID &&
        validAssistantIds &&
        !validAssistantIds.has(aid)
      ) {
        continue;
      }

      // 检验 derivedEntries ⊆ 当前未消费的 liveItems
      const matchedIndices: number[] = [];
      const tempChosen = new Set<number>();
      let allPresent = true;
      for (const reqKey of requiredKeys) {
        const idx = liveItems.findIndex(
          (item, i) => !item.consumed && !tempChosen.has(i) && item.key === reqKey,
        );
        if (idx < 0) {
          allPresent = false;
          break;
        }
        tempChosen.add(idx);
        matchedIndices.push(idx);
      }

      if (!allPresent) {
        // 用户已在 PC 删除或编辑了该多文件记忆中的某条 → 作废该旁车文件，剩余存活项走 /profile.md
        continue;
      }

      for (const idx of matchedIndices) {
        liveItems[idx]!.consumed = true;
      }
      usedKeySet.add(pk);
      emittedRows.push({
        assistantId: aid,
        path: normalizedPath,
        content: sf.content,
        updatedAt:
          typeof sf.updatedAt === "number" && Number.isFinite(sf.updatedAt) && sf.updatedAt > 0
            ? Math.trunc(sf.updatedAt)
            : nowMs,
      });
    }
  }

  for (const [aid, liveItems] of liveByAssistant.entries()) {
    const remaining = liveItems.filter((item) => !item.consumed);
    if (remaining.length === 0) continue;
    const profileContent = legacyMemoriesToProfile(remaining.map((item) => item.raw));
    if (!profileContent) continue;
    let latestUpdatedAt = nowMs;
    for (const item of remaining) {
      if (item.updatedAt > latestUpdatedAt) latestUpdatedAt = item.updatedAt;
    }
    emittedRows.push({
      assistantId: aid,
      path: ANDROID_MEMORY_PROFILE_PATH,
      content: profileContent,
      updatedAt: latestUpdatedAt,
    });
  }

  return emittedRows;
}
