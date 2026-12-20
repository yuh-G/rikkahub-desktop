// 批次二 R7-1 回归:静态服务必须给 HTML 响应下发纵深防御 CSP。Tauri 壳加载的是本服务的
// http 页面,tauri.conf.json 的 csp 对 remote URL 不生效,响应头是唯一有效下发点。
// 静态资源(js/css)不需要也不应带 CSP(按 HTML 生效,资源上是死重)。
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { rootDir } from "../foundation/paths";
import { routeStatic } from "./static";

const built = existsSync(join(rootDir, "web-ui", "build", "client", "index.html"));

describe.skipIf(!built)("routeStatic CSP 头", () => {
  const expectCsp = (res: Response) => {
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
  };

  test("根路径 index.html 带 CSP", async () => {
    const res = await routeStatic(new URL("http://127.0.0.1/"));
    expect(res.headers.get("Content-Type") ?? "").toContain("text/html");
    expectCsp(res);
  });

  test("SPA fallback(未知路由)带 CSP 且不缓存", async () => {
    const res = await routeStatic(new URL("http://127.0.0.1/settings/general"));
    expect(res.headers.get("Content-Type") ?? "").toContain("text/html");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectCsp(res);
  });

  test("非 HTML 无 hash 静态资源不带 CSP，且强制 no-cache + ETag 协商校验以防升级后 WebKitGTK/WebView2 残留旧版图标", async () => {
    const url = new URL("http://127.0.0.1/app-icon.png");
    const res = await routeStatic(url);
    if (res.headers.get("Content-Type")?.includes("text/html")) return; // 资源缺失时走 fallback,不在本用例断言范围
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    const etag = res.headers.get("ETag");
    expect(etag).toBeTruthy();

    const notModified = await routeStatic(
      url,
      undefined,
      new Request(url.toString(), { headers: { "If-None-Match": etag! } }),
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("ETag")).toBe(etag);

    const staleMatch = await routeStatic(
      url,
      undefined,
      new Request(url.toString(), { headers: { "If-None-Match": 'W/"deadbeef-0"' } }),
    );
    expect(staleMatch.status).toBe(200);

    const headNotModified = await routeStatic(
      url,
      undefined,
      new Request(url.toString(), { method: "HEAD", headers: { "If-None-Match": etag! } }),
    );
    expect(headNotModified.status).toBe(304);
    expect(headNotModified.headers.get("ETag")).toBe(etag);
  });

  test("/fonts/ 字体子集不走 no-cache 协商:带内容 hash 的 immutable,无 hash 的 1 小时短缓存", async () => {
    const hashed = await routeStatic(new URL("http://127.0.0.1/fonts/inter-latin-wght-normal-Dx4kXJAl.woff2"));
    if (hashed.headers.get("Content-Type")?.includes("text/html")) return; // 资源缺失时走 fallback
    expect(hashed.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(hashed.headers.get("ETag")).toBeNull();

    const unhashed = await routeStatic(new URL("http://127.0.0.1/fonts/CascadiaCode.woff2"));
    expect(unhashed.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(unhashed.headers.get("ETag")).toBeNull();
  });
});
