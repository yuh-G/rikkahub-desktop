// foundation/paths.ts — 路径常量
// 纪律：只导出路径字符串，不依赖业务逻辑，不引入副作用。

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

// 仓库根（web-ui/、fonts/、icons/、pc-data/ 的父目录）。本文件位于 pc-server/foundation/，
// 所以是上两级。注意 import.meta.dir 是位置敏感的：这段代码原在 pc-server/server.ts 时
// 只需 ".."，搬进本文件时漏改导致源码运行下 rootDir 指向 pc-server/——静态 UI/内置字体/
// 图标/开发数据目录全部失联（打包 exe 走 executableDir 分支不受影响）。若再移动本文件必须同步调整。
export const sourceRootDir = resolve(import.meta.dir, "..", "..");
export const executableDir = dirname(process.execPath);
export const rootDir = existsSync(join(executableDir, "web-ui")) ? executableDir : sourceRootDir;

/**
 * 解析默认数据目录：
 *   1. 显式环境变量 `RIKKAHUB_PC_DATA_DIR` 最高优先（Tauri 壳已按自身策略解析后透传给 sidecar）；
 *   2. Linux 系统包管理器只读安装目录（`/opt/...`、`/usr/...`、`/nix/store/...` 或 `RIKKAHUB_PACKAGE_MANAGED=1`）下，
 *      程序同级 `pc-data` 普通用户无写权限，自动落入 `${XDG_DATA_HOME:-$HOME/.local/share}/rikkahub-desktop`
 *      （同时无缝继承早期社区 deb/AUR 包已落盘的 `rikkahub-pc/pc-data` 或 `rikkahub-pc` 数据目录）；
 *   3. 便携目录 / Windows / Docker(`/app`) 保持传统 `<rootDir>/pc-data`。
 */
export function resolveDefaultDataDir(
  appRootDir: string = rootDir,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  pathExists: (p: string) => boolean = existsSync,
): string {
  const explicit = env.RIKKAHUB_PC_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);

  const pkgFlag = env.RIKKAHUB_PACKAGE_MANAGED?.trim();
  const isReadOnlySystemInstall =
    platform === "linux" &&
    ((Boolean(pkgFlag) && pkgFlag !== "0") ||
      appRootDir.startsWith("/opt/") ||
      appRootDir.startsWith("/usr/") ||
      appRootDir.startsWith("/nix/store/"));

  if (isReadOnlySystemInstall) {
    const xdgBase =
      env.XDG_DATA_HOME?.trim() ||
      (env.HOME?.trim() ? `${env.HOME.trim()}/.local/share` : "");
    if (xdgBase) {
      const modernDir = `${xdgBase}/rikkahub-desktop`;
      if (pathExists(`${modernDir}/state.json`)) return modernDir;
      const legacyNested = `${xdgBase}/rikkahub-pc/pc-data`;
      if (pathExists(`${legacyNested}/state.json`)) return legacyNested;
      const legacyFlat = `${xdgBase}/rikkahub-pc`;
      if (pathExists(`${legacyFlat}/state.json`)) return legacyFlat;
      return modernDir;
    }
  }

  return resolve(join(appRootDir, "pc-data"));
}

export const dataDir = resolveDefaultDataDir();

export const filesDir = join(dataDir, "files");
// 纯衍生图像缓存目录（与 files/ 平级隔离，不进任何备份包）：
// - thumbs/：附件胶囊使用的 128×128 物理微缩略图；
// - model-images/：超限大图发往上游模型的视觉线规衍生缓存（256 MB LRU 自动淘汰）。
export const cacheDir = join(dataDir, "cache");
export const thumbsCacheDir = join(cacheDir, "thumbs");
export const modelImagesCacheDir = join(cacheDir, "model-images");
export const skillsDir = join(dataDir, "skills");
// 工作区宿主目录(agent 模式)。managed 型工作区在 workspaces/<id>/{files/, tmp/} 下托管:
// files/ 是模型可见的边界根,tmp/ 放超长 shell 输出落盘等 PC 侧杂物;folder 型工作区
// root 指向用户真实目录,但 tmp/ 仍在这里(不污染用户目录)。
export const workspacesDir = join(dataDir, "workspaces");
// 用户上传的自定义字体。跟 files/skills 同级，落在 pc-data/ 下，gitignored 且应用更新不覆盖。
export const customFontsDir = join(dataDir, "fonts");
// pi 引擎的数据目录(pi 的 agentDir,方案 §5.9):<数据目录>/engines/pi/。pi 驱动创建时把
// PI_CODING_AGENT_DIR 指到这里(pi-engine/agent-dir),插件经 getAgentDir() 找自己的配置/状态文件
// 也落在这里。auth.json/models.json 永不写入——模型与密钥经 ModelRuntime 内存注册注入,唯一事实源
// 是 state.json;技能与全局 AGENTS.md 也不住这里(应用级资源,见 skillsDir / globalAgentsPath)。
// 不进任何备份。旧位置 pi-agent/ 由启动卫生(data-dir-hygiene)退役删除。
export const piAgentDir = join(dataDir, "engines", "pi");
// 引擎宿主进程的登记(P7.2.6):每个起过的宿主进程一个 <pid>.json,主程序下次启动据此清扫上次留下的进程
// (subprocess-engine/supervisor 的 sweepStaleEngineHosts)。不进任何备份。
export const engineHostRecordsDir = join(dataDir, "engine-hosts");
// 全局工作区指引(引擎中立:所有 agent 引擎共读的用户层指令文件,pi 经
// agentsFilesOverride 虚拟文件注入原生上下文件管线,未来引擎直接 import agents/ 域同源消费)。
export const globalAgentsPath = join(dataDir, "AGENTS.md");
export const statePath = join(dataDir, "state.json");
// APP 端结构化扩展资产旁车（彻底取代旧二进制僵尸模板库 rikka_hub_cached.db）：
// 持久化 Android 独有顶层/显示/助手/会话/账户供应商字段与 Room v36 扩展实体表及非 /profile.md 记忆文件，
// 随 PC→PC 的 pc-backup.json 无损携带、随 PC→APP 的 settings.json & rikka_hub.db 外键过滤还原。
export const androidSidecarPath = join(dataDir, "android-sidecar.json");
// APP 端多轮画室媒体目录（APP→PC→APP 无损透传，排除 *.part 残片）。
export const mediaCreationDir = join(dataDir, "media_creation");
// 界面 origin 接力的落脚点记录(api/origin-relay.ts 读写):只描述「这台机器上的浏览器
// 存储在哪」,跨机恢复带过去只会误导——绝不进任何备份(备份是 export.ts 显式组装的,
// 不会扫到这里;改动备份逻辑时保持这一点)。
export const uiOriginRecordPath = join(dataDir, "ui-origin.json");
// 会话活库（SQLite，WAL）。1.2.6：会话从 state.json 迁出，改用 SQLite 增量写——流式只
// upsert 当前在长的那个节点行，不再每 200ms 全量重写 state.json。与备份库（导出时现场
// 生成、Android 兼容）是不同文件/表名/schema：活库 pc_conversation/pc_message_node 为 PC
// 超集（含 system_prompt，Android 备份库没有这列）。
// 详见 conversation-persistence-design.md。
export const conversationsDbPath = join(dataDir, "rikka_hub.db");
export const skipVersionPath = join(dataDir, "skip-version.txt");
// 已下载更新包的缓存目录。放在持久的 dataDir 下（而非系统 tempDir）——系统临时目录会被
// OS/磁盘清理/重启清掉，会导致"下次进更新界面又得重下"。Windows 存 .exe 安装器，Linux
// 存 tar.gz 及其解压产物。probeCachedInstaller / update/download / update/apply 共用。
export const updatesCacheDir = join(dataDir, "updates");

export const memoryDir = join(dataDir, "memory");
export const globalMemoryPath = join(memoryDir, "global_memory.json");
export const assistantMemoryPath = join(memoryDir, "assistant_memory.json");
export const pendingMemoryPath = join(memoryDir, "pending_memory.json");

export const deviceIdPath = join(dataDir, "device-id.txt");

// OAuth 登录方(如 Sign in with ChatGPT)的稳定安装标识。与 analytics 的 device-id.txt
// 刻意分开(两个信任域不共用指纹,见 auth/flows.ts oauthDeviceId 头注)。
export const oauthDeviceIdPath = join(dataDir, "oauth-device-id.txt");

// 启动/崩溃取证黑匣子(issue 后端无声退出)。boot-trace.ts 用"启动标记→干净退出删除→
// 崩溃残留"机制:正常用下来 logs/ 里什么都不留,只有"上次没干净退出"才残留一份遗言。
//   pending:本次启动的里程碑标记,Bun.serve 监听成功即删;留到下次启动 = 上次崩了。
//   server.log:capturePreviousBootTrace 把残留 pending 转存成这份供查看(含崩溃区间判读)。
export const logsDir = join(dataDir, "logs");
export const bootPendingPath = join(logsDir, "server.boot.pending.log");
export const bootLogPath = join(logsDir, "server.log");

// 内嵌 bash 运行时的落地目录(仅 Windows)。固定路径(非系统 tmp)——杀软对固定路径的
// 已签名/已知文件更友好,且随应用生命周期(卸载 dataDir 即一并清)。仅版本戳变更时整目录
// 重落地,不频繁删写。落地保持 MSYS2 的 usr/bin/ 平铺(exe 与 msys-*.dll 同目录,见
// scripts/build-bash-bundle.ts 头注)。
export const runtimeBinDir = join(dataDir, "runtime-bin");
export const embeddedBashDir = join(runtimeBinDir, "bash");
export const embeddedBashExe = join(embeddedBashDir, "usr", "bin", "bash.exe");
export const embeddedBashStampPath = join(embeddedBashDir, ".rikkahub-stamp.json");

export const MODELS_DEV_CACHE_PATH = join(dataDir, "models-dev-cache.json");
