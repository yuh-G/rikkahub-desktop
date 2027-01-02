// 全面审查 5-1(P0) + 5-6 + 产品决策5 端到端回归:
//   1) APP 合并恢复绝不覆写本机既有 files/1.png,新附件走 nextFileIdSafeFloor 新 ID 与 restored-* 路径;
//   2) PC 仅恢复 [DATABASE](不含 FILES)时绝不串号劫持本机 files/1.png;
//   3) 导入前留有 state.json.pre-import.bak 快照;
//   4) v1.5.0 之前已退役的裸 .json 备份上传明确返回 HTTP 400(code: "legacy_json_unsupported")。
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildZip } from "../test-utils/build-zip";

const serverEntry = join(import.meta.dir, "..", "server.ts");

describe("备份恢复附件 ID 隔离(5-1)、导入前快照(5-6)与退役裸 JSON 拦截(决策5)", () => {
  test("退役裸 JSON 返回 400;APP 合并导入与 PC 选择性导入均不覆写/不劫持本机 files/1.png,且快照落盘", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-import-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18250", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;

      // 0) 决策 5:上传已退役的 v1.5.0 前单文件 JSON 备份必须明确返回 400 legacy_json_unsupported
      const legacyForm = new FormData();
      legacyForm.append(
        "file",
        new File([JSON.stringify({ state: { settings: {} } })], "backup.json", {
          type: "application/json",
        }),
      );
      const legacyRes = await fetch(`${base}/api/data/import`, { method: "POST", body: legacyForm });
      expect(legacyRes.status).toBe(400);
      const legacyBody = (await legacyRes.json()) as { code?: string };
      expect(legacyBody.code).toBe("legacy_json_unsupported");

      // 1) 上传本机附件 → 全新安装分配 id=1,落盘 files/1.png
      const uploadForm = new FormData();
      uploadForm.append(
        "files",
        new File([new TextEncoder().encode("OLD-LOCAL-BYTES")], "photo.png", { type: "image/png" }),
      );
      const uploadRes = await fetch(`${base}/api/files/upload`, { method: "POST", body: uploadForm });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { files: Array<{ id: number }> };
      expect(uploaded.files[0]!.id).toBe(1);
      const localFilePath = join(dataDir, "files", "1.png");
      expect(readFileSync(localFilePath, "utf8")).toBe("OLD-LOCAL-BYTES");

      // 2) 导入含附件的 APP 合并备份 zip:本机 files/1.png 必须原封不动,新附件分配 id=2
      const appAssistantId = "11111111-2222-4333-8444-555555555555";
      const appZip = buildZip([
        {
          name: "settings.json",
          data: JSON.stringify({
            assistantId: appAssistantId,
            assistants: [
              {
                id: appAssistantId,
                name: "来自手机",
                avatar: {
                  type: "me.rerere.rikkahub.data.model.Avatar.Image",
                  url: "file:///data/user/0/me.rerere.rikkahub/files/upload/other.png",
                },
              },
            ],
          }),
        },
        { name: "upload/other.png", data: Buffer.from("NEW-APP-BYTES") },
      ]);
      const appImportForm = new FormData();
      appImportForm.append(
        "file",
        new File([new Uint8Array(appZip)], "app-backup.zip", { type: "application/zip" }),
      );
      const appImportRes = await fetch(`${base}/api/data/import`, { method: "POST", body: appImportForm });
      expect(appImportRes.status).toBe(200);

      // 本机 files/1.png 原封不动,且 /api/files/1/content 仍返回旧字节
      expect(readFileSync(localFilePath, "utf8")).toBe("OLD-LOCAL-BYTES");
      expect(await (await fetch(`${base}/api/files/1/content`)).text()).toBe("OLD-LOCAL-BYTES");
      // 新导入附件落在 id=2
      expect(await (await fetch(`${base}/api/files/2/content`)).text()).toBe("NEW-APP-BYTES");

      // 5-6:导入前 state.json.pre-import.bak 快照已落盘,且保存的是导入前 assistantId
      const bakPath = join(dataDir, "state.json.pre-import.bak");
      expect(existsSync(bakPath)).toBe(true);
      const bak = JSON.parse(readFileSync(bakPath, "utf8")) as { settings?: { assistantId?: string } };
      expect(bak.settings?.assistantId).not.toBe(appAssistantId);

      // 3) 导入另一台机器的 PC 选择性备份(仅恢复 DATABASE,里面引用了另一台机器的 id=1):
      //    绝不串号劫持本机 id=1,且本机 files/1.png 依然完好!
      const crossPcZip = buildZip([
        {
          name: "pc-backup.json",
          data: JSON.stringify({
            version: 3,
            includedItems: ["DATABASE"],
            state: {
              settings: {
                assistantId: "pc-cross-assistant",
                assistants: [
                  {
                    id: "pc-cross-assistant",
                    name: "跨机助手",
                    avatar: { type: "url", url: "/api/files/1/content" },
                  },
                ],
              },
              files: [
                {
                  id: 1,
                  path: "C:/elsewhere/1.png",
                  fileName: "remote.png",
                  mime: "image/png",
                  size: 99,
                  sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
              ],
              nextFileId: 2,
            },
          }),
        },
      ]);
      const pcForm = new FormData();
      pcForm.append("file", new File([new Uint8Array(crossPcZip)], "pc-db-only.zip", { type: "application/zip" }));
      pcForm.append("items", JSON.stringify(["DATABASE"]));
      const pcRes = await fetch(`${base}/api/data/import`, { method: "POST", body: pcForm });
      expect(pcRes.status).toBe(200);

      expect(readFileSync(localFilePath, "utf8")).toBe("OLD-LOCAL-BYTES");
      expect(await (await fetch(`${base}/api/files/1/content`)).text()).toBe("OLD-LOCAL-BYTES");
      const afterSettings = (await (await fetch(`${base}/api/settings`)).json()) as any;
      const crossAssistant = afterSettings.assistants.find((a: any) => a.id === "pc-cross-assistant");
      // 跨机未命中 sha256 的 oldId=1 已被重映射到 >=3 的待补齐虚条目,绝不指向本机 /api/files/1/content!
      expect(crossAssistant.avatar.url).not.toBe("/api/files/1/content");
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 40_000);
});
