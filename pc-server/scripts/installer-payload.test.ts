import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendRkpkPayloadToInstaller,
  buildRkpkOverlayFromFiles,
  normalizeDestRelPath,
  parseManifestText,
  parseRkpkFooter,
  resolveZstdLevel,
  RKPK_ENTRY_HEADER_SIZE,
  RKPK_FOOTER_SIZE,
  RKPK_FORMAT_VERSION,
  RKPK_MAGIC,
  unpackRkpkOverlay,
} from "../../web-ui/src-tauri/nsis/pack-payload.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rikkahub-rkpk-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("RKPK v1 installer payload packer", () => {
  test("locks 72-byte RkpkFooter wire offsets and magic to match C++ rkpk_format.h", () => {
    const dir = makeTempDir();
    const srcFile = join(dir, "hello.txt");
    writeFileSync(srcFile, "hello rikkahub");

    const built = buildRkpkOverlayFromFiles(
      [{ destRelPath: "web-ui\\build\\client\\index.html", srcAbsPath: srcFile }],
      { zstdLevel: 3, enforceProductionBinarySize: false },
    );

    expect(built.footerBuffer.byteLength).toBe(72);
    expect(RKPK_FOOTER_SIZE).toBe(72);
    expect(RKPK_ENTRY_HEADER_SIZE).toBe(18);

    // Exact byte-offset assertions matching static_assert(offsetof(...)) in rkpk_format.h:
    expect(Number(built.footerBuffer.readBigUInt64LE(0))).toBe(built.compressedStream.byteLength);
    expect(Number(built.footerBuffer.readBigUInt64LE(8))).toBe(
      18 + Buffer.byteLength("web-ui\\build\\client\\index.html", "utf8") + Buffer.byteLength("hello rikkahub"),
    );
    expect(built.footerBuffer.readUInt32LE(16)).toBe(1);
    expect(built.footerBuffer.readUInt32LE(20)).toBe(RKPK_FORMAT_VERSION);
    expect(built.footerBuffer.subarray(24, 56).toString("hex")).toBe(built.footer.sha256Hex);
    expect(built.footerBuffer.subarray(56, 72).toString("ascii")).toBe(RKPK_MAGIC);

    // Cross-check C++ header still declares the exact same 72-byte layout and magic string
    const cppHeader = readFileSync(
      join(import.meta.dir, "..", "..", "web-ui", "src-tauri", "nsis", "ui-plugin", "rkpk_format.h"),
      "utf8",
    );
    expect(cppHeader).toContain("sizeof(RkpkFooter) == 72");
    expect(cppHeader).toContain("'R', 'I', 'K', 'K', 'A', 'H', 'U', 'B', '_', 'R', 'K', 'P', 'K', '_', 'V', '1'");
  });

  test("round-trips Chinese paths, empty files, binary buffers, mtime, and locality ordering", () => {
    const dir = makeTempDir();
    const chineseDir = join(dir, "3-AI探索-源目录");
    rmSync(chineseDir, { recursive: true, force: true });
    mkdtempSync(join(dir, "sub-"));

    const fServer = join(dir, "server.bin");
    const fMain = join(dir, "main.bin");
    const fIcon = join(dir, "icon.svg");
    const fEmpty = join(dir, "empty.txt");
    const fChinese = join(dir, "说明文档.md");

    const binaryPayload = Buffer.alloc(65537);
    for (let i = 0; i < binaryPayload.length; i++) {
      binaryPayload[i] = (i * 131 + 17) & 0xff;
    }

    writeFileSync(fServer, binaryPayload);
    writeFileSync(fMain, "MZ-main-stub");
    writeFileSync(fIcon, "<svg>rikka</svg>");
    writeFileSync(fEmpty, "");
    writeFileSync(fChinese, "桌面端极速安装包测试 🚀", "utf8");

    const fixedDate = new Date("2026-06-15T08:30:00.000Z");
    utimesSync(fChinese, fixedDate, fixedDate);

    const built = buildRkpkOverlayFromFiles(
      [
        { destRelPath: "rikkahub-server.exe", srcAbsPath: fServer },
        { destRelPath: "fonts/说明-中文.md", srcAbsPath: fChinese },
        { destRelPath: "rikkahub.exe", srcAbsPath: fMain },
        { destRelPath: "web-ui/build/client/empty.js", srcAbsPath: fEmpty },
        { destRelPath: "icons/logo.svg", srcAbsPath: fIcon },
      ],
      { zstdLevel: 5, enforceProductionBinarySize: false },
    );

    // Verify locality sort order: icons -> web-ui\build\client -> fonts -> rikkahub.exe -> rikkahub-server.exe
    expect(built.orderedPaths).toEqual([
      "icons\\logo.svg",
      "web-ui\\build\\client\\empty.js",
      "fonts\\说明-中文.md",
      "rikkahub.exe",
      "rikkahub-server.exe",
    ]);

    // Simulate appending overlay onto an arbitrary NSIS exehead prefix
    const fakePeStub = Buffer.from("MZ-fake-nsis-exehead-stub-bytes-1234567890");
    const fullExe = Buffer.concat([fakePeStub, built.overlay]);

    const unpacked = unpackRkpkOverlay(fullExe);
    expect(unpacked.map((e) => e.destRelPath)).toEqual(built.orderedPaths);
    expect(Buffer.from(unpacked[0]!.data).toString("utf8")).toBe("<svg>rikka</svg>");
    expect(unpacked[1]!.data.byteLength).toBe(0);
    expect(Buffer.from(unpacked[2]!.data).toString("utf8")).toBe("桌面端极速安装包测试 🚀");
    expect(Math.abs(unpacked[2]!.mtimeUnixMs - fixedDate.getTime())).toBeLessThan(2000);
    expect(Buffer.from(unpacked[3]!.data).toString("utf8")).toBe("MZ-main-stub");
    expect(Buffer.compare(Buffer.from(unpacked[4]!.data), binaryPayload)).toBe(0);
  });

  test("rejects path traversal, drive letters, rooted paths, duplicates, and stub release binaries", () => {
    expect(() => normalizeDestRelPath("")).toThrow();
    expect(() => normalizeDestRelPath("..\\evil.exe")).toThrow();
    expect(() => normalizeDestRelPath("web-ui\\..\\..\\pc-data\\state.json")).toThrow();
    expect(() => normalizeDestRelPath("\\Windows\\System32\\cmd.exe")).toThrow();
    expect(() => normalizeDestRelPath("/etc/passwd")).toThrow();
    expect(() => normalizeDestRelPath("C:\\SoftWare\\Rikkahub\\a.exe")).toThrow();
    expect(() => normalizeDestRelPath("file.txt:ads")).toThrow();
    expect(() => normalizeDestRelPath("icons\\\\double.svg")).toThrow();

    expect(() =>
      parseManifestText("icons\\Logo.svg\tC:\\a.svg\nICONS/logo.svg\tC:\\b.svg\n"),
    ).toThrow(/Duplicate destination path/i);

    const dir = makeTempDir();
    const tinyExe = join(dir, "tiny.exe");
    writeFileSync(tinyExe, "too-small");
    expect(() =>
      buildRkpkOverlayFromFiles([{ destRelPath: "rikkahub.exe", srcAbsPath: tinyExe }], {
        zstdLevel: 1,
        enforceProductionBinarySize: true,
      }),
    ).toThrow(/Refusing to pack stub binary/);

    expect(() =>
      buildRkpkOverlayFromFiles([{ destRelPath: "icons\\missing.svg", srcAbsPath: join(dir, "404.svg") }], {
        zstdLevel: 1,
        enforceProductionBinarySize: false,
      }),
    ).toThrow(/does not exist/);

    expect(resolveZstdLevel(undefined)).toBe(19);
    expect(resolveZstdLevel("9")).toBe(9);
    expect(() => resolveZstdLevel("0")).toThrow();
    expect(() => resolveZstdLevel("23")).toThrow();
  });

  test("detects 1-bit SHA-256 payload corruption and cleans up temporary manifest in appendRkpkPayloadToInstaller", () => {
    const dir = makeTempDir();
    const exePath = join(dir, "nsis-output.exe");
    const srcA = join(dir, "a.txt");
    const manifestPath = join(dir, "rkpk-manifest.tmp");

    writeFileSync(exePath, Buffer.alloc(4096, 0x4d));
    writeFileSync(srcA, "integrity protected payload content".repeat(64));
    writeFileSync(manifestPath, `\uFEFFweb-ui\\build\\client\\app.js\t${srcA}\n`, "utf8");

    const footer = appendRkpkPayloadToInstaller(exePath, manifestPath, {
      zstdLevel: 3,
      enforceProductionBinarySize: false,
    });
    expect(footer.fileCount).toBe(1);
    // Temp manifest MUST be deleted automatically so makensis temp files never leak
    expect(existsSync(manifestPath)).toBe(false);

    const finalBytes = new Uint8Array(readFileSync(exePath));
    expect(parseRkpkFooter(finalBytes).sha256Hex).toBe(footer.sha256Hex);
    expect(unpackRkpkOverlay(finalBytes)).toHaveLength(1);

    // Flip 1 bit inside the compressed payload stream and verify SHA-256 preflight rejects it
    const corrupted = new Uint8Array(finalBytes);
    const payloadFirstByteIdx = corrupted.byteLength - RKPK_FOOTER_SIZE - footer.compressedSize;
    corrupted[payloadFirstByteIdx] ^= 0x01;
    expect(() => unpackRkpkOverlay(corrupted)).toThrow(/SHA-256 mismatch/);
  });

  test("locks 32-bit x86 PE architecture and required NSIS plugin exports in rikkahub_ui.dll", () => {
    const dllPath = join(
      import.meta.dir,
      "../../web-ui/src-tauri/nsis/plugins/x86-unicode/rikkahub_ui.dll",
    );
    expect(existsSync(dllPath)).toBe(true);
    const dll = readFileSync(dllPath);
    // MZ header + PE\0\0 signature + IMAGE_FILE_MACHINE_I386 (0x014c) required by 32-bit Unicode NSIS
    expect(dll.readUInt16LE(0)).toBe(0x5a4d);
    const peOffset = dll.readUInt32LE(0x3c);
    expect(dll.subarray(peOffset, peOffset + 4).toString("ascii")).toBe("PE\0\0");
    expect(dll.readUInt16LE(peOffset + 4)).toBe(0x014c);

    // Ensure compiled binary embeds RKPK v1 magic and latest ExtractPayload + HaltProgress exports
    const latin1 = dll.toString("latin1");
    expect(latin1).toContain("RIKKAHUB_RKPK_V1");
    expect(latin1).toContain("ExtractPayload");
    expect(latin1).toContain("HaltProgress");
  });
});
