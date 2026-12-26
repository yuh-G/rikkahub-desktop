import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildZip, type TestZipEntry } from "../test-utils/build-zip";
import { waitForServerReady } from "../test-utils/e2e-server";

test("未知 ZIP 不触发恢复；桌面备份优先，安卓仅设置、空会话库和附件仍可单独恢复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rkh-zip-source-"));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "server.ts"), "--port", "18255", "--no-open"], {
    env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dir, RIKKAHUB_ANALYTICS: "0" },
    stdout: "pipe", stderr: "pipe",
  });
  try {
    const base = "http://127.0.0.1:" + await waitForServerReady(proc);
    async function upload(...entries: TestZipEntry[]) {
      const res = await fetch(base + "/api/data/import", {
        method: "POST", headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(buildZip(entries)),
      });
      const body = await res.json() as { source?: string; error?: string; errorCode?: string; warnings?: string[] };
      return { http: res.status, ...body };
    }

    const snapshot = join(dir, "state.json.pre-import.bak");
    writeFileSync(snapshot, "keep-me");
    for (const entry of [
      { name: "note.txt", data: "hello" },
      { name: "upload/", data: "" },
      { name: "settings.json", data: "[]" },
      { name: "settings.json", data: '{"unrelatedApp":true}' },
      { name: "rikka_hub.db", data: "not SQLite" },
    ]) {
      const invalid = await upload(entry);
      expect(invalid.http).toBe(400);
      expect(invalid.error).toBeTruthy();
      expect(invalid.errorCode).toMatch(/^backup_/);
      expect(readFileSync(snapshot, "utf8")).toBe("keep-me");
    }

    const onlyApp = await upload({ name: "settings.json", data: JSON.stringify({ customThemes: [{ id: "old" }] }) });
    expect(onlyApp.source).toBe("android-zip");
    const mobile = { name: "settings.json", data: JSON.stringify({ enableSuggestion: false }) };
    const desktop = { name: "pc-backup.json", data: JSON.stringify({ state: { settings: { webPasswordHash: "" } } }) };
    expect((await upload({ ...desktop, data: "{}" }, mobile)).errorCode).toBe("backup_invalid_settings");
    expect((await upload({ ...desktop, data: "{" }, mobile)).errorCode).toBe("backup_invalid_settings");
    const pc = await upload(desktop, mobile);
    expect(pc.source).toBe("pc-zip");
    expect(pc).not.toHaveProperty("settings.webPasswordHash");
    expect((await upload(mobile)).source).toBe("android-zip");

    const db = new Database(":memory:");
    db.exec("CREATE TABLE ConversationEntity(id TEXT); CREATE TABLE message_node(conversation_id TEXT, node_index INTEGER, messages TEXT)");
    const empty = Buffer.from(db.serialize());
    db.close();
    const onlyDb = await upload({ name: "rikka_hub.db", data: empty });
    expect(onlyDb.source).toBe("android-zip");
    expect(onlyDb.warnings).toEqual([]);

    const attachment = { name: "upload/doc.txt", data: "same" };
    expect((await upload(attachment)).source).toBe("android-zip");
    const duplicate = await upload(attachment);
    expect(duplicate.http).toBe(200);
    expect(duplicate.warnings?.length).toBe(1);

    // 老 JSON 不返回 ZIP 摘要，也不能把恢复的认证字段带回浏览器。
    const legacy = await fetch(base + "/api/data/import", {
      method: "POST", headers: { "Content-Type": "application/octet-stream" },
      body: JSON.stringify({ state: { settings: { webPasswordHash: "test-only" } } }),
    });
    const result = await legacy.json();
    expect(result).toMatchObject({ status: "imported", source: "pc-json" });
    expect(result).not.toHaveProperty("summary");
    expect(result).not.toHaveProperty("settings.webPasswordHash");
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 60_000);

test("云端下载到普通 ZIP 时不终止生成、不发布恢复报告", async () => {
  const { defaultState } = await import("../app-config/defaults");
  const { generating } = await import("../conversations/generation-state");
  const store = await import("../persistence/json-store");
  const { streamResponseToTempAndRestore } = await import("./import");
  const prior = store.state;
  const local = defaultState();
  const controller = new AbortController();
  const id = Bun.randomUUIDv7();
  store.setState(local);
  generating.set(id, controller);
  try {
    const zip = buildZip([{ name: "note.txt", data: "unrelated" }]);
    const result = streamResponseToTempAndRestore(new Response(new Uint8Array(zip)), "backup.zip");
    await expect(result).rejects.toMatchObject({ errorCode: "backup_unknown_zip" });
    expect(controller.signal.aborted).toBe(false);
    expect(generating.get(id)).toBe(controller);
    expect(store.state).toBe(local);
    expect(store.state.settings.lastRestoreReport).toBeUndefined();
  } finally {
    generating.delete(id);
    store.setState(prior);
  }
}, 30_000);
