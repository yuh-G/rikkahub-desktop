// files/wallpapers.ts — 桌面端自定义背景壁纸独立存储与清理契约
// 与聊天附件账本 state.files 完全隔离，供 /api/wallpapers、PC 备份打包与全量恢复单源复用。

import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { filesDir } from "../foundation/paths";

export const WALLPAPERS_SUBDIR = "wallpapers";
export const WALLPAPER_FILE_RE = /^([a-z0-9_-]+\.(?:webp|jpg|jpeg|png))$/i;

export function resolveWallpapersDir(): string {
  return join(filesDir, WALLPAPERS_SUBDIR);
}

/**
 * 清理 files/wallpapers/ 目录下的残留壁纸文件：
 * - `keep === null`：清空全部壁纸文件；
 * - `typeof keep === "string"`：保留指定 ID 前缀（如 `wp-xxx-`）的文件；
 * - `keep instanceof Set`：仅保留集合内明确列出的文件名（PC→PC 备份替换恢复时防旧壁纸泄漏）。
 */
export function purgeWallpapersExcept(keep: string | ReadonlySet<string> | null): void {
  const dir = resolveWallpapersDir();
  if (!existsSync(dir)) return;
  try {
    for (const entry of readdirSync(dir)) {
      if (typeof keep === "string") {
        if (keep && entry.startsWith(keep)) continue;
      } else if (keep !== null) {
        if (keep.has(entry)) continue;
      }
      try {
        unlinkSync(join(dir, entry));
      } catch {
        /* 单文件占用或已删除:静默跳过 */
      }
    }
  } catch {
    /* 目录不可读:忽略 */
  }
}
