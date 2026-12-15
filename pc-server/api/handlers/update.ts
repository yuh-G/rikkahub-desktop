// api/handlers/update.ts — 应用更新路由（update/check|download|apply|skip）
// 纪律：纯搬迁自 server.ts routeApi()；GitHub Releases 检查/下载/覆盖安装流程原样保留。

import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { GithubRelease } from "../../foundation/types";
import { updatesCacheDir } from "../../foundation/paths";
import { readWithIdleTimeout } from "../../foundation/net";
import { PACKAGE_MANAGED, RUNNING_IN_CONTAINER, RUNTIME_PLATFORM } from "../../foundation/platform";
import { compareSemver } from "../../foundation/utils";
import {
  APP_VERSION,
  fetchGithubLatestRelease,
  fetchLatestReleaseFromHtmlRedirect,
  probeCachedInstaller,
  readSkippedVersion,
  UPDATE_R2_BASE,
  writeSkippedVersion,
} from "../../updates/index";
import { error, json, readJson, sseHeaders } from "../request";

/**
 * 从 Linux tar.gz 解压目录中定位服务端主二进制。
 * 优先匹配新版原生桌面双形态目录 `rikkahub-app/rikkahub-server`，并向下兼容历史版本 `rikkahub-pc/rikkahub-pc`。
 */
export function resolveExtractedLinuxServerBinary(extractDir: string): string | null {
  const candidates = [
    join(extractDir, "rikkahub-app", "rikkahub-server"),
    join(extractDir, "rikkahub-pc", "rikkahub-pc"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile() && statSync(candidate).size > 0) {
      return candidate;
    }
  }
  return null;
}

export type LinuxInPlaceUpdateResult =
  | {
      ok: true;
      exePath: string;
      backupPath: string | null;
      shellUpdated: boolean;
      needRestart: true;
    }
  | {
      ok: false;
      status: number;
      message: string;
    };

/**
 * 执行 Linux 原地热替换：
 *   1. staging + rename 原子替换随包资源目录（web-ui / icons / fonts）
 *   2. 同目录 staging (.new) + chmod 0755 + rename 覆盖当前运行中的服务端二进制（规避跨分区 EXDEV 与直接写 ETXTBSY）
 *   3. 同步原子替换同目录下的原生 Tauri 桌面壳 `rikkahub` 与桌面启动器脚本 `install-desktop.sh`
 *   4. 更新成功后尽力清理 updatesDir 下的 `extracted-*` 临时解压副本
 */
export function applyLinuxInPlaceUpdate(params: {
  currentExe: string;
  srcExe: string;
  updatesDir: string;
}): LinuxInPlaceUpdateResult {
  const srcExe = String(params.srcExe ?? "").trim();
  if (!srcExe) return { ok: false, status: 400, message: "缺少更新文件路径" };

  const resolvedSrcExe = resolve(srcExe);
  if (!existsSync(resolvedSrcExe)) return { ok: false, status: 404, message: "更新文件不存在" };
  if (!statSync(resolvedSrcExe).isFile() || statSync(resolvedSrcExe).size === 0) {
    return { ok: false, status: 400, message: "更新文件为空" };
  }

  // Security: srcExe 必须在受信任的 updatesDir 目录树内(download 解压到这里)。
  const updatesDir = resolve(params.updatesDir);
  const rel = relative(updatesDir, resolvedSrcExe);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, status: 400, message: "更新文件路径不在受信任目录内" };
  }

  const currentExe = resolve(params.currentExe);
  const currentAppDir = dirname(currentExe);
  if (!existsSync(currentExe)) {
    return { ok: false, status: 500, message: `当前可执行文件路径无效：${currentExe}` };
  }

  const newAppDir = dirname(resolvedSrcExe);

  // ── 1. 替换随包资源目录 (web-ui / icons / fonts) ────────────────────
  // 拷到 .<name>.new 再原子 rename 覆盖。web-ui 交换失败要中止更新(二进制换了前端没换,
  // 重启后前后端版本错位);icons/fonts 失败只降级显示,不阻塞。
  const swapAppResourceDir = (name: string): "ok" | "copy_failed" | "swap_failed" => {
    const currentDir = join(currentAppDir, name);
    const newDir = join(newAppDir, name);
    if (!existsSync(newDir)) return "ok";
    const staging = join(currentAppDir, `.${name}.new`);
    const bak = join(currentAppDir, `.${name}.bak`);
    try {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      cpSync(newDir, staging, { recursive: true });
      if (existsSync(currentDir)) {
        if (existsSync(bak)) rmSync(bak, { recursive: true, force: true });
        try {
          renameSync(currentDir, bak);
        } catch {
          /* 首次安装或并发清理下旧目录不存在时继续 */
        }
        try {
          renameSync(staging, currentDir);
          try {
            rmSync(bak, { recursive: true, force: true });
          } catch {
            /* 清理备份失败不阻塞主流程 */
          }
        } catch (swapErr) {
          console.warn(`[update/apply] ${name} swap failed, rolling back:`, swapErr);
          try {
            if (existsSync(bak)) renameSync(bak, currentDir);
          } catch {
            /* 尽力回滚 */
          }
          return "swap_failed";
        }
      } else {
        renameSync(staging, currentDir);
      }
      return "ok";
    } catch (err) {
      try {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      } catch {
        /* 尽力清理半截 staging */
      }
      console.warn(`[update/apply] ${name} update skipped:`, err);
      return "copy_failed";
    }
  };

  if (swapAppResourceDir("web-ui") === "swap_failed") {
    return { ok: false, status: 500, message: "替换前端资源失败，更新未完成" };
  }
  swapAppResourceDir("icons");
  swapAppResourceDir("fonts");

  // ── 2. 备份 + 原子替换当前服务端主二进制 ─────────────────────────────
  const backupPath = `${currentExe}.bak`;
  try {
    if (existsSync(backupPath)) unlinkSync(backupPath);
    copyFileSync(currentExe, backupPath);
  } catch (backupErr) {
    console.warn("[update/apply] binary backup skipped:", backupErr);
  }
  const stagingExe = `${currentExe}.new`;
  try {
    copyFileSync(resolvedSrcExe, stagingExe);
    try {
      chmodSync(stagingExe, 0o755);
    } catch {
      /* 非 POSIX 文件系统下忽略 chmod 失败 */
    }
    renameSync(stagingExe, currentExe);
  } catch (swapErr) {
    try {
      if (existsSync(stagingExe)) unlinkSync(stagingExe);
    } catch {
      /* 尽力清理失败的临时文件 */
    }
    console.warn("[update/apply] binary swap failed:", swapErr);
    return {
      ok: false,
      status: 500,
      message: `替换二进制失败：${swapErr instanceof Error ? swapErr.message : String(swapErr)}`,
    };
  }

  // ── 3. 同步替换同目录伴随可执行文件（Tauri 桌面壳 rikkahub 与桌面启动器脚本） ──
  const swapCompanionExecutable = (fileName: string): boolean => {
    const srcFile = join(newAppDir, fileName);
    if (!existsSync(srcFile) || !statSync(srcFile).isFile() || statSync(srcFile).size === 0) {
      return false;
    }
    const destFile = join(currentAppDir, fileName);
    if (resolve(destFile) === currentExe) return false;
    const stagingFile = join(currentAppDir, `.${fileName}.new`);
    try {
      copyFileSync(srcFile, stagingFile);
      try {
        chmodSync(stagingFile, 0o755);
      } catch {
        /* 非 POSIX 文件系统下忽略 chmod 失败 */
      }
      renameSync(stagingFile, destFile);
      return true;
    } catch (companionErr) {
      try {
        if (existsSync(stagingFile)) unlinkSync(stagingFile);
      } catch {
        /* 尽力清理伴随临时文件 */
      }
      console.warn(`[update/apply] companion ${fileName} swap skipped:`, companionErr);
      return false;
    }
  };

  const shellUpdated = swapCompanionExecutable("rikkahub");
  swapCompanionExecutable("install-desktop.sh");

  // ── 4. 清理 updatesDir/extracted-* 临时解压目录（避免每次更新残留 ~150MB 解压副本） ──
  const extractCandidate = dirname(newAppDir);
  const extractRel = relative(updatesDir, extractCandidate);
  if (/^extracted-[^/\\]+$/.test(extractRel)) {
    try {
      rmSync(extractCandidate, { recursive: true, force: true });
    } catch {
      /* 尽力清理解压临时目录 */
    }
  }

  return {
    ok: true,
    exePath: currentExe,
    backupPath: existsSync(backupPath) ? backupPath : null,
    shellUpdated,
    needRestart: true,
  };
}

export async function handleUpdateRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  // -- Update check / download ---------------------------------------------------
  // Queries GitHub Releases for the latest published release of the PC repo, compares its
  // tag (e.g. "v1.0.1") to APP_VERSION, and returns the diff so the About page can decide
  // whether to prompt the user. Unauthenticated GitHub API is capped at 60 req/hr/IP and
  // can 403 when the user's IP (or anyone behind the same NAT) has been hammering GitHub;
  // when that happens we fall back to scraping the public `github.com/<repo>/releases/latest`
  // redirect, which doesn't hit the API and isn't rate-limited.
  if (path === "update/check" && request.method === "GET") {
    const repo = "yuh-G/rikkahub-desktop";

    // 按当前运行平台挑选 release asset。命名约定：
    //   Windows: Rikkahub_<tag>_x64-setup.exe   (NSIS 安装器,含 exe+web-ui+icons)
    //   Linux:   Rikkahub_<tag>_linux_x64.tar.gz (二进制 + 前端资源一起打包,
    //            因为前端由 routeStatic 在运行时从文件系统读取,不嵌入二进制)
    //   macOS:   暂未发布 —— 返回 undefined,前端引导用户去 Release 页手动下载。
    // 容器化部署(Docker 等)无法通过替换二进制持久更新,直接返回 undefined,
    // 前端会提示用 docker pull 升级镜像。
    const pickAsset = (assets: NonNullable<GithubRelease["assets"]>): NonNullable<GithubRelease["assets"]>[number] | undefined => {
      if (RUNNING_IN_CONTAINER || PACKAGE_MANAGED) return undefined;
      if (RUNTIME_PLATFORM === "linux") {
        return assets.find((a) => /linux[-_]x64.*\.tar\.gz$/i.test(a.name ?? ""));
      }
      if (RUNTIME_PLATFORM === "mac") {
        return assets.find((a) => /\.dmg$/i.test(a.name ?? ""))
          ?? assets.find((a) => /(?:macos|darwin|mac)[-_]x64/i.test(a.name ?? ""));
      }
      return assets.find((a) => /x64[-_]setup\.exe$/i.test(a.name ?? ""))
        ?? assets.find((a) => /\.exe$/i.test(a.name ?? ""));
    };

    // API 不可用(rate limit)时的兜底:按命名约定直接拼 asset URL。
    const predictAssetName = (tag: string): string =>
      RUNTIME_PLATFORM === "linux" ? `Rikkahub_${tag}_linux_x64.tar.gz`
      : RUNTIME_PLATFORM === "mac" ? `Rikkahub_${tag}_mac_x64.dmg`
      : `Rikkahub_${tag}_x64-setup.exe`;

    // Helper: build the JSON response for a given release tag + metadata, apply skip logic.
    const buildResponse = (fields: Record<string, unknown>) => {
      const latest = String(fields.latest ?? "");
      const isNewer = compareSemver(latest, APP_VERSION) > 0;
      const skipped = readSkippedVersion();
      fields.current = APP_VERSION;
      fields.isNewer = isNewer;
      fields.isSkipped = isNewer && latest === skipped;
      fields.platform = RUNTIME_PLATFORM;
      fields.containerized = RUNNING_IN_CONTAINER;
      fields.packageManaged = PACKAGE_MANAGED;
      // 缓存探测只对 Windows 有意义(.exe 安装器可直接启动)。Linux 下 download 需要先解压
      // tar.gz 才能得到 apply 用的二进制路径,缓存的 tar.gz 不能直接 apply,所以跳过。
      if (!RUNNING_IN_CONTAINER && RUNTIME_PLATFORM === "win") {
        fields.cachedInstallerPath = probeCachedInstaller(String(fields.fileName ?? ""), latest, isNewer && !fields.isSkipped);
      }
      // Windows 下载源改走 R2 镜像(国内/全球都快,与官网同源);fileName 即 R2 对象名。
      // Linux R2 无预编译包,保留 GitHub Release 直链。
      if (!RUNNING_IN_CONTAINER && RUNTIME_PLATFORM === "win" && String(fields.fileName ?? "")) {
        fields.downloadUrl = `${UPDATE_R2_BASE}/${fields.fileName}`;
      }
      return json(fields);
    };

    // Step 1: Use the rate-limit-free HTML redirect (HEAD to github.com/releases/latest)
    // to discover the latest version tag. This never hits api.github.com so it never
    // 403s — even when the user's IP has exhausted the 60 req/hr unauthenticated quota.
    try {
      const redirect = await fetchLatestReleaseFromHtmlRedirect(repo);
      const isNewer = compareSemver(redirect.tag, APP_VERSION) > 0;

      // If no update available, return immediately — zero API calls.
      if (!isNewer) {
        return buildResponse({
          latest: redirect.tag,
          title: "",
          notes: "",
          htmlUrl: redirect.htmlUrl,
          downloadUrl: "",
          fileName: "",
          size: 0,
          source: "redirect",
        });
      }

      // Step 2: There IS a newer version. Try the GitHub API for full release details
      // (release notes, asset URLs, etc.). If the API is rate-limited, fall back to
      // predicting the asset URL from the naming convention.
      try {
        const release = await fetchGithubLatestRelease(repo);
        const tag = (release.tag_name ?? "").replace(/^v/i, "");
        const assets = release.assets ?? [];
        const installer = pickAsset(assets);
        return buildResponse({
          latest: tag,
          title: release.name ?? release.tag_name ?? "",
          notes: release.body ?? "",
          htmlUrl: release.html_url ?? redirect.htmlUrl,
          downloadUrl: installer?.browser_download_url ?? "",
          fileName: installer?.name ?? "",
          size: installer?.size ?? 0,
          source: "api",
        });
      } catch {
        // API failed (rate limit etc.) — use the version from redirect + predicted asset URL.
        // 容器化、系统包管理器托管(AUR/deb/Nix)或 macOS(无发布物)时不预测 URL,引导用户通过对应渠道升级。
        if (RUNNING_IN_CONTAINER || PACKAGE_MANAGED || RUNTIME_PLATFORM === "mac") {
          return buildResponse({
            latest: redirect.tag,
            title: `v${redirect.tag}`,
            notes: "",
            htmlUrl: redirect.htmlUrl,
            downloadUrl: "",
            fileName: "",
            size: 0,
            source: "redirect",
          });
        }
        const fileName = predictAssetName(redirect.tag);
        return buildResponse({
          latest: redirect.tag,
          title: `v${redirect.tag}`,
          notes: "",
          htmlUrl: redirect.htmlUrl,
          downloadUrl: `https://github.com/${repo}/releases/download/v${redirect.tag}/${fileName}`,
          fileName,
          size: 0,
          source: "redirect",
        });
      }
    } catch {
      // Both redirect and API failed — very rare (network down, DNS failure, etc.)
      return error("检查更新失败：无法连接 GitHub，请检查网络连接", 502);
    }
  }
  // Downloads a release asset to the temp dir's rikkahub-updates subfolder and returns the
  // local path. Windows: the UI then asks the Tauri shell to launch the .exe installer.
  // Linux: the UI calls update/apply to swap the running binary. The user explicitly confirms
  // the restart so we don't race a process that's about to be replaced.
  if (path === "update/download" && request.method === "POST") {
    // 流式下载:响应是 text/event-stream,边下载边写盘边推 progress 事件,完成推 done(含
    // 本地路径)/error。前端用 fetch + ReadableStream 解析——之前用 arrayBuffer 一次性下完
    // 才返回,前端 XHR onprogress 下载期间收不到任何字节,进度条纹丝不动。
    let body: { url?: string; fileName?: string };
    try {
      body = await readJson<{ url?: string; fileName?: string }>(request);
    } catch {
      return error("Invalid request body", 400);
    }
    const url = String(body.url ?? "").trim();
    if (!/^https:\/\//i.test(url)) return error("Invalid download URL", 400);
    // 只放行 GitHub 与自建 R2 镜像,缩小 URL 被篡改时的攻击面。
    // 批次二 R5-5:R2 侧此前用 pub-[a-f0-9]+\.r2\.dev 泛匹配,等于放行【任何人】的 R2
    // 公共桶——配合 probeCachedInstaller"文件名含版本号的 .exe 即缓存安装器",已授权
    // 客户端可诱导下载任意 exe 并在下次检查更新时被当作"直接安装"候选。收紧为
    // UPDATE_R2_BASE 的精确 host。
    const host = (() => {
      try {
        return new URL(url).host.toLowerCase();
      } catch {
        return "";
      }
    })();
    const r2Host = new URL(UPDATE_R2_BASE).host.toLowerCase();
    if (host !== "github.com" && host !== r2Host && !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.githubusercontent\.com$/.test(host)) {
      return error(`Refusing to download from untrusted host: ${host}`, 400);
    }
    const sanitized = String(body.fileName ?? "").replace(/[^A-Za-z0-9._\-]/g, "") || "rikkahub-update";
    // Windows: launch_installer 只认 .exe(lib.rs 路径检查);Linux: asset 是 tar.gz,保留原名。
    const fileName = RUNTIME_PLATFORM === "win"
      ? (/\.exe$/i.test(sanitized) ? sanitized : `${sanitized}.exe`)
      : sanitized;
    mkdirSync(updatesCacheDir, { recursive: true });
    const targetPath = join(updatesCacheDir, fileName);

    // 批次二 R5-5:下载流补 cancel 处理。此前客户端断开后 fetch/写盘循环只能靠 enqueue
    // 抛错间接终止,Bun 的 file writer 不走 end(),半截文件+句柄一直留到 GC。现在:
    //   cancel → abort 上游 fetch → 读循环立刻抛 AbortError → finally 统一收尾。
    // 半截文件必须删:probeCachedInstaller 把"文件名含版本号且 size>0 的 .exe"当作可
    // 直接安装的缓存安装器,残留的半截安装包会在下次检查更新时被当成完整品提供给用户。
    const abort = new AbortController();
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        const send = (obj: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
          } catch { /* 客户端已断开(cancel 已触发),丢弃事件 */ }
        };
        let writer: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null = null;
        let downloadComplete = false;
        try {
          // 专题7:下载流空闲看门狗。CDN 静默挂死(TCP 通但不回字节)时,若无上限,
          // 响应头等待或 reader.read() 永久悬挂,前端进度条永久卡住且无错误提示。
          // 超时抛错后走下方 catch:推 error 事件、abort 掉底层连接、finally 删半截文件。
          const res = await readWithIdleTimeout(
            () => fetch(url, { redirect: "follow", headers: { "User-Agent": "RikkaHub-PC" }, signal: abort.signal }),
            30_000,
            "下载连接超时：30s 内未收到服务器响应",
          );
          if (!res.ok || !res.body) {
            // D2(复查):错误分支的正文读取同样要看门狗——非 2xx 头到达后服务器悬挂不回
            // 正文时 res.text() 会永久挂起,进度条卡死且无报错。超时/失败都按空文案处理。
            const text = res.ok
              ? "no response body"
              : await readWithIdleTimeout(() => res.text(), 10_000, "error body timeout").catch(() => "");
            send({ type: "error", message: `Download failed: ${res.status} ${String(text).slice(0, 200)}` });
            return;
          }
          const total = Number(res.headers.get("content-length") || 0);
          const reader = res.body.getReader();
          writer = Bun.file(targetPath).writer();
          let received = 0;
          while (true) {
            const { done, value } = await readWithIdleTimeout(
              () => reader.read(),
              60_000,
              "下载停滞：60s 未收到任何数据，已中断（网络或下载源异常，请重试）",
            );
            if (done) break;
            await writer.write(value);
            received += value.length;
            const percent = total > 0 ? Math.round((received / total) * 100) : 0;
            send({ type: "progress", loaded: received, total, percent });
          }
          await writer.end();
          writer = null;
          downloadComplete = true;

          if (RUNTIME_PLATFORM === "win") {
            // targetPath 指向 .exe 安装器,前端交给 Tauri launch_installer。
            send({ type: "done", path: targetPath, size: received });
            return;
          }
          // Linux: 下载的是 tar.gz(二进制 + 前端资源),解压后返回内部二进制路径,
          // update/apply 据此连同同目录的 web-ui 一起替换。
          const extractBase = fileName.replace(/\.tar\.gz$/i, "") || "rikkahub-pc";
          const extractDir = join(updatesCacheDir, `extracted-${extractBase}`);
          try { rmSync(extractDir, { recursive: true, force: true }); } catch { /* 清理上一次解压残留 */ }
          mkdirSync(extractDir, { recursive: true });
          const tar = Bun.spawnSync(["tar", "xzf", targetPath, "-C", extractDir]);
          if (tar.exitCode !== 0) {
            send({ type: "error", message: `解压更新包失败：${tar.stderr?.toString().trim() || `tar exited ${tar.exitCode}`}` });
            return;
          }
          // 解压后约定结构:优先 extractDir/rikkahub-app/rikkahub-server (新版桌面+无头双形态),
          // 兼容旧版 extractDir/rikkahub-pc/rikkahub-pc。
          const innerExe = resolveExtractedLinuxServerBinary(extractDir);
          if (!innerExe) {
            send({ type: "error", message: "解压后未找到可执行文件（更新包结构异常）" });
            return;
          }
          try { chmodSync(innerExe, 0o755); } catch { /* best-effort */ }
          send({ type: "done", path: innerExe, size: received });
        } catch (err) {
          // 看门狗超时后底层 fetch 仍挂着(race 无法取消 promise),显式 abort 释放连接。
          try { abort.abort(); } catch { /* 已 abort 或未发起 */ }
          send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          if (writer) {
            try { await writer.end(); } catch { /* 尽力关句柄 */ }
          }
          if (!downloadComplete) {
            try { unlinkSync(targetPath); } catch { /* 可能尚未创建 */ }
          }
          try { controller.close(); } catch { /* cancel 后流已关闭 */ }
        }
      },
      cancel() {
        abort.abort();
      },
    });
    return new Response(stream, { headers: sseHeaders({ "Cache-Control": "no-store" }) });
  }
  // Linux only: 把刚下载并解压的新版本(二进制 + 前端资源)原地替换到当前应用目录。
  // download 已把 tar.gz 解压到 <tmp>/rikkahub-updates/extracted-*/rikkahub-pc/,其中含新
  // 二进制和 web-ui。这里:
  //   1. 用 staging + rename 原子替换 web-ui 目录(routeStatic 每次请求重读,换完立即生效)
  //   2. rename 新二进制覆盖正在运行的二进制(Linux 允许,旧进程继续用旧 inode 直到退出)
  // 替换成功后前端提示用户重启;systemd 配 Restart=always 的会自动拉起新版本。
  //
  // Windows 走 Tauri NSIS 安装器,macOS 暂不支持原地更新 —— 都在此拒绝。Docker 也不行
  // (容器重建即丢失替换),应 docker pull。
  if (path === "update/apply" && request.method === "POST") {
    if (RUNTIME_PLATFORM !== "linux") return error("仅 Linux 支持原地更新", 400);
    if (RUNNING_IN_CONTAINER) return error("容器化部署无法原地更新，请通过 docker pull 升级镜像", 400);
    if (PACKAGE_MANAGED) return error("当前通过系统包管理器安装，请通过系统包管理器升级", 400);
    try {
      const body = await readJson<{ path?: string }>(request);
      const result = applyLinuxInPlaceUpdate({
        currentExe: process.execPath,
        srcExe: String(body.path ?? ""),
        updatesDir: updatesCacheDir,
      });
      if (!result.ok) {
        return error(result.message, result.status);
      }
      return json({
        status: "ok",
        exePath: result.exePath,
        backupPath: result.backupPath,
        shellUpdated: result.shellUpdated,
        needRestart: result.needRestart,
      });
    } catch (err) {
      return error(`应用更新失败：${err instanceof Error ? err.message : String(err)}`, 500);
    }
  }
  if (path === "update/skip" && request.method === "POST") {
    const body = await readJson<{ version?: string }>(request);
    const version = String(body.version ?? "").trim().replace(/^v/i, "");
    if (!version) return error("Missing version", 400);
    writeSkippedVersion(version);
    return json({ status: "ok", skipped: version });
  }
  return null;
}
