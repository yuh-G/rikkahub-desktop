// api/handlers/files.ts — 文件路由（files/upload、content、path、extraction、delete）
// 纪律：纯搬迁自 server.ts routeApi()。

import type { ExtractionStatusDto, UploadFilesResponseDto, UploadedFileDto } from "../../foundation/types";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { safeDataFilePath } from "../../files";
import { extname, join } from "node:path";
import type { StoredFile } from "../../foundation/types";
import { filesDir } from "../../foundation/paths";
import { saveState, state } from "../../persistence/json-store";
import { extractedTextPath, isExtractableDocument } from "../../files/index";
import { collectLiveReferencedFileIds } from "../../files/live-refs";
import { ensureExtractedTextAsync, getExtractionStatus } from "../../files/extraction";
import {
  getOrCreateThumbnailFile,
  purgeCachedImageArtifactsForFile,
  warmImageCachesAsync,
} from "../../files/image-cache";
import {
  purgeWallpapersExcept,
  resolveWallpapersDir,
  WALLPAPER_FILE_RE,
} from "../../files/wallpapers";
import { error, json, mime } from "../request";

const WALLPAPER_SHARP_MAX_BYTES = 16 * 1024 * 1024;
const WALLPAPER_BLUR_MAX_BYTES = 2 * 1024 * 1024;

function resolveSafeImageExt(file: File): string | null {
  const type = (file.type || "").toLowerCase();
  if (type === "image/webp") return "webp";
  if (type === "image/jpeg" || type === "image/jpg") return "jpg";
  if (type === "image/png") return "png";
  const ext = extname(file.name).toLowerCase().replace(/^\./, "");
  if (ext === "webp" || ext === "png") return ext;
  if (ext === "jpg" || ext === "jpeg") return "jpg";
  return null;
}

export async function handleFileRoutes(request: Request, url: URL, path: string): Promise<Response | null> {
  // 桌面端独立背景壁纸资源通道(与聊天附件账本 state.files 完全隔离,不污染 APP 端备份):
  // 上传时保存离线预烘焙的 sharp 高清图 + 960p 预模糊底图,自动回收旧壁纸文件零磁盘泄漏。
  if (path === "wallpapers" && request.method === "POST") {
    const form = await request.formData();
    const sharp = form.get("sharp");
    const blurred = form.get("blurred");
    if (!(sharp instanceof File) || !(blurred instanceof File)) {
      return error("Missing sharp or blurred wallpaper image", 400);
    }
    if (sharp.size <= 0 || sharp.size > WALLPAPER_SHARP_MAX_BYTES) {
      return error("Wallpaper image exceeds 16MB limit", 413);
    }
    if (blurred.size <= 0 || blurred.size > WALLPAPER_BLUR_MAX_BYTES) {
      return error("Blurred wallpaper underlay exceeds 2MB limit", 413);
    }
    const sharpExt = resolveSafeImageExt(sharp);
    const blurExt = resolveSafeImageExt(blurred);
    if (!sharpExt || !blurExt) {
      return error("Unsupported wallpaper image format", 400);
    }
    const dir = resolveWallpapersDir();
    mkdirSync(dir, { recursive: true });
    const wpId = `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const sharpFile = `${wpId}-sharp.${sharpExt}`;
    const blurFile = `${wpId}-blur.${blurExt}`;
    await Bun.write(join(dir, sharpFile), sharp);
    await Bun.write(join(dir, blurFile), blurred);
    purgeWallpapersExcept(`${wpId}-`);
    return json({ id: wpId, sharpFile, blurFile });
  }

  if (path === "wallpapers" && request.method === "DELETE") {
    purgeWallpapersExcept(null);
    return json({ status: "cleared" });
  }

  const wallpaperAsset = path.match(/^wallpapers\/([^/]+)$/);
  if (wallpaperAsset && request.method === "GET") {
    const fileName = wallpaperAsset[1] ?? "";
    if (!WALLPAPER_FILE_RE.test(fileName)) return error("Invalid wallpaper asset name", 400);
    const target = join(resolveWallpapersDir(), fileName);
    if (!existsSync(target)) return error("Wallpaper not found", 404);
    return new Response(Bun.file(target), {
      headers: {
        "Content-Type": mime(target),
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": `"${fileName}"`,
      },
    });
  }

  if (path === "files/upload" && request.method === "POST") {
    const form = await request.formData();
    const uploaded: UploadedFileDto[] = await Promise.all(
      form.getAll("files").filter((item): item is File => item instanceof File).map(async (file) => {
        const fileId = state.nextFileId++;
        const target = join(filesDir, `${fileId}${extname(file.name)}`);
        await Bun.write(target, file);
        const entry: StoredFile = { id: fileId, path: target, fileName: file.name, mime: file.type || "application/octet-stream", size: file.size };
        state.files.push(entry);
        // 专题4:字节落盘即返回,全文提取转后台子进程——上传接口不再被大 PDF 拖住
        // 几十秒。前端拿 "pending" 后轮询 files/:id/extraction 画进度圆圈;发送时
        // 提取未完的走既有 fallbackDocumentText 降级(3-4 机制,行为不变)。
        const extractable = isExtractableDocument(entry);
        if (extractable) ensureExtractedTextAsync(entry);
        if (entry.mime.toLowerCase().startsWith("image/")) warmImageCachesAsync(entry);
        console.log(`[upload] ${entry.fileName} (${(file.size / 1024).toFixed(1)} KB) stored, extraction=${extractable ? "pending" : "none"}`);
        return {
          id: fileId,
          url: `/api/files/${fileId}/content`,
          fileName: entry.fileName,
          mime: entry.mime,
          size: entry.size,
          extraction: extractable ? "pending" as const : "none" as const,
        };
      }),
    );
    saveState();
    const response: UploadFilesResponseDto = { files: uploaded };
    return json(response);
  }
  const fileContent = path.match(/^files\/(\d+)\/content$/);
  if (fileContent) {
    const entry = state.files.find((item) => item.id === Number(fileContent[1]));
    if (!entry || !existsSync(entry.path)) return error("File not found", 404);
    if (url.searchParams.get("thumb") === "1" && entry.mime.toLowerCase().startsWith("image/")) {
      const thumb = await getOrCreateThumbnailFile(entry);
      return new Response(Bun.file(thumb.path), {
        headers: {
          "Content-Type": thumb.mime,
          "Cache-Control": "public, max-age=31536000, immutable",
          "ETag": `"${thumb.cacheTag}"`,
        },
      });
    }
    // File IDs are integer primary keys assigned at upload time; content for a given id
    // never changes (upload is write-once). The `immutable` directive tells the browser
    // never to revalidate this URL, so switching back to a previously-viewed conversation
    // hits the in-memory cache instantly instead of round-tripping to localhost.
    // Without this, the browser used heuristic caching (effectively none for /api/...
    // paths) and the user saw every image re-load on every conversation switch — even
    // ones they'd viewed seconds earlier. The ETag is a belt-and-suspenders fallback for
    // browsers that disregard `immutable`.
    return new Response(Bun.file(entry.path), {
      headers: {
        "Content-Type": entry.mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": `"${entry.id}"`,
      },
    });
  }
  // 专题4:提取状态/进度查询(前端附件 chip 进度圆圈轮询)。终态后前端停轮。
  const fileExtraction = path.match(/^files\/(\d+)\/extraction$/);
  if (fileExtraction && request.method === "GET") {
    const entry = state.files.find((item) => item.id === Number(fileExtraction[1]));
    if (!entry) return error("File not found", 404);
    const status = getExtractionStatus(entry);
    const response: ExtractionStatusDto = { status: status.status, done: status.done, total: status.total };
    return json(response);
  }
  const fileByPath = path.match(/^files\/path\/(.+)$/);
  if (fileByPath) {
    const target = safeDataFilePath(fileByPath[1]);
    if (!target) return error("File not found", 404);
    // Same caching rationale as the by-id endpoint above. Path-based fetches typically
    // come from Android-imported messages whose URL references survived migration —
    // those resolved paths point to immutable on-disk files.
    return new Response(Bun.file(target), {
      headers: {
        "Content-Type": mime(target),
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": `"path:${fileByPath[1]}"`,
      },
    });
  }
  const fileDelete = path.match(/^files\/(\d+)$/);
  if (fileDelete && request.method === "DELETE") {
    const deleteId = Number(fileDelete[1]);
    // 草稿移除附件等入口只是「提名」:仍被画室作品(含遮罩/参考底图)、设置或任一存活会话消息持有的文件一律保留。
    if (collectLiveReferencedFileIds().has(deleteId)) {
      return json({ status: "retained" });
    }
    const target = state.files.find((item) => item.id === deleteId);
    state.files = state.files.filter((item) => item.id !== deleteId);
    // 5-7:此前只删账本条目,物理字节永久残留(导出会跳过孤儿,纯磁盘泄漏)。
    // 历史去重条目可能共享同一路径,仅当无其余条目引用时才删字节;抽取旁车与图像衍生缓存一并清。
    const exclusivePath = target?.path && !state.files.some((item) => item.path === target.path);
    purgeCachedImageArtifactsForFile(deleteId, exclusivePath ? target?.path : null);
    if (exclusivePath && target?.path) {
      try { unlinkSync(target.path); } catch { /* 不存在/被锁,忽略 */ }
    }
    try { unlinkSync(extractedTextPath(deleteId)); } catch { /* 无旁车 */ }
    saveState();
    return json({ status: "deleted" });
  }
  return null;
}
