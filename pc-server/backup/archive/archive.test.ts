import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3Config, WebDavConfig } from "../../foundation/types";
import {
  allocateUniqueUploadName,
  ArchiveCorruptError,
  ArchivePathError,
  assertAndroidAttachmentTopology,
  deriveDomainCopyUploadName,
  encodeSafeUploadFileName,
  inspectBackupArchive,
  inspectCentralDirectorySlice,
  InvalidBackupArchiveError,
  isFilesDomainEntry,
  makeCloudBackupFileName,
  probeCentralDirectoryTail,
  resolveS3BackupKey,
  resolveSafeExtractPath,
  s3DeleteBackup,
  s3DownloadToFile,
  s3ListBackups,
  s3ProbeArchive,
  s3SignRequest,
  s3TestConnection,
  s3UploadFile,
  StreamIdleTimeoutError,
  unescapeXmlEntities,
  webDavBuildUrl,
  webDavDeleteBackup,
  webDavDownloadToFile,
  webDavListBackups,
  webDavProbeArchive,
  webDavUploadFile,
  withZipReader,
  ZipReader,
  ZipWriter,
} from "./index";
import { serializeAsciiJsonHeader } from "../../api/handlers/data";

let workDir = "";

beforeEach(() => {
  workDir = join(tmpdir(), `rikkahub-archive-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(workDir, { recursive: true });
});

afterEach(() => {
  if (workDir && existsSync(workDir)) {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe("path-safety: cross-platform traversal, Windows reserved names, topology, and RFC-3986 ASCII encoding", () => {
  test("blocks path traversal, absolute paths, drive letters, trailing dots/spaces, and Windows reserved device names", () => {
    const extractDir = join(workDir, "extract");
    mkdirSync(extractDir, { recursive: true });

    const malicious = [
      "",
      "/etc/passwd",
      "../secret.txt",
      "upload/../../secret.txt",
      "upload/./a.png",
      "upload//a.png",
      "C:evil.txt",
      "upload/stream:ads.txt",
      "upload/trailing-dot.",
      "upload/trailing-space ",
      "upload/bad\0null.png",
      "upload/NUL",
      "upload/con.png",
      "skills/lpt1/SKILL.md",
    ];
    for (const bad of malicious) {
      expect(() => resolveSafeExtractPath(extractDir, bad)).toThrow(ArchivePathError);
    }

    // 显式开启 sanitizeWindowsReserved 时，保留名安全加下划线落盘
    const sanitized = resolveSafeExtractPath(extractDir, "skills/aux/con.md", {
      sanitizeWindowsReserved: true,
    });
    expect(sanitized.relativePath).toBe("skills/_aux/_con.md");
  });

  test("blocks symlink directory escape inside target extraction root", () => {
    const extractDir = join(workDir, "extract-sym");
    const outsideDir = join(workDir, "outside");
    mkdirSync(extractDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const linkPath = join(extractDir, "skills");
    let symlinkCreated = false;
    try {
      symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      // Windows 未开启开发者模式且无管理员权限时可能拒绝创建符号链接
    }
    if (symlinkCreated) {
      expect(() => resolveSafeExtractPath(extractDir, "skills/my-skill/SKILL.md")).toThrow(ArchivePathError);
    }
  });

  test("enforces Android BackupManager flat-vs-nested folder topology", () => {
    expect(() => assertAndroidAttachmentTopology("settings.json")).not.toThrow();
    expect(() => assertAndroidAttachmentTopology("upload/att_1.png")).not.toThrow();
    expect(() => assertAndroidAttachmentTopology("fonts/HarmonyOS_Sans.ttf")).not.toThrow();
    expect(() => assertAndroidAttachmentTopology("skills/coder/scripts/run.py")).not.toThrow();
    expect(() => assertAndroidAttachmentTopology("media_creation/sess_1/node_2.png")).not.toThrow();
    expect(() => assertAndroidAttachmentTopology("pc-engine-uploads/pi/my-plugin.tgz")).not.toThrow();

    // P0-3④: fonts/ 与 upload/ 含子目录在手机端恢复必崩，必须在打包源头阻断
    expect(() => assertAndroidAttachmentTopology("fonts/nested/HarmonyOS.ttf")).toThrow(ArchivePathError);
    expect(() => assertAndroidAttachmentTopology("upload/2027/01/photo.png")).toThrow(ArchivePathError);
  });

  test("encodes upload filenames to pure RFC-3986 ASCII without % and generates domain copies", () => {
    expect(encodeSafeUploadFileName(1, "avatar_01.png", "image/png")).toBe("avatar_01.png");
    // 含 %、中文、#、空格一律净化为无 % 的纯 ASCII 名
    const pct = encodeSafeUploadFileName(42, "进度 100% 完成#2 (终版).webp", "image/webp");
    expect(pct).toBe("att_42_100_2.webp");
    expect(pct.includes("%")).toBe(false);

    // Windows 保留名也净化，绝不直出 NUL.png / CON.jpg
    expect(encodeSafeUploadFileName(7, "NUL.png", "image/png")).toBe("att_7_NUL.png");
    expect(encodeSafeUploadFileName(8, ".env", "text/plain")).toBe("att_8_env.txt");

    const used = new Set<string>();
    const n1 = allocateUniqueUploadName(10, "Report.PDF", "application/pdf", used);
    const n2 = allocateUniqueUploadName(11, "report.pdf", "application/pdf", used); // 大小写冲突
    expect(n1).toBe("Report.PDF");
    expect(n2).toBe("report_11.pdf");

    const copy1 = deriveDomainCopyUploadName(n1, 1, used);
    const copy2 = deriveDomainCopyUploadName(n1, 1, used); // 自动递增避让
    expect(copy1).toBe("Report_c1.pdf");
    expect(copy2).toBe("Report_c2.pdf");
  });
});

describe("zip-writer & zip-reader: streaming 32-bit / Zip64, CRC32, selective unpack & .NET interop", () => {
  test("writes and reads mixed STORE/DEFLATE, multi-chunk files, streams, UTF-8 names, and zero Bit-3 flags", async () => {
    const srcLargeDb = join(workDir, "source.db");
    const srcLargePng = join(workDir, "photo.png");
    const dbBytes = Buffer.alloc(700 * 1024);
    for (let i = 0; i < dbBytes.length; i += 1) dbBytes[i] = (i * 31) & 0xff; // 可高比压缩
    const pngBytes = randomBytes(600 * 1024); // 高熵不可压缩
    writeFileSync(srcLargeDb, dbBytes);
    writeFileSync(srcLargePng, pngBytes);

    const zipPath = join(workDir, "standard.zip");
    const writer = new ZipWriter(zipPath);
    writer.addJson("settings.json", { assistantId: "a1", hello: "世界" });
    writer.addJson("pc-backup.json", {
      version: 3,
      app: "RikkaHub PC",
      exportedAt: "2027-01-02T09:30:00.000Z",
      includedItems: ["DATABASE", "FILES"],
      state: { settings: {} },
    });
    writer.addBuffer("pc-extracted/empty.extracted.txt", Buffer.alloc(0));
    await writer.addFile("pc_conversations.db", srcLargeDb);
    await writer.addFile("upload/att_1.png", srcLargePng);

    const streamContent = Buffer.from("streamed markdown skill body — 支持中文与 Emoji 🚀\n".repeat(400), "utf8");
    const readable = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(streamContent.subarray(0, 1000));
        ctrl.enqueue(streamContent.subarray(1000));
        ctrl.close();
      },
    });
    await writer.addStream("skills/中文技能_v2/SKILL.md", readable, { sizeHint: streamContent.length });

    // 重复条目必须在写入期即报错拦截
    expect(() => writer.addText("settings.json", "{}")).toThrow(/Duplicate backup entry/);

    const finalized = writer.finalize();
    expect(finalized.entryCount).toBe(6);
    expect(finalized.size).toBeGreaterThan(600 * 1024);

    await withZipReader(zipPath, async (reader) => {
      expect(reader.isZip64).toBe(false);
      expect(reader.entryNames()).toEqual([
        "settings.json",
        "pc-backup.json",
        "pc-extracted/empty.extracted.txt",
        "pc_conversations.db",
        "upload/att_1.png",
        "skills/中文技能_v2/SKILL.md",
      ]);

      // 检验压缩策略与通用位标志（Bit 11 UTF-8 EFS = 1, Bit 3 Data Descriptor = 0）
      const pngMeta = reader.getEntry("upload/att_1.png")!;
      const dbMeta = reader.getEntry("pc_conversations.db")!;
      expect(pngMeta.compression).toBe(0);
      expect(dbMeta.compression).toBe(8);
      expect(dbMeta.compressedSize).toBeLessThan(dbMeta.uncompressedSize / 4);
      for (const entry of reader.entries()) {
        expect((entry.flags & 0x0800) !== 0).toBe(true);
        expect((entry.flags & 0x0008) === 0).toBe(true);
      }

      expect(JSON.parse(reader.readEntryText("settings.json"))).toEqual({
        assistantId: "a1",
        hello: "世界",
      });
      expect(reader.readEntryBytes("pc-extracted/empty.extracted.txt").length).toBe(0);
      expect(reader.readEntryBytes("skills/中文技能_v2/SKILL.md").equals(streamContent)).toBe(true);

      // 选择性解包：模拟 effectiveFiles = false，跳过全部媒体/技能目录
      const dbOnlyOut = join(workDir, "out-db-only");
      const sel = await reader.extractMatchingToDirectory(dbOnlyOut, {
        filter: (e) => !isFilesDomainEntry(e.name),
      });
      expect(sel.extractedCount).toBe(3);
      expect(existsSync(join(dbOnlyOut, "upload/att_1.png"))).toBe(false);
      expect(existsSync(join(dbOnlyOut, "skills"))).toBe(false);
      expect(readFileSync(join(dbOnlyOut, "pc_conversations.db")).equals(dbBytes)).toBe(true);
    });

    // Windows 平台额外使用系统原生 .NET ZipFile 双向互验兼容性
    if (process.platform === "win32") {
      const dotnetExtractDir = join(workDir, "dotnet-out");
      const psExtract = [
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${dotnetExtractDir.replace(/'/g, "''")}')`,
      ].join("; ");
      const res = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", psExtract]);
      expect(res.exitCode).toBe(0);
      expect(readFileSync(join(dotnetExtractDir, "upload", "att_1.png")).equals(pngBytes)).toBe(true);
      expect(readFileSync(join(dotnetExtractDir, "skills", "中文技能_v2", "SKILL.md")).equals(streamContent)).toBe(true);
    }
  });

  test("round-trips Zip64 headers (0x0001 extra + Zip64 EOCD + Locator) and passes .NET extraction", async () => {
    const zip64Path = join(workDir, "forced-zip64.zip");
    const payloadA = randomBytes(128 * 1024);
    const payloadB = Buffer.from("rikka-zip64-deflate-payload-".repeat(2000), "utf8");
    const srcA = join(workDir, "a.webp");
    writeFileSync(srcA, payloadA);

    const writer = new ZipWriter(zip64Path, { forceZip64: true });
    await writer.addFile("upload/a.webp", srcA);
    writer.addBuffer("settings.json", payloadB);
    writer.finalize();

    await withZipReader(zip64Path, async (reader) => {
      expect(reader.isZip64).toBe(true);
      expect(reader.readEntryBytes("settings.json").equals(payloadB)).toBe(true);
      const outA = join(workDir, "unzipped-a.webp");
      await reader.extractEntryToFile("upload/a.webp", outA);
      expect(readFileSync(outA).equals(payloadA)).toBe(true);
    });

    if (process.platform === "win32") {
      const dotnetZip64Out = join(workDir, "dotnet-zip64-out");
      const ps = [
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zip64Path.replace(/'/g, "''")}', '${dotnetZip64Out.replace(/'/g, "''")}')`,
      ].join("; ");
      const res = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps]);
      expect(res.exitCode).toBe(0);
      expect(readFileSync(join(dotnetZip64Out, "upload", "a.webp")).equals(payloadA)).toBe(true);
    }
  });

  test("detects bit-flip corruption via CRC32 and cleans up partial destination files", async () => {
    const zipPath = join(workDir, "tamper.zip");
    const writer = new ZipWriter(zipPath);
    writer.addBuffer("upload/raw.png", Buffer.from("0123456789ABCDEF".repeat(64), "utf8"));
    writer.finalize();

    // 篡改文件中间 1 个压缩/原始数据字节
    const rawZip = Buffer.from(readFileSync(zipPath));
    const idx = rawZip.indexOf("0123456789ABCDEF");
    expect(idx).toBeGreaterThan(20);
    rawZip[idx + 3] ^= 0xff;
    const tamperedPath = join(workDir, "tampered.zip");
    writeFileSync(tamperedPath, rawZip);

    await withZipReader(tamperedPath, async (reader) => {
      expect(() => reader.readEntryBytes("upload/raw.png")).toThrow(ArchiveCorruptError);
      const destFile = join(workDir, "should-not-remain.png");
      await expect(reader.extractEntryToFile("upload/raw.png", destFile)).rejects.toThrow(ArchiveCorruptError);
      expect(existsSync(destFile)).toBe(false);
    });
  });

  test("rejects duplicate normalized entries (e.g. backslash vs slash collision)", () => {
    const zipPath = join(workDir, "dup.zip");
    const writer = new ZipWriter(zipPath, { validateAndroidTopology: false });
    writer.addText("upload/a.png", "one");
    writer.addText("upload/b.png", "two");
    writer.finalize();

    // 将第二条的名字 upload/b.png 在二进制中改成 upload\a.png（等长字节替换）
    const buf = Buffer.from(readFileSync(zipPath));
    let replaced = 0;
    const needle = Buffer.from("upload/b.png", "utf8");
    const patch = Buffer.from("upload\\a.png", "utf8");
    let pos = 0;
    while ((pos = buf.indexOf(needle, pos)) !== -1) {
      patch.copy(buf, pos);
      pos += patch.length;
      replaced += 1;
    }
    expect(replaced).toBe(2); // Local header + Central directory
    const dupPath = join(workDir, "dup-patched.zip");
    writeFileSync(dupPath, buf);

    expect(() => new ZipReader(dupPath)).toThrow(/Duplicate backup entry: upload\/a\.png/);
  });
});

describe("inspect.ts: archive format classification, legacy JSON rejection, and zero-memory tail probe", () => {
  test("classifies PC v3, PC v2, and Android v36 archives and rejects legacy pre-v1.5.0 JSON", async () => {
    // 1. Pre-v1.5.0 JSON (with BOM) -> friendly legacy_json_unsupported error
    const legacyJsonPath = join(workDir, "old.json");
    writeFileSync(legacyJsonPath, "\uFEFF  {\"version\": 1, \"settings\": {}}");
    try {
      await inspectBackupArchive(legacyJsonPath);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidBackupArchiveError);
      expect((err as InvalidBackupArchiveError).code).toBe("legacy_json_unsupported");
    }

    // 2. Non-RikkaHub random ZIP -> not_a_rikkahub_backup
    const unrelatedZip = join(workDir, "unrelated.zip");
    const w0 = new ZipWriter(unrelatedZip);
    w0.addText("readme.txt", "hello");
    w0.finalize();
    try {
      await inspectBackupArchive(unrelatedZip);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidBackupArchiveError);
      expect((err as InvalidBackupArchiveError).code).toBe("not_a_rikkahub_backup");
    }

    // 3. PC v3 DB-only archive + zero-memory tail slice probe
    const pcDbZip = join(workDir, "pc-db.zip");
    const w1 = new ZipWriter(pcDbZip);
    w1.addJson("settings.json", { assistantId: "a1" });
    w1.addJson("pc-backup.json", {
      version: 3,
      app: "RikkaHub PC",
      exportedAt: "2027-01-02T10:00:00.000Z",
      includedItems: ["DATABASE"],
      state: { settings: {} },
    });
    w1.addBuffer("pc_conversations.db", Buffer.from("SQLite format 3\0dummy"));
    w1.finalize();

    const pcInfo = await inspectBackupArchive(pcDbZip);
    expect(pcInfo.format).toBe("pc-zip");
    expect(pcInfo.pcManifestVersion).toBe(3);
    expect(pcInfo.exportedAt).toBe("2027-01-02T10:00:00.000Z");
    expect(pcInfo.includedItems).toEqual(["DATABASE"]);
    expect(pcInfo.hasDatabase).toBe(true);
    expect(pcInfo.hasFiles).toBe(false);

    // 4. Android archive with media_creation/ only (settings + files) + tail slice probe
    const appFilesZip = join(workDir, "app-files.zip");
    const w2 = new ZipWriter(appFilesZip);
    w2.addBuffer("media_creation/s1/gen.png", randomBytes(200 * 1024));
    w2.addJson("settings.json", { assistantId: "a1" });
    w2.finalize();

    const rawBytes = readFileSync(appFilesZip);
    const head4 = rawBytes.subarray(0, 4);
    const tail8k = rawBytes.subarray(rawBytes.length - 8192);
    const tailInspection = inspectCentralDirectorySlice(head4, tail8k, rawBytes.length);
    expect(tailInspection).not.toBeNull();
    expect(tailInspection!.format).toBe("android-zip");
    expect(tailInspection!.hasDatabase).toBe(false);
    expect(tailInspection!.hasFiles).toBe(true);
    expect(tailInspection!.includedItems).toEqual(["FILES"]);

    // 5. Tiny tail window smaller than Central Directory returns exact CD coordinates for 2nd-pass Range fetch
    const tinyTail = rawBytes.subarray(rawBytes.length - 30); // 仅够 EOCD，不含完整 CD
    const partialProbe = probeCentralDirectoryTail(head4, tinyTail, rawBytes.length);
    expect(partialProbe.complete).toBe(false);
    if (!partialProbe.complete) {
      expect(partialProbe.entryCount).toBe(2);
      expect(partialProbe.centralDirSize).toBeGreaterThan(46);
    }
  });
});

describe("remote-storage.ts: S3 & WebDAV streaming, bucket root, XML unescaping, Range probe, and idle watchdog", () => {
  test("unescapeXmlEntities decodes XML entities in a single pass without collapsing double spaces", () => {
    expect(unescapeXmlEntities("team/a&amp;b  c&#38;d&#x2B;e&apos;&quot;&lt;&gt;.zip")).toBe(
      "team/a&b  c&d+e'\"<>.zip",
    );
    // 单遍安全解码：&amp;lt; 必须解码为字面量 &lt; 而非二次解码成 <
    expect(unescapeXmlEntities("foo&amp;lt;bar")).toBe("foo&lt;bar");
  });

  test("S3 bucket root (path='') & custom path: ListObjectsV2 pagination, XML decoding, upload, Range probe, download, delete", async () => {
    const sampleZip = join(workDir, "cloud-sample.zip");
    const zw = new ZipWriter(sampleZip);
    zw.addBuffer("upload/big.png", randomBytes(220 * 1024));
    zw.addJson("settings.json", { ok: true });
    zw.addJson("pc-backup.json", {
      version: 3,
      app: "RikkaHub PC",
      includedItems: ["FILES"],
      state: { settings: {} },
    });
    zw.finalize();

    const objects = new Map<string, { data: Buffer; lastModified: string }>();

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        // pathStyle URL: /<bucket>/<key...>
        const prefix = "/my-bucket";
        if (!url.pathname.startsWith(prefix)) {
          return new Response("NoSuchBucket", { status: 404 });
        }
        const rawKey = decodeURIComponent(url.pathname.slice(prefix.length).replace(/^\/+/, ""));

        if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
          const listPrefix = url.searchParams.get("prefix") ?? "";
          const token = url.searchParams.get("continuation-token");
          const matchingKeys = [...objects.keys()].filter((k) => k.startsWith(listPrefix)).sort();
          const pageSize = 2;
          const startIdx = token ? Number.parseInt(token.replace("tok&", ""), 10) : 0;
          const slice = matchingKeys.slice(startIdx, startIdx + pageSize);
          const nextIdx = startIdx + pageSize;
          const isTruncated = nextIdx < matchingKeys.length;
          const escapeXml = (s: string) =>
            s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

          const contentsXml = slice
            .map((k) => {
              const obj = objects.get(k)!;
              return `<Contents><Key>${escapeXml(k)}</Key><Size>${obj.data.length}</Size><LastModified>${obj.lastModified}</LastModified></Contents>`;
            })
            .join("");
          const xml =
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>` +
            `<IsTruncated>${isTruncated}</IsTruncated>` +
            (isTruncated ? `<NextContinuationToken>${escapeXml(`tok&${nextIdx}`)}</NextContinuationToken>` : "") +
            contentsXml +
            `</ListBucketResult>`;
          return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
        }

        if (req.method === "PUT") {
          const buf = Buffer.from(await req.arrayBuffer());
          objects.set(rawKey, { data: buf, lastModified: "2027-01-02T10:00:00Z" });
          return new Response("", { status: 200 });
        }

        if (req.method === "GET" && rawKey) {
          const obj = objects.get(rawKey);
          if (!obj) return new Response("NoSuchKey", { status: 404 });
          const range = req.headers.get("range");
          if (range) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);
            if (m) {
              const start = Number(m[1]);
              const end = Math.min(obj.data.length - 1, Number(m[2]));
              const sub = obj.data.subarray(start, end + 1);
              return new Response(new Uint8Array(sub), {
                status: 206,
                headers: {
                  "Content-Length": String(sub.length),
                  "Content-Range": `bytes ${start}-${end}/${obj.data.length}`,
                },
              });
            }
          }
          return new Response(new Uint8Array(obj.data), {
            status: 200,
            headers: { "Content-Length": String(obj.data.length) },
          });
        }

        if (req.method === "DELETE" && rawKey) {
          objects.delete(rawKey);
          return new Response("", { status: 204 });
        }

        return new Response("BadRequest", { status: 400 });
      },
    });

    try {
      const rootConfig: S3Config = {
        endpoint: `http://127.0.0.1:${server.port}`,
        accessKeyId: "test-ak",
        secretAccessKey: "test-sk",
        bucket: "my-bucket",
        region: "auto",
        pathStyle: true,
        path: "", // 存储桶根目录！
        items: ["DATABASE", "FILES"],
      };

      await s3TestConnection(rootConfig);

      // 上传到桶根，并预置带 & 和双空格的备份名 + 其他子目录干扰文件
      const backupName = makeCloudBackupFileName(new Date("2027-01-02T09:00:00Z"));
      expect(backupName.startsWith("backup_")).toBe(true);
      expect(backupName.endsWith(".zip")).toBe(true);

      const upRes = await s3UploadFile(rootConfig, backupName, sampleZip);
      expect(upRes.key).toBe(backupName); // 无前缀斜杠

      objects.set("backup_2027-01-02_a&b  extra.zip", {
        data: readFileSync(sampleZip),
        lastModified: "2027-01-02T11:00:00Z",
      });
      objects.set("rikkahub_backups/backup_in_subdir.zip", {
        data: Buffer.from("sub"),
        lastModified: "2027-01-02T12:00:00Z",
      });
      objects.set("legacy_json/backup_old.json", {
        data: Buffer.from("{}"),
        lastModified: "2027-01-02T12:00:00Z",
      });

      // 桶根列表只列出根目录的 2 个 .zip，跨页反转义 NextContinuationToken ("tok&2") 与文件名中的 "&" + 双空格
      const rootList = await s3ListBackups(rootConfig);
      expect(rootList.map((i) => i.displayName)).toEqual([
        "backup_2027-01-02_a&b  extra.zip",
        backupName,
      ]);

      // HTTP Range 零内存远端探针：无需全量下载 220KB 即可识别 pc-zip + ["FILES"]
      const probed = await s3ProbeArchive(rootConfig, backupName, upRes.size);
      expect(probed).not.toBeNull();
      expect(probed!.format).toBe("pc-zip");
      expect(probed!.hasFiles).toBe(true);
      expect(probed!.hasDatabase).toBe(false);

      // 下载并校验字节恒等
      const downloadedPath = join(workDir, "s3-downloaded.zip");
      const dl = await s3DownloadToFile(rootConfig, "backup_2027-01-02_a&b  extra.zip", downloadedPath);
      expect(dl.size).toBe(upRes.size);
      expect(readFileSync(downloadedPath).equals(readFileSync(sampleZip))).toBe(true);

      // 删除并阻断跨目录逃逸
      expect(() => resolveS3BackupKey(rootConfig, "../evil.zip")).toThrow();
      await s3DeleteBackup(rootConfig, backupName);
      const afterDel = await s3ListBackups(rootConfig);
      expect(afterDel.map((i) => i.displayName)).toEqual(["backup_2027-01-02_a&b  extra.zip"]);
    } finally {
      await server.stop(true);
    }
  });

  test("WebDAV multi-level MKCOL auto-creation, upload, list, Range probe, download, and delete", async () => {
    const sampleZip = join(workDir, "dav-sample.zip");
    const zw = new ZipWriter(sampleZip);
    zw.addJson("settings.json", { launchCount: 1 });
    zw.addBuffer("rikka_hub.db", Buffer.from("SQLite format 3\0room36"));
    zw.finalize();

    const collections = new Set<string>(["/dav"]);
    const files = new Map<string, Buffer>();

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const pathname = new URL(req.url).pathname.replace(/\/+$/, "") || "/";
        if (req.method === "PROPFIND") {
          if (!collections.has(pathname)) return new Response("Not Found", { status: 404 });
          const depth = req.headers.get("depth") ?? "0";
          let itemsXml = `<D:response><D:href>${pathname}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>`;
          if (depth === "1") {
            for (const [filePath, buf] of files.entries()) {
              const parent = filePath.slice(0, filePath.lastIndexOf("/"));
              const name = filePath.slice(filePath.lastIndexOf("/") + 1);
              if (parent === pathname) {
                itemsXml +=
                  `<D:response><D:href>${pathname}/${encodeURIComponent(name)}</D:href>` +
                  `<D:propstat><D:prop><D:displayname>${name}</D:displayname>` +
                  `<D:getcontentlength>${buf.length}</D:getcontentlength>` +
                  `<D:getlastmodified>Fri, 02 Jan 2027 10:00:00 GMT</D:getlastmodified>` +
                  `<D:resourcetype/></D:prop></D:propstat></D:response>`;
              }
            }
          }
          return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${itemsXml}</D:multistatus>`, {
            status: 207,
          });
        }
        if (req.method === "MKCOL") {
          if (collections.has(pathname)) return new Response("Exists", { status: 405 });
          const parent = pathname.slice(0, pathname.lastIndexOf("/")) || "/";
          if (!collections.has(parent)) return new Response("Parent missing", { status: 409 });
          collections.add(pathname);
          return new Response("", { status: 201 });
        }
        if (req.method === "PUT") {
          const parent = pathname.slice(0, pathname.lastIndexOf("/"));
          if (!collections.has(parent)) return new Response("Parent missing", { status: 409 });
          files.set(pathname, Buffer.from(await req.arrayBuffer()));
          return new Response("", { status: 201 });
        }
        if (req.method === "GET") {
          const data = files.get(pathname);
          if (!data) return new Response("Not Found", { status: 404 });
          const range = req.headers.get("range");
          if (range) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);
            if (m) {
              const s = Number(m[1]);
              const e = Math.min(data.length - 1, Number(m[2]));
              const sub = data.subarray(s, e + 1);
              return new Response(new Uint8Array(sub), { status: 206, headers: { "Content-Length": String(sub.length) } });
            }
          }
          return new Response(new Uint8Array(data), { status: 200, headers: { "Content-Length": String(data.length) } });
        }
        if (req.method === "DELETE") {
          files.delete(pathname);
          return new Response("", { status: 204 });
        }
        return new Response("Unsupported", { status: 405 });
      },
    });

    try {
      const davConfig: WebDavConfig = {
        url: `http://127.0.0.1:${server.port}/dav/`,
        username: "alice",
        password: "secret",
        path: "nested/team/pc",
        items: ["DATABASE"],
      };
      expect(webDavBuildUrl({ url: davConfig.url, path: "" })).toBe(`http://127.0.0.1:${server.port}/dav`);

      // 多级不存在目录首次上传应自动从 409 回退逐级 MKCOL 并成功上传
      const fileName = "backup_2027-01-02_18-00-00.zip";
      const up = await webDavUploadFile(davConfig, fileName, sampleZip);
      expect(up.fileName).toBe(fileName);

      // 放入一个旧 .json 文件验证列表已按决策 5 仅展示合法 .zip 备份
      files.set("/dav/nested/team/pc/backup_legacy.json", Buffer.from("{}"));

      const list = await webDavListBackups(davConfig);
      expect(list.map((i) => i.displayName)).toEqual([fileName]);

      const probed = await webDavProbeArchive(davConfig, fileName, up.size);
      expect(probed?.format).toBe("android-zip");
      expect(probed?.hasDatabase).toBe(true);
      expect(probed?.hasFiles).toBe(false);

      const dlPath = join(workDir, "dav-dl.zip");
      await webDavDownloadToFile(davConfig, fileName, dlPath);
      expect(readFileSync(dlPath).equals(readFileSync(sampleZip))).toBe(true);

      await webDavDeleteBackup(davConfig, fileName);
      expect(await webDavListBackups(davConfig)).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("idle timeout watchdog aborts stalled download stream while allowing active slow multi-chunk stream", async () => {
    const davConfig: WebDavConfig = {
      url: "https://dav.example.test",
      username: "",
      password: "",
      path: "",
      items: ["DATABASE", "FILES"],
    };

    // 1. 半开挂死流：首块发完后永久沉默 → 触发 StreamIdleTimeoutError 并自动删除残缺临时文件
    const stalledFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
          signal?.addEventListener("abort", () => {
            try { ctrl.error(signal.reason ?? new Error("aborted")); } catch { /* ignore */ }
          });
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Length": "1024" } });
    };

    const stalledDest = join(workDir, "stalled.zip");
    await expect(
      webDavDownloadToFile(davConfig, "backup_1.zip", stalledDest, {
        fetchImpl: stalledFetch,
        idleTimeoutMs: 50,
      }),
    ).rejects.toBeInstanceOf(StreamIdleTimeoutError);
    expect(existsSync(stalledDest)).toBe(false);

    // 2. 慢速持续传输流：总耗时 ~100ms 超过单次 idleTimeoutMs (65ms)，但每 20ms 有字节流动 → 正常完成永不误杀！
    const slowHealthyFetch = async (): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          for (let i = 0; i < 5; i += 1) {
            await Bun.sleep(20);
            ctrl.enqueue(Buffer.from(`chunk-${i};`));
          }
          ctrl.close();
        },
      });
      return new Response(body, { status: 200 });
    };

    const healthyDest = join(workDir, "healthy.zip");
    const res = await webDavDownloadToFile(davConfig, "backup_2.zip", healthyDest, {
      fetchImpl: slowHealthyFetch,
      idleTimeoutMs: 65,
    });
    expect(res.size).toBe(40);
    expect(readFileSync(healthyDest, "utf8")).toBe("chunk-0;chunk-1;chunk-2;chunk-3;chunk-4;");
  });

  test("审查回归：中文 X-Export-Warnings 响应头转义、>256KB 损坏 DEFLATE 无 unhandledRejection、0 附件全量包预检与 OSS 虚拟主机签名", async () => {
    // 1. 中文告警转纯 ASCII \uXXXX JSON Header，WHATWG Response 构造零崩溃且 JSON.parse 原样还原
    const rawWarnings = ["1 个历史附件源文件在本地已缺失，已跳过", "降级 2 个仅桌面端部件"];
    const asciiHeader = serializeAsciiJsonHeader(rawWarnings);
    expect(/^[\x20-\x7e]+$/.test(asciiHeader)).toBe(true);
    const resp = new Response("ok", { headers: { "X-Export-Warnings": asciiHeader } });
    expect(JSON.parse(resp.headers.get("X-Export-Warnings")!)).toEqual(rawWarnings);

    // 2. >256 KiB 损坏 DEFLATE 流在 extractEntryToFile 中干净抛 ArchiveCorruptError，零 unhandledRejection
    const corruptDeflateZip = join(workDir, "corrupt-big-deflate.zip");
    const zw = new ZipWriter(corruptDeflateZip);
    const compressible = Buffer.alloc(600 * 1024, 0x41);
    zw.addBuffer("large.txt", compressible, { compression: "deflate" });
    zw.finalize();

    const zipBuf = Buffer.from(readFileSync(corruptDeflateZip));
    // 破坏 Local Header 之后的 DEFLATE 压缩载荷首部字节
    zipBuf[60] ^= 0xff;
    zipBuf[61] ^= 0xff;
    zipBuf[62] ^= 0xff;
    writeFileSync(corruptDeflateZip, zipBuf);

    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        withZipReader(corruptDeflateZip, (reader) =>
          reader.extractEntryToFile("large.txt", join(workDir, "out-corrupt.txt")),
        ),
      ).rejects.toBeInstanceOf(ArchiveCorruptError);
      await Bun.sleep(20);
      expect(unhandled).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 3. 0 附件全量 PC v3 备份（includedItems: ["DATABASE", "FILES"]，无 upload/* 条目）尾块预检精确识别 hasFiles=true
    const cleanFullPcZip = join(workDir, "clean-full-pc.zip");
    const zwClean = new ZipWriter(cleanFullPcZip);
    zwClean.addJson("pc-backup.json", {
      version: 3,
      app: "RikkaHub PC",
      exportedAt: "2027-01-02T12:00:00.000Z",
      includedItems: ["DATABASE", "FILES"],
      state: { settings: {} },
    });
    zwClean.addBuffer("pc_conversations.db", Buffer.from("SQLite format 3\0dummy"));
    zwClean.addJson("settings.json", {});
    zwClean.finalize();

    const cleanBytes = readFileSync(cleanFullPcZip);
    const probedSinglePass = probeCentralDirectoryTail(
      cleanBytes.subarray(0, Math.min(65536, cleanBytes.length)),
      cleanBytes,
      cleanBytes.length,
    );
    expect(probedSinglePass.complete).toBe(true);
    if (probedSinglePass.complete) {
      expect(probedSinglePass.inspection.hasDatabase).toBe(true);
      expect(probedSinglePass.inspection.hasFiles).toBe(true);
      expect(probedSinglePass.inspection.includedItems).toEqual(["DATABASE", "FILES"]);
      expect(probedSinglePass.inspection.pcManifestVersion).toBe(3);
    }

    // 4. 阿里云 OSS / 腾讯云 COS 已带 `<bucket>.` 前缀的虚拟主机 Endpoint 不重复拼接 `my-bucket.my-bucket.`，且自动 trim 凭据空格
    const signed = s3SignRequest(
      {
        endpoint: "https://my-bucket.oss-cn-hangzhou.aliyuncs.com",
        region: "cn-hangzhou",
        bucket: "  my-bucket  ",
        accessKeyId: "  ak-test  ",
        secretAccessKey: "  sk-test  ",
        pathStyle: false,
        path: "backups",
        items: ["DATABASE", "FILES"],
      },
      "GET",
      "backups/backup_1.zip",
      {},
      Buffer.alloc(0),
    );
    expect(signed.requestUrl).toBe(
      "https://my-bucket.oss-cn-hangzhou.aliyuncs.com/backups/backup_1.zip",
    );
    expect(signed.headers.host).toBe("my-bucket.oss-cn-hangzhou.aliyuncs.com");
    expect(signed.headers.Authorization).toContain("Credential=ak-test/");
  });

  test("Adversarial preflight gate: rejects unrelated ZIPs, empty upload/ dirs, third-party settings.json, uninitialized APP settings, and broken pc-backup.json in dual-track ZIPs", async () => {
    const makeZip = (name: string, populate: (zw: ZipWriter) => void): string => {
      const p = join(workDir, name);
      const zw = new ZipWriter(p);
      populate(zw);
      zw.finalize();
      return p;
    };

    const probeBoth = async (zipPath: string) => {
      const inspected = await inspectBackupArchive(zipPath);
      const raw = readFileSync(zipPath);
      const tail = probeCentralDirectoryTail(
        raw.subarray(0, Math.min(65536, raw.length)),
        raw,
        raw.length,
      );
      expect(tail.complete).toBe(true);
      return inspected;
    };

    // 1. 普通无关 ZIP
    const noteZip = makeZip("unrelated-note.zip", (zw) => zw.addText("note.txt", "hello"));
    await expect(inspectBackupArchive(noteZip)).rejects.toMatchObject({
      code: "not_a_rikkahub_backup",
    });

    // 2. 非对象 settings.json ([])
    const arraySettingsZip = makeZip("array-settings.zip", (zw) =>
      zw.addText("settings.json", "[]"),
    );
    await expect(inspectBackupArchive(arraySettingsZip)).rejects.toMatchObject({
      code: "invalid_backup_settings",
    });

    // 3. 未初始化的 APP settings.json (init: true，对齐 BackupManager.kt:150)
    const uninitSettingsZip = makeZip("uninit-settings.zip", (zw) =>
      zw.addJson("settings.json", { init: true, launchCount: 0 }),
    );
    await expect(inspectBackupArchive(uninitSettingsZip)).rejects.toMatchObject({
      code: "invalid_backup_settings",
    });

    // 4. 第三方软件同名 settings.json（即使同时含 upload/ 目录也必须在预检期拒绝）
    const thirdPartyZip = makeZip("third-party-app.zip", (zw) => {
      zw.addJson("settings.json", { unrelatedApp: true, windowZoom: 1.2 });
      zw.addText("upload/logo.txt", "not rikkahub");
    });
    await expect(inspectBackupArchive(thirdPartyZip)).rejects.toMatchObject({
      code: "not_a_rikkahub_backup",
    });
    const thirdPartyBytes = readFileSync(thirdPartyZip);
    expect(() =>
      probeCentralDirectoryTail(thirdPartyBytes, thirdPartyBytes, thirdPartyBytes.length),
    ).toThrow(/settings\.json/);

    // 5. 双轨包中 pc-backup.json 缺失 settings 或语法损坏时，绝不静默退化为 android-zip
    const brokenDualEmptyObj = makeZip("broken-dual-empty.zip", (zw) => {
      zw.addText("pc-backup.json", "{}");
      zw.addJson("settings.json", { enableSuggestion: false });
    });
    await expect(inspectBackupArchive(brokenDualEmptyObj)).rejects.toMatchObject({
      code: "invalid_backup_settings",
    });
    const brokenDualSyntax = makeZip("broken-dual-syntax.zip", (zw) => {
      zw.addText("pc-backup.json", "{");
      zw.addJson("settings.json", { enableSuggestion: false });
    });
    await expect(inspectBackupArchive(brokenDualSyntax)).rejects.toMatchObject({
      code: "invalid_backup_settings",
    });

    // 6. 合法独立 Android settings.json（含任意已知 Settings.kt 属性或 launchCount）正常通过双通道预检
    const validAppOnly = makeZip("valid-app-only.zip", (zw) => {
      zw.addJson("settings.json", { customThemes: [{ id: "t1" }] });
    });
    const appInspected = await probeBoth(validAppOnly);
    expect(appInspected.format).toBe("android-zip");
    expect(appInspected.hasSettings).toBe(true);
  });
});
