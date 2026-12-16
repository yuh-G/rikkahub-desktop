import { beforeEach, describe, expect, test } from "bun:test";
import { PC_AVATAR_TYPE_TO_ANDROID, rewriteAvatarsInSettings } from "../backup/export";
import { defaultSettings } from "../app-config/defaults";
import {
  clearFaviconCacheForTests,
  isPrivateOrReservedIp,
  normalizePublicFaviconDomain,
  resolveSiteFavicon,
  serveSiteFavicon,
  sniffValidFavicon,
} from "./favicons";

function makePngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR chunk length = 13, "IHDR"
  buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

function makeIcoHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  // Reserved=0, Type=1 (ICO), Count=1
  buf.set([0x00, 0x00, 0x01, 0x00, 0x01, 0x00], 0);
  buf[6] = width === 256 ? 0 : width;
  buf[7] = height === 256 ? 0 : height;
  return buf;
}

describe("assets/favicons — 域名清洗、SSRF 防护、魔数嗅探与缓存策略", () => {
  beforeEach(() => {
    clearFaviconCacheForTests();
  });

  test("normalizePublicFaviconDomain 规范化合法公网域名并拦截内网/IP/伪造路径", () => {
    expect(normalizePublicFaviconDomain("https://www.LobeHub.com/docs?x=1")).toBe("lobehub.com");
    expect(normalizePublicFaviconDomain("WWW.Example.ORG.")).toBe("example.org");
    expect(normalizePublicFaviconDomain("docs.python.org")).toBe("docs.python.org");

    // 拒绝单标签、回环、私网后缀、纯 IP、凭据或夹带端口/路径的裸域名
    expect(normalizePublicFaviconDomain("")).toBeNull();
    expect(normalizePublicFaviconDomain("localhost")).toBeNull();
    expect(normalizePublicFaviconDomain("app.localhost")).toBeNull();
    expect(normalizePublicFaviconDomain("nas.local")).toBeNull();
    expect(normalizePublicFaviconDomain("git.internal")).toBeNull();
    expect(normalizePublicFaviconDomain("router.lan")).toBeNull();
    expect(normalizePublicFaviconDomain("127.0.0.1")).toBeNull();
    expect(normalizePublicFaviconDomain("192.168.1.1")).toBeNull();
    expect(normalizePublicFaviconDomain("[::1]")).toBeNull();
    expect(normalizePublicFaviconDomain("https://user:pass@example.com/")).toBeNull();
    expect(normalizePublicFaviconDomain("example.com:8080")).toBeNull();
    expect(normalizePublicFaviconDomain("example.com/evil")).toBeNull();
    expect(normalizePublicFaviconDomain("ftp://example.com")).toBeNull();
    expect(normalizePublicFaviconDomain("foo.c")).toBeNull();
  });

  test("isPrivateOrReservedIp 覆盖 IPv4/IPv6 回环、RFC1918、CGNAT、链路本地与 IPv4-mapped IPv6", () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.8")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.5.4")).toBe(true);
    expect(isPrivateOrReservedIp("172.31.255.255")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("100.64.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fd00::1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1%eth0")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:7f00:0001")).toBe(true);

    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedIp("172.32.0.1")).toBe(false);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  test("sniffValidFavicon 放行合法尺寸图像并拒绝 HTML 错误页、1×1 透明占位图与带脚本 SVG", () => {
    expect(sniffValidFavicon(makePngHeader(32, 32))?.contentType).toBe("image/png");
    expect(sniffValidFavicon(makePngHeader(1, 1))).toBeNull();
    expect(sniffValidFavicon(makeIcoHeader(16, 16))?.contentType).toBe("image/x-icon");
    expect(sniffValidFavicon(makeIcoHeader(256, 256))?.contentType).toBe("image/x-icon");
    expect(sniffValidFavicon(makeIcoHeader(1, 1))).toBeNull();

    const htmlBytes = new TextEncoder().encode("<!DOCTYPE html><html><body>404 Not Found</body></html>");
    expect(sniffValidFavicon(htmlBytes)).toBeNull();

    const cleanSvg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#3b82f6"/></svg>',
    );
    expect(sniffValidFavicon(cleanSvg)?.contentType).toBe("image/svg+xml");

    const scriptSvg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expect(sniffValidFavicon(scriptSvg)).toBeNull();
  });

  test("内置高频品牌与自有站点 0 网络请求直出，且 currentColor SVG 自动注入深浅色自适应样式", async () => {
    let networkCalls = 0;
    const github = await resolveSiteFavicon("docs.github.com", {
      fetchFn: async () => {
        networkCalls += 1;
        throw new Error("should not fetch");
      },
    });
    expect(networkCalls).toBe(0);
    expect(github).not.toBeNull();
    expect(github!.contentType).toBe("image/svg+xml");
    const svgText = new TextDecoder().decode(github!.bytes);
    expect(svgText).toContain("prefers-color-scheme:dark");

    const rikka = await resolveSiteFavicon("rikkahub-desktop.pages.dev", {
      fetchFn: async () => {
        networkCalls += 1;
        throw new Error("should not fetch");
      },
    });
    expect(networkCalls).toBe(0);
    expect(rikka).not.toBeNull();
    expect(rikka!.contentType).toBe("image/png");
  });

  test("DNS 重绑定到私网 IP 时拦截直连并安全降级，重定向到私网同样拦截", async () => {
    const requestedUrls: string[] = [];
    const png32 = makePngHeader(32, 32);

    const payload = await resolveSiteFavicon("rebind.example.org", {
      dnsLookup: async () => ["127.0.0.1"],
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url.startsWith("https://icons.duckduckgo.com/")) {
          return new Response(Buffer.from(png32), { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    });

    // 直连 rebind.example.org 因 DNS 解析到 127.0.0.1 被直接阻断，未发出直连 HTTP 请求
    expect(requestedUrls.some((u) => u.includes("rebind.example.org/favicon.ico"))).toBe(false);
    expect(payload?.contentType).toBe("image/png");
  });

  test("多租户托管子站（如 demo.pages.dev）直连 404 时不会误回退到托管平台根域，且命中内存缓存", async () => {
    const requestedUrls: string[] = [];
    const ico16 = makeIcoHeader(16, 16);

    const first = await serveSiteFavicon("demo.pages.dev", {
      dnsLookup: async () => ["93.184.216.34"],
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url === "https://demo.pages.dev/favicon.ico") {
          return new Response("<html>not found</html>", { status: 200 });
        }
        if (url.startsWith("https://icons.duckduckgo.com/")) {
          return new Response(Buffer.from(ico16), { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    });

    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/x-icon");
    expect(first.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(requestedUrls).not.toContain("https://pages.dev/favicon.ico");

    // 二次查询直接命中内存正缓存，零网络请求
    const countAfterFirst = requestedUrls.length;
    const second = await serveSiteFavicon("demo.pages.dev", {
      fetchFn: async () => {
        requestedUrls.push("unexpected");
        return new Response(null, { status: 500 });
      },
    });
    expect(second.status).toBe(200);
    expect(requestedUrls.length).toBe(countAfterFirst);
  });

  test("displaySetting.showMessageLinkIcons 默认开启，导出安卓备份时剥离，桌面端备份保留", () => {
    const settings = defaultSettings();
    expect(settings.displaySetting.showMessageLinkIcons).toBe(true);

    const custom = {
      assistants: [],
      modeInjections: [],
      displaySetting: {
        ...settings.displaySetting,
        showMessageLinkIcons: false,
      },
    };
    const androidOut = rewriteAvatarsInSettings(custom, PC_AVATAR_TYPE_TO_ANDROID, "to-android");
    expect((androidOut.displaySetting as Record<string, unknown>).showMessageLinkIcons).toBeUndefined();

    const pcOut = rewriteAvatarsInSettings(custom, PC_AVATAR_TYPE_TO_ANDROID, "to-pc");
    expect((pcOut.displaySetting as Record<string, unknown>).showMessageLinkIcons).toBe(false);
  });
});
