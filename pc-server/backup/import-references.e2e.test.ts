// 恢复的边界是“会话是否被替换”。保留的本地消息必须继续用原 URL 取回原字节。
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildZip } from "../test-utils/build-zip";
import { waitForServerReady } from "../test-utils/e2e-server";

const link = "/api/files/1/content";
const metadata = { id: 1, fileName: "source.txt", mime: "text/plain", size: 9 };
const file = (s: string) => ({ id: 1, originalName: "source.txt", data: Buffer.from(s).toString("base64") });
const part = { type: "document", url: link, metadata: { fileId: 1 } };
const node = { id: "node", selectIndex: 0, messages: [{ id: "msg", role: "USER", parts: [part] }] };
const local = { id: "keep", assistantId: "a", title: "keep", messages: [node], createAt: 1, updateAt: 1 };

test("保留本地会话时，老 JSON、仅设置 ZIP 和读库降级都不应让附件串号或失效", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rkh-keep-links-"));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "server.ts"), "--port", "18254", "--no-open"], {
    env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
    stdout: "pipe", stderr: "pipe",
  });
  try {
    const base = "http://127.0.0.1:" + await waitForServerReady(proc);
    async function restore(body: string | Buffer) {
      const res = await fetch(base + "/api/data/import", {
        method: "POST", headers: { "Content-Type": "application/octet-stream" },
        body: typeof body === "string" ? body : new Uint8Array(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as { warnings: string[]; settings: { displaySetting: { userAvatar: { url: string } } } };
    }
    async function expectBytes(path: string, bytes: string) {
      const res = await fetch(base + path);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(bytes);
    }
    async function expectOriginal(options: { renumbered?: boolean } = {}) {
      const res = await fetch(base + "/api/conversations/keep");
      expect(res.status).toBe(200);
      const conv = await res.json() as { messages: (typeof node)[] };
      expect(conv.messages).toHaveLength(1);
      const part = conv.messages[0].messages[0].parts[0];
      if (options.renumbered) expect(part.url).not.toBe(link);
      else expect(part.url).toBe(link);
      expect("/api/files/" + part.metadata.fileId + "/content").toBe(part.url);
      await expectBytes(part.url, "old-local");
    }
    await restore(JSON.stringify({
      state: { settings: {}, conversations: [local], files: [metadata] }, files: [file("old-local")],
    }));
    await expectOriginal();

    const settings = { displaySetting: { userAvatar: { type: "url", url: link } } };
    const imported = await restore(JSON.stringify({
      state: { settings, files: [metadata] }, files: [file("new-other")],
    }));
    await expectOriginal();
    const avatar = imported.settings.displaySetting.userAvatar.url;
    expect(avatar).not.toBe(link);
    await expectBytes(avatar, "new-other");

    const manifest = { name: "pc-backup.json", data: JSON.stringify({ state: { settings, files: [metadata] } }) };
    const partial = await restore(buildZip([manifest]));
    await expectOriginal();
    // 没带头像字节，不能让新头像碰巧用到本机的同号文件。
    const missing = partial.settings.displaySetting.userAvatar.url;
    expect((await fetch(base + missing)).status).toBe(404);
    const form = new FormData();
    form.append("files", new File(["later"], "later.txt", { type: "text/plain" }));
    const uploaded = await fetch(base + "/api/files/upload", { method: "POST", body: form });
    expect(uploaded.status).toBe(200);
    expect((await fetch(base + missing)).status).toBe(404);
    await expectOriginal();

    const degraded = await restore(buildZip([
      manifest,
      { name: "pc_conversations.db", data: "not a sqlite database" },
      { name: "upload/source.txt", data: "other-zip" },
      { name: "upload/chat-only.txt", data: "orphan" },
    ]));
    expect(degraded.warnings.some((warning) => warning.includes("降级"))).toBe(true);
    await expectOriginal();
    await expectBytes(degraded.settings.displaySetting.userAvatar.url, "other-zip");
    expect(readdirSync(join(dataDir, "files")).some((name) => name.endsWith(".txt") &&
      readFileSync(join(dataDir, "files", name), "utf8") === "orphan")).toBe(false);

    // 完整备份仍替换会话。消息正文链接、附件解析进度使用的 metadata.fileId 必须一起更新。
    const exported = await fetch(base + "/api/data/export");
    expect(exported.status).toBe(200);
    await restore(Buffer.from(await exported.arrayBuffer()));
    await expectOriginal({ renumbered: true });

    // 显式空数组仍为替换，直接查原会话，防止助手筛选掩盖残留记录。
    await restore(JSON.stringify({ state: { settings: {}, conversations: [] } }));
    expect((await fetch(base + "/api/conversations/keep")).status).toBe(404);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 60_000);
