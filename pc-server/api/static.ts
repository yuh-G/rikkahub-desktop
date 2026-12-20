// api/static.ts — 内嵌 web-ui 静态文件服务（SPA fallback 与缓存策略）
// 纪律：只负责静态资源定位与 Cache-Control；API 路由在 server.ts / api/handlers。

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { executableDir, rootDir } from "../foundation/paths";
import { mime } from "./request";

// 批次二 R7-1(纵深防御):Tauri 壳窗口加载的是本服务的 http://127.0.0.1 页面,
// tauri.conf.json 的 csp 只对 tauri://asset 协议生效,对 remote URL 完全不适用——
// 唯一有效的下发点是这里的 HTML 响应头(同时天然覆盖 Web 托管/反代模式)。
// 脚本注入的主防线是前端 Markdown 的 rehype-sanitize(见 markdown.tsx);script-src
// 在这里不能收紧:① 构建产物 index.html 含 Vite 生成的内联 <script>;② workbench 的
// HTML 预览 iframe(sandbox="allow-scripts" + srcDoc)按设计执行模型生成的任意内联
// 脚本,而 srcdoc 文档继承父页 CSP。故取零特性风险的最小集:
//   object-src 'none'   —— 禁 <object>/<embed> 注入
//   base-uri 'self'     —— 禁 <base href> 劫持相对路径(API/资源请求被重定向到攻击者域)
//   form-action 'self'  —— 禁表单向外域提交(凭据/内容外发)
//   frame-ancestors 'self' —— Web 托管模式防点击劫持(Tauri 顶层窗口不受影响)
export const HTML_CSP = "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

// 静态根定位独立导出:origin 接力的临时监听(api/origin-relay.ts)要用同一套候选目录读
// splash.html 作接力页底版——两处清单必须同源,否则发布产物换个布局就会静默分叉。
export function resolveStaticRoot(): string | null {
  const candidates = [
    resolve(executableDir, "web-ui", "build", "client"),
    resolve(executableDir, "web-ui", "build"),
    resolve(rootDir, "web-ui", "build", "client"),
    resolve(rootDir, "web-ui", "build"),
    resolve(rootDir, "web-ui", "dist"),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, "index.html"))) ?? null;
}

export async function routeStatic(url: URL, headInjection?: string, request?: Request) {
  const staticRoot = resolveStaticRoot();
  if (!staticRoot) {
    return new Response("web-ui is not built. Run `cd web-ui && bun install && bun run build`.", { status: 200 });
  }
  const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const target = resolve(staticRoot, requested);
  // 批次二 R1-3:前缀校验必须带路径分隔符——裸 startsWith(staticRoot) 会放行同前缀
  // 兄弟目录(/x/build/client2/... 通过 /x/build/client 的校验),是经典穿越模式。
  if (target.startsWith(staticRoot + sep) && existsSync(target)) {
    const stat = statSync(target);
    if (stat.isFile()) {
      const contentType = mime(target);
      if (headInjection && contentType.startsWith("text/html")) {
        return htmlWithHeadInjection(target, headInjection);
      }
      const cacheControl = staticCacheControl(url.pathname, target);
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
      };
      if (contentType.startsWith("text/html")) headers["Content-Security-Policy"] = HTML_CSP;
      if (cacheControl === "no-cache") {
        const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        headers["ETag"] = etag;
        const ifNoneMatch = request?.headers.get("if-none-match");
        if (ifNoneMatch && ifNoneMatch.split(",").some((token) => token.trim() === etag)) {
          return new Response(null, { status: 304, headers });
        }
      }
      return new Response(Bun.file(target), { headers });
    }
  }
  // SPA fallback (index.html): 绝不缓存。覆盖安装后 WebView2 每次都拿最新的 index.html,
  // 它引用的 hash 化 css/js 会自然跟到新版本,彻底杜绝"装了新版还在跑旧前端"的缓存污染。
  if (headInjection) {
    return htmlWithHeadInjection(join(staticRoot, "index.html"), headInjection);
  }
  return new Response(Bun.file(join(staticRoot, "index.html")), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": HTML_CSP,
    },
  });
}

/** 仅 origin 接力落地时使用:读 html 文本、把数据块插到 <head> 开头、no-store 返回。
 *  只有这一条路径读整份文本,其余静态响应保持流式 Bun.file——不为一次性机制给日常路径
 *  买单。<head> 缺失(理论不可能)时原样返回:落地判定不受影响,数据这次不导入(记录已
 *  写,不会再有下次),退化即「界面状态重置一次」,与接力失败同款兜底。 */
function htmlWithHeadInjection(filePath: string, injection: string): Response {
  const html = readFileSync(filePath, "utf8");
  const body = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (headOpen) => headOpen + injection)
    : html;
  return new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": HTML_CSP,
    },
  });
}

// 静态资源 Cache-Control 策略,解决覆盖安装/包管理器升级时 WebKitGTK / WebView2 缓存旧资源的问题:
//   index.html → no-store:唯一被直接请求的文档入口,只要它最新,引用的
//               /assets/*.<hash>.css|js 会自动指向新版本。
//   /assets/* → immutable + 1 年:Vite 按内容 hash 命名,内容变则文件名变,可安全永久缓存。
//   /fonts/* → 文件名带 fontsource 内容 hash 后缀(-<8 位>.woff2)的同样 immutable;
//               无 hash 的(CascadiaCode.woff2 等)1 小时短缓存。字体子集上百个,不走逐个协商校验。
//   其余无 hash 静态资源(/app-icon.png、/favicon.ico 等)→ no-cache + ETag:
//               允许浏览器缓存副本但每次复用前必须经 If-None-Match 校验(同版本 304 零流量,
//               升级换包后首次启动立即拿到新字节,彻底杜绝 WebKitGTK 持久化磁盘缓存残留旧版图标)。
const HASHED_FONT_RE = /-[\w-]{8}\.woff2$/;

function staticCacheControl(pathname: string, target: string): string {
  if (target.endsWith("index.html") || pathname === "/") return "no-store";
  if (pathname.startsWith("/assets/") && /\.(css|js|mjs|woff2?|ttf|otf|wasm)$/i.test(target)) {
    return "public, max-age=31536000, immutable";
  }
  if (pathname.startsWith("/fonts/")) {
    return HASHED_FONT_RE.test(target) ? "public, max-age=31536000, immutable" : "public, max-age=3600";
  }
  return "no-cache";
}
