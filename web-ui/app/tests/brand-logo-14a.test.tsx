import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";

import Logo from "~/components/logo";
import { HydrateFallback } from "~/root";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf[0]).toBe(0x89);
  expect(buf[1]).toBe(0x50);
  expect(buf[2]).toBe(0x4e);
  expect(buf[3]).toBe(0x47);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function readIcoFrameSizes(buf: Buffer): number[] {
  expect(buf.readUInt16LE(0)).toBe(0);
  expect(buf.readUInt16LE(2)).toBe(1);
  const count = buf.readUInt16LE(4);
  const sizes: number[] = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    const w = buf[off] || 256;
    const h = buf[off + 1] || 256;
    expect(w).toBe(h);
    sizes.push(w);
  }
  return sizes;
}

describe("RikkaHub 14-A Brand Logo & Asset Archive", () => {
  test("Logo 组件、icons/rikkahub.svg 与归档 14-A 单色徽标保持三处同源且彻底移除旧 1133.858 描边膨胀路径", () => {
    const logoHtml = renderToStaticMarkup(<Logo className="size-5" />);
    const iconSvg = readFileSync(resolve(repoRoot, "icons/rikkahub.svg"), "utf8");
    const archiveGlyph = readFileSync(
      resolve(repoRoot, "brand-assets/14-A-blade-crest-titanium/monochrome-glyph.svg"),
      "utf8",
    );

    for (const content of [logoHtml, iconSvg, archiveGlyph]) {
      expect(content).toContain('viewBox="84 82 342 342"');
      expect(content).toContain("M 142 414 C 158 358");
      expect(content).toContain('fill-opacity="0.48"');
      expect(content).toContain('fill-opacity="0.58"');
      expect(content).not.toContain("1133.858");
      expect(content).not.toContain('stroke-width="20"');
    }
  });

  test("双启动屏约束:root.tsx HydrateFallback 与 public/splash.html 逐路径、逐尺寸严格对齐", () => {
    const fallbackHtml = renderToStaticMarkup(<HydrateFallback />);
    const splashHtml = readFileSync(resolve(repoRoot, "web-ui/public/splash.html"), "utf8");
    const rootSource = readFileSync(resolve(repoRoot, "web-ui/app/root.tsx"), "utf8");

    expect(fallbackHtml).toContain('viewBox="100 87 310 330"');
    expect(splashHtml).toContain('viewBox="100 87 310 330"');
    expect(splashHtml).toContain("svg{width:45px;height:48px}");
    expect(rootSource).toContain("svg{width:45px;height:48px}");
    expect(splashHtml).toContain("M 142 414 C 158 358");
  });

  test("多尺寸桌面图标与 .ico 帧表完整合法", () => {
    expect(readPngDimensions(readFileSync(resolve(repoRoot, "web-ui/public/app-icon.png")))).toEqual({
      width: 512,
      height: 512,
    });
    expect(readPngDimensions(readFileSync(resolve(repoRoot, "docs/icon.png")))).toEqual({
      width: 512,
      height: 512,
    });
    expect(
      readPngDimensions(readFileSync(resolve(repoRoot, "web-ui/src-tauri/icons/128x128@2x.png"))),
    ).toEqual({
      width: 256,
      height: 256,
    });
    expect(readPngDimensions(readFileSync(resolve(repoRoot, "web-ui/src-tauri/icons/128x128.png")))).toEqual({
      width: 128,
      height: 128,
    });
    expect(readPngDimensions(readFileSync(resolve(repoRoot, "web-ui/src-tauri/icons/32x32.png")))).toEqual({
      width: 32,
      height: 32,
    });

    expect(readIcoFrameSizes(readFileSync(resolve(repoRoot, "web-ui/src-tauri/icons/icon.ico")))).toEqual([
      16, 24, 32, 48, 64, 128, 256,
    ]);
    expect(readIcoFrameSizes(readFileSync(resolve(repoRoot, "web-ui/public/favicon.ico")))).toEqual([
      16, 32, 48,
    ]);
  });

  test("7 套精选品牌视觉储备方案与初代归档在 brand-assets/ 下完整保存", () => {
    const folders = [
      "14-A-blade-crest-titanium",
      "14-C-blade-crest-ceramic",
      "02-B-leap-porcelain-ink",
      "02-D-leap-aerodynamic-ribbon",
      "07-A-origami-platinum-pro",
      "N1-crystalline-wire-prism",
      "N2-duo-blade-swoop",
    ];
    for (const folder of folders) {
      const appIcon = resolve(repoRoot, "brand-assets", folder, "app-icon.svg");
      const glyph = resolve(repoRoot, "brand-assets", folder, "monochrome-glyph.svg");
      expect(existsSync(appIcon)).toBe(true);
      expect(existsSync(glyph)).toBe(true);
      expect(readFileSync(appIcon, "utf8").trimStart().startsWith("<svg")).toBe(true);
      expect(readFileSync(glyph, "utf8").trimStart().startsWith("<svg")).toBe(true);
    }
    expect(existsSync(resolve(repoRoot, "brand-assets/legacy-v1/rikkahub-v1.svg"))).toBe(true);
  });
});
