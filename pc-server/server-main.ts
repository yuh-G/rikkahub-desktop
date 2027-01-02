// server-main.ts — 主程序(进程角色 server):数据目录锁、端口绑定、路由分发。入口 server.ts 认出角色后才动态
// 加载本文件(foundation/process-roles.ts)。
import { dataDir, statePath, uiOriginRecordPath } from "./foundation/paths";
import { consumeParentShellPid, startParentShellWatchdog } from "./foundation/parent-watchdog";
import { RUNNING_IN_CONTAINER } from "./foundation/platform";
import { setActualServingPort } from "./foundation/net";
import { bindFirstUsable, DESKTOP_DEFAULT_PORT, defaultPreferredPort, isLoopbackHostname, planBindAttempts, resolveListenHostnames, stopListeners, uiOrigin } from "./foundation/port-binding";
import { planOriginRelay } from "./foundation/origin-relay";
import { createOriginRelayApi, readUiOriginRecord } from "./api/origin-relay";
import { flushSaveState, peekPreferredPort, saveState } from "./persistence/json-store";
import { asrRealtimeSessions, sendAsrAudio, startAsrRealtimeSession, stopAsrRealtimeSession } from "./media/asr";
import { error, json } from "./api/request";
import { startAnalytics } from "./app-config/analytics";
import { bootstrap } from "./bootstrap";
import { getStartupStatus, isStartupReady, markStartupFailed, markStartupReady } from "./foundation/startup-gate";
import {
  DataDirLockedError,
  acquireDataDirLock,
  releaseDataDirLock,
  updateDataDirLockMetadata,
  type ServerRuntimeMode,
} from "./persistence/instance-lock";
import { APP_VERSION } from "./updates/index";
import { runDataDirHygiene } from "./persistence/data-dir-hygiene";
import { generating } from "./conversations/generation-state";
import { handleAuthTokenRequest, handleWebAuthStatus, isWebAuthAuthorized, warnIfExposedWithoutAuth } from "./api/auth";
import { routeStatic } from "./api/static";
import { routeApi } from "./api/router";
import { hasProxyForwardHeaders, isLoopbackAddress, isTrustedLocalHostHeader, markRequestNetworkContext } from "./api/net-context";
import { loadModelsDev, modelsDevCache } from "./inference-engine/providers";
import { backfillModelCapabilities, backfillModelDisplayNames } from "./model-providers/display-names";
import { checkpointConversationsDb, flushConvDirtyNow, getConversation, persistConversation } from "./conversations";

import process from "node:process";
import { existsSync } from "node:fs";
import { installProcessSafetyNet, reportError } from "./observability/app-errors";
import { bootCleanExit, bootMilestone, bootNote, bootTraceStartup, readPreviousCrashLog } from "./observability/boot-trace";
import { waitForActiveRestoreCommit } from "./backup/mutex";
import { killTrackedDetachedChildren } from "./workspace/tools/shell";
import { disposeEngineHosts } from "./engines";

// 全面审查 4-2:进程级异常兜底必须最早安装,罩住后续启动期与运行期的一切
// 定时器/游离 Promise 顶层抛错(SIGINT/SIGTERM 的优雅停机在文件尾另行注册)。
installProcessSafetyNet();

const parentShellPid = consumeParentShellPid();

const args = new Set(Bun.argv.slice(1));
const portIndex = Bun.argv.findIndex((arg) => arg === "--port");
const portEqualsArg = Bun.argv.find((arg) => arg.startsWith("--port="));
const portValue = portEqualsArg?.split("=")[1] ?? (portIndex >= 0 ? Bun.argv[portIndex + 1] : undefined);

// 界面消费者:Tauri 壳 spawn sidecar 时带 --ui-shell,或便携模式会自动开浏览器。二者都
// 没有(如 Linux 上 --no-open 的无头服务、--dev)时绝不启用 origin 接力——旧端口可能正被
// nginx 指着,为无头实例挂临时监听只会添乱。
const willOpenBrowser = !args.has("--dev") && !args.has("--no-open");
const uiConsumer = args.has("--ui-shell") || willOpenBrowser;
const runtimeMode: ServerRuntimeMode = RUNNING_IN_CONTAINER
  ? "container"
  : args.has("--ui-shell")
    ? "desktop"
    : "cli";

// R1-4:壳(lib.rs)在 stdout 解析的单行诊断标记。release 壳下 stderr 不可见,启动失败
// 的真实原因全靠它带出去;消息压成单行,壳原样弹窗展示。code 对齐 process.exit 码,
// 当前仅供壳侧日志/未来分诊。
function emitStartupFatal(code: number, message: string): void {
  console.log(`RIKKAHUB_FATAL:${code}:${message.replace(/\s*\r?\n\s*/g, " ")}`);
  // R1 取证:JS 启动失败点也往 pending 落一行——进程即便在退出前来不及走干净路径,
  // 这句也已留在 pending 里,下次启动 capture 转存后能看到真实原因(未拿锁前 activePrefix 为 null 自动空转)。
  bootNote("startupFatal", `[code ${code}] ${message}`);
}

/** 启动期致命失败的唯一出口:壳可见的 FATAL 标记 + stderr + 退出码。 */
function abortStartup(code: number, message: string, logLine = message): never {
  emitStartupFatal(code, message);
  console.error(`[rikkahub-server] ${logLine}`);
  process.exit(code);
}

// 1-5/R1-1:dataDir OS 内核级排他锁必须先于 bootTraceStartup 与端口绑定——
// 未拿到排他锁前严禁读写或清扫 dataDir/logs/,否则撞锁退出的第二实例会在活实例的 logs/ 下
// 种下伪崩溃 pending 导致下次启动误报异常退出;若锁路径权限异常或损坏,也在绑端口前发 FATAL:1。
try {
  acquireDataDirLock({
    metadata: {
      version: APP_VERSION,
      mode: runtimeMode,
    },
  });
  // 持锁至进程真正退出的最后一刻(覆盖优雅停机 HTTP 响应尾窗与 engine-host 停机收尾)
  process.once("exit", () => releaseDataDirLock());
} catch (err) {
  if (err instanceof DataDirLockedError) abortStartup(3, err.message);
  const reason = err instanceof Error ? err.message : String(err);
  abortStartup(
    1,
    `无法锁定数据目录 ${dataDir}（${reason}）。请检查目录读写权限或该路径是否被异常占用。`,
  );
}

// R1 取证:确认独占 dataDir 后立即开启启动/崩溃黑匣子。
// 内部先把上次可能残留的崩溃 pending 转存成 server.log(已持排他锁,无视旧 PID 是否被系统服务复用),
// 再为本次会话开 pending 标记;任何 IO 失败都静默降级。干净退出时由 bootCleanExit 删净。
bootTraceStartup();
bootMilestone("进程拉起");
bootMilestone("已拿数据目录锁");

if (process.platform === "linux") {
  const missing: string[] = [];
  const has = (cmd: string) => Bun.which(cmd) !== null;
  if (!has("wl-copy") && !has("xclip")) missing.push("wl-clipboard or xclip  (clipboard tool)");
  if (!has("espeak-ng")) missing.push("espeak-ng  (system TTS)");
  if (missing.length > 0) {
    console.warn("[startup] Missing optional Linux tools — some features will not work:");
    for (const dep of missing) console.warn(`  - ${dep}`);
  }
}

// [LEGACY-MIGRATION: pre-v4-ui-origin] hadStateBeforeBoot/peekedPreferredPort 是「旧版界面
// 落脚点推断」的输入(见 foundation/origin-relay.ts inferPreV4UiOrigin),与端口窥探同一
// 时刻采集(绑定端口前),到期随推断一起拆。
const hadStateBeforeBoot = existsSync(statePath);
const peekedPreferredPort = !RUNNING_IN_CONTAINER ? peekPreferredPort() : null;

// Resolve the preferred port by priority: explicit `--port` flag > `PORT` env > user setting
// > platform default (container = image contract port, desktop = the cold default in
// foundation/port-binding). Containerized deploys skip the user setting — inside a container
// the port is fixed by the image / `docker -p` mapping, so honoring a UI change there would
// be misleading.
function resolvePreferredPort(): number {
  if (portValue) {
    const cli = Number(portValue);
    if (cli > 0 && cli <= 65535) return cli;
  }
  if (process.env.PORT) {
    const envPort = Number(process.env.PORT);
    if (envPort > 0 && envPort <= 65535) return envPort;
  }
  if (peekedPreferredPort) return peekedPreferredPort;
  return defaultPreferredPort(RUNNING_IN_CONTAINER);
}

// 绑定地址：默认只监听 127.0.0.1，局域网内其他设备无法直接访问（服务器目前没有鉴权，
// 全网卡监听等于把全部会话与 API Key 暴露给同一网络的任何人）。容器场景必须 0.0.0.0
// 否则宿主机端口映射不通。确有局域网访问需求的用户可用 --host 0.0.0.0 或 RIKKAHUB_HOST
// 环境变量显式放开——这是有意识的选择，而不是默认暴露。
function resolveBindHostname(): string {
  const hostIndex = Bun.argv.findIndex((arg) => arg === "--host");
  const hostEqualsArg = Bun.argv.find((arg) => arg.startsWith("--host="));
  const cli = hostEqualsArg?.split("=")[1] ?? (hostIndex >= 0 ? Bun.argv[hostIndex + 1] : undefined);
  if (cli) return cli;
  if (process.env.RIKKAHUB_HOST) return process.env.RIKKAHUB_HOST;
  if (RUNNING_IN_CONTAINER) return "0.0.0.0";
  return "127.0.0.1";
}

const bindHostname = resolveBindHostname();
// warnIfExposedWithoutAuth 读 state.settings(是否已设访问密码),在 bootstrap 就绪后执行。
let httpShutdownTimerArmed = false;

// Origin 白名单：拦截恶意网页对本机服务的跨站请求（浏览器会自动带上 Origin，
// 而 localhost 服务默认不受同源策略保护——任意网页都能 fetch http://127.0.0.1:8080）。
// 规则：
// - 无 Origin 头 → 放行（同源导航/EventSource、curl、Tauri 原生请求都不带 Origin）
// - localhost / 127.0.0.1 / ::1 / tauri.localhost / tauri: 协议 → 放行（本机 UI、Vite dev、Tauri WebView）
// - Origin 与请求 Host 完全一致 → 放行（--host 放开局域网后用 IP 访问的同源请求）
// - 其余 → 403。只保护 /api（含 WebSocket 升级），静态资源无状态不拦。
function isOAuthRedirectCallbackGet(request: Request, pathname: string): boolean {
  return (
    request.method === "GET" &&
    (pathname === "/api/mcp/oauth/callback" || pathname.endsWith("/oauth/callback"))
  );
}

function isAllowedOrigin(request: Request, pathname: string): boolean {
  const origin = request.headers.get("origin");
  if (!origin) {
    // 浏览器对跨站 GET（如恶意页内嵌 <iframe> / <a download> 请求 /api/data/export）不带 Origin，
    // 但现代浏览器会附带 Sec-Fetch-Site: cross-site；除 OAuth 顶层回调跳转外一律拦截。
    const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
    if (secFetchSite === "cross-site" && !isOAuthRedirectCallbackGet(request, pathname)) {
      return false;
    }
    return true;
  }
  // 沙箱 iframe / file:// 页面发 "null"，一律拒绝
  if (origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol === "tauri:") return true;
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHostname(host) || host === "tauri.localhost") return true;
  // 仅当显式以 --host 0.0.0.0 / 局域网 IP 暴露服务时才允许 Origin === Host 同源放行；
  // 默认回环绑定模式下严禁凭 Host 回显放行，彻底封死 DNS Rebinding 同源伪造。
  if (!isLoopbackHostname(bindHostname)) {
    const requestHost = request.headers.get("host");
    if (requestHost && parsed.host.toLowerCase() === requestHost.trim().toLowerCase()) return true;
  }
  return false;
}
const preferredPort = resolvePreferredPort();
// Try the preferred port first; on a port-unusable error walk upward. Containers don't walk — a
// port collision inside a container is unexpected, and silently hopping would hide a real problem.
const MAX_PORT_ATTEMPTS = RUNNING_IN_CONTAINER ? 1 : 20;
const lastWalkPort = Math.min(preferredPort + MAX_PORT_ATTEMPTS - 1, 65535);

// 每个监听地址一个 Bun.serve 实例(回环意图下 127.0.0.1 与 ::1 各一个,见 foundation/port-binding)。
// handler 内一律用回调参数 server:requestIP/upgrade/timeout 天然落在收到该请求的那个监听器上。
function serveOn(hostname: string, port: number) {
  return Bun.serve({
    hostname,
    port,
    idleTimeout: 0,
    // Default is 128 MB — way too small. Users have reported backup zips of 10+ GB
    // (months of conversations + image attachments). The streaming `data/import` path
    // never holds the full body in memory anyway (pipes request.body directly to disk),
    // so this just acts as a sanity-check ceiling against truly absurd uploads.
    maxRequestBodySize: 64 * 1024 * 1024 * 1024,
    async fetch(request, server) {
      server.timeout(request, 0);
      const url = new URL(request.url);
      try {
        if (url.pathname.startsWith("/api/")) {
          if (isLoopbackHostname(bindHostname) && !isTrustedLocalHostHeader(request)) {
            return error("Forbidden: untrusted Host header on loopback listener", 403);
          }
          if (!isAllowedOrigin(request, url.pathname)) {
            return error("Forbidden: cross-origin request blocked", 403);
          }
        }
        // R1-1 启动闸门:端口已绑定但 bootstrap(装载+迁移)还在后台跑。状态端点
        // 始终可达且免鉴权(不含机密;state 未装载时也评估不了鉴权),供前端迁移
        // 进度页轮询。未就绪时其余 /api 一律 503(shutdown 除外——壳可能在迁移中
        // 退出,flushAllStateBeforeExit 内部有未就绪守卫);静态资源照常放行,
        // 前端才有页面可渲染进度。
        if (url.pathname === "/api/startup/status") {
          return json(getStartupStatus());
        }
        if (!isStartupReady() && url.pathname.startsWith("/api/") && url.pathname !== "/api/app/shutdown") {
          return error("服务端正在启动(数据装载/迁移进行中),请稍候重试", 503);
        }
        // 全面审查 8-2/1-1:优雅停机端点。Windows 上 Tauri 壳 kill=TerminateProcess,
        // SIGTERM 钩子不运行——壳退出前先 POST 本端点,服务端把全部状态刷盘后才返回
        // 200,壳收到即可放心硬杀,数据零丢失。仅接受本机回环调用(先于 Web 鉴权:
        // 壳不持有 token;局域网/远程客户端被 IP 拦住,不能停别人的服务)。
        if (url.pathname === "/api/app/shutdown" && request.method === "POST") {
          // 批次二 R5-1:本机架 nginx/caddy 反代时,远程请求到达 Bun 的 remote address
          // 也是 127.0.0.1,裸回环判定会被穿透——任何互联网客户端 POST 本端点即可无鉴权
          // 停服。Tauri 壳直连本端口、绝不经代理,故带任一代理转发头的请求一定不是壳
          // 发的,直接拒绝;回环判定继续拦真正的远程直连。
          const ip = server.requestIP(request)?.address ?? "";
          if (hasProxyForwardHeaders(request) || !isLoopbackAddress(ip) || !isTrustedLocalHostHeader(request)) {
            return error("Forbidden: shutdown is loopback-only", 403);
          }
          await flushAllStateBeforeExit();
          // 响应发出后再停服自退;100ms 让 200 先落到壳侧。同步清扫工作区 detached 进程组与引擎宿主进程。
          if (!httpShutdownTimerArmed) {
            httpShutdownTimerArmed = true;
            setTimeout(async () => {
              originRelay.stopAll();
              stopListeners(listeners);
              killTrackedDetachedChildren();
              await disposeEngineHosts();
              process.exit(0);
            }, 100);
          }
          return json({ ok: true });
        }
        // Web 鉴权（阶段 5.2）：仅在配置了访问密码时生效。auth/token 端点先于
        // 鉴权检查处理（它就是换 token 的入口）；其余 /api/* 一律要求有效 token。
        if (url.pathname === "/api/auth/token" && request.method === "POST") {
          return await handleAuthTokenRequest(request);
        }
        // web-auth/status 只回布尔(enabled/configured/lockedByDeployment),不含机密;
        // 暴露横幅在"无密码(无 token)"时必须能拿到它——放进鉴权闸内会永远 401,横幅失效。
        if (url.pathname === "/api/web-auth/status" && request.method === "GET") {
          return handleWebAuthStatus();
        }
        if (url.pathname.startsWith("/api/") && !isWebAuthAuthorized(request, url)) {
          return error("Unauthorized", 401);
        }
        if (url.pathname === "/api/asr/realtime" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const upgraded = server.upgrade(request, { data: { kind: "asr" } as any });
          return upgraded ? undefined : error("WebSocket upgrade failed", 400);
        }
        if (url.pathname.startsWith("/api/")) {
          // 回环上下文标记:"仅限本机"端点(如 data/export/to-path 向宿主路径写文件)
          // 在 handler 层经 net-context 查询;判定语义与上方 shutdown 闸同源。
          markRequestNetworkContext(request, server.requestIP(request)?.address ?? "");
          return await routeApi(request, url);
        }
        // origin 接力落地判定(内部只对桌面 origin 的 document 请求有副作用,其余 no-op):
        // 写落脚点记录,接力待取数据匹配凭证时返回注入 index.html <head> 的数据块。
        return await routeStatic(url, originRelay.noteDocumentLanding(request, url), request);
      } catch (err) {
        console.error(err);
        // 9-1:此前只进 stdout(Tauri release 下无处可看)。请求方拿到 500,
        // 错误中心同步留痕,支持自查。
        reportError("internal", "error", `接口处理异常：${url.pathname}`, err, "api_exception", { path: url.pathname });
        return error(err instanceof Error ? err.message : String(err), 500);
      }
    },
    websocket: {
      message(ws, data) {
        if ((ws.data as { kind?: string } | undefined)?.kind !== "asr") return;
        if (typeof data === "string") {
          // 批次二 R5-6:裸 JSON.parse 会让恶意/损坏的文本帧抛进 uncaughtException
          // 安全网(进程不死但每帧一条错误中心记录)。解析失败静默丢帧即可——
          // 合法客户端只发 start/stop 两种 JSON。
          let payload: { type?: string; providerId?: string };
          try {
            payload = JSON.parse(data || "{}") as { type?: string; providerId?: string };
          } catch {
            return;
          }
          if (payload.type === "start") startAsrRealtimeSession(ws, payload.providerId);
          if (payload.type === "stop") stopAsrRealtimeSession(ws);
          return;
        }
        const session = asrRealtimeSessions.get(ws);
        if (!session) return;
        const buffer = data instanceof ArrayBuffer
          ? data
          : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        sendAsrAudio(session, buffer);
      },
      close(ws) {
        if ((ws.data as { kind?: string } | undefined)?.kind === "asr") stopAsrRealtimeSession(ws);
      },
    },
  });
}

// 专题10-①:候选端口顺延,非容器部署耗尽后交给操作系统分配随机空闲端口兜底——端口是启动期
// 配置,启动失败意味着用户永远进不了设置页改端口(死锁),必须保证应用总能起来;实际端口经
// RIKKAHUB_PORT 标记交给壳导航,UI 的"当前运行端口"照常显示。容器不顺延不兜底:端口由镜像/-p
// 映射约定,漂移只会掩盖真问题。issue #62:回环意图下每个候选端口都要 127.0.0.1 与 ::1 整组绑上。
const listenHostnames = resolveListenHostnames(bindHostname);
const bound = bindFirstUsable(
  planBindAttempts({ preferredPort, walk: MAX_PORT_ATTEMPTS, osAssignedFallback: !RUNNING_IN_CONTAINER, hostnames: listenHostnames }),
  serveOn,
  (failure, next) => {
    const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
    if (failure.attempt.port === preferredPort && next && next.port !== 0) {
      console.warn(`[startup] Port ${preferredPort} unusable on ${failure.hostname} (${reason}), trying alternatives up to ${lastWalkPort}...`);
    } else if (failure.attempt.port !== 0 && next?.port === 0) {
      console.warn(`[startup] Ports ${preferredPort}-${failure.attempt.port} all unusable; falling back to an OS-assigned random port.`);
    } else if (failure.attempt.port === 0 && next) {
      console.warn(`[startup] OS-assigned port ${failure.port} unusable on ${failure.hostname}; retrying.`);
    }
  },
);
if (!bound.ok) {
  const { failure } = bound;
  const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
  // R1-4:打出壳解析的 RIKKAHUB_FATAL 标记弹出真实原因(旧 port_in_use: 标记是从未被壳解析过的
  // 死契约,已废除)。D6(复查):容器单端口不重试,且"到设置里换端口"在容器内是死路(端口固定、
  // 启动时跳过该设置)——正确出路是排查镜像内进程或调整宿主机 docker -p 映射,文案必须指对方向。
  if (bound.kind === "exhausted" && RUNNING_IN_CONTAINER) {
    abortStartup(
      2,
      `容器内端口 ${preferredPort} 被占用(容器端口固定,不做重试)。请检查镜像内是否有其他进程占用;如需换宿主机端口,用 docker run -p <宿主机端口>:${preferredPort} 调整映射即可,无需改容器内端口。`,
    );
  }
  // 非端口类错误,或非容器部署连 OS 分配端口兜底都失败。
  abortStartup(
    1,
    `本地服务无法在端口 ${failure.port === 0 ? "(系统分配)" : failure.port} 启动:${reason}`,
    `Failed to start on port ${failure.port} (${failure.hostname}): ${reason}`,
  );
}
const { listeners, port } = bound;
const servedHostnames = bound.attempt.hostnames;
if (servedHostnames.length < listenHostnames.length) {
  console.warn(
    `[startup] Could not pair ${listenHostnames.slice(servedHostnames.length).join(", ")} with an OS-assigned port; serving ${servedHostnames.join(", ")} only.`,
  );
}

// 界面 origin 接力(issue #62 换默认端口配套;决策纯函数与白名单见 foundation/origin-relay.ts,
// HTTP 面见 api/origin-relay.ts)。任何失败只退化成「界面状态重置一次」,不影响启动。
const currentOrigin = uiOrigin(port);
const recordedUiOrigin = readUiOriginRecord(uiOriginRecordPath);
const originRelay = createOriginRelayApi({ recordPath: uiOriginRecordPath, currentOrigin, recordedOrigin: recordedUiOrigin });
const relayPlan = planOriginRelay({
  recordedOrigin: recordedUiOrigin,
  currentOrigin,
  uiConsumer,
  loopbackIntent: isLoopbackHostname(bindHostname),
  inContainer: RUNNING_IN_CONTAINER,
  hadStateBeforeBoot,
  peekedPreferredPort,
});
const relaySession = relayPlan.kind === "relay" ? originRelay.startSession(relayPlan.fromOrigin) : null;
if (relayPlan.kind === "relay") {
  if (relaySession) {
    console.log(`[startup] UI origin relay armed: ${relayPlan.fromOrigin} -> ${currentOrigin}`);
  } else {
    // 旧端口被别人占着 = 旧 origin 已不归我们,接力放弃;旧 origin 下的界面状态重置一次。
    console.warn(`[startup] origin relay skipped: ${relayPlan.fromOrigin} unusable`);
  }
}

// Machine-readable markers parsed by the Tauri shell (src-tauri/src/lib.rs): UI_ORIGIN = 界面
// 最终地址;UI_ENTRY = 首跳(接力时先去旧 origin 的接力页,由它带数据跳回 UI_ORIGIN;无接力
// 时同为最终 origin 根路径)。顺序固定:UI_* 在前,RIKKAHUB_PORT 收尾(端口标记语义不变,
// e2e 助手与优雅停机依赖它)。均保持单行、前缀逐字。
setActualServingPort(port);
updateDataDirLockMetadata({ port, uiOrigin: currentOrigin });
bootMilestone("端口已绑定", `port=${port} hosts=${servedHostnames.join(",")}${relaySession ? ` relay=${relaySession.fromOrigin}` : ""}`);
console.log(`RIKKAHUB_UI_ORIGIN:${currentOrigin}`);
console.log(`RIKKAHUB_UI_ENTRY:${relaySession ? relaySession.entryUrl : `${currentOrigin}/`}`);
console.log(`RIKKAHUB_PORT:${port}`);

console.log(`RikkaHub PC server running at ${uiOrigin(port)} (listening on ${servedHostnames.join(", ")})`);
console.log(`Data directory: ${dataDir}`);
// [LEGACY-MIGRATION: pre-v4-ui-origin] 默认端口由 8080 换成冷门端口的一次性提示:只在
// 「本次用的是新默认」(未显式指定 --port/PORT、也没在设置里手设)且实际端口不在 8080
// 上时打印,给非 Docker 自托管用户(浏览器书签/nginx 反代/防火墙规则都锚着 8080)一条
// 明确出路。到期随脚手架拆除(§13.11)。
if (!RUNNING_IN_CONTAINER && !portValue && !process.env.PORT && peekedPreferredPort === null && port !== 8080) {
  console.log(
    `[startup] 默认端口已由 8080 改为 ${DESKTOP_DEFAULT_PORT};如需保持 8080,请使用 --port 8080 / PORT=8080,或在 设置 → 网络 → 端口与请求 填写 8080。Docker 部署不受影响(容器内固定 8080)。`,
  );
}

// R1-1:bootstrap(状态装载+全部一次性迁移)在端口标记打出之后异步执行。此前它在
// Bun.serve 之前同步跑,重数据老用户的首启迁移超过壳的 20s 就绪超时即被连坐击杀,
// 形成"每次启动都超时被杀重来"的死循环。现在壳立刻拿到端口,迁移期启动闸门把
// /api 挡成 503,前端渲染进度页。
// 引导失败不退进程:保持 failed 状态由前端呈现原因(release 壳下 stderr 不可见,
// exit 只会留下一扇死窗口);错误中心与 stdout 各留痕,FATAL 标记供壳侧日志。
void (async () => {
  try {
    await bootstrap();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emitStartupFatal(1, `状态装载/迁移失败:${message}`);
    console.error("[startup] bootstrap 失败,/api 保持 503:", err);
    reportError("internal", "error", "启动引导失败，应用不可用，重启会自动重试", err, "startup_failed");
    markStartupFailed(message);
    return;
  }
  markStartupReady();
  bootMilestone("bootstrap 完成");
  // R1 取证:上次未干净退出会留下 server.log。启动成功后按判读等级分流(日志问题 2):
  //   abnormal(启动期夭折/运行期记录到异常)→ 错误中心浮 warn,用户应该知道;
  //   external(里程碑全完成、无异常记录 → 外力终止:直接关机/强退/任务管理器)→ 静默留档,
  //   这是托盘常驻用户的日常("点 X→托盘→关机"),报警只会制造"我明明正常关的"困惑。
  // 两种等级的 server.log 都随"下次正常退出"被清,与"重启清零"天然一致,绝不弹窗打扰。
  const previousCrash = readPreviousCrashLog();
  if (previousCrash?.level === "abnormal") {
    reportError(
      "internal",
      "warn",
      "上次应用未正常退出(可能是异常崩溃或强制终止)。诊断信息见 数据目录/logs/server.log。",
      undefined,
      "previous_unclean_exit",
    );
  }
  warnIfExposedWithoutAuth(bindHostname);
  // R1-13:数据目录卫生(超龄 corrupt 隔离、过时安装包、化石快照、孤儿附件统计)。
  // 就绪后台执行,内部自捕获,绝不影响运行。
  void runDataDirHygiene();
  // 懒加载 models.dev 模型目录(用于 context window 显示与模型事实合成)。fire-and-forget,失败不影响启动。
  // 加载完成后幂等回填官方显示名及首启/新增模型的推理、工具、视觉能力(严格尊重用户显式关闭项)。
  void loadModelsDev().then(() => {
    backfillModelDisplayNames(modelsDevCache);
    backfillModelCapabilities(modelsDevCache);
  });
  console.log("Press Ctrl+C to stop RikkaHub PC.");

  // Start anonymous analytics (DAU tracking).  Fire-and-forget — a failed ping
  // must never block or crash the server.  The endpoint resolves to a Cloudflare
  // Worker that stores only an anonymous device UUID + date + version.
  startAnalytics();
})();

let shutdownStarted = false;

/** 全面审查 1-1/8-11/2-0b:关停前的完整刷盘链。信号路径与 /api/app/shutdown 端点共用,
 *  幂等(双触发只跑一次)。顺序:state.json(saveState 清节流定时器并立即起写 +
 *  flushSaveState 循环追到最后一笔尾随写)→ 活库脏行 → 生成中会话全量 reconcile(2-0b)
 *  → WAL checkpoint(TRUNCATE 把 -wal 并入主库并截断)。 */
async function flushAllStateBeforeExit(): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  // R1-1:未就绪 = state 从未装载、/api 一直 503,没有任何用户变更可刷;此时 saveState
  // 会对未初始化的 state 抛错。迁移链本身崩溃安全(完成标记后置+逐会话幂等),直接
  // 放行退出,只释放实例锁。
  if (!isStartupReady()) {
    bootCleanExit(); // R1 取证:未就绪干净退出(启动即被关)也算正常,删 pending 不留假报警。
    return;
  }
  // 若恰在备份恢复原子提交临界区内收到停机信号,最多等待 5s 让恢复事务干净收尾再刷盘退出。
  await waitForActiveRestoreCommit(5_000);
  try {
    saveState();
    await flushSaveState();
  } catch (err) {
    console.warn("[shutdown] state.json 刷盘失败", err);
  }
  try {
    flushConvDirtyNow();
    // 全面审查 2-0b:生成中的会话再做一次全量 reconcile——流式增量 flush 只补写脏节点,
    // 结构性变更(新增节点/截断/重排)要靠 persistConversation 的逐节点对账(删掉多余的、
    // 补上缺的、更新序号)才完整落盘。生成中会话通常 0~2 个,同步全量写可承受。
    for (const convId of generating.keys()) {
      const conv = getConversation(convId);
      if (conv) persistConversation(conv);
    }
    checkpointConversationsDb();
  } catch (err) {
    console.warn("[conv-db] 关停刷库失败", err);
  }
  // R1 取证:干净退出收尾——删本次 pending + 上次可能残留的 server.log("下次正常退出则
  // 日志清除",关机/强退的假报警就此归零)。dataDir 锁保持至 process.once("exit") 最后一刻释放。
  bootCleanExit();
}

async function shutdown() {
  originRelay.stopAll();
  stopListeners(listeners);
  // 工作区 bash 残留子进程清扫(M1-5)：detached 进程组不随宿主退出，不杀会变孤儿。
  killTrackedDetachedChildren();
  await flushAllStateBeforeExit();
  await disposeEngineHosts();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// SIGHUP:Windows 关闭终端窗口(libuv 把 CTRL_CLOSE_EVENT 映射为 SIGHUP,~5s 宽限)、
// Unix 终端断开。dev 形态下"直接关终端"是高频操作,不挂就走硬杀留假崩溃档(日志问题 2)。
process.on("SIGHUP", shutdown);
if (parentShellPid !== null) {
  startParentShellWatchdog(parentShellPid, () => {
    void shutdown();
  });
}

if (willOpenBrowser) {
  const opener = process.platform === "win32" ? "cmd" : "sh";
  // 接力生效时先开旧 origin 的接力页(视觉即启动屏,读出旧界面状态后自动跳新 origin);
  // 无接力直开最终地址。
  const target = relaySession ? relaySession.entryUrl : uiOrigin(port);
  const command = process.platform === "win32"
    ? ["/c", "start", target]
    : ["-c", `open ${target} || xdg-open ${target}`];
  Bun.spawn([opener, ...command], { stdout: "ignore", stderr: "ignore" });
}

