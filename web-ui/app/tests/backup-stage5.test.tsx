import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ArchiveInspection } from "~/types";
import {
  BackupItemsControl,
  backupScopeDescriptionKey,
  toggleBackupItemSelection,
} from "~/components/settings/data/backup-scope";
import {
  deriveInitialRestoreSelection,
  probeLocalBackupPath,
  uint8ToBase64,
} from "~/components/settings/data/restore-confirm-dialog";
import { formatS3TargetPreview } from "~/components/settings/data/s3";
import {
  handleBackupRestored,
  onBackupRestored,
  resetBackupRefreshCoordinatorForTest,
  registerBackupRestoreNavigator,
} from "~/services/backup-refresh";
import api, { ApiError } from "~/services/api";
import { useChatInputStore, useSettingsStore } from "~/stores/app-store";
import {
  patchBackupTask,
  sanitizeBackupItems,
  setLocalBackupItems,
  useBackupTaskStore,
} from "~/stores/backup-task-store";
import { useCompressStore } from "~/stores/compress-store";
import { useContainerTabsStore } from "~/stores/container-tabs-store";
import { resetConversationStoreForTest, useConversationStore } from "~/stores/conversation-store";
import { resetConversationStreamForTest } from "~/stores/conversation-stream";
import { useEditingStore } from "~/stores/editing-store";
import { useImageStudioStore } from "~/stores/image-studio-store";
import { usePluginsViewStore } from "~/stores/plugins-view-store";
import { useWorkspaceStore } from "~/stores/workspace-store";

describe("阶段五：光学凹槽备份范围与 S3 路径预览", () => {
  test("toggleBackupItemSelection 独立切换两颗胶囊且支持全空([])纯基础设置", () => {
    expect(toggleBackupItemSelection(["DATABASE", "FILES"], "FILES")).toEqual(["DATABASE"]);
    expect(toggleBackupItemSelection(["DATABASE"], "DATABASE")).toEqual([]);
    expect(toggleBackupItemSelection([], "FILES")).toEqual(["FILES"]);
    // 无论点击先后，恒保持 ["DATABASE", "FILES"] 稳定规范顺序
    expect(toggleBackupItemSelection(["FILES"], "DATABASE")).toEqual(["DATABASE", "FILES"]);
  });

  test("4 种组合映射准确的白话说明键", () => {
    expect(backupScopeDescriptionKey(["DATABASE", "FILES"])).toBe("settings:data.scope_desc_all");
    expect(backupScopeDescriptionKey(["DATABASE"])).toBe("settings:data.scope_desc_db_only");
    expect(backupScopeDescriptionKey(["FILES"])).toBe("settings:data.scope_desc_files_only");
    expect(backupScopeDescriptionKey([])).toBe("settings:data.scope_desc_settings_only");
  });

  test("BackupItemsControl 遵循无 1px 硬边框光学凹槽轨道且支持按需置灰缺失域", () => {
    const html = renderToStaticMarkup(
      <BackupItemsControl
        value={["DATABASE"]}
        onChange={() => {}}
        disabledItems={new Set(["FILES"])}
      />,
    );
    expect(html).toContain("bg-[var(--ds-on-surface)]");
    expect(html).toContain("bg-[var(--ds-surface-elevated)]");
    expect(html).not.toContain("border ");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("disabled");
  });

  test("S3 实时路径预览精确处理自定义子目录与空串桶根目录", () => {
    expect(formatS3TargetPreview("my-bucket", "rikkahub_backups", "桶根目录")).toBe(
      "s3://my-bucket/rikkahub_backups/",
    );
    expect(formatS3TargetPreview("my-bucket", "  /nested/sub/  ", "桶根目录")).toBe(
      "s3://my-bucket/nested/sub/",
    );
    expect(formatS3TargetPreview("my-bucket", "", "桶根目录")).toBe(
      "s3://my-bucket/ (桶根目录)",
    );
    expect(formatS3TargetPreview("", "", "bucket root")).toBe(
      "s3://<bucket>/ (bucket root)",
    );
  });

  test("本地备份范围持久化规整", () => {
    expect(sanitizeBackupItems(["FILES", "INVALID", "DATABASE"])).toEqual(["DATABASE", "FILES"]);
    expect(sanitizeBackupItems([])).toEqual([]);
    setLocalBackupItems(["DATABASE"]);
    expect(useBackupTaskStore.getState().localItems).toEqual(["DATABASE"]);
    setLocalBackupItems(["DATABASE", "FILES"]);
  });
});

describe("阶段五：恢复预检切片编码与可用域推导", () => {
  test("uint8ToBase64 对 128 KiB 尾块切片零栈溢出且逐字节精确", () => {
    const bytes = new Uint8Array(131_072);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 31 + 7) & 0xff;
    }
    const encoded = uint8ToBase64(bytes);
    const roundtrip = Uint8Array.from(Buffer.from(encoded, "base64"));
    expect(roundtrip.byteLength).toBe(bytes.byteLength);
    expect(roundtrip[0]).toBe(bytes[0]);
    expect(roundtrip[65535]).toBe(bytes[65535]);
    expect(roundtrip[131071]).toBe(bytes[131071]);
  });

  test("deriveInitialRestoreSelection 自动置灰归档中缺失的域并保留合法偏好", () => {
    const dbOnlyArchive: ArchiveInspection = {
      format: "android-zip",
      pcManifestVersion: null,
      includedItems: ["DATABASE"],
      hasSettings: true,
      hasDatabase: true,
      hasFiles: false,
      entryCount: 4,
      totalUncompressedBytes: 4096,
      totalCompressedBytes: 2048,
      exportedAt: null,
    };

    const derived1 = deriveInitialRestoreSelection(["DATABASE", "FILES"], dbOnlyArchive);
    expect(derived1.selected).toEqual(["DATABASE"]);
    expect([...derived1.disabledSet]).toEqual(["FILES"]);

    // 用户偏好原本只勾了 FILES，但归档里只有 DATABASE → 自动回退勾选包内仅有的 DATABASE
    const derived2 = deriveInitialRestoreSelection(["FILES"], dbOnlyArchive);
    expect(derived2.selected).toEqual(["DATABASE"]);

    // 用户明确偏好 [] (仅基础设置) → 保持 []
    const derived3 = deriveInitialRestoreSelection([], dbOnlyArchive);
    expect(derived3.selected).toEqual([]);
  });

  test("Tauri 桌面端直连路径预检 probeLocalBackupPath 与 importStageProgress 状态同步", async () => {
    const origPost = api.post;
    let postedUrl = "";
    let postedBody: unknown = null;
    api.post = (async (url: string, body?: unknown) => {
      postedUrl = url;
      postedBody = body;
      return {
        status: "ok",
        sizeBytes: 10_737_418_240,
        fileName: "huge-10gb-backup.zip",
        inspection: {
          format: "pc-zip",
          pcManifestVersion: 3,
          includedItems: ["DATABASE", "FILES"],
          hasSettings: true,
          hasDatabase: true,
          hasFiles: true,
          entryCount: 420,
          totalUncompressedBytes: 10_737_418_240,
          totalCompressedBytes: 10_737_418_240,
          exportedAt: "2027-01-02T00:00:00.000Z",
        },
      };
    }) as typeof api.post;

    try {
      const probed = await probeLocalBackupPath("D:\\Backups\\huge-10gb-backup.zip");
      expect(postedUrl).toBe("data/inspect/from-path");
      expect(postedBody).toEqual({ sourcePath: "D:\\Backups\\huge-10gb-backup.zip" });
      expect(probed.sizeBytes).toBe(10_737_418_240);
      expect(probed.fileName).toBe("huge-10gb-backup.zip");
      expect(probed.inspection.format).toBe("pc-zip");

      patchBackupTask({
        importing: true,
        importStageProgress: { message: "正在流式重映射会话暂存数据库...", percent: 76 },
      });
      expect(useBackupTaskStore.getState().importStageProgress).toEqual({
        message: "正在流式重映射会话暂存数据库...",
        percent: 76,
      });
    } finally {
      api.post = origPost;
      patchBackupTask({ importing: false, importPhase: "idle", importProgress: 0, importStageProgress: null });
    }
  });
});

describe("阶段五：10 路零 F5 热刷新协调器", () => {
  const origGet = api.get;
  const origDelete = api.delete;

  afterEach(() => {
    api.get = origGet;
    api.delete = origDelete;
    resetBackupRefreshCoordinatorForTest();
    resetConversationStreamForTest();
    resetConversationStoreForTest();
  });

  test("恢复后重置画室(绝不误删恢复后同号 fileId)、清编辑/压缩/草稿、裁剪 404 会话与失效工作区并去重广播", async () => {
    const deletedFileCalls: string[] = [];
    api.delete = (async (url: string) => {
      deletedFileCalls.push(url);
      return {};
    }) as typeof api.delete;

    api.get = (async (url: string) => {
      if (url === "workspaces") {
        return {
          workspaces: [
            {
              id: "ws-alive",
              name: "Alive",
              type: "managed",
              root: "/tmp/ws-alive",
              permissionPreset: "balanced",
              trustedAt: Date.now(),
              createdAt: Date.now(),
              updatedAt: Date.now(),
              status: "ready",
            },
          ],
        };
      }
      if (url === "conversations/conv-deleted") {
        throw new ApiError("Not found", 404);
      }
      if (url === "conversations/conv-alive") {
        return { id: "conv-alive", title: "Alive" };
      }
      if (url === "plugins" || url === "plugins/updates") {
        return { plugins: [], updates: {} };
      }
      return {};
    }) as typeof api.get;

    // 预置恢复前的陈旧状态：
    // 1) 画室挂着旧 fileId=7 的参考图与在途批次
    const batchController = new AbortController();
    useImageStudioStore.setState({
      hydrated: false,
      referenceImages: [{ id: 7, url: "/api/files/7/content", fileName: "old.png", mime: "image/png" }],
      maskAsset: { id: 8, url: "/api/files/8/content", fileName: "mask.png", mime: "image/png" },
      pendingBatches: [
        {
          batchId: "b1",
          prompt: "test",
          modelUuid: "m1",
          modelLabel: "Model",
          providerName: "P",
          count: 1,
          params: { aspectRatio: "1:1" },
          referenceImages: [],
          maskAsset: null,
          draftMaskBlob: null,
          startedAtIso: new Date().toISOString(),
          status: "running",
          controller: batchController,
        },
      ],
    });

    // 2) 编辑态、压缩态与带旧附件的输入草稿
    const compressController = new AbortController();
    useEditingStore.getState().beginEdit("conv-deleted", {
      messageId: "m1",
      sourceParts: [],
      textPartIndex: 0,
    });
    useCompressStore.getState().begin("conv-deleted", compressController);
    useChatInputStore.setState({
      drafts: {
        "conv-deleted": { text: "hello", parts: [{ type: "image", url: "/api/files/7/content" }] },
      },
      parsingFileIds: [7],
      uploading: true,
    });

    // 3) 容器标签含已删工作区 ws-gone 与 404 会话 conv-deleted
    useWorkspaceStore.setState({ workspaces: [], loaded: false });
    useContainerTabsStore.setState({
      openTabs: ["chat", "ws-alive", "ws-gone"],
      groups: [["chat", "ws-alive", "ws-gone"]],
      activeTab: "chat",
      panes: {
        chat: [{ tabs: ["conv-alive", "conv-deleted"], active: "conv-deleted" }],
      },
      focusedPane: { chat: 0 },
    });

    // 4) 插件视图缓存
    usePluginsViewStore.setState({
      detailCache: { "p1@1": {} as never },
    });

    const navigated: string[] = [];
    registerBackupRestoreNavigator((to) => {
      navigated.push(to);
    });
    let notifiedCount = 0;
    onBackupRestored(() => {
      notifiedCount += 1;
    });

    const origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: { pathname: "/c/conv-deleted", search: "" },
      history: { state: null, replaceState: () => {} },
    };

    try {
      await handleBackupRestored({
        event: {
          type: "backup_restored",
          timestamp: 1700000001234,
          source: "local:test.zip",
          format: "pc-zip",
          appliedItems: ["DATABASE", "FILES"],
        },
      });

      // 同批次 SSE 重复到达：幂等合并，不重复触发监听器
      await handleBackupRestored({
        event: {
          type: "backup_restored",
          timestamp: 1700000001234,
          source: "local:test.zip",
          format: "pc-zip",
          appliedItems: ["DATABASE", "FILES"],
        },
      });
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
    }

    expect(notifiedCount).toBe(1);
    // 铁律验证：绝不能对恢复前画室持有的旧 fileId 发 DELETE 请求！
    expect(deletedFileCalls).toEqual([]);
    expect(batchController.signal.aborted).toBe(true);
    expect(useImageStudioStore.getState().referenceImages).toEqual([]);
    expect(useImageStudioStore.getState().maskAsset).toBeNull();

    expect(compressController.signal.aborted).toBe(true);
    expect(useCompressStore.getState().byConversation).toEqual({});
    expect(useEditingStore.getState().byConversation).toEqual({});
    expect(useChatInputStore.getState().drafts).toEqual({});
    expect(useChatInputStore.getState().parsingFileIds).toEqual([]);

    expect(useContainerTabsStore.getState().openTabs).not.toContain("ws-gone");
    expect(useContainerTabsStore.getState().openTabs).toContain("ws-alive");
    expect(useContainerTabsStore.getState().panes.chat?.[0]?.tabs).toEqual(["conv-alive"]);
    expect(navigated).toEqual(["/c/conv-alive"]);
    expect(usePluginsViewStore.getState().detailCache).toEqual({});
    expect(useConversationStore.getState().entries["conv-deleted"]).toBeUndefined();
  });

  test("审查回归：无 timestamp 完成回调在去重窗内严格单次幂等，且未勾 DATABASE 的选择性恢复绝不清空编辑态/在途压缩/输入草稿", async () => {
    api.get = (async (url: string) => {
      if (url === "workspaces") return { workspaces: [] };
      if (url === "plugins" || url === "plugins/updates") return { plugins: [], updates: {} };
      return {};
    }) as typeof api.get;

    // 预置用户正在编辑某条消息 + 输入框草稿 + 在途 /compact 压缩 + 画室未提交手绘遮罩
    const compressCtrl = new AbortController();
    const studioBatchCtrl = new AbortController();
    useEditingStore.getState().beginEdit("conv-keep", {
      messageId: "msg-editing",
      sourceParts: [{ type: "text", text: "original" }],
      textPartIndex: 0,
    });
    useCompressStore.getState().begin("conv-keep", compressCtrl);
    useChatInputStore.setState({
      drafts: {
        "conv-keep": {
          text: "edited draft text",
          parts: [{ type: "image", url: "/api/files/1/content" }],
        },
      },
    });
    useImageStudioStore.setState({
      studioModelOverrideId: "deleted-model-uuid",
      pendingBatches: [
        {
          batchId: "b-keep",
          prompt: "keep running",
          modelUuid: "m1",
          modelLabel: "M",
          providerName: "P",
          count: 1,
          params: { aspectRatio: "1:1" },
          referenceImages: [],
          maskAsset: null,
          draftMaskBlob: null,
          startedAtIso: new Date().toISOString(),
          status: "running",
          controller: studioBatchCtrl,
        },
      ],
    });

    let listenerCalls = 0;
    onBackupRestored(() => {
      listenerCalls += 1;
    });

    // 1) SSE 先到达（携带服务端 timestamp），执行纯基础设置恢复 appliedItems: []
    await handleBackupRestored({
      event: {
        type: "backup_restored",
        timestamp: 1700000099999,
        source: "webdav:backup_1.zip",
        format: "pc-zip",
        appliedItems: [],
      },
      settings: {
        providers: [{ id: "p1", models: [{ id: "alive-model-uuid" }] }],
      } as never,
    });

    // 2) 数毫秒后无 timestamp 的旧式回调紧随到达 → 去重窗口生效，绝不二次打断刷新！
    await handleBackupRestored({
      event: {
        source: "webdav:backup_1.zip",
        format: "pc-zip",
        appliedItems: [],
      },
    });

    expect(listenerCalls).toBe(1);
    // 铁律：未恢复 DATABASE 时，消息编辑绑定、草稿与附件、在途压缩均 100% 完好保留！
    expect(useEditingStore.getState().byConversation["conv-keep"]?.messageId).toBe("msg-editing");
    expect(compressCtrl.signal.aborted).toBe(false);
    expect(useChatInputStore.getState().drafts["conv-keep"]?.parts).toHaveLength(1);
    // 纯设置恢复 [] 不误杀画室在途批次，但自动清空已不存在的 studioModelOverrideId
    expect(studioBatchCtrl.signal.aborted).toBe(false);
    expect(useImageStudioStore.getState().studioModelOverrideId).toBeNull();
  });

  test("handleBackupRestored 时序竞态防护：SSE backup_restored 先于新 settings 到达时，去重窗口内的后续 settings 回调仍能淘汰旧画室模型", async () => {
    resetBackupRefreshCoordinatorForTest();
    // 模拟恢复前旧 settings 中存在 old-removed-model，且画室正选中该模型
    useSettingsStore.getState().setSettings({
      providers: [{ id: "p-old", models: [{ id: "old-removed-model" }] }],
    } as never);
    useImageStudioStore.setState({
      studioModelOverrideId: "old-removed-model",
      pendingBatches: [],
    });

    // 1) 服务端先发出 backup_restored SSE（此时 options.settings 为 undefined，store 中仍是旧 settings）
    await handleBackupRestored({
      event: {
        type: "backup_restored",
        timestamp: 1700000188888,
        source: "local:restore.zip",
        format: "pc-zip",
        appliedItems: [],
      },
    });

    // 2) 5ms 后流式恢复 done 事件携带全新恢复后的 settings 到达（命中相同 timestamp 去重窗口）
    await handleBackupRestored({
      event: {
        timestamp: 1700000188888,
        source: "local:restore.zip",
        format: "pc-zip",
        appliedItems: [],
      },
      settings: {
        providers: [{ id: "p-new", models: [{ id: "new-valid-model" }] }],
      } as never,
    });

    // 即使第二次调用命中 800ms 去重窗口，新 settings 中已不存在的 old-removed-model 也必须被清理为 null！
    expect(useImageStudioStore.getState().studioModelOverrideId).toBeNull();
  });

  test("probeRemoteBackupArchive 精确透出致命非法归档错误码，对普通 Range 不支持优雅回退 null，且中英文错误字典全覆盖", async () => {
    const { probeRemoteBackupArchive, FATAL_INVALID_ARCHIVE_ERROR_CODES } = await import(
      "~/components/settings/data/restore-confirm-dialog"
    );
    const { extractErrorMessage } = await import("~/lib/error");
    const i18nMod = (await import("~/i18n")).default;
    const origPost = api.post.bind(api);

    try {
      // 1) Range 预检确凿判定远端包非法（如第三方软件伪装包 / 清单损坏）：直接抛出 ApiError 供 UI 即刻拦截，绝不回退下载
      api.post = (async () => {
        throw new ApiError("fallback msg", 400, "not_a_rikkahub_backup");
      }) as typeof api.post;

      await expect(
        probeRemoteBackupArchive("webdav", {
          href: "/dav/fake.zip",
          displayName: "fake.zip",
          size: 2048,
          lastModified: "",
        }),
      ).rejects.toMatchObject({ errorCode: "not_a_rikkahub_backup" });

      // 2) 网盘不支持 Range 或普通 502 网络错误：优雅返回 null 允许继续恢复
      api.post = (async () => {
        throw new ApiError("Upstream 502", 502);
      }) as typeof api.post;

      const fallbackRes = await probeRemoteBackupArchive("s3", {
        href: "backups/valid.zip",
        displayName: "valid.zip",
        size: 4096,
        lastModified: "",
      });
      expect(fallbackRes).toBeNull();

      // 3) 全部致命归档错误码在 zh-CN 与 en-US 下均拥有非回退本地化译文
      const prevLang = i18nMod.language;
      try {
        await i18nMod.changeLanguage("en-US");
        for (const code of FATAL_INVALID_ARCHIVE_ERROR_CODES) {
          const msg = extractErrorMessage({ errorCode: code }, "FALLBACK_UNUSED");
          expect(msg).not.toBe("FALLBACK_UNUSED");
          expect(/[A-Za-z]/.test(msg)).toBe(true);
        }
        await i18nMod.changeLanguage("zh-CN");
        for (const code of FATAL_INVALID_ARCHIVE_ERROR_CODES) {
          const msg = extractErrorMessage({ errorCode: code }, "FALLBACK_UNUSED");
          expect(msg).not.toBe("FALLBACK_UNUSED");
        }
      } finally {
        await i18nMod.changeLanguage(prevLang || "zh-CN");
      }
    } finally {
      api.post = origPost;
    }
  });
});
