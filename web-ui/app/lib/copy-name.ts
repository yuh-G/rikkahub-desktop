// lib/copy-name.ts — 设置条目复制与多开的「-N 序号后缀」纯函数（从 -2 起跳）。
//
// 规则：
// - 首次复制/多开：ChatGPT → ChatGPT-2，再添 → ChatGPT-3；
// - 防误剥保护：源名末尾虽有 -N（如 GPT-4），只有剥离后的基底名（如 GPT）在现有列表
//   中存在（或等于显式传入的 canonicalBase）时，才把 -N 当副本序号递增，避免 GPT-4 误变 GPT-5；
// - 历史兼容：老数据遗留的 "原名 (N)" 括号尾缀也会剥离并平滑衔接到 "原名-N"。
// - 技能目录名变体 copySkillDirName 遵循相同 -2 起跳规则（满足 pi 命名规范）。

const LEGACY_PAREN_SUFFIX_RE = /\s*\((\d+)\)$/;
const DASH_SUFFIX_RE = /-(\d+)$/;

export function copyItemName(
  sourceName: string,
  existingNames: ReadonlySet<string>,
  options?: { canonicalBase?: string },
): string {
  const trimmed = sourceName.trim();
  if (!trimmed) {
    return nextAvailableDashName("Copy", 2, existingNames);
  }

  // 1) 兼容旧格式 "原名 (N)"：剥离括号尾缀并平滑衔接到 "-N"
  const legacy = LEGACY_PAREN_SUFFIX_RE.exec(trimmed);
  if (legacy) {
    const base = trimmed.slice(0, legacy.index).trim() || "Copy";
    const parsed = Number.parseInt(legacy[1]!, 10);
    const start = Number.isFinite(parsed) && parsed >= 2 ? parsed + 1 : 2;
    return nextAvailableDashName(base, start, existingNames);
  }

  // 2) 新格式 "原名-N"：仅当基底在现有名中（或等于 canonicalBase）时视为副本后缀，防误剥 GPT-4 等本体数字
  const dash = DASH_SUFFIX_RE.exec(trimmed);
  if (dash) {
    const candidateBase = trimmed.slice(0, dash.index).trim();
    const parsed = Number.parseInt(dash[1]!, 10);
    const isCopySuffix =
      Boolean(candidateBase) &&
      Number.isFinite(parsed) &&
      parsed >= 2 &&
      (existingNames.has(candidateBase) || options?.canonicalBase === candidateBase);
    if (isCopySuffix) {
      return nextAvailableDashName(candidateBase, parsed + 1, existingNames);
    }
  }

  return nextAvailableDashName(trimmed, 2, existingNames);
}

function nextAvailableDashName(
  base: string,
  start: number,
  existingNames: ReadonlySet<string>,
): string {
  for (let n = Math.max(2, start); ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!existingNames.has(candidate)) return candidate;
  }
}

/** 技能目录名变体：pi 规则禁括号/空格，序号后缀同样用 "-2" 起跳，复用防误剥基底校验。 */
export function copySkillDirName(sourceName: string, existingNames: ReadonlySet<string>): string {
  const trimmed = sourceName.trim();
  if (!trimmed) return nextAvailableDashName("skill", 2, existingNames);
  const match = DASH_SUFFIX_RE.exec(trimmed);
  if (match) {
    const candidateBase = trimmed.slice(0, match.index).trim();
    const parsed = Number.parseInt(match[1]!, 10);
    if (candidateBase && Number.isFinite(parsed) && parsed >= 2 && existingNames.has(candidateBase)) {
      return nextAvailableDashName(candidateBase, parsed + 1, existingNames);
    }
  }
  return nextAvailableDashName(trimmed, 2, existingNames);
}
