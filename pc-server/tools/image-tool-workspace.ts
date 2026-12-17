// tools/image-tool-workspace.ts — generate_image 的工作区能力(读参考图 / save_to 落盘)
//
// 能力一律按会话「当前运行时」判定(workspaceRuntimeForConversation:存在、根目录健在、已过信任门),
// 与引擎路由同一口径;绝不只看 conversation.workspaceId。由此:
// - 未信任 / 丢失的工作区(会话已回落到对话引擎)不可经生图工具读写;
// - 未来「对话 ↔ 工作区」互转后,能力随会话当前形态自动生效,历史无需改写。
// 读写都只允许在工作区 root 边界内(assertInsideWorkspace:realpath + 不存在尾段规范化,防软链逃逸)。

import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Conversation, StoredFile } from "../foundation/types";
import { filesDir } from "../foundation/paths";
import { extensionFromMime } from "../foundation/utils";
import { sniffImageDimensions } from "../media/image-gen";
import { saveState, state } from "../persistence/json-store";
import { assertInsideWorkspace } from "../workspace/boundary";
import { workspaceRuntimeForConversation, type WorkspaceRuntime } from "../workspace/runtime";

const MAX_WORKSPACE_REF_IMAGE_BYTES = 20 * 1024 * 1024;

type WorkspacePick = Pick<Conversation, "workspaceId" | "workspaceCwd"> | null | undefined;

function requireRuntime(conversation: WorkspacePick, paramName: string): WorkspaceRuntime {
  const runtime = workspaceRuntimeForConversation(conversation);
  if (!runtime) {
    throw new Error(
      `Parameter '${paramName}' is only available in Workspace sessions with an accessible, trusted workspace.`,
    );
  }
  return runtime;
}

function resolveInsideWorkspace(runtime: WorkspaceRuntime, rawPath: string): string {
  const lexical = isAbsolute(rawPath) ? resolve(rawPath) : resolve(runtime.cwd, rawPath);
  try {
    return assertInsideWorkspace(lexical, runtime.root);
  } catch {
    throw new Error(`Path '${rawPath}' is outside the workspace root.`);
  }
}

/** 读取工作区内的图片作为参考图,登记为 StoredFile 并返回其 ID(作品库据此记录来源底图)。 */
export async function importWorkspaceReferenceImage(conversation: WorkspacePick, rawPath: string): Promise<number> {
  const runtime = requireRuntime(conversation, "workspace_image_path");
  const safePath = resolveInsideWorkspace(runtime, rawPath);
  if (!existsSync(safePath)) throw new Error(`Workspace image file not found: '${rawPath}'.`);
  const stat = statSync(safePath);
  if (!stat.isFile()) throw new Error(`Workspace path '${rawPath}' is not a regular file.`);
  if (stat.size <= 0 || stat.size > MAX_WORKSPACE_REF_IMAGE_BYTES) {
    throw new Error(`Workspace image '${rawPath}' is empty or exceeds the 20 MB limit.`);
  }

  const bytes = readFileSync(safePath);
  const sniffed = sniffImageDimensions(bytes);
  if (!sniffed) {
    throw new Error(`Workspace file '${rawPath}' is not a supported raster image (PNG / JPEG / WebP / GIF).`);
  }

  mkdirSync(filesDir, { recursive: true });
  const fileId = state.nextFileId++;
  const ext = extensionFromMime(sniffed.mime) || ".png";
  const safeBase = basename(safePath, extname(safePath)).replace(/[^a-zA-Z0-9._-]/g, "_") || "workspace-ref";
  const fileName = `wsref-${Date.now()}-${fileId}-${safeBase}${ext}`;
  const destPath = join(filesDir, fileName);
  await Bun.write(destPath, bytes);
  const stored: StoredFile = { id: fileId, path: destPath, fileName, mime: sniffed.mime, size: bytes.byteLength };
  state.files.push(stored);
  saveState();
  return fileId;
}

/**
 * 把生成图写入工作区(save_to)。审批已在工具调用入口按 write 类别完成(tools/tool-categories.ts),
 * 这里只做边界与格式兜底:仅允许 root 内;缺扩展名时按图片真实 MIME 补齐。返回工作区相对路径。
 */
export async function saveImageToWorkspace(
  conversation: WorkspacePick,
  rawPath: string,
  source: StoredFile,
): Promise<string> {
  const runtime = requireRuntime(conversation, "save_to");
  const withExt = extname(rawPath) ? rawPath : `${rawPath}${extensionFromMime(source.mime) || ".png"}`;
  const safePath = resolveInsideWorkspace(runtime, withExt);
  if (existsSync(safePath) && statSync(safePath).isDirectory()) {
    throw new Error(`save_to '${rawPath}' points to a directory; include a file name.`);
  }
  mkdirSync(dirname(safePath), { recursive: true });
  // 父目录创建后再校验一次真实路径,防止中间段是指向边界外的软链。
  const finalPath = resolveInsideWorkspace(runtime, safePath);
  await Bun.write(finalPath, Bun.file(source.path));
  return relative(runtime.root, finalPath).replaceAll("\\", "/");
}
