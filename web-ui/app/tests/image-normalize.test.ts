import { describe, expect, test } from "bun:test";

import {
  calculateImageSampleSize,
  LOSSLESS_PASSTHROUGH_IMAGE_MIMES,
  normalizeImageForModelUpload,
} from "~/lib/image-normalize";

describe("calculateImageSampleSize", () => {
  test("keeps long screenshots at original resolution when under pixel budget", () => {
    expect(calculateImageSampleSize(1272, 2800, 10_000, 16_000_000)).toBe(1);
  });

  test("downsamples very large images by pixel budget", () => {
    expect(calculateImageSampleSize(5000, 5000, 10_000, 16_000_000)).toBe(2);
  });

  test("downsamples extremely long images by max dimension", () => {
    expect(calculateImageSampleSize(1200, 20_000, 10_000, 16_000_000)).toBe(2);
  });
});

describe("normalizeImageForModelUpload 无损原图入库契约", () => {
  test("PNG / JPEG / WebP / GIF（含 8MB 4K 透明截图）100% 零拷贝原引用直通，不篡改字节、MIME 或文件名", async () => {
    expect([...LOSSLESS_PASSTHROUGH_IMAGE_MIMES]).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
    ]);

    // 模拟 8 MB 4K 无损透明 PNG 原图
    const largePngBytes = new Uint8Array(8 * 1024 * 1024);
    largePngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    largePngBytes[largePngBytes.length - 1] = 0x7f;

    const pngFile = new File([largePngBytes], "4k-transparent-ui.png", {
      type: "image/png",
      lastModified: 1_700_000_000_000,
    });
    const outPng = await normalizeImageForModelUpload(pngFile);
    expect(outPng).toBe(pngFile);
    expect(outPng.name).toBe("4k-transparent-ui.png");
    expect(outPng.type).toBe("image/png");
    expect(outPng.size).toBe(8 * 1024 * 1024);

    for (const [name, mime] of [
      ["photo-12mb.jpeg", "image/jpeg"],
      ["design.webp", "image/webp"],
      ["anim.gif", "image/gif"],
    ] as const) {
      const f = new File([new Uint8Array([1, 2, 3, 4])], name, { type: mime });
      const out = await normalizeImageForModelUpload(f);
      expect(out).toBe(f);
    }
  });

  test("非标准别名 image/jpg 仅归一化 MIME 元数据为 image/jpeg，原字节与文件名零改动", async () => {
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33]);
    const jpgAlias = new File([rawBytes], "camera-raw.JPG", {
      type: "image/jpg",
      lastModified: 1_700_000_123_000,
    });

    const normalized = await normalizeImageForModelUpload(jpgAlias);
    expect(normalized.type).toBe("image/jpeg");
    expect(normalized.name).toBe("camera-raw.JPG");
    expect(normalized.lastModified).toBe(1_700_000_123_000);
    expect(new Uint8Array(await normalized.arrayBuffer())).toEqual(rawBytes);
  });

  test("非图像文件原样直通", async () => {
    const pdf = new File(["%PDF-1.7"], "report.pdf", { type: "application/pdf" });
    expect(await normalizeImageForModelUpload(pdf)).toBe(pdf);
  });
});
