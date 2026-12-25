// files/image-worker.ts — 独立短命子进程内的图像缩略图与模型视觉线规编解码器（子侧）
//
// 为什么在独立子进程中执行 Photon WASM 编解码：
//   1. WebAssembly 线性内存堆只涨不缩——解码一张 20MB 6000×4000 原图会扩张百兆 WASM 堆且永不归还；
//      短命子进程执行完毕即退出，100% 物理内存归还操作系统，主服务进程内存曲线零膨胀。
//   2. 故障隔离——畸形损坏的图像字节即使触发 WASM panic 也只终止子进程，主服务与用户会话无感。
//
// 架构纪律：本模块作为 server.ts 的 "image-worker" 角色入口，严禁引用 persistence/、conversations/、
// api/、server-main.ts、pi-engine/ 或 ../pi/（由 foundation/process-roles.test.ts 静态闭包守卫强制锁死）。

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import {
  IMAGE_WIRE_POLICY_VERSION,
  generateThumbnailBytes,
  prepareImageForModelWire,
  type WireSafeImageMime,
} from "../foundation/image-wire";

export type ImageWorkerTaskKind = "thumb" | "wire" | "both";

export interface WireImageCacheSliceMeta {
  file: string;
  mime: WireSafeImageMime;
  width: number;
  height: number;
  bytes: number;
}

export interface WireImageCacheManifest {
  version: number;
  originalWidth: number;
  originalHeight: number;
  wasResized: boolean;
  passthrough: boolean;
  slices: WireImageCacheSliceMeta[];
}

function writeAtomicSync(targetPath: string, data: Uint8Array | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export async function runImageWorker(): Promise<number> {
  const kind = (process.env.RIKKAHUB_IMAGE_TASK_KIND ?? "").trim() as ImageWorkerTaskKind;
  const srcPath = (process.env.RIKKAHUB_IMAGE_SRC_PATH ?? "").trim();
  const srcMime = (process.env.RIKKAHUB_IMAGE_SRC_MIME ?? "").trim();
  const thumbOut = (process.env.RIKKAHUB_IMAGE_THUMB_OUT ?? "").trim();
  const wireDir = (process.env.RIKKAHUB_IMAGE_WIRE_DIR ?? "").trim();
  const wireKey = (process.env.RIKKAHUB_IMAGE_WIRE_KEY ?? "").trim();

  if (!srcPath || (kind !== "thumb" && kind !== "wire" && kind !== "both")) {
    process.stderr.write("IMAGE_WORKER_ERR invalid task parameters\n");
    return 1;
  }
  if ((kind === "thumb" || kind === "both") && !thumbOut) {
    process.stderr.write("IMAGE_WORKER_ERR missing RIKKAHUB_IMAGE_THUMB_OUT\n");
    return 1;
  }
  if ((kind === "wire" || kind === "both") && (!wireDir || !wireKey)) {
    process.stderr.write("IMAGE_WORKER_ERR missing RIKKAHUB_IMAGE_WIRE_DIR or RIKKAHUB_IMAGE_WIRE_KEY\n");
    return 1;
  }

  try {
    const inputBytes = readFileSync(srcPath);

    if (kind === "thumb" || kind === "both") {
      const thumb = await generateThumbnailBytes(inputBytes);
      writeAtomicSync(thumbOut, thumb.bytes);
    }

    if (kind === "wire" || kind === "both") {
      const prepared = await prepareImageForModelWire(inputBytes, srcMime || undefined);
      const sliceMetas: WireImageCacheSliceMeta[] = [];
      if (!prepared.passthrough) {
        for (let i = 0; i < prepared.slices.length; i++) {
          const slice = prepared.slices[i]!;
          const sliceFile = `${wireKey}-${i}.bin`;
          writeAtomicSync(join(wireDir, sliceFile), slice.bytes);
          sliceMetas.push({
            file: sliceFile,
            mime: slice.mime,
            width: slice.width,
            height: slice.height,
            bytes: slice.bytes.byteLength,
          });
        }
      }
      const manifest: WireImageCacheManifest = {
        version: IMAGE_WIRE_POLICY_VERSION,
        originalWidth: prepared.originalWidth,
        originalHeight: prepared.originalHeight,
        wasResized: prepared.wasResized,
        passthrough: prepared.passthrough,
        slices: sliceMetas,
      };
      // 清单最后原子落盘：任何看到 <wireKey>.json 的读取方保证所有 <wireKey>-<i>.bin 已完整就绪
      writeAtomicSync(join(wireDir, `${wireKey}.json`), JSON.stringify(manifest));
    }

    process.stdout.write("IMAGE_WORKER_OK\n");
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`IMAGE_WORKER_ERR ${msg}\n`);
    return 1;
  }
}
