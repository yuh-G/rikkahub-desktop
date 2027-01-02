// app-config/backup-config.ts — WebDAV / S3 备份配置的规范化与路径前缀计算（纯函数，无 IO）
// 职责：下沉于 app-config 层，供 persistence/state-load 与 backup/archive 双向无环引用。
// 契约要点（对齐 Android S3Config.kt / WebDavConfig.kt）：
//   1. items 允许合法空数组 []（纯基础设置备份），仅当字段非数组（缺省/损坏）时回退默认全选；
//   2. path 允许合法空串 ""（指向 S3 存储桶根或 WebDAV 根目录），仅当字段为 undefined/null
//      （或非字符串）时回退默认 "rikkahub_backups"；保存态只做 trim()，不剥末尾 "/" 防输入期吞字符。

import type { BackupItem, S3Config, WebDavConfig } from "../foundation/types";
import { isRecord } from "../foundation/utils";

export const DEFAULT_BACKUP_PATH = "rikkahub_backups";
export const ALL_BACKUP_ITEMS: readonly BackupItem[] = ["DATABASE", "FILES"];

/**
 * 归一化备份内容勾选项：
 * - 非数组（未传 / 旧数据缺失）→ 默认全选 ["DATABASE", "FILES"]
 * - 显式数组（含空数组 []）→ 去重并保持 ["DATABASE", "FILES"] 标准顺序
 */
export function normalizeBackupItems(raw: unknown): BackupItem[] {
  if (!Array.isArray(raw)) return [...ALL_BACKUP_ITEMS];
  const selected = new Set<BackupItem>();
  for (const item of raw) {
    if (item === "DATABASE" || item === "FILES") {
      selected.add(item);
    }
  }
  return ALL_BACKUP_ITEMS.filter((item) => selected.has(item));
}

/**
 * 归一化备份远端目录路径：
 * - 字符串（含空串 "" 或纯空白 "  "）→ trim() 后保留（"" 代表根目录）
 * - 缺省但存在历史字符串字段 legacyPrefix（旧版 S3 prefix）→ 剥首尾斜杠迁移
 * - 其余缺省情况 → 回退 DEFAULT_BACKUP_PATH ("rikkahub_backups")
 */
export function normalizeBackupPath(rawPath: unknown, legacyPrefix?: unknown): string {
  if (typeof rawPath === "string") {
    return rawPath.trim();
  }
  if (typeof legacyPrefix === "string") {
    return legacyPrefix.trim().replace(/^\/+|\/+$/g, "");
  }
  return DEFAULT_BACKUP_PATH;
}

/**
 * 与 Android `S3Config.kt:31` `backupPrefix()` 100% 逐字符一致：
 * `path.trim().trim('/').let { if (it.isEmpty()) "" else "$it/" }`
 */
export function s3BackupPrefix(config: Pick<S3Config, "path">): string {
  const raw = typeof config.path === "string" ? config.path : DEFAULT_BACKUP_PATH;
  const clean = raw.trim().replace(/^\/+|\/+$/g, "");
  return clean ? `${clean}/` : "";
}

/**
 * 将 WebDAV `config.path` 拆解为非空路径段列表（path 为 "" 或 "/" 时返回 []，即直指 WebDAV 根 URL）。
 */
export function webDavPathSegments(config: Pick<WebDavConfig, "path">): string[] {
  const raw = typeof config.path === "string" ? config.path : DEFAULT_BACKUP_PATH;
  const clean = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!clean) return [];
  return clean.split("/").map((seg) => seg.trim()).filter(Boolean);
}

export function normalizeWebDavConfig(value: unknown): WebDavConfig {
  const raw = isRecord(value) ? value : {};
  return {
    url: String(raw.url ?? ""),
    username: String(raw.username ?? ""),
    password: String(raw.password ?? ""),
    path: normalizeBackupPath(raw.path),
    items: normalizeBackupItems(raw.items),
  };
}

export function normalizeS3Config(value: unknown): S3Config {
  const raw = isRecord(value) ? value : {};
  // 兼容旧 PC 值：forcePathStyle → pathStyle；legacy prefix → path。
  // pathStyle / forcePathStyle 均缺失时默认 true（与 Android S3Config 默认一致）。
  const hasPathStyle = "pathStyle" in raw;
  const hasForce = "forcePathStyle" in raw;
  const pathStyle = hasPathStyle ? raw.pathStyle === true : hasForce ? raw.forcePathStyle === true : true;
  const region = String(raw.region ?? "auto").trim() || "auto";
  return {
    endpoint: String(raw.endpoint ?? ""),
    accessKeyId: String(raw.accessKeyId ?? ""),
    secretAccessKey: String(raw.secretAccessKey ?? ""),
    bucket: String(raw.bucket ?? ""),
    region,
    pathStyle,
    path: normalizeBackupPath(raw.path, raw.prefix),
    items: normalizeBackupItems(raw.items),
  };
}
