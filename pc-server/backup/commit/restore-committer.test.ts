// backup/commit/restore-committer.test.ts — 第 4 层 6 阶段热状态移植提交器：16 组合选择性矩阵、防串号/裂图治愈、并发闸门与故障注入全量回滚单测

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedDataDir = mkdtempSync(join(tmpdir(), "rkh-restore-committer-test-"));
process.env.RIKKAHUB_PC_DATA_DIR = isolatedDataDir;

const paths = await import("../../foundation/paths");
const jsonStore = await import("../../persistence/json-store");
const { defaultState } = await import("../../app-config/defaults");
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
const { appClients } = await import("../../api/sse");
const {
  BackupConflictError,
  getConversationRestoreEpoch,
  getRestoreEpoch,
  resetBackupMutexForTests,
  withRestoreCommitGate,
} = await import("../mutex");
const { inspectBackupArchive } = await import("../archive/inspect");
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
