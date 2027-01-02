// 产品决策② + 第六章 §6.1 结构化旁车回归:
//   安卓独有 settings 字段经 "APP→PC 导入(存入 android-sidecar.json,不污染运行时 settings)
//   → PC 使用 → PC 导出" 全链路原样无损带回,且 titleGenerationEnabled ↔ enableAutoTitle 双向对齐,
//   悬空模型 UUID 被安全拦截(D-4),真实合并模型 UUID 正常采纳。
import { waitForServerReady } from "../test-utils/e2e-server";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readZipEntries } from "../files/index";
import { buildZip } from "../test-utils/build-zip";

const serverEntry = join(import.meta.dir, "..", "server.ts");
const SHARED_ASSISTANT_ID = "0950e2dc-9bd5-4801-afa3-aa887aa36b4e";
const DEEPSEEK_SERVICE_ID = "9d5e0a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b";
const APP_PROVIDER_ID = "77777777-2222-4333-8444-555555555555";
const APP_FAST_MODEL_ID = "88888888-2222-4333-8444-555555555555";
const DANGLING_MODEL_ID = "99999999-2222-4333-8444-555555555555";

describe("安卓独有字段结构化旁车保真与双向契约(第六章 §6.1)", () => {
  test("APP zip 导入 → 运行时 /api/settings 干净无污染 + android-sidecar.json 落盘 → PC 导出 settings.json 原样带回", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-passthrough-e2e-"));
    const proc = Bun.spawn(["bun", serverEntry, "--port", "18260", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;

      // 桌面端独有的本机路径字段与插件绑定:导入 APP 备份后保桌面端的值,导出给 APP 时剥离
      const pluginPathsRes = await fetch(`${base}/api/settings/dev/pi-plugin-paths`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [dataDir] }),
      });
      expect(pluginPathsRes.status).toBe(200);

      const localPlugin = join(dataDir, "demo-plugin");
      mkdirSync(localPlugin, { recursive: true });
      writeFileSync(join(localPlugin, "index.js"), "export default function () {}\n");
      const installRes = await fetch(`${base}/api/plugins/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: { kind: "local", spec: localPlugin } }),
      });
      expect(installRes.status).toBe(200);
      const pluginId = ((await installRes.json()) as { plugin: { id: string } }).plugin.id;
      expect(pluginId).toBe("pi:demo-plugin");

      const bindRes = await fetch(`${base}/api/settings/assistant/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assistantId: SHARED_ASSISTANT_ID, pluginIds: [pluginId] }),
      });
      expect(bindRes.status).toBe(200);

      const androidSettings = {
        fastModelId: APP_FAST_MODEL_ID,
        ocrModelId: DANGLING_MODEL_ID, // 悬空 UUID:合并后不存在该模型,必须被 D-4 拦截不污染 PC
        enableSuggestion: false,
        enableAutoTitle: false,
        launchCount: 42,
        backupReminderConfig: { enabled: true, intervalDays: 7, lastBackupTime: 123 },
        customThemes: [{ id: "t1", name: "AMOLED", seed: "#000000" }],
        providers: [
          {
            id: APP_PROVIDER_ID,
            type: "openai",
            name: "手机自建网关",
            baseUrl: "https://app-relay.example/v1",
            apiKey: "sk-app-relay",
            enabled: true,
            models: [
              {
                id: APP_FAST_MODEL_ID,
                modelId: "gpt-4.1-mini",
                displayName: "GPT-4.1 Mini",
              },
            ],
          },
        ],
        assistants: [
          {
            id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            name: "手机端助手",
            autoConsolidateMemory: true,
            androidOnlyPerAssistantFlag: "keep-me",
          },
          {
            id: SHARED_ASSISTANT_ID,
            name: "两端都有的助手",
          },
        ],
        displaySetting: {
          showDateTimeInMessage: true,
          sendOnEnter: false,
        },
        searchServices: [
          { type: "bing_local", id: "11111111-2222-4333-8444-555555555555" },
          { type: "deepseek", id: DEEPSEEK_SERVICE_ID, apiKey: "sk-synthetic-app" },
        ],
        searchServiceSelected: 1,
      };

      const zip = buildZip([
        { name: "settings.json", data: JSON.stringify(androidSettings), method: 0 },
      ]);

      const importRes = await fetch(`${base}/api/data/import`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Filename": "backup_android.zip" },
        body: new Uint8Array(zip),
      });
      expect(importRes.status).toBe(200);

      // 1) 运行时 /api/settings 只包含干净的桌面端领域字段,绝不混入 Android 专属脏字段
      const settings = (await (await fetch(`${base}/api/settings`)).json()) as Record<string, unknown>;
      expect(settings.fastModelId).toBe(APP_FAST_MODEL_ID);
      expect(settings.ocrModelId).not.toBe(DANGLING_MODEL_ID); // D-4:悬空 UUID 被安全拦截
      expect(settings.enableSuggestion).toBe(false);
      expect(settings.titleGenerationEnabled).toBe(false); // enableAutoTitle → titleGenerationEnabled
      expect("backupReminderConfig" in settings).toBe(false);
      expect("customThemes" in settings).toBe(false);
      expect("showDateTimeInMessage" in (settings.displaySetting as Record<string, unknown>)).toBe(false);
      // P1-7:手机端 sendOnEnter=false 绝不覆盖桌面端默认 Enter 发送
      expect((settings.displaySetting as Record<string, unknown>).sendOnEnter).not.toBe(false);

      // 旁车文件已落盘保存全部 Android 专属字段
      const sidecarPath = join(dataDir, "android-sidecar.json");
      expect(existsSync(sidecarPath)).toBe(true);
      const sidecarDisk = JSON.parse(readFileSync(sidecarPath, "utf8")) as Record<string, any>;
      expect(sidecarDisk.launchCount).toBe(42);
      expect(sidecarDisk.topLevelSettings?.backupReminderConfig?.intervalDays).toBe(7);

      expect(settings.devPiPluginPaths).toEqual([dataDir]);
      expect((settings.enginePlugins as Array<{ id: string }>).map((record) => record.id)).toEqual([pluginId]);
      const sharedAssistant = (settings.assistants as Array<Record<string, unknown>>).find(
        (a) => a.id === SHARED_ASSISTANT_ID,
      );
      const importedAssistant = (settings.assistants as Array<Record<string, unknown>>).find(
        (a) => a.id === "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      );
      expect(sharedAssistant?.name).toBe("两端都有的助手");
      expect(sharedAssistant?.enginePluginIds).toEqual([pluginId]);
      expect(importedAssistant?.enginePluginIds).toEqual([]);
      expect("androidOnlyPerAssistantFlag" in (importedAssistant ?? {})).toBe(false);

      const services = settings.searchServices as Array<Record<string, unknown>>;
      expect(services.filter((service) => service.type === "deepseek")).toEqual([
        { type: "deepseek", id: DEEPSEEK_SERVICE_ID, apiKey: "sk-synthetic-app" },
      ]);
      expect(services[settings.searchServiceSelected as number]?.id).toBe(DEEPSEEK_SERVICE_ID);

      // 2) PC 导出 zip → settings.json 从旁车无损还原全部 Android 专属字段
      const exportRes = await fetch(`${base}/api/data/export`);
      expect(exportRes.status).toBe(200);
      const zipBuf = Buffer.from(await exportRes.arrayBuffer());
      const entry = readZipEntries(zipBuf).find((e) => e.name === "settings.json");
      expect(entry).toBeDefined();
      const exported = JSON.parse(entry!.data.toString("utf8")) as Record<string, any>;
      expect(exported.fastModelId).toBe(APP_FAST_MODEL_ID);
      expect(exported.enableSuggestion).toBe(false);
      expect(exported.enableAutoTitle).toBe(false);
      expect("titleGenerationEnabled" in exported).toBe(false);
      expect(exported.launchCount).toBe(42);
      expect(exported.backupReminderConfig.intervalDays).toBe(7);
      expect(Array.isArray(exported.customThemes) && exported.customThemes.length).toBe(1);
      expect(exported.displaySetting.showDateTimeInMessage).toBe(true);
      expect(exported.displaySetting.sendOnEnter).toBe(false);

      const exportedAssistant = (exported.assistants as Array<Record<string, unknown>>).find(
        (a) => a.id === "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      );
      expect(exportedAssistant?.autoConsolidateMemory).toBe(true);
      expect(exportedAssistant?.androidOnlyPerAssistantFlag).toBe("keep-me");
      expect("allowConversationPromptInjection" in (exportedAssistant ?? {})).toBe(false);
      expect("devPiPluginPaths" in exported).toBe(false);
      expect("enginePlugins" in exported).toBe(false);
      expect((exported.assistants as Array<Record<string, unknown>>).every((a) => !("enginePluginIds" in a))).toBe(
        true,
      );
      const exportedServices = exported.searchServices as Array<Record<string, unknown>>;
      expect(exportedServices.filter((service) => service.type === "deepseek")).toEqual([
        { type: "deepseek", id: DEEPSEEK_SERVICE_ID, apiKey: "sk-synthetic-app" },
      ]);
      expect(exportedServices[exported.searchServiceSelected as number]?.id).toBe(DEEPSEEK_SERVICE_ID);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
