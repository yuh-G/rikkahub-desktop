// assets/favicons.ts — 消息富链接与引用卡片的站点 Favicon 解析、SSRF 防护与内存缓存服务
//
// 三层策略：
// 1. 高频品牌与自有站点直出本地矢量/高清图标（0ms，离线可用，currentColor SVG 自动注入深浅色自适应样式）；
// 2. 目标站点直连 https://<domain>/favicon.ico（DNS 预校验拦截私网/回环防重绑定 SSRF，国内站点零代理直达）；
// 3. 海外聚合源回退（自动复用 globalThis.fetch 的用户代理配置，字节级魔数嗅探过滤 HTML 错误页与 1×1 空白像素）。

import { lookup } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { mime } from "../api/request";
import { executableDir, rootDir } from "../foundation/paths";
import { resolveBundledIconPath } from "./icons";

const MAX_FAVICON_BYTES = 128 * 1024;
const SOURCE_TIMEOUT_MS = 1_500;
const DNS_LOOKUP_TIMEOUT_MS = 1_200;
const TOTAL_RESOLVE_BUDGET_MS = 2_600;
// 剩余预算不足一次有意义的 DNS/请求时不再发起新尝试
const MIN_ATTEMPT_BUDGET_MS = 80;
const MAX_REDIRECT_HOPS = 3;
const POSITIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 400;
const MIN_RASTER_DIMENSION_PX = 8;

const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".corp",
  ".invalid",
  ".onion",
] as const;

// 多租户托管后缀与常见二级公共后缀：子站未提供 /favicon.ico 时不可回退到根后缀拉取托管商自身图标
const MULTI_TENANT_OR_PUBLIC_SLD_SUFFIXES = [
  "github.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "web.app",
  "firebaseapp.com",
  "herokuapp.com",
  "fly.dev",
  "railway.app",
  "render.com",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "ac.cn",
  "com.hk",
  "com.tw",
  "co.jp",
  "co.kr",
  "co.uk",
  "org.uk",
  "com.au",
  "com.sg",
] as const;

// 精确域名（含其子域）到本地内置图标的映射。更具体的子域须排在父域之前。
export const BUNDLED_DOMAIN_ICONS: ReadonlyArray<readonly [domain: string, file: string, fromPublic?: boolean]> = [
  ["rikkahub-desktop.pages.dev", "app-icon.png", true],
  ["rikkahub.com", "rikkahub.svg"],
  ["rikkahub.ai", "rikkahub.svg"],
  ["rikka-ai.com", "rikkahub.svg"],
  ["github.com", "github.svg"],
  ["githubusercontent.com", "github.svg"],
  ["openai.com", "openai.svg"],
  ["chatgpt.com", "openai.svg"],
  ["claude.ai", "claude-color.svg"],
  ["anthropic.com", "anthropic.svg"],
  ["gemini.google.com", "gemini-color.svg"],
  ["ai.google.dev", "gemini-color.svg"],
  ["google.com", "google-color.svg"],
  ["google.com.hk", "google-color.svg"],
  ["deepseek.com", "deepseek-color.svg"],
  ["kimi.moonshot.cn", "kimi-color.svg"],
  ["kimi.com", "kimi-color.svg"],
  ["kimi.ai", "kimi-color.svg"],
  ["moonshot.cn", "moonshot.svg"],
  ["bigmodel.cn", "zhipu-color.svg"],
  ["zhipuai.cn", "zhipu-color.svg"],
  ["chatglm.cn", "zhipu-color.svg"],
  ["minimaxi.com", "minimax-color.svg"],
  ["minimax.io", "minimax-color.svg"],
  ["huggingface.co", "huggingface-color.svg"],
  ["vercel.com", "vercel.svg"],
  ["cloudflare.com", "cloudflare-color.svg"],
  ["azure.microsoft.com", "azure-color.svg"],
  ["azure.com", "azure-color.svg"],
  ["microsoft.com", "microsoft-color.svg"],
  ["aws.amazon.com", "bedrock-color.svg"],
  ["baidu.com", "baidu-color.svg"],
  ["aliyun.com", "alibabacloud-color.svg"],
  ["alibabacloud.com", "alibabacloud-color.svg"],
  ["doubao.com", "doubao-color.svg"],
  ["volcengine.com", "bytedance-color.svg"],
  ["hunyuan.tencent.com", "hunyuan-color.svg"],
  ["mimo.xiaomi.com", "xiaomimimo.svg"],
  ["bing.com", "bing-color.svg"],
  ["perplexity.ai", "perplexity-color.svg"],
  ["openrouter.ai", "openrouter.svg"],
  ["ollama.com", "ollama.svg"],
  ["x.ai", "xai.svg"],
  ["grok.com", "grok.svg"],
  ["groq.com", "groq.svg"],
  ["nvidia.com", "nvidia-color.svg"],
  ["mistral.ai", "mistral-color.svg"],
  ["cohere.com", "cohere-color.svg"],
  ["tavily.com", "tavily-color.svg"],
  ["exa.ai", "exa-color.svg"],
  ["brave.com", "brave.svg"],
  ["metaso.cn", "metaso.svg"],
  ["firecrawl.dev", "firecrawl.svg"],
  ["jina.ai", "jina.svg"],
  ["siliconflow.cn", "siliconflow.svg"],
  ["siliconflow.com", "siliconflow.svg"],
];

export interface FaviconPayload {
  bytes: Uint8Array;
  contentType: string;
}

interface CacheEntry {
  payload: FaviconPayload | null;
  expiresAt: number;
}

export interface FaviconResolverDeps {
  dnsLookup?: (hostname: string) => Promise<readonly string[]>;
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

const faviconCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, Promise<FaviconPayload | null>>();

const FAVICON_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export function clearFaviconCacheForTests(): void {
  faviconCache.clear();
  inflightRequests.clear();
}

/**
 * 校验并规范化外部公网域名（支持传入裸主机名或完整 http(s) URL）。
 * 任何内网后缀、无点主机、纯 IP 字面量、非 http(s) 协议或夹带端口/路径/凭据的输入一律返回 null。
 */
export function normalizePublicFaviconDomain(raw: string | null | undefined): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  const isFullUrl = /^https?:\/\//i.test(trimmed);
  try {
    parsed = isFullUrl ? new URL(trimmed) : new URL(`https://${trimmed}`);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!isFullUrl) {
    if (
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
  } else if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (!host || host.length > 253 || !host.includes(".")) return null;
  if (host.includes(":") || host.startsWith("[") || isIP(host) !== 0) return null;
  if (/^[\d.]+$/.test(host)) return null;
  if (RESERVED_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return null;
  }

  const labels = host.split(".");
  if (labels.some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    return null;
  }
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || /^\d+$/.test(tld)) return null;

  return host;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  if (a === 169 && b === 254) return true; // Link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & Reserved
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!;
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version !== 6) return true;

  if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:0" || ip === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const v4MappedDotted = ip.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4MappedDotted) return isPrivateIpv4(v4MappedDotted[1]!);

  const v4MappedHex = ip.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1]!, 16);
    const lo = parseInt(v4MappedHex[2]!, 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }

  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // RFC 4193 Unique Local
  if (/^fe[89ab]/.test(ip)) return true; // Link-local fe80::/10
  if (ip.startsWith("ff")) return true; // Multicast ff00::/8
  if (ip.startsWith("2001:db8:") || ip === "2001:db8") return true; // Documentation
  return false;
}

async function defaultDnsLookup(hostname: string): Promise<readonly string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

async function isSafeDirectHostname(
  hostname: string,
  dnsLookup: (host: string) => Promise<readonly string[]>,
  budgetMs: number,
): Promise<boolean> {
  const normalized = normalizePublicFaviconDomain(hostname);
  if (!normalized) return false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const addresses = await Promise.race([
      dnsLookup(hostname),
      new Promise<null>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(null), Math.min(DNS_LOOKUP_TIMEOUT_MS, budgetMs));
      }),
    ]);
    if (!addresses || addresses.length === 0) return false;
    return addresses.every((addr) => !isPrivateOrReservedIp(addr));
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function adaptCurrentColorSvg(svgText: string): string {
  if (!svgText.includes("currentColor") || svgText.includes("prefers-color-scheme")) {
    return svgText;
  }
  const themeStyle =
    "<style>:root{color:#1f2328}@media(prefers-color-scheme:dark){:root{color:#e6edf3}}</style>";
  return svgText.replace(/<svg\b[^>]*>/i, (openTag) => `${openTag}${themeStyle}`);
}

function resolveBundledIconPayload(domain: string): FaviconPayload | null {
  const matched = BUNDLED_DOMAIN_ICONS.find(
    ([root]) => domain === root || domain.endsWith(`.${root}`),
  );
  if (!matched) return null;
  const [, fileName, fromPublic] = matched;
  const target = fromPublic
    ? [
        resolve(executableDir, "web-ui", "build", "client", fileName),
        resolve(executableDir, "web-ui", "build", fileName),
        resolve(rootDir, "web-ui", "public", fileName),
        resolve(rootDir, "web-ui", "build", "client", fileName),
      ].find((candidate) => existsSync(candidate))
    : resolveBundledIconPath(fileName);
  if (!target) return null;

  try {
    if (fileName.endsWith(".svg")) {
      const adapted = adaptCurrentColorSvg(readFileSync(target, "utf8"));
      return {
        bytes: new TextEncoder().encode(adapted),
        contentType: "image/svg+xml",
      };
    }
    return {
      bytes: new Uint8Array(readFileSync(target)),
      contentType: mime(target),
    };
  } catch {
    return null;
  }
}

/**
 * 嗅探响应字节是否为有效且尺寸 >= 8px 的图像，过滤伪装成 200 OK 的 HTML 错误页与 1×1 透明占位图。
 */
export function sniffValidFavicon(bytes: Uint8Array): FaviconPayload | null {
  if (bytes.byteLength < 16 || bytes.byteLength > MAX_FAVICON_BYTES) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR width/height (big-endian uint32 @ 16..24)
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width < MIN_RASTER_DIMENSION_PX || height < MIN_RASTER_DIMENSION_PX) return null;
    return { bytes, contentType: "image/png" };
  }

  // ICO / CUR: 00 00 (01|02) 00 + count (little-endian uint16 >= 1) + first entry width/height (0 => 256)
  if (
    bytes.byteLength >= 22 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    (bytes[2] === 0x01 || bytes[2] === 0x02) &&
    bytes[3] === 0x00
  ) {
    const count = bytes[4]! | (bytes[5]! << 8);
    if (count < 1) return null;
    let maxW = 0;
    let maxH = 0;
    const inspectCount = Math.min(count, Math.floor((bytes.byteLength - 6) / 16));
    for (let i = 0; i < inspectCount; i += 1) {
      const offset = 6 + i * 16;
      const w = bytes[offset] === 0 ? 256 : bytes[offset]!;
      const h = bytes[offset + 1] === 0 ? 256 : bytes[offset + 1]!;
      if (w > maxW) maxW = w;
      if (h > maxH) maxH = h;
    }
    if (maxW < MIN_RASTER_DIMENSION_PX || maxH < MIN_RASTER_DIMENSION_PX) return null;
    return { bytes, contentType: "image/x-icon" };
  }

  // GIF: "GIF87a" / "GIF89a" + width/height (little-endian uint16 @ 6..10)
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const width = bytes[6]! | (bytes[7]! << 8);
    const height = bytes[8]! | (bytes[9]! << 8);
    if (width < MIN_RASTER_DIMENSION_PX || height < MIN_RASTER_DIMENSION_PX) return null;
    return { bytes, contentType: "image/gif" };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { bytes, contentType: "image/jpeg" };
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { bytes, contentType: "image/webp" };
  }

  // SVG: XML/UTF-8 文本头，拒绝 HTML 页面、<script> 与 foreignObject
  const headText = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 4096)))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(headText)) {
    const fullText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (/<script\b|<foreignObject\b|<!doctype\s+html|<html\b|\bon[a-z]+\s*=/i.test(fullText)) {
      return null;
    }
    return { bytes, contentType: "image/svg+xml" };
  }

  return null;
}

async function readBoundedBody(response: Response): Promise<Uint8Array | null> {
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_FAVICON_BYTES) {
    try {
      await response.body?.cancel();
    } catch {
      /* ignore stream cancel failure */
    }
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_FAVICON_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    }
  } catch {
    return null;
  }
  if (total === 0) return null;
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function fetchDirectOriginFavicon(
  initialUrl: string,
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>,
  dnsLookup: (host: string) => Promise<readonly string[]>,
  deadlineMs: number,
): Promise<FaviconPayload | null> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const remainingBeforeDns = deadlineMs - Date.now();
    if (remainingBeforeDns <= MIN_ATTEMPT_BUDGET_MS) return null;
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!(await isSafeDirectHostname(parsed.hostname, dnsLookup, remainingBeforeDns))) return null;

    const remainingBeforeFetch = deadlineMs - Date.now();
    if (remainingBeforeFetch <= MIN_ATTEMPT_BUDGET_MS) return null;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(SOURCE_TIMEOUT_MS, remainingBeforeFetch),
    );
    let response: Response;
    try {
      response = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.5",
          "User-Agent": "Mozilla/5.0 (compatible; RikkaHub-Favicon/2.0)",
        },
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      try {
        await response.body?.cancel();
      } catch {
        /* ignore redirect body cancel */
      }
      if (!location) return null;
      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        return null;
      }
      continue;
    }

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore non-ok body cancel */
      }
      return null;
    }

    const bytes = await readBoundedBody(response);
    return bytes ? sniffValidFavicon(bytes) : null;
  }
  return null;
}

async function fetchAggregatorFavicon(
  aggregatorUrl: string,
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>,
  deadlineMs: number,
): Promise<FaviconPayload | null> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= MIN_ATTEMPT_BUDGET_MS) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(SOURCE_TIMEOUT_MS, remaining));
  try {
    const response = await fetchFn(aggregatorUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.5",
      },
    });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore non-ok body cancel */
      }
      return null;
    }
    const bytes = await readBoundedBody(response);
    return bytes ? sniffValidFavicon(bytes) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function deriveApexFallbackDomain(domain: string): string | null {
  const labels = domain.split(".");
  if (labels.length < 3) return null;
  if (
    MULTI_TENANT_OR_PUBLIC_SLD_SUFFIXES.some(
      (suffix) => domain === suffix || domain.endsWith(`.${suffix}`),
    )
  ) {
    const suffixLabels = MULTI_TENANT_OR_PUBLIC_SLD_SUFFIXES.find(
      (suffix) => domain.endsWith(`.${suffix}`),
    )?.split(".").length;
    if (!suffixLabels) return null;
    // 多租户托管后缀（如 foo.pages.dev / foo.github.io）绝不回退到托管平台根域
    if (!domain.endsWith(".cn") && !domain.endsWith(".hk") && !domain.endsWith(".tw") && !domain.endsWith(".jp") && !domain.endsWith(".kr") && !domain.endsWith(".uk") && !domain.endsWith(".au") && !domain.endsWith(".sg")) {
      return null;
    }
    if (labels.length <= suffixLabels + 1) return null;
    return labels.slice(-(suffixLabels + 1)).join(".");
  }
  return labels.slice(-2).join(".");
}

function budgetExhausted(deadlineMs: number): boolean {
  return deadlineMs - Date.now() <= MIN_ATTEMPT_BUDGET_MS;
}

function setCacheEntry(domain: string, payload: FaviconPayload | null, nowMs: number): void {
  if (faviconCache.has(domain)) {
    faviconCache.delete(domain);
  } else if (faviconCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = faviconCache.keys().next().value;
    if (oldestKey !== undefined) faviconCache.delete(oldestKey);
  }
  faviconCache.set(domain, {
    payload,
    expiresAt: nowMs + (payload ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
  });
}

export async function resolveSiteFavicon(
  rawDomain: string,
  deps?: FaviconResolverDeps,
): Promise<FaviconPayload | null> {
  const domain = normalizePublicFaviconDomain(rawDomain);
  if (!domain) return null;

  const bundled = resolveBundledIconPayload(domain);
  if (bundled) return bundled;

  const now = deps?.now ?? Date.now;
  const nowMs = now();
  const cached = faviconCache.get(domain);
  if (cached) {
    if (cached.expiresAt > nowMs) {
      // LRU refresh
      faviconCache.delete(domain);
      faviconCache.set(domain, cached);
      return cached.payload;
    }
    faviconCache.delete(domain);
  }

  const existingInflight = inflightRequests.get(domain);
  if (existingInflight && !deps) return existingInflight;

  const fetchFn = deps?.fetchFn ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const dnsLookup = deps?.dnsLookup ?? defaultDnsLookup;

  const task = (async (): Promise<FaviconPayload | null> => {
    const deadlineMs = Date.now() + TOTAL_RESOLVE_BUDGET_MS;
    const directCandidates = [`https://${domain}/favicon.ico`];
    const apex = deriveApexFallbackDomain(domain);
    if (apex && apex !== domain) {
      directCandidates.push(`https://${apex}/favicon.ico`);
    }

    for (const url of directCandidates) {
      if (budgetExhausted(deadlineMs)) break;
      const hit = await fetchDirectOriginFavicon(url, fetchFn, dnsLookup, deadlineMs);
      if (hit) {
        setCacheEntry(domain, hit, now());
        return hit;
      }
    }

    const encoded = encodeURIComponent(domain);
    const aggregatorCandidates = [
      `https://icons.duckduckgo.com/ip3/${encoded}.ico`,
      `https://icon.horse/icon/${encoded}`,
      `https://www.google.com/s2/favicons?domain=${encoded}&sz=64`,
    ];

    for (const url of aggregatorCandidates) {
      if (budgetExhausted(deadlineMs)) break;
      const hit = await fetchAggregatorFavicon(url, fetchFn, deadlineMs);
      if (hit) {
        setCacheEntry(domain, hit, now());
        return hit;
      }
    }

    // 预算耗尽说明候选链被截断(后续源未尝试或被提前中止),不是真实未命中:
    // 不写负缓存,下次请求重新尝试。
    if (!budgetExhausted(deadlineMs)) setCacheEntry(domain, null, now());
    return null;
  })();

  if (!deps) {
    inflightRequests.set(domain, task);
    void task.finally(() => {
      if (inflightRequests.get(domain) === task) {
        inflightRequests.delete(domain);
      }
    });
  }

  return task;
}

export async function serveSiteFavicon(
  rawDomain: string,
  deps?: FaviconResolverDeps,
): Promise<Response> {
  const payload = await resolveSiteFavicon(rawDomain, deps);
  if (!payload) {
    return new Response(null, {
      status: 404,
      headers: {
        "Cache-Control": "public, max-age=600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return new Response(Buffer.from(payload.bytes), {
    status: 200,
    headers: {
      "Content-Type": payload.contentType,
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
      "Content-Security-Policy": FAVICON_CSP,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
