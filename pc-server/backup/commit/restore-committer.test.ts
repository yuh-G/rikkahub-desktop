// backup/commit/restore-committer.test.ts — 第 4 层 6 阶段热状态移植提交器：16 组合选择性矩阵、防串号/裂图治愈、并发闸门与故障注入全量回滚单测

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rkh-restore-committer-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = isolatedDataDir;

const paths = await import("../../foundation/paths");
const jsonStore = await import("../../persistence/json-store");
const { defaultSettings, defaultState } = await import("../../app-config/defaults");
const conversations = await import("../../conversations");
const { memoryStore } = await import("../../memory");
const { resolveWallpapersDir } = await import("../../files/wallpapers");
const { readAndroidSidecar, writeAndroidSidecarSync } = await import("../android-codec/sidecar-store");
const { compressing, compressingControllers, generating, abortReasonOf } = await import(
  "../../conversations/generation-state"
);
const { enqueueMessage, queueLength, waitForQueuedReply } = await import("../../conversations/message-queue");
const { allowToolForSession, isToolAllowedForSession, pendingToolApprovalCount, waitForToolApproval } = await import(
  "../../inference-engine/approval-gate"
);
const { routeApi } = await import("../../api/router");
const { markRequestNetworkContext } = await import("../../api/net-context");
const { appClients } = await import("../../api/sse");
const {
  appendEngineEntries,
  engineVisibleDigest,
  loadEngineEntries,
  sealEngineEntries,
} = await import("../../conversations/engine-entries");
const { ensureFtsDirectory, searchMessageFts } = await import("../../conversations/fts");
const { listWorkspaces } = await import("../../workspace");
const { Database } = await import("bun:sqlite");
const {
  BackupConflictError,
  getConversationRestoreEpoch,
  getRestoreEpoch,
  resetBackupMutexForTests,
  withRestoreCommitGate,
} = await import("../mutex");
const { inspectBackupArchive } = await import("../archive/inspect");
const { ZipWriter } = await import("../archive/zip-writer");
const { executeBackupExportToPath, exportBackupToPathWithLock } = await import("./export-orchestrator");
const { restorePcBackupFromZipPath, restorePcBackupFromZipPathWithLock } = await import("./restore-committer");

import type { BackupItem, Conversation, Message, State } from "../../foundation/types";

const scratchDir = mkdtempSync(join(tmpdir(), "rkh-committer-zips-"));

function resetCleanRuntime(): void {
  resetBackupMutexForTests();
  conversations.openConversationsDb();
  conversations.initConversationsRuntime();
  conversations.resetConversationsDbTo([], [], { sessions: [], entries: [] });
  jsonStore.setState(defaultState() as unknown as State);
  memoryStore.clearAll();
  memoryStore.loaded = true;
  writeAndroidSidecarSync(null);
  generating.clear();
  compressing.clear();
  compressingControllers.clear();
  for (const sub of ["files", "skills", "fonts", "media_creation", "workspaces", "engines"]) {
    rmSync(join(paths.dataDir, sub), { recursive: true, force: true });
  }
  for (const cand of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
    rmSync(join(paths.dataDir, cand), { force: true });
  }
}

function seedMachineState(options: {
  themeId: string;
  convId: string;
  convTitle: string;
  memoryText: string;
  pendingText?: string;
  sharedAvatarBytes: string;
  uniqueChatImageBytes: string;
  skillName: string;
  wallpaperId?: string;
}): { avatarFileId: number; chatFileId: number } {
  mkdirSync(paths.filesDir, { recursive: true });
  mkdirSync(paths.skillsDir, { recursive: true });
  mkdirSync(resolveWallpapersDir(), { recursive: true });

  const avatarPath = join(paths.filesDir, "1.png");
  const chatImgPath = join(paths.filesDir, "2.png");
  writeFileSync(avatarPath, options.sharedAvatarBytes, "utf8");
  writeFileSync(chatImgPath, options.uniqueChatImageBytes, "utf8");

  jsonStore.state.files = [
    { id: 1, path: avatarPath, fileName: "avatar.png", mime: "image/png", size: options.sharedAvatarBytes.length },
    { id: 2, path: chatImgPath, fileName: "chat-diagram.png", mime: "image/png", size: options.uniqueChatImageBytes.length },
  ];
  jsonStore.state.nextFileId = 3;

  jsonStore.state.settings.themeId = options.themeId;
  jsonStore.state.settings.displaySetting = {
    ...jsonStore.state.settings.displaySetting,
    userAvatar: { type: "image", url: "/api/files/1/content" },
    ...(options.wallpaperId
      ? {
          wallpaper: {
            id: options.wallpaperId,
            name: options.wallpaperId,
            enabled: true,
            mode: "glass",
            sharpFile: `${options.wallpaperId}-sharp.webp`,
            blurFile: `${options.wallpaperId}-blur.jpg`,
          },
        }
      : {}),
  };
  if (options.wallpaperId) {
    writeFileSync(join(resolveWallpapersDir(), `${options.wallpaperId}-sharp.webp`), `SHARP-${options.wallpaperId}`);
    writeFileSync(join(resolveWallpapersDir(), `${options.wallpaperId}-blur.jpg`), `BLUR-${options.wallpaperId}`);
  }

  mkdirSync(join(paths.skillsDir, options.skillName), { recursive: true });
  writeFileSync(
    join(paths.skillsDir, options.skillName, "SKILL.md"),
    `---\nname: ${options.skillName}\ndescription: test\n---\nbody`,
  );

  memoryStore.clearAll();
  memoryStore.loaded = true;
  memoryStore.addMemory({ scope: "global", content: options.memoryText, source: "ai" }, false);

  const msg: Message = {
    id: `${options.convId}-m1`,
    role: "USER",
    createdAt: "2027-01-02T00:00:00.000Z",
    finishedAt: "2027-01-02T00:00:00.000Z",
    modelId: null,
    usage: null,
    translation: null,
    annotations: [],
    parts: [
      { type: "text", text: options.convTitle },
      { type: "image", url: "/api/files/2/content", metadata: { fileId: 2 } },
    ],
  };
  const conv: Conversation = {
    id: options.convId,
    assistantId: conversations.DEFAULT_ASSISTANT_ID,
    title: options.convTitle,
    systemPrompt: null,
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
    messages: [{ id: `${options.convId}-n1`, selectIndex: 0, messages: [msg] }],
  };
  conversations.resetConversationsDbTo([conv], [], { sessions: [], entries: [] });
  return { avatarFileId: 1, chatFileId: 2 };
}

beforeEach(() => {
  resetCleanRuntime();
});

afterAll(async () => {
  await jsonStore.flushSaveState().catch(() => {});
  await memoryStore.flush().catch(() => {});
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("选择性备份 [DATABASE, FILES] 4 导出 × 4 恢复 = 16 组合矩阵与跨机防串号/裂图原地治愈", () => {
  test("4 种导出作用域 × 4 种请求恢复作用域共 16 组交叉组合全部严守 effectiveScope = exportScope ∩ requestScope 不变式", async () => {
    const scopes: Array<{ label: string; items: BackupItem[] }> = [
      { label: "full", items: ["DATABASE", "FILES"] },
      { label: "db-only", items: ["DATABASE"] },
      { label: "files-only", items: ["FILES"] },
      { label: "settings-only", items: [] },
    ];

    // 导出源机的 4 份包
    seedMachineState({
      themeId: "source-theme",
      convId: "conv-source",
      convTitle: "Source Conversation",
      memoryText: "Source Memory",
      sharedAvatarBytes: "SHARED-AVATAR-BYTES",
      uniqueChatImageBytes: "SOURCE-CHAT-IMAGE-BYTES",
      skillName: "source-skill",
      wallpaperId: "wp-source",
    });

    const exportedZips = new Map<string, string>();
    for (const exp of scopes) {
      const zipPath = join(scratchDir, `matrix-exp-${exp.label}.zip`);
      const res = await executeBackupExportToPath(zipPath, { items: exp.items });
      expect(res.includedItems).toEqual(exp.items);
      const inspection = await inspectBackupArchive(zipPath);
      expect(inspection.hasDatabase).toBe(exp.items.includes("DATABASE"));
      expect(inspection.hasFiles).toBe(exp.items.includes("FILES"));
      exportedZips.set(exp.label, zipPath);
    }

    // 跑满 4 × 4 = 16 种恢复组合
    for (const exp of scopes) {
      for (const req of scopes) {
        resetCleanRuntime();
        seedMachineState({
          themeId: "target-theme",
          convId: "conv-target",
          convTitle: "Target Local Conversation",
          memoryText: "Target Local Memory",
          sharedAvatarBytes: "SHARED-AVATAR-BYTES", // 同内容头像：测跨机 sha256 直接认领
          uniqueChatImageBytes: "TARGET-PRIVATE-PHOTO-AT-ID-2", // 同号 #2 不同内容：绝不可被源机 #2 劫持！
          skillName: "target-skill",
          wallpaperId: "wp-target",
        });

        const expectedDb = exp.items.includes("DATABASE") && req.items.includes("DATABASE");
        const expectedFiles = exp.items.includes("FILES") && req.items.includes("FILES");
        const expectedApplied: BackupItem[] = [
          ...(expectedDb ? (["DATABASE"] as BackupItem[]) : []),
          ...(expectedFiles ? (["FILES"] as BackupItem[]) : []),
        ];

        const summary = await restorePcBackupFromZipPath(exportedZips.get(exp.label)!, {
          requestedItems: req.items,
          skipPluginReinstall: true,
          skipBackgroundExtraction: true,
        });

        expect(summary.appliedItems).toEqual(expectedApplied);
        expect(jsonStore.state.settings.themeId).toBe("source-theme");

        // DATABASE 域不变式断言
        if (expectedDb) {
          expect(conversations.getConversation("conv-source")).toBeDefined();
          expect(conversations.getConversation("conv-target")).toBeUndefined();
          expect(memoryStore.getGlobalMemories()[0]?.content).toBe("Source Memory");
        } else {
          expect(conversations.getConversation("conv-target")).toBeDefined();
          expect(conversations.getConversation("conv-source")).toBeUndefined();
          expect(memoryStore.getGlobalMemories()[0]?.content).toBe("Target Local Memory");
        }

        // FILES 域不变式断言
        if (expectedFiles) {
          expect(existsSync(join(paths.skillsDir, "source-skill", "SKILL.md"))).toBe(true);
          expect(existsSync(join(paths.skillsDir, "target-skill"))).toBe(false);
          expect(existsSync(join(resolveWallpapersDir(), "wp-source-sharp.webp"))).toBe(true);
        } else {
          // 未恢复 FILES 时：本机技能、壁纸与私有文件 #2 必须 100% 完好无损！
          expect(existsSync(join(paths.skillsDir, "target-skill", "SKILL.md"))).toBe(true);
          expect(existsSync(join(paths.skillsDir, "source-skill"))).toBe(false);
          expect(existsSync(join(resolveWallpapersDir(), "wp-target-sharp.webp"))).toBe(true);
          expect((jsonStore.state.settings.displaySetting.wallpaper as { id: string }).id).toBe("wp-target");
          expect(readFileSync(join(paths.filesDir, "2.png"), "utf8")).toBe("TARGET-PRIVATE-PHOTO-AT-ID-2");

          // 同 sha256 头像自动复用目标机 #1
          expect((jsonStore.state.settings.displaySetting.userAvatar as { url: string }).url).toBe(
            "/api/files/1/content",
          );

          // 若本次恢复了 DATABASE 但未恢复 FILES：源会话图片绝不能指向目标机私有 #2，必须指向新建的 path:"" 虚条目！
          if (expectedDb) {
            const importedConv = conversations.getConversation("conv-source")!;
            const imgPart = importedConv.messages[0]!.messages[0]!.parts[1] as unknown as {
              url: string;
              metadata: { fileId: number };
            };
            expect(imgPart.metadata.fileId).not.toBe(2);
            expect(imgPart.url).toBe(`/api/files/${imgPart.metadata.fileId}/content`);
            const placeholderEntry = jsonStore.state.files.find((f) => f.id === imgPart.metadata.fileId)!;
            expect(placeholderEntry.path).toBe("");
            expect(placeholderEntry.sha256).toBeTruthy();
          }
        }
      }
    }
  });

  test("两步补齐闭环：先导 [DATABASE] 产生防串号虚条目，再补导 [FILES] 按 sha256 原地治愈裂图", async () => {
    seedMachineState({
      themeId: "src",
      convId: "conv-two-step",
      convTitle: "Two Step Heal",
      memoryText: "Mem",
      sharedAvatarBytes: "AVATAR-A",
      uniqueChatImageBytes: "HEALABLE-IMAGE-PAYLOAD-XYZ",
      skillName: "s-src",
    });
    const fullZip = join(scratchDir, "two-step-full.zip");
    await executeBackupExportToPath(fullZip, { items: ["DATABASE", "FILES"] });

    // 目标机拥有同号 #2 的私有文件
    resetCleanRuntime();
    seedMachineState({
      themeId: "dst",
      convId: "conv-dst",
      convTitle: "Dst",
      memoryText: "DstMem",
      sharedAvatarBytes: "AVATAR-B",
      uniqueChatImageBytes: "DST-LOCAL-PRIVATE-2",
      skillName: "s-dst",
    });

    // 第一步：仅勾选恢复 ["DATABASE"]
    const step1 = await restorePcBackupFromZipPath(fullZip, {
      requestedItems: ["DATABASE"],
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(step1.appliedItems).toEqual(["DATABASE"]);
    expect(step1.placeholdersCreated).toBe(2); // 头像 + 聊天图均未命中本机，分配 2 个虚条目

    const convAfterStep1 = conversations.getConversation("conv-two-step")!;
    const partStep1 = convAfterStep1.messages[0]!.messages[0]!.parts[1] as unknown as {
      url: string;
      metadata: { fileId: number };
    };
    const placeholderId = partStep1.metadata.fileId;
    expect(placeholderId).toBeGreaterThanOrEqual(3);
    expect(jsonStore.state.files.find((f) => f.id === placeholderId)?.path).toBe("");
    // 目标机私有 #2 毫发无损
    expect(readFileSync(join(paths.filesDir, "2.png"), "utf8")).toBe("DST-LOCAL-PRIVATE-2");

    // 第二步：仅勾选恢复 ["FILES"]
    const step2 = await restorePcBackupFromZipPath(fullZip, {
      requestedItems: ["FILES"],
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(step2.appliedItems).toEqual(["FILES"]);
    expect(step2.placeholdersHealed).toBe(2);

    // 此前会话引用的 placeholderId 已被原地回填真实文件路径，无需重导 DATABASE 即刻治愈！
    const healedEntry = jsonStore.state.files.find((f) => f.id === placeholderId)!;
    expect(healedEntry.path).not.toBe("");
    expect(readFileSync(healedEntry.path, "utf8")).toBe("HEALABLE-IMAGE-PAYLOAD-XYZ");
    expect(readFileSync(join(paths.filesDir, "2.png"), "utf8")).toBe("DST-LOCAL-PRIVATE-2");
  });
});

describe("并发互斥锁、恢复期 409 写闸门、在途流/队列/审批静默与 Stage 6 异常全量回滚", () => {
  test("全局 backupMutex 冲突即刻抛 409 backup_in_progress，恢复临界区内 router.ts 写请求返回 409 restore_in_progress、GET 放行", async () => {
    const gatedCheck = withRestoreCommitGate(async () => {
      const writeRes = await routeApi(
        new Request("http://127.0.0.1:8710/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
        new URL("http://127.0.0.1:8710/api/settings"),
      );
      expect(writeRes.status).toBe(409);
      const writeJson = (await writeRes.json()) as { errorCode?: string };
      expect(writeJson.errorCode).toBe("restore_in_progress");

      const readRes = await routeApi(
        new Request("http://127.0.0.1:8710/api/data/assistant-recovery", { method: "GET" }),
        new URL("http://127.0.0.1:8710/api/data/assistant-recovery"),
      );
      expect(readRes.status).toBe(200);
    });
    await gatedCheck;

    // backupMutex 并发重入立即 409
    seedMachineState({
      themeId: "lock-test",
      convId: "c1",
      convTitle: "C1",
      memoryText: "M1",
      sharedAvatarBytes: "A",
      uniqueChatImageBytes: "B",
      skillName: "sk1",
    });
    const zip1 = join(scratchDir, "lock-1.zip");
    const zip2 = join(scratchDir, "lock-2.zip");
    let caughtConflict: unknown = null;
    await exportBackupToPathWithLock("local-export", zip1, {
      onProgress: (_msg, pct) => {
        if (pct === 10 && !caughtConflict) {
          exportBackupToPathWithLock("webdav-backup", zip2).catch((err) => {
            caughtConflict = err;
          });
        }
      },
    });
    await Bun.sleep(10);
    expect(caughtConflict).toBeInstanceOf(BackupConflictError);
    expect((caughtConflict as InstanceType<typeof BackupConflictError>).code).toBe("backup_in_progress");
  });

  test("Stage 2 静默与 Stage 5 广播：以 deleted 意图终止在途生成/压缩、唤醒语音与审批等待者、推进 restoreEpoch 并推送 backup_restored SSE", async () => {
    seedMachineState({
      themeId: "quiesce-src",
      convId: "c-quiesce",
      convTitle: "Quiesce Source",
      memoryText: "M-src",
      sharedAvatarBytes: "A1",
      uniqueChatImageBytes: "B1",
      skillName: "sk-src",
    });
    const zipPath = join(scratchDir, "quiesce.zip");
    await executeBackupExportToPath(zipPath);

    resetCleanRuntime();
    const epochBefore = getRestoreEpoch();
    const genAc = new AbortController();
    const compAc = new AbortController();
    generating.set("live-conv", genAc);
    compressing.set("live-conv", Date.now());
    compressingControllers.set("live-conv", compAc);

    const queued = enqueueMessage("live-conv", [{ type: "text", text: "queued" }], { waitingReply: true });
    const voiceWaitPromise = waitForQueuedReply("live-conv", queued.id);
    allowToolForSession("live-conv", "mcp:test");
    const approvalPromise = waitForToolApproval("live-conv", "tc-pending");

    const receivedFrames: string[] = [];
    const fakeSseController = {
      desiredSize: 10,
      enqueue(chunk: Uint8Array) {
        receivedFrames.push(new TextDecoder().decode(chunk));
      },
      close() {},
    } as unknown as ReadableStreamDefaultController<Uint8Array>;
    appClients.add(fakeSseController);

    try {
      let approvalRejected = false;
      approvalPromise.catch(() => {
        approvalRejected = true;
      });

      const summary = await restorePcBackupFromZipPathWithLock("local-restore", zipPath, {
        skipPluginReinstall: true,
        skipBackgroundExtraction: true,
      });

      expect(summary.conversationsImported).toBe(1);
      expect(getRestoreEpoch()).toBeGreaterThan(epochBefore);
      expect(genAc.signal.aborted).toBe(true);
      expect(abortReasonOf(genAc.signal)).toBe("deleted");
      expect(compAc.signal.aborted).toBe(true);
      expect(abortReasonOf(compAc.signal)).toBe("deleted");
      expect(generating.size).toBe(0);
      expect(compressing.size).toBe(0);
      expect(queueLength("live-conv")).toBe(0);
      expect(await voiceWaitPromise).toBeNull();
      expect(approvalRejected).toBe(true);
      expect(pendingToolApprovalCount()).toBe(0);
      expect(isToolAllowedForSession("live-conv", "mcp:test")).toBe(false);

      const allSse = receivedFrames.join("\n");
      expect(allSse).toContain("event: settings");
      expect(allSse).toContain("event: memory");
      expect(allSse).toContain("event: invalidate");
      expect(allSse).toContain("event: backup_restored");
    } finally {
      appClients.delete(fakeSseController);
    }
  });

  test("Stage 6 故障注入全量回滚：在目录交换与 SQLite 重灌之后抛错，所有会话、设置、三文件记忆、技能、AGENTS.md 与安卓旁车 100% 回到导入前", async () => {
    // 1. 导出毒前的一份新备份
    seedMachineState({
      themeId: "new-incoming-theme",
      convId: "conv-incoming",
      convTitle: "Incoming Conv",
      memoryText: "Incoming Memory",
      sharedAvatarBytes: "INC-AV",
      uniqueChatImageBytes: "INC-IMG",
      skillName: "incoming-skill",
    });
    writeFileSync(join(paths.dataDir, "CLAUDE.md"), "# Incoming CLAUDE");
    writeAndroidSidecarSync({ version: 1, updatedAt: "2027-01-02T00:00:00.000Z", launchCount: 99 });
    const incomingZip = join(scratchDir, "rollback-incoming.zip");
    await executeBackupExportToPath(incomingZip);

    // 2. 建立目标机导入前的珍贵基线状态
    resetCleanRuntime();
    seedMachineState({
      themeId: "precious-baseline-theme",
      convId: "conv-precious",
      convTitle: "Precious Baseline Conv",
      memoryText: "Precious AI Memory",
      sharedAvatarBytes: "BASE-AV",
      uniqueChatImageBytes: "BASE-IMG",
      skillName: "precious-skill",
    });
    await memoryStore.enqueuePending({
      conversationId: "conv-precious",
      assistantId: conversations.DEFAULT_ASSISTANT_ID,
      assistantName: "Rikka",
      content: "Precious pending item",
    });
    writeFileSync(join(paths.dataDir, "AGENTS.md"), "# Precious Baseline AGENTS");
    writeAndroidSidecarSync({ version: 1, updatedAt: "2027-01-01T00:00:00.000Z", launchCount: 7 });
    jsonStore.saveState();
    await jsonStore.flushSaveState();

    // 3. 在 Stage 4 SQLite 与目录都已改写之后的 "after-db" 点位注入故障！
    await expect(
      restorePcBackupFromZipPath(incomingZip, {
        skipPluginReinstall: true,
        skipBackgroundExtraction: true,
        faultInjectionHook(point) {
          if (point === "after-db") {
            throw new Error("Simulated disk full right after SQLite & directories commit");
          }
        },
      }),
    ).rejects.toThrow("Simulated disk full");

    // 4. 严苛断言所有持久化面与内存态均已 100% 原子回滚到基线！
    expect(jsonStore.state.settings.themeId).toBe("precious-baseline-theme");
    expect(conversations.getConversation("conv-precious")?.title).toBe("Precious Baseline Conv");
    expect(conversations.getConversation("conv-incoming")).toBeUndefined();
    expect(memoryStore.getGlobalMemories()[0]?.content).toBe("Precious AI Memory");
    expect(memoryStore.getGlobalMemories()[0]?.source).toBe("ai");
    expect(memoryStore.getPending()[0]?.content).toBe("Precious pending item");
    expect(existsSync(join(paths.skillsDir, "precious-skill", "SKILL.md"))).toBe(true);
    expect(existsSync(join(paths.skillsDir, "incoming-skill"))).toBe(false);
    expect(readFileSync(join(paths.dataDir, "AGENTS.md"), "utf8")).toBe("# Precious Baseline AGENTS");
    expect(existsSync(join(paths.dataDir, "CLAUDE.md"))).toBe(false);
    expect(readAndroidSidecar()?.launchCount).toBe(7);
    expect(jsonStore.state.files.map((f) => f.id)).toEqual([1, 2]);
  });

  test("审查回归：斜杠差异零拷贝存活文件不被 GC 误删、SSE 断连 onProgress 抛错不触发回滚、纯设置恢复不推进会话代际", async () => {
    // 1. 准备一份全量备份包（含与本机同 sha256 的图片）
    resetCleanRuntime();
    seedMachineState({
      themeId: "incoming-theme",
      convId: "conv-1",
      convTitle: "Incoming Conv",
      memoryText: "M1",
      sharedAvatarBytes: "SHARED-BYTES-KEEP-ALIVE",
      uniqueChatImageBytes: "CHAT-BYTES-NEW",
      skillName: "sk-1",
    });
    const fullZip = join(scratchDir, "gc-slash-test.zip");
    await executeBackupExportToPath(fullZip);

    // 2. 目标机上的同内容文件记录使用正斜杠路径写法（模拟跨版本/环境变量混合斜杠）
    resetCleanRuntime();
    seedMachineState({
      themeId: "local-theme",
      convId: "conv-local",
      convTitle: "Local Conv",
      memoryText: "Local Mem",
      sharedAvatarBytes: "SHARED-BYTES-KEEP-ALIVE",
      uniqueChatImageBytes: "LOCAL-ONLY-DEAD",
      skillName: "sk-local",
    });
    const sharedPhysicalPath = jsonStore.state.files[0]!.path;
    const deadPhysicalPath = jsonStore.state.files[1]!.path;
    jsonStore.state.files[0]!.path = sharedPhysicalPath.replace(/\\/g, "/");

    // 3. 注入会在 98% / 100% 抛出 TypeError（模拟 SSE 客户端中途关页断连）的 onProgress 回调
    const summary = await restorePcBackupFromZipPath(fullZip, {
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
      onProgress(_msg, pct) {
        if ((pct ?? 0) >= 98) {
          throw new TypeError("Invalid state: Controller is already closed");
        }
      },
    });
    expect(summary.restoredAtTimestamp).toBeGreaterThan(0);
    // 零拷贝复用的存活物理文件绝不能因 `/` vs `\` 差异被误删，而真正无引用的旧文件正常回收！
    expect(existsSync(sharedPhysicalPath)).toBe(true);
    expect(existsSync(deadPhysicalPath)).toBe(false);
    expect(jsonStore.state.settings.themeId).toBe("incoming-theme");

    // 4. 选择性纯设置恢复 (requestedItems: []) 推进全局 restoreEpoch，但绝不推进 conversationRestoreEpoch 也不清 workingSet
    const convEpochBefore = getConversationRestoreEpoch();
    const globalEpochBefore = getRestoreEpoch();
    await restorePcBackupFromZipPath(fullZip, {
      requestedItems: [],
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(getRestoreEpoch()).toBeGreaterThan(globalEpochBefore);
    expect(getConversationRestoreEpoch()).toBe(convEpochBefore);
  });
});

describe("万轮级 SQLite 游标流式防 OOM、零内存页级回滚边界与 Tauri 本机路径直连恢复", () => {
  test("12,000 轮节点流式双轨导出与跨机恢复：覆盖裸 metadata.fileId / generate_image Pass-1 防串号、双门禁重封存、工作区检查点物化与 FTS5 精确命中", async () => {
    resetCleanRuntime();
    mkdirSync(paths.filesDir, { recursive: true });
    writeFileSync(join(paths.filesDir, "1.png"), "IMG-URL-REF-1");
    writeFileSync(join(paths.filesDir, "2.pdf"), "DOC-META-ONLY-REF-2");
    writeFileSync(join(paths.filesDir, "3.png"), "GENIMG-BARE-REF-3");

    jsonStore.state.files = [
      { id: 1, path: join(paths.filesDir, "1.png"), fileName: "url.png", mime: "image/png", size: 13 },
      { id: 2, path: join(paths.filesDir, "2.pdf"), fileName: "meta.pdf", mime: "application/pdf", size: 19 },
      { id: 3, path: join(paths.filesDir, "3.png"), fileName: "genref.png", mime: "image/png", size: 17 },
    ];
    jsonStore.state.nextFileId = 4;

    const liveDb = conversations.getConversationsDb()!;
    const CONV_10K = "10000000-0000-4000-8000-000000000001";
    const CONV_2K = "20000000-0000-4000-8000-000000000002";
    const CUT_MSG_ID = "10000000-0000-4000-8000-000000007999";

    let sealedPreMsg!: Message;
    const seed12kTxn = liveDb.transaction(() => {
      const insConv = liveDb.prepare(`
        INSERT INTO pc_conversation (
          id, assistant_id, title, system_prompt, suggestions, is_pinned,
          create_at, update_at, mode_injection_ids, lorebook_ids,
          workspace_id, workspace_cwd, engine_compactions, extension_selection
        ) VALUES (?, ?, ?, '', '[]', 0, ?, ?, '[]', '[]', ?, null, ?, null)
      `);
      const insNode = liveDb.prepare(
        "INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, 0)",
      );

      insConv.run(
        CONV_10K,
        conversations.DEFAULT_ASSISTANT_ID,
        "万轮长篇工作区会话",
        1000,
        9000,
        "ws-10k",
        JSON.stringify([
          {
            cutMessageId: CUT_MSG_ID,
            summary: "前 8,000 轮架构推演压缩摘要",
            tokensBefore: 240000,
            createdAt: "2027-01-02T10:00:00.000Z",
          },
        ]),
      );

      for (let i = 0; i < 10_000; i += 1) {
        const nodeId = `11000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const msgId =
          i === 7999
            ? CUT_MSG_ID
            : `12000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const isUser = i % 2 === 0;
        let parts: Message["parts"];
        if (i === 0) {
          parts = [
            { type: "text", text: "万轮起点锚定测试串ALPHA" },
            { type: "image", url: "/api/files/1/content", metadata: { fileId: 1 } },
          ];
        } else if (i === 1) {
          // 刻意构造仅含裸 metadata.fileId (无 /api/files/2/content URL) 的部件，验证陷阱 1 Pass-1 扫描不漏网
          parts = [
            { type: "text", text: "纯元数据引用节点" },
            { type: "text", text: "附件摘要", metadata: { fileId: 2 } },
          ];
        } else if (i === 2) {
          // 刻意构造仅在 generate_image 参数里含裸数字 reference_file_ids: [3] 的工具调用
          parts = [
            {
              type: "tool",
              toolCallId: "tc-gen-3",
              toolName: "generate_image",
              input: JSON.stringify({ prompt: "blueprint", reference_file_ids: [3] }),
              output: [{ type: "text", text: JSON.stringify({ status: "succeeded" }) }],
              approvalState: { type: "auto" },
            },
          ];
        } else if (i === 4999) {
          parts = [
            { type: "reasoning", reasoning: "中段深度思考" },
            { type: "text", text: "万轮中段锚定测试串BETA /api/files/1/content" },
          ];
        } else if (i === 9999) {
          parts = [{ type: "text", text: "第一万轮收尾真实预览句子" }];
        } else {
          parts = [{ type: "text", text: `turn-${i}-payload` }];
        }

        const msg: Message = {
          id: msgId,
          role: isUser ? "USER" : "ASSISTANT",
          parts,
          annotations: [],
          createdAt: "2027-01-02T00:00:00.000Z",
          finishedAt: "2027-01-02T00:00:01.000Z",
          modelId: null,
          usage: null,
          translation: null,
        };
        if (i === 4999) {
          sealedPreMsg = msg;
        }
        insNode.run(nodeId, CONV_10K, i, JSON.stringify([msg]));
      }

      insConv.run(
        CONV_2K,
        conversations.DEFAULT_ASSISTANT_ID,
        "两千轮副会话",
        2000,
        9500,
        null,
        null,
      );
      for (let j = 0; j < 2_000; j += 1) {
        const nodeId = `21000000-0000-4000-8000-${String(j).padStart(12, "0")}`;
        const msgId = `22000000-0000-4000-8000-${String(j).padStart(12, "0")}`;
        const text = j === 1999 ? "万轮终点锚定测试串OMEGA" : `sub-turn-${j}`;
        insNode.run(
          nodeId,
          CONV_2K,
          j,
          JSON.stringify([
            {
              id: msgId,
              role: j % 2 === 0 ? "USER" : "ASSISTANT",
              parts: [{ type: "text", text }],
              annotations: [],
              createdAt: "2027-01-02T01:00:00.000Z",
              finishedAt: null,
              modelId: null,
              usage: null,
              translation: null,
            },
          ]),
        );
      }

      insConv.finalize();
      insNode.finalize();
    });
    seed12kTxn();

    // 写入 4 种 pc_engine_entry 状态：合法封存(含文件引用)、未封存(null)、陈旧失配、孤儿锚定
    appendEngineEntries(liveDb, CONV_10K, "pi", sealedPreMsg.id, [
      {
        format: "pi-session-v3",
        entryId: "e-sealed-10k",
        payload: { url: "/api/files/1/content", sig: "keep-sig" },
      },
    ]);
    sealEngineEntries(liveDb, CONV_10K, "pi", sealedPreMsg.id, engineVisibleDigest([sealedPreMsg]));

    const unsealedAnchorId = `12000000-0000-4000-8000-${String(10).padStart(12, "0")}`;
    appendEngineEntries(liveDb, CONV_10K, "pi", unsealedAnchorId, [
      { format: "pi-session-v3", entryId: "e-null-10k", payload: { url: "/api/files/1/content" } },
    ]);

    const staleAnchorId = `12000000-0000-4000-8000-${String(11).padStart(12, "0")}`;
    appendEngineEntries(
      liveDb,
      CONV_10K,
      "pi",
      staleAnchorId,
      [{ format: "pi-session-v3", entryId: "e-stale-10k", payload: { url: "/api/files/1/content" } }],
      "stale-digest-do-not-forge",
    );

    appendEngineEntries(
      liveDb,
      CONV_10K,
      "pi",
      "non-existent-orphan-msg-id",
      [{ format: "pi-session-v3", entryId: "e-orphan-10k", payload: { orphan: true } }],
      "orphan-digest",
    );

    // 1) 执行 12,000 轮双轨流式导出（同步验证 room-v36-builder 磁盘流式建库与检查点逆序预游标）
    const zip12k = join(scratchDir, "stress-12000-turns.zip");
    const expRes = await executeBackupExportToPath(zip12k);
    expect(expRes.warnings).toEqual([]);

    const { withZipReader } = await import("../archive/zip-reader");
    const extractedRoomDb = join(scratchDir, "stress-12k-rikka_hub.db");
    await withZipReader(zip12k, async (reader) => {
      await reader.extractEntryToFile("rikka_hub.db", extractedRoomDb);
    });
    const rk = new Database(extractedRoomDb, { readonly: true });
    try {
      const roomNodeCount = (rk.prepare("SELECT COUNT(*) AS n FROM message_node").get() as { n: number }).n;
      // 10,000 + 1 条物化工作区检查点 + 2,000 = 12,001
      expect(roomNodeCount).toBe(12_001);
      const previewRow = rk
        .prepare("SELECT preview FROM ConversationEntity WHERE id = ?")
        .get(CONV_10K) as { preview: string };
      expect(previewRow.preview).toBe("第一万轮收尾真实预览句子");
      expect(rk.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      rk.close(true);
      rmSync(extractedRoomDb, { force: true });
    }

    // 2) 目标机预置同号 #1/#2/#3 私有文件（nextFileId = 20），先走 [DATABASE] 仅数据库恢复验证陷阱 1 零串号
    resetCleanRuntime();
    mkdirSync(paths.filesDir, { recursive: true });
    for (const id of [1, 2, 3]) {
      const p = join(paths.filesDir, `${id}.dat`);
      writeFileSync(p, `TARGET-PRIVATE-${id}`);
      jsonStore.state.files.push({
        id,
        path: p,
        fileName: `private-${id}.dat`,
        mime: "application/octet-stream",
        size: 16,
      });
    }
    jsonStore.state.nextFileId = 20;

    const dbOnlySummary = await restorePcBackupFromZipPath(zip12k, {
      requestedItems: ["DATABASE"],
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(dbOnlySummary.conversationsImported).toBe(2);
    // URL(#1) + 裸 metadata.fileId(#2) + generate_image reference_file_ids(#3) 全部被 Pass-1 捕获并分配 >=20 虚条目！
    expect(dbOnlySummary.placeholdersCreated).toBe(3);

    // 3) 再走全量恢复 [DATABASE, FILES]，验证 12,000 节点、FTS5 索引目录 1:1 自洽与双门禁摘要
    const fullSummary = await restorePcBackupFromZipPath(zip12k, {
      requestedItems: ["DATABASE", "FILES"],
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(fullSummary.conversationsImported).toBe(2);
    expect(fullSummary.filesImported).toBe(3);

    const targetDb = conversations.getConversationsDb()!;
    const totalNodes = (targetDb.prepare("SELECT COUNT(*) AS n FROM pc_message_node").get() as { n: number }).n;
    expect(totalNodes).toBe(12_000);
    expect(ensureFtsDirectory(targetDb)).toBeNull();

    expect(searchMessageFts(targetDb, "万轮起点锚定测试串ALPHA")[0]?.conversationId).toBe(CONV_10K);
    expect(searchMessageFts(targetDb, "万轮中段锚定测试串BETA")[0]?.conversationId).toBe(CONV_10K);
    expect(searchMessageFts(targetDb, "万轮终点锚定测试串OMEGA")[0]?.conversationId).toBe(CONV_2K);

    // 校验 3 类非 URL 引用也已全部重映射为 >= 20 的新 ID
    const node1Row = targetDb
      .prepare("SELECT messages FROM pc_message_node WHERE conversation_id = ? AND node_index = 1")
      .get(CONV_10K) as { messages: string };
    const node1MetaFid = JSON.parse(node1Row.messages)[0].parts[1].metadata.fileId as number;
    expect(node1MetaFid).toBeGreaterThanOrEqual(20);

    const node2Row = targetDb
      .prepare("SELECT messages FROM pc_message_node WHERE conversation_id = ? AND node_index = 2")
      .get(CONV_10K) as { messages: string };
    const node2RefFids = JSON.parse(JSON.parse(node2Row.messages)[0].parts[0].input)
      .reference_file_ids as number[];
    expect(node2RefFids[0]).toBeGreaterThanOrEqual(20);

    // 校验 pc_engine_entry 双门禁重封存与孤儿剔除
    const engineGroups = loadEngineEntries(targetDb, CONV_10K, "pi");
    expect(engineGroups.find((g) => g.anchorMessageId === "non-existent-orphan-msg-id")).toBeUndefined();
    const sealedNodeRow = targetDb
      .prepare("SELECT messages FROM pc_message_node WHERE conversation_id = ? AND node_index = 4999")
      .get(CONV_10K) as { messages: string };
    const postSealedMsg = JSON.parse(sealedNodeRow.messages)[0] as Message;
    expect(engineGroups.find((g) => g.anchorMessageId === sealedPreMsg.id)?.digest).toBe(
      engineVisibleDigest([postSealedMsg]),
    );
    expect(engineGroups.find((g) => g.anchorMessageId === unsealedAnchorId)?.digest).toBeNull();
    expect(engineGroups.find((g) => g.anchorMessageId === staleAnchorId)?.digest).toBe(
      "stale-digest-do-not-forge",
    );
  }, 45_000);

  test("0 会话 + 非空 pc_workspace 基线下的 Stage 6 零内存回滚（绝不误用旧 .pre-import.bak 且完整保住工作区）", async () => {
    seedMachineState({
      themeId: "inc-theme",
      convId: "conv-inc",
      convTitle: "Incoming",
      memoryText: "Inc",
      sharedAvatarBytes: "A",
      uniqueChatImageBytes: "B",
      skillName: "sk-inc",
    });
    const incZip = join(scratchDir, "empty-conv-ws-rollback.zip");
    await executeBackupExportToPath(incZip);

    // 构造目标机：先写一条旧会话生成陈旧 .pre-import.bak，随后清空会话但保留 1 个珍贵工作区！
    resetCleanRuntime();
    conversations.snapshotConversationsDbBeforeImport();
    writeFileSync(`${paths.conversationsDbPath}.pre-import.bak`, "STALE-LAST-WEEK-BAK-DO-NOT-READ");
    conversations.resetConversationsDbTo(
      [],
      [
        {
          id: "ws-precious-zero-conv",
          name: "零会话珍贵工作区",
          type: "managed",
          root: "",
          permission_preset: "full_access",
          trusted_at: 12345,
          create_at: 12345,
          update_at: 12345,
          last_access_at: 12345,
        },
      ],
      { sessions: [], entries: [] },
    );

    await expect(
      restorePcBackupFromZipPath(incZip, {
        skipPluginReinstall: true,
        skipBackgroundExtraction: true,
        faultInjectionHook(point) {
          if (point === "after-db") {
            throw new Error("Fault after replacing 0-conv + workspace DB");
          }
        },
      }),
    ).rejects.toThrow("Fault after replacing 0-conv + workspace DB");

    // 回滚后必须精确回到 0 会话 + 原有珍贵工作区完整存活！
    expect(conversations.countPcConversations(conversations.getConversationsDb()!)).toBe(0);
    const restoredWs = listWorkspaces();
    expect(restoredWs).toHaveLength(1);
    expect(restoredWs[0]?.id).toBe("ws-precious-zero-conv");
    expect(restoredWs[0]?.permissionPreset).toBe("full_access");
  });

  test("Tauri 本机路径直连预检与 SSE 恢复路由：严格拦截非环回/反代请求(403)，环回直读恢复零拷贝且 100% 不删用户源 .zip", async () => {
    seedMachineState({
      themeId: "tauri-direct-theme",
      convId: "conv-tauri-direct",
      convTitle: "Tauri Direct Path Restore",
      memoryText: "Direct Path Memory",
      sharedAvatarBytes: "DIRECT-AV",
      uniqueChatImageBytes: "DIRECT-IMG",
      skillName: "direct-skill",
    });
    const userLocalZip = join(scratchDir, "user-precious-local-backup.zip");
    await executeBackupExportToPath(userLocalZip);
    const originalZipSize = readFileSync(userLocalZip).byteLength;

    resetCleanRuntime();

    // 1) 非环回请求与伪造 X-Forwarded-For 的反代请求一律 403 拒绝
    const remoteInspectReq = new Request("http://127.0.0.1:8710/api/data/inspect/from-path", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: userLocalZip }),
    });
    markRequestNetworkContext(remoteInspectReq, "192.168.1.50");
    const remoteInspectRes = await routeApi(
      remoteInspectReq,
      new URL("http://127.0.0.1:8710/api/data/inspect/from-path"),
    );
    expect(remoteInspectRes.status).toBe(403);

    const proxiedImportReq = new Request("http://127.0.0.1:8710/api/data/import/from-path/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.9",
      },
      body: JSON.stringify({ sourcePath: userLocalZip, items: ["DATABASE", "FILES"] }),
    });
    markRequestNetworkContext(proxiedImportReq, "127.0.0.1");
    const proxiedImportRes = await routeApi(
      proxiedImportReq,
      new URL("http://127.0.0.1:8710/api/data/import/from-path/stream"),
    );
    expect(proxiedImportRes.status).toBe(403);

    // 2) 非 .zip 扩展名路径与 Windows 保留设备名拒绝 (400)
    const nonZipReq = new Request("http://127.0.0.1:8710/api/data/inspect/from-path", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: join(scratchDir, "secret.sqlite") }),
    });
    markRequestNetworkContext(nonZipReq, "127.0.0.1");
    expect(
      (await routeApi(nonZipReq, new URL("http://127.0.0.1:8710/api/data/inspect/from-path"))).status,
    ).toBe(400);

    // 3) 合法本机环回预检 + SSE 流式直读恢复
    const okInspectReq = new Request("http://127.0.0.1:8710/api/data/inspect/from-path", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: userLocalZip }),
    });
    markRequestNetworkContext(okInspectReq, "127.0.0.1");
    const okInspectRes = await routeApi(
      okInspectReq,
      new URL("http://127.0.0.1:8710/api/data/inspect/from-path"),
    );
    expect(okInspectRes.status).toBe(200);
    const inspectBody = (await okInspectRes.json()) as {
      status: string;
      sizeBytes: number;
      fileName: string;
      inspection: { format: string; hasDatabase: boolean; hasFiles: boolean };
    };
    expect(inspectBody.status).toBe("ok");
    expect(inspectBody.sizeBytes).toBe(originalZipSize);
    expect(inspectBody.fileName).toBe("user-precious-local-backup.zip");
    expect(inspectBody.inspection.format).toBe("pc-zip");

    const okImportReq = new Request("http://127.0.0.1:8710/api/data/import/from-path/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: userLocalZip, items: ["DATABASE", "FILES"] }),
    });
    markRequestNetworkContext(okImportReq, "127.0.0.1");
    const okImportRes = await routeApi(
      okImportReq,
      new URL("http://127.0.0.1:8710/api/data/import/from-path/stream"),
    );
    expect(okImportRes.status).toBe(200);
    const sseText = await okImportRes.text();
    expect(sseText).toContain("event: progress");
    expect(sseText).toContain("event: done");
    expect(jsonStore.state.settings.themeId).toBe("tauri-direct-theme");
    expect(conversations.getConversation("conv-tauri-direct")?.title).toBe("Tauri Direct Path Restore");

    // 铁律断言：用户的原始备份 .zip 文件必须 100% 完好留在原处，绝不被误删或截断！
    expect(existsSync(userLocalZip)).toBe(true);
    expect(readFileSync(userLocalZip).byteLength).toBe(originalZipSize);

    // 4) DNS Rebinding 防护：即使 remoteAddress 为 127.0.0.1，只要 Host 头为外部攻击域名，一律拒绝标记本机直连 (403)
    const dnsRebindInspectReq = new Request("http://127.0.0.1:8710/api/data/inspect/from-path", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "rebind.attacker.example:17455",
      },
      body: JSON.stringify({ sourcePath: userLocalZip }),
    });
    markRequestNetworkContext(dnsRebindInspectReq, "127.0.0.1");
    const dnsRebindRes = await routeApi(
      dnsRebindInspectReq,
      new URL("http://127.0.0.1:8710/api/data/inspect/from-path"),
    );
    expect(dnsRebindRes.status).toBe(403);
  });

  test("对抗审查回归：畸形旧消息重映射不击穿会话恢复、历史外键孤儿不阻断 Stage 6 回滚、Windows 设备命名空间/ADS 路径拦截与双轨导出单调进度", async () => {
    const { checkSafeHostZipFilePath } = await import("../../api/handlers/data");

    // 1) Win32 宿主路径严格校验：拦截 \\.\pipe\*.zip、\\?\*、NTFS ADS (:stream.zip)、盘符根相对路径与中间段保留名
    expect(checkSafeHostZipFilePath("\\\\.\\pipe\\evil.zip", "sourcePath", "win32").ok).toBe(false);
    expect(checkSafeHostZipFilePath("\\\\?\\C:\\Users\\a.zip", "sourcePath", "win32").ok).toBe(false);
    expect(checkSafeHostZipFilePath("C:\\Users\\app.exe:hidden.zip", "targetPath", "win32").ok).toBe(false);
    expect(checkSafeHostZipFilePath("\\relative-drive.zip", "sourcePath", "win32").ok).toBe(false);
    expect(checkSafeHostZipFilePath("C:\\Users\\CON\\backup.zip", "targetPath", "win32").ok).toBe(false);
    expect(checkSafeHostZipFilePath("C:\\Users\\conin$\\backup.zip", "targetPath", "win32").ok).toBe(false);
    expect(checkSafeHostZipFilePath("C:\\Users\\WhizWiz\\backup.zip", "sourcePath", "win32").ok).toBe(true);
    expect(checkSafeHostZipFilePath("\\\\nas\\backups\\daily.zip", "sourcePath", "win32").ok).toBe(true);

    // 2) 双轨导出进度百分比必须严格单调不递减（根治 80% → 14% 进度条倒退）
    seedMachineState({
      themeId: "progress-monotonic-theme",
      convId: "conv-progress",
      convTitle: "Monotonic Progress",
      memoryText: "Progress mem",
      sharedAvatarBytes: "P-AV",
      uniqueChatImageBytes: "P-IMG",
      skillName: "progress-skill",
    });
    const progressHistory: number[] = [];
    const monoZip = join(scratchDir, "monotonic-progress.zip");
    await executeBackupExportToPath(monoZip, {
      onProgress: (_msg, pct) => {
        if (typeof pct === "number") progressHistory.push(pct);
      },
    });
    expect(progressHistory.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < progressHistory.length; i += 1) {
      expect(progressHistory[i]!).toBeGreaterThanOrEqual(progressHistory[i - 1]!);
    }
    expect(progressHistory[progressHistory.length - 1]).toBe(100);

    // 3) 即使备份库中某条含文件引用的远古消息缺 parts 或含非数组 tool.output，engineVisibleDigest 也绝不抛错丢全库
    const { Database } = await import("bun:sqlite");
    const { ZipWriter } = await import("../archive/zip-writer");
    const { defaultSettings } = await import("../../app-config/defaults");
    const malformedDumpPath = join(scratchDir, "malformed-msg-dump.db");
    const mdb = new Database(malformedDumpPath, { create: true, readwrite: true });
    mdb.exec(`
      CREATE TABLE pc_conversation (
        id TEXT PRIMARY KEY NOT NULL, assistant_id TEXT NOT NULL, title TEXT NOT NULL,
        system_prompt TEXT NOT NULL DEFAULT '', suggestions TEXT NOT NULL DEFAULT '[]',
        is_pinned INTEGER NOT NULL DEFAULT 0, create_at INTEGER NOT NULL, update_at INTEGER NOT NULL,
        mode_injection_ids TEXT NOT NULL DEFAULT '[]', lorebook_ids TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE pc_message_node (
        id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL,
        node_index INTEGER NOT NULL, messages TEXT NOT NULL, select_index INTEGER NOT NULL DEFAULT 0
      );
    `);
    mdb
      .prepare("INSERT INTO pc_conversation (id, assistant_id, title, create_at, update_at) VALUES ('conv-malformed', ?, 'Surviving Legacy Conv', 1, 2)")
      .run(conversations.DEFAULT_ASSISTANT_ID);
    mdb
      .prepare("INSERT INTO pc_message_node VALUES ('node-malformed', 'conv-malformed', 0, ?, 0)")
      .run(
        JSON.stringify([
          // 故意构造：既含需要重映射的 metadata.fileId / URL，又令 tool.output 为非数组 + 第二条消息缺 parts
          {
            id: "msg-legacy-bad-tool",
            role: "ASSISTANT",
            parts: [
              { type: "text", text: "看图 /api/files/1/content" },
              { type: "tool", toolCallId: "tc1", toolName: "legacy_tool", input: "{}", output: "not-an-array" },
            ],
          },
          {
            id: "msg-legacy-no-parts",
            role: "USER",
            metadata: { fileId: 1 },
          },
        ]),
      );
    mdb.close();

    const malformedZip = join(scratchDir, "malformed-legacy.zip");
    const zw = new ZipWriter(malformedZip);
    zw.addJson("pc-backup.json", {
      version: 3,
      app: "RikkaHub PC",
      exportedAt: new Date().toISOString(),
      includedItems: ["DATABASE", "FILES"],
      state: {
        settings: defaultSettings(),
        files: [{ id: 1, path: "", fileName: "a.png", backupName: "att_1_a.png", mime: "image/png", size: 5 }],
      },
    });
    await zw.addFile("pc_conversations.db", malformedDumpPath);
    zw.addBuffer("upload/att_1_a.png", Buffer.from("ABCDE"));
    zw.finalize();

    // 先在活库预埋一条带历史外键孤儿节点的基准状态，验证 Stage 6 回滚不受历史孤儿外键报错阻断
    resetCleanRuntime();
    const liveDb = conversations.getConversationsDb()!;
    conversations.resetConversationsDbTo([
      {
        id: "conv-before-orphan-rbak",
        assistantId: conversations.DEFAULT_ASSISTANT_ID,
        systemPrompt: "使用图 /api/files/77/content",
        title: "Before Rollback Conv",
        messages: [],
        chatSuggestions: [],
        isPinned: false,
        createAt: 10,
        updateAt: 20,
        modeInjectionIds: [],
        lorebookIds: [],
      },
    ]);
    liveDb.exec("PRAGMA foreign_keys = OFF");
    liveDb.exec(
      "INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index) VALUES ('historical-orphan-node', 'deleted-conv-999', 0, '[]', 0)",
    );
    liveDb.exec("PRAGMA foreign_keys = ON");
    jsonStore.state.settings.themeId = "before-orphan-rollback-theme";

    await expect(
      restorePcBackupFromZipPath(malformedZip, {
        skipPluginReinstall: true,
        skipBackgroundExtraction: true,
        faultInjectionHook(point) {
          if (point === "after-state") {
            throw new Error("Simulated post-state fault with historical orphan in rbak");
          }
        },
      }),
    ).rejects.toThrow("Simulated post-state fault with historical orphan in rbak");

    // Stage 6 必须自动滤除历史孤儿外键违规并 100% 还原活库会话与内存 state！
    expect(jsonStore.state.settings.themeId).toBe("before-orphan-rollback-theme");
    expect(conversations.getConversation("conv-before-orphan-rbak")?.title).toBe("Before Rollback Conv");

    // 无故障注入正常恢复时，含畸形旧消息的会话库也必须 100% 成功导入且 dbReadError === null！
    const okSummary = await restorePcBackupFromZipPath(malformedZip, {
      skipPluginReinstall: true,
      skipBackgroundExtraction: true,
    });
    expect(okSummary.dbReadError).toBeNull();
    expect(okSummary.conversationsImported).toBe(1);
    expect(conversations.getConversation("conv-malformed")?.title).toBe("Surviving Legacy Conv");
  });

  test("PR #99 对抗回归：坏库降级与仅设置缺字节导入均在 Stage A 收敛——不中断在途生成、不串号本机附件、不拷贝孤儿聊天附件", async () => {
    resetCleanRuntime();
    const localFilePath = join(paths.filesDir, "1.txt");
    mkdirSync(paths.filesDir, { recursive: true });
    writeFileSync(localFilePath, "old-local-bytes");
    jsonStore.state.files = [
      { id: 1, path: localFilePath, fileName: "source.txt", mime: "text/plain", size: 15 },
    ];
    jsonStore.state.nextFileId = 2;
    conversations.resetConversationsDbTo([
      {
        id: "conv-keep-local",
        assistantId: conversations.DEFAULT_ASSISTANT_ID,
        systemPrompt: null,
        title: "Keep Local Chat",
        messages: [
          {
            id: "node-local-1",
            selectIndex: 0,
            messages: [
              {
                id: "msg-local-1",
                role: "USER",
                createdAt: "2027-01-02T00:00:00.000Z",
                finishedAt: "2027-01-02T00:00:00.000Z",
                modelId: null,
                usage: null,
                translation: null,
                annotations: [],
                parts: [
                  {
                    type: "document",
                    url: "/api/files/1/content",
                    fileName: "source.txt",
                    mime: "text/plain",
                    metadata: { fileId: 1 },
                  },
                ],
              },
            ],
          },
        ],
        chatSuggestions: [],
        isPinned: false,
        createAt: 100,
        updateAt: 200,
        modeInjectionIds: [],
        lorebookIds: [],
      },
    ]);

    // 挂载一条正在流式回复的在途生成控制器
    const streamCtrl = new AbortController();
    generating.set("conv-keep-local", streamCtrl);

    try {
      // 1) 导入 pc_conversations.db 损坏的桌面备份：含头像附件 (id=1) 与属于损坏聊天的孤儿附件 (id=2)
      const degradedZip = join(scratchDir, "pc-corrupt-db-fallback.zip");
      const zw1 = new ZipWriter(degradedZip);
      const nextCfg = defaultSettings();
      nextCfg.displaySetting.userAvatar = { type: "url", url: "/api/files/1/content" };
      zw1.addJson("pc-backup.json", {
        version: 3,
        app: "RikkaHub PC",
        exportedAt: new Date().toISOString(),
        includedItems: ["DATABASE", "FILES"],
        state: {
          settings: nextCfg,
          files: [
            { id: 1, path: "", fileName: "avatar.txt", backupName: "avatar.txt", mime: "text/plain", size: 10 },
            { id: 2, path: "", fileName: "chat-orphan.txt", backupName: "chat-orphan.txt", mime: "text/plain", size: 12 },
          ],
        },
      });
      zw1.addText("pc_conversations.db", "not a sqlite database");
      zw1.addText("upload/avatar.txt", "new-avatar");
      zw1.addText("upload/chat-orphan.txt", "orphan-bytes");
      zw1.finalize();

      const summary = await restorePcBackupFromZipPath(degradedZip, {
        skipPluginReinstall: true,
        skipBackgroundExtraction: true,
      });

      // Stage A 提前捕获坏库并降级 effectiveDb=false：在途生成绝不被中断！
      expect(streamCtrl.signal.aborted).toBe(false);
      expect(generating.get("conv-keep-local")).toBe(streamCtrl);
      expect(summary.dbReadError).toBeTruthy();
      expect(summary.appliedItems).toEqual(["FILES"]);

      // 本机保留会话及其原 1 号附件完好无损
      const keptConv = conversations.getConversation("conv-keep-local");
      expect(keptConv?.title).toBe("Keep Local Chat");
      const keptEntry = jsonStore.state.files.find((f) => f.id === 1);
      expect(keptEntry?.path).toBe(localFilePath);
      expect(readFileSync(keptEntry!.path, "utf8")).toBe("old-local-bytes");

      // 新头像被重映射到全新 ID（不覆盖 #1），且属于损坏会话的 chat-orphan.txt 绝不落入 filesDir
      const avatarUrl = (jsonStore.state.settings.displaySetting.userAvatar as { url?: string })?.url ?? "";
      expect(avatarUrl).not.toBe("/api/files/1/content");
      const avatarId = Number(/^\/api\/files\/(\d+)\/content$/.exec(avatarUrl)?.[1]);
      expect(avatarId).toBeGreaterThanOrEqual(2);
      const avatarEntry = jsonStore.state.files.find((f) => f.id === avatarId);
      expect(readFileSync(avatarEntry!.path, "utf8")).toBe("new-avatar");
      const allDiskContents = readdirSync(paths.filesDir)
        .filter((n) => n.endsWith(".txt"))
        .map((n) => readFileSync(join(paths.filesDir, n), "utf8"));
      expect(allDiskContents).not.toContain("orphan-bytes");

      // 2) 导入缺头像字节的仅设置备份：必须分配空路径虚条目并推进 nextFileId，绝不命中本机 #1 或后续新上传
      const missingAvatarZip = join(scratchDir, "pc-missing-avatar.zip");
      const zw2 = new ZipWriter(missingAvatarZip);
      const cfg2 = defaultSettings();
      cfg2.displaySetting.userAvatar = { type: "url", url: "/api/files/1/content" };
      zw2.addJson("pc-backup.json", {
        version: 3,
        app: "RikkaHub PC",
        exportedAt: new Date().toISOString(),
        includedItems: [],
        state: {
          settings: cfg2,
          files: [{ id: 1, path: "", fileName: "missing.txt", mime: "text/plain", size: 5 }],
        },
      });
      zw2.finalize();

      await restorePcBackupFromZipPath(missingAvatarZip, {
        skipPluginReinstall: true,
        skipBackgroundExtraction: true,
      });
      const danglingUrl = (jsonStore.state.settings.displaySetting.userAvatar as { url?: string })?.url ?? "";
      const danglingId = Number(/^\/api\/files\/(\d+)\/content$/.exec(danglingUrl)?.[1]);
      expect(danglingId).toBeGreaterThan(avatarId);
      const placeholderEntry = jsonStore.state.files.find((f) => f.id === danglingId);
      expect(placeholderEntry?.path).toBe("");
      expect(jsonStore.state.nextFileId).toBeGreaterThan(danglingId);
      expect(streamCtrl.signal.aborted).toBe(false);
    } finally {
      generating.delete("conv-keep-local");
    }
  });

  test("PR #100 对抗回归：无关 ZIP、伪装 settings.json、孤立损坏或异源 rikka_hub.db 均在写闸门外 400 拒绝——不中断生成、不覆写快照、不发恢复报告", async () => {
    resetCleanRuntime();
    const preImportBak = `${paths.statePath}.pre-import.bak`;
    writeFileSync(preImportBak, "keep-prior-snapshot");
    const streamCtrl = new AbortController();
    generating.set("conv-live-gen", streamCtrl);

    // 构造一个合法 SQLite 但属于其他软件（无 ConversationEntity）的伪装库
    const foreignSqlitePath = join(scratchDir, "cookies-foreign.sqlite");
    const foreignDb = new Database(foreignSqlitePath);
    foreignDb.exec("CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, name TEXT)");
    foreignDb.close();

    try {
      const makeInvalidZip = (
        name: string,
        populate: (zw: InstanceType<typeof ZipWriter>) => Promise<void> | void,
      ) => {
        const p = join(scratchDir, name);
        return (async () => {
          const zw = new ZipWriter(p);
          await populate(zw);
          zw.finalize();
          return p;
        })();
      };

      const badArchives: Array<{ zip: string; expectedCode: string }> = [
        {
          zip: await makeInvalidZip("bad-note.zip", (zw) => {
            zw.addText("note.txt", "hello");
          }),
          expectedCode: "not_a_rikkahub_backup",
        },
        {
          zip: await makeInvalidZip("bad-unrelated-settings.zip", (zw) => {
            zw.addJson("settings.json", { unrelatedApp: true });
          }),
          expectedCode: "not_a_rikkahub_backup",
        },
        {
          zip: await makeInvalidZip("bad-corrupt-only-db.zip", (zw) => {
            zw.addText("rikka_hub.db", "not SQLite");
          }),
          expectedCode: "invalid_backup_database",
        },
        {
          zip: await makeInvalidZip("bad-foreign-sqlite.zip", async (zw) => {
            await zw.addFile("rikka_hub.db", foreignSqlitePath);
          }),
          expectedCode: "invalid_backup_database",
        },
      ];

      const { restoreBackupFromZipPath } = await import("../index");
      for (const item of badArchives) {
        await expect(
          restoreBackupFromZipPath(item.zip, {
            skipPluginReinstall: true,
            skipBackgroundExtraction: true,
          }),
        ).rejects.toMatchObject({ code: item.expectedCode });

        expect(streamCtrl.signal.aborted).toBe(false);
        expect(generating.get("conv-live-gen")).toBe(streamCtrl);
        expect(readFileSync(preImportBak, "utf8")).toBe("keep-prior-snapshot");
        expect(jsonStore.state.settings.lastRestoreReport).toBeUndefined();
      }
    } finally {
      generating.delete("conv-live-gen");
    }
  });
});
