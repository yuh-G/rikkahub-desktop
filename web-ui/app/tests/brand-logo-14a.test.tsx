import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";

import Logo, { AppBrandIcon } from "~/components/logo";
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

function readIcoFrames(buf: Buffer): Array<{ size: number; isPng: boolean; isDib: boolean }> {
  expect(buf.readUInt16LE(0)).toBe(0);
  expect(buf.readUInt16LE(2)).toBe(1);
  const count = buf.readUInt16LE(4);
  const frames: Array<{ size: number; isPng: boolean; isDib: boolean }> = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    const w = buf[off] || 256;
    const h = buf[off + 1] || 256;
    const dataSize = buf.readUInt32LE(off + 8);
    const dataOff = buf.readUInt32LE(off + 12);
    expect(w).toBe(h);
    expect(dataOff + dataSize).toBeLessThanOrEqual(buf.length);
    const isPng =
      buf[dataOff] === 0x89 &&
      buf[dataOff + 1] === 0x50 &&
      buf[dataOff + 2] === 0x4e &&
      buf[dataOff + 3] === 0x47;
    const isDib = buf.readUInt32LE(dataOff) === 40 && buf.readInt32LE(dataOff + 4) === w;
    frames.push({ size: w, isPng, isDib });
  }
  return frames;
}

describe("RikkaHub N2 Brand Logo & Asset Archive", () => {
  test("Logo 组件、icons/rikkahub.svg 与归档 N2 单色徽标保持三处同源且彻底移除旧 1133.858 描边膨胀路径", () => {
    const logoHtml = renderToStaticMarkup(<Logo className="size-5" />);
    const iconSvg = readFileSync(resolve(repoRoot, "icons/rikkahub.svg"), "utf8");
    const archiveGlyph = readFileSync(
      resolve(repoRoot, "brand-assets/N2-duo-blade-swoop/monochrome-glyph.svg"),
      "utf8",
    );

    for (const content of [logoHtml, iconSvg, archiveGlyph]) {
      expect(content).toContain('viewBox="76 66 360 360"');
      expect(content).toContain("M 144 418 C 162 356");
      expect(content).toContain("M 102 122 C 94 106");
      expect(content).toContain('fill-opacity="0.48"');
      expect(content).not.toContain("1133.858");
      expect(content).not.toContain('stroke-width="20"');
    }
  });

  test("双启动屏约束:root.tsx HydrateFallback 与 public/splash.html 逐路径、逐尺寸严格对齐", () => {
    const fallbackHtml = renderToStaticMarkup(<HydrateFallback />);
    const splashHtml = readFileSync(resolve(repoRoot, "web-ui/public/splash.html"), "utf8");
    const rootSource = readFileSync(resolve(repoRoot, "web-ui/app/root.tsx"), "utf8");

    expect(fallbackHtml).toContain('viewBox="99 73 314 345"');
    expect(splashHtml).toContain('viewBox="99 73 314 345"');
    expect(splashHtml).toContain("svg{width:44px;height:48px}");
    expect(rootSource).toContain("svg{width:44px;height:48px}");
    expect(splashHtml).toContain("M 144 418 C 162 356");
    expect(splashHtml).toContain("M 102 122 C 94 106");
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

    const appIcoFrames = readIcoFrames(
      readFileSync(resolve(repoRoot, "web-ui/src-tauri/icons/icon.ico")),
    );
    expect(appIcoFrames.map((f) => f.size)).toEqual([256, 128, 64, 48, 32, 24, 16]);
    expect(appIcoFrames[0]?.isPng).toBe(true);
    for (const f of appIcoFrames.slice(1)) {
      expect(f.isDib).toBe(true);
      expect(f.isPng).toBe(false);
    }

    const favFrames = readIcoFrames(readFileSync(resolve(repoRoot, "web-ui/public/favicon.ico")));
    expect(favFrames.map((f) => f.size)).toEqual([48, 32, 16]);
    for (const f of favFrames) {
      expect(f.isDib).toBe(true);
    }
  });

  test("Windows 运行时窗口图标、解压器 CreationTime 同步刷新与 NSIS 覆盖升级图标缓存刷新链路完整", () => {
    const tauriLib = readFileSync(resolve(repoRoot, "web-ui/src-tauri/src/lib.rs"), "utf8");
    const nsisTpl = readFileSync(
      resolve(repoRoot, "web-ui/src-tauri/nsis/installer.template.nsi"),
      "utf8",
    );
    const unpackerCpp = readFileSync(
      resolve(repoRoot, "web-ui/src-tauri/nsis/ui-plugin/payload_unpacker.cpp"),
      "utf8",
    );

    expect(tauriLib).toContain("window.set_icon(icon)");
    expect(nsisTpl).toContain("Call RikkahubRefreshShellIcons");
    expect(nsisTpl).toContain("SHChangeNotify(i 0x00002000, i 0x0005");
    expect(nsisTpl).toContain("SHChangeNotify(i 0x08000000, i 0x1000");
    expect(nsisTpl).toContain('ie4uinit.exe" -show');
    expect(unpackerCpp).toContain("SetFileTime(hFile, &ft, nullptr, &ft)");
    expect(unpackerCpp).toContain('L"app-icon.png"');
    expect(unpackerCpp).toContain('L"favicon.ico"');
  });

  test("10 套精选品牌视觉储备方案与初代归档在 brand-assets/ 下完整保存", () => {
    const folders = [
      "14-A-blade-crest-titanium",
      "14-C-blade-crest-ceramic",
      "02-B-leap-porcelain-ink",
      "02-D-leap-aerodynamic-ribbon",
      "07-A-origami-platinum-pro",
      "N1-crystalline-wire-prism",
      "N2-duo-blade-swoop",
      "B1-upright-crown-blade-titanium",
      "B2-upright-crown-blade-porcelain",
      "B3-poised-n2-duo-blade-emerald",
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

  test("外轮廓抗锯齿零白边守卫与 Linux 矢量+多尺寸 hicolor 打包链路完整", () => {
    const vectorMaster = readFileSync(
      resolve(repoRoot, "brand-assets/N2-duo-blade-swoop/app-icon.svg"),
      "utf8",
    );
    const tauriVector = readFileSync(
      resolve(repoRoot, "web-ui/src-tauri/icons/app-icon.svg"),
      "utf8",
    );
    expect(tauriVector).toBe(vectorMaster);
    // 严禁对同路径外轮廓做自裁剪 clipPath 或紧贴外沿叠白色内描边(会导致亚像素锯齿与灰白亮圈)
    expect(vectorMaster).not.toContain("<clipPath");
    expect(vectorMaster).not.toContain('stroke="#FFFFFF"');

    // 解码全部尺寸 PNG IDAT 像素:断言所有半透明边缘像素直通 RGB 均保持暗底色(<=42,杜绝白底混色残晕),
    // 且全透明像素填入暗色 color-bleed 底色(避免 Linux GTK3 非预乘双线性插值出白边或死黑边)。
    const decodeRgbaPng = (relPath: string, expectedSize: number): Uint8Array => {
      const buf = readFileSync(resolve(repoRoot, relPath));
      expect(readPngDimensions(buf)).toEqual({ width: expectedSize, height: expectedSize });
      expect(buf[24]).toBe(8);
      expect(buf[25]).toBe(6); // 8-bit RGBA
      const idatChunks: Buffer[] = [];
      let off = 8;
      while (off < buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString("ascii", off + 4, off + 8);
        if (type === "IDAT") {
          idatChunks.push(buf.subarray(off + 8, off + 8 + len));
        }
        off += 12 + len;
      }
      const raw = inflateSync(Buffer.concat(idatChunks));
      const stride = expectedSize * 4;
      const rgba = new Uint8Array(expectedSize * expectedSize * 4);
      for (let y = 0; y < expectedSize; y++) {
        const filter = raw[y * (1 + stride)];
        expect(filter).toBe(0);
        const rowStart = y * (1 + stride) + 1;
        rgba.set(raw.subarray(rowStart, rowStart + stride), y * stride);
      }
      return rgba;
    };

    const iconMatrix: Array<[string, number]> = [
      ["web-ui/public/app-icon.png", 512],
      ["web-ui/src-tauri/icons/icon.png", 512],
      ["web-ui/src-tauri/icons/128x128@2x.png", 256],
      ["web-ui/src-tauri/icons/128x128.png", 128],
      ["web-ui/src-tauri/icons/64x64.png", 64],
      ["web-ui/src-tauri/icons/48x48.png", 48],
      ["web-ui/src-tauri/icons/32x32.png", 32],
    ];

    for (const [relPath, size] of iconMatrix) {
      const rgba = decodeRgbaPng(relPath, size);
      let semiTransparentCount = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        const r = rgba[i]!;
        const g = rgba[i + 1]!;
        const b = rgba[i + 2]!;
        const a = rgba[i + 3]!;
        if (a > 0 && a < 255) {
          semiTransparentCount += 1;
          expect(Math.max(r, g, b)).toBeLessThanOrEqual(42);
        } else if (a === 0) {
          expect(Math.max(r, g, b)).toBeLessThanOrEqual(42);
          expect(Math.min(r, g, b)).toBeGreaterThanOrEqual(14);
        }
      }
      expect(semiTransparentCount).toBeGreaterThan(size);
    }

    for (const linuxScript of [
      "web-ui/src-tauri/build-linux.sh",
      "web-ui/src-tauri/linux/install-desktop.sh",
      "packaging/deb/build-deb.sh",
      "packaging/aur/render-aur.ts",
    ]) {
      const src = readFileSync(resolve(repoRoot, linuxScript), "utf8");
      expect(src).toContain("rikkahub.svg");
      expect(src).toContain("512x512");
      expect(src).toContain("64x64");
      expect(src).toContain("48x48");
    }
  });

  test("应用内主图标(设置→关于 / 站点图标 / 消息导出图)使用与 app-icon.svg 同源的矢量 AppBrandIcon", () => {
    const sourceSvg = readFileSync(resolve(repoRoot, "brand-assets/N2-duo-blade-swoop/app-icon.svg"), "utf8");
    const dualHtml = renderToStaticMarkup(
      <div>
        <AppBrandIcon className="icon-a" />
        <AppBrandIcon className="icon-b" />
      </div>,
    );

    // 单一来源:品牌源文件里的每条路径与渐变色标都必须原样出现在组件输出里
    expect(dualHtml).toContain('viewBox="0 0 512 512"');
    const sourcePaths = Array.from(sourceSvg.matchAll(/<path d="([^"]+)"/g), (m) => m[1]!);
    const sourceStops = Array.from(sourceSvg.matchAll(/stop-color="([^"]+)"/g), (m) => m[1]!);
    expect(sourcePaths.length).toBe(3);
    for (const d of sourcePaths) expect(dualHtml).toContain(`d="${d}"`);
    for (const color of sourceStops) expect(dualHtml).toContain(`stop-color="${color}"`);

    // 多实例同屏时 linearGradient id 彼此唯一,避免 url(#id) 指向隐藏节点而填充失效
    const gradIds = Array.from(dualHtml.matchAll(/<linearGradient id="([^"]+)"/g), (m) => m[1]);
    expect(gradIds.length).toBe(2);
    expect(gradIds[0]).not.toBe(gradIds[1]);
    expect(dualHtml).toContain(`fill="url(#${gradIds[0]})"`);
    expect(dualHtml).toContain(`fill="url(#${gradIds[1]})"`);

    // 应用内不再引用位图图标(WebKitGTK 磁盘缓存会在升级后继续给出旧版 PNG)
    for (const uiFile of [
      "web-ui/app/components/settings/about.tsx",
      "web-ui/app/components/ui/site-favicon.tsx",
      "web-ui/app/components/message/exported-image.tsx",
    ]) {
      expect(readFileSync(resolve(repoRoot, uiFile), "utf8")).not.toContain("/app-icon.png");
    }
  });
});