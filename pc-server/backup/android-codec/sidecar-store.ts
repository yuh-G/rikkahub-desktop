// backup/android-codec/sidecar-store.ts — 结构化 Android 扩展资产旁车存储 (pc-data/android-sidecar.json)
//
// 职责（第六章 §6.1~§6.4）：
//   彻底取代旧二进制僵尸模板库 `rikka_hub_cached.db`：
//   1. 以纯结构化 JSON 持久化 Android 独有顶层 Settings、双端隔离字段（sendOnEnter / chatFontFamily /
//      webServerJwtEnabled / imageGenerationModelId）、ChatGPT(SIWC)/Grok 原始行、助手/会话扩展属性、
//      非 `/profile.md` 记忆文件原路径与衍生条目集合（供集合差无损往返）及 Room v36 扩展实体表；
//   2. 随 `PC → PC` `pc-backup.json` (`version: 3`) 无损跨机携带，换电脑后再导回手机零资产丢失；
//   3. 原子 temp-file + rename 写入（8 次重试应对 Windows 杀软短锁），支持 `restore-committer` 快照与全量回滚。

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { androidSidecarPath } from "../../foundation/paths";
import type { JsonValue } from "../../foundation/types";
import { isRecord } from "../../foundation/utils";
import { reportError } from "../../observability/app-errors";

export interface AndroidSidecarMemoryFile {
  id: string;
  assistantId: string;
  /** 以 `/` 开头、`.md` 结尾的标准 Android 记忆路径（不含 `/profile.md`）。 */
  path: string;
  content: string;
  /** `APP → PC` 拆解时产出的归一化记忆字符串集合，用于 `PC → APP` `derivedEntries ⊆ liveSet` 集合差检验。 */
  derivedEntries: string[];
  createdAt: number;
  updatedAt: number;
}

export interface AndroidSidecarTables {
  conversationFolders?: Record<string, JsonValue>[];
  favorites?: Record<string, JsonValue>[];
  memoryConsolidations?: Record<string, JsonValue>[];
  mediaCreationSessions?: Record<string, JsonValue>[];
  mediaCreationNodes?: Record<string, JsonValue>[];
  mediaCreationRecords?: Record<string, JsonValue>[];
  workspaces?: Record<string, JsonValue>[];
  genMedia?: Record<string, JsonValue>[];
  translationHistory?: Record<string, JsonValue>[];
  usageRecords?: Record<string, JsonValue>[];
}

export interface AndroidSidecarData {
  version: 1;
  updatedAt: string;
  /** Android DataStore 外置 `launchCount` */
  launchCount?: number;
  /** Android 独有 20 项顶层 Settings 字段（customThemes / networkSetting / mediaGenerationProviders / chatGPTRegistrations 等） */
  topLevelSettings?: Record<string, JsonValue>;
  /** 双端物理隔离顶层项 */
  isolatedSettings?: {
    webServerJwtEnabled?: boolean;
    /** 当手机端 `imageGenerationModelId` 命中 `mediaGenerationProviders[].models` 时存于此处保真 */
    imageGenerationModelId?: string | null;
  };
  /** DisplaySetting 双端隔离项（sendOnEnter / chatFontFamily / chatCustomFont*）与 23 项 Android 独有显示开关 */
  displaySetting?: Record<string, JsonValue>;
  /** Provider 级旁车：按 providerId 存 ChatGPT(SIWC)/Grok 原始行（含 registration / credential）等 */
  accountProviders?: Record<string, Record<string, JsonValue>>;
  /** Assistant 级旁车：按 assistantId 存 6 项 Android 助手独有字段 */
  assistantExtras?: Record<string, Record<string, JsonValue>>;
  /** Conversation 级旁车：按 conversationId 存 folder_id 与 ConversationConfig 扩展项 */
  conversationExtras?: Record<string, Record<string, JsonValue>>;
  /** 非 `/profile.md` 手机端记忆文件旁车 */
  memoryFiles?: AndroidSidecarMemoryFile[];
  /** Room v36 扩展实体表行旁车 */
  tables?: AndroidSidecarTables;
}

function sanitizeRecordMap(raw: unknown): Record<string, Record<string, JsonValue>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, Record<string, JsonValue>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k && isRecord(v)) {
      out[k] = v as Record<string, JsonValue>;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeRecordArray(raw: unknown): Record<string, JsonValue>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const filtered = raw.filter(isRecord) as Record<string, JsonValue>[];
  return filtered.length > 0 ? filtered : undefined;
}

export function normalizeAndroidSidecar(raw: unknown): AndroidSidecarData | null {
  if (!isRecord(raw)) return null;
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt.trim()
    ? raw.updatedAt.trim()
    : new Date().toISOString();

  const out: AndroidSidecarData = {
    version: 1,
    updatedAt,
  };

  if (typeof raw.launchCount === "number" && Number.isFinite(raw.launchCount) && raw.launchCount >= 0) {
    out.launchCount = Math.trunc(raw.launchCount);
  }
  if (isRecord(raw.topLevelSettings) && Object.keys(raw.topLevelSettings).length > 0) {
    out.topLevelSettings = { ...(raw.topLevelSettings as Record<string, JsonValue>) };
  }
  if (isRecord(raw.isolatedSettings)) {
    const iso: NonNullable<AndroidSidecarData["isolatedSettings"]> = {};
    if (typeof raw.isolatedSettings.webServerJwtEnabled === "boolean") {
      iso.webServerJwtEnabled = raw.isolatedSettings.webServerJwtEnabled;
    }
    if (
      typeof raw.isolatedSettings.imageGenerationModelId === "string" ||
      raw.isolatedSettings.imageGenerationModelId === null
    ) {
      iso.imageGenerationModelId = raw.isolatedSettings.imageGenerationModelId;
    }
    if (Object.keys(iso).length > 0) out.isolatedSettings = iso;
  }
  if (isRecord(raw.displaySetting) && Object.keys(raw.displaySetting).length > 0) {
    out.displaySetting = { ...(raw.displaySetting as Record<string, JsonValue>) };
  }

  const accountProviders = sanitizeRecordMap(raw.accountProviders);
  if (accountProviders) out.accountProviders = accountProviders;
  const assistantExtras = sanitizeRecordMap(raw.assistantExtras);
  if (assistantExtras) out.assistantExtras = assistantExtras;
  const conversationExtras = sanitizeRecordMap(raw.conversationExtras);
  if (conversationExtras) out.conversationExtras = conversationExtras;

  if (Array.isArray(raw.memoryFiles)) {
    const memoryFiles: AndroidSidecarMemoryFile[] = [];
    for (const item of raw.memoryFiles) {
      if (!isRecord(item)) continue;
      const path = typeof item.path === "string" ? item.path.trim() : "";
      const content = typeof item.content === "string" ? item.content : "";
      if (!path.startsWith("/") || !path.toLowerCase().endsWith(".md")) continue;
      memoryFiles.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : crypto.randomUUID(),
        assistantId: typeof item.assistantId === "string" && item.assistantId.trim()
          ? item.assistantId.trim()
          : "__global__",
        path,
        content,
        derivedEntries: Array.isArray(item.derivedEntries)
          ? item.derivedEntries.filter((e): e is string => typeof e === "string")
          : [],
        createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
        updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
      });
    }
    if (memoryFiles.length > 0) out.memoryFiles = memoryFiles;
  }

  if (isRecord(raw.tables)) {
    const tables: AndroidSidecarTables = {};
    const tableKeys: Array<keyof AndroidSidecarTables> = [
      "conversationFolders",
      "favorites",
      "memoryConsolidations",
      "mediaCreationSessions",
      "mediaCreationNodes",
      "mediaCreationRecords",
      "workspaces",
      "genMedia",
      "translationHistory",
      "usageRecords",
    ];
    for (const key of tableKeys) {
      const cleaned = sanitizeRecordArray(raw.tables[key]);
      if (cleaned) tables[key] = cleaned;
    }
    if (Object.keys(tables).length > 0) out.tables = tables;
  }

  return out;
}

export function readAndroidSidecar(filePath: string = androidSidecarPath): AndroidSidecarData | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return normalizeAndroidSidecar(parsed);
  } catch (err) {
    reportError(
      "backup",
      "warn",
      "读取 Android 扩展旁车文件失败，本次按无旁车处理",
      err,
      "android_sidecar_read_failed",
    );
    return null;
  }
}

export function writeAndroidSidecarSync(
  data: AndroidSidecarData | null,
  filePath: string = androidSidecarPath,
): void {
  if (data === null) {
    try {
      if (existsSync(filePath)) rmSync(filePath, { force: true });
    } catch (err) {
      reportError("backup", "warn", "清理 Android 扩展旁车文件失败", err, "android_sidecar_delete_failed");
    }
    return;
  }
  const normalized = normalizeAndroidSidecar(data);
  if (!normalized) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const content = JSON.stringify(normalized);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${attempt}.tmp`;
    try {
      writeFileSync(tmp, content, "utf8");
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Failed to write Android sidecar: ${String(lastErr)}`);
}
