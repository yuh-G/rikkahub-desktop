import * as React from "react";
import { Globe, Mail } from "lucide-react";
import { AppBrandIcon } from "~/components/logo";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

export type BuiltinLinkEntityKind =
  | "github"
  | "gitlab"
  | "linear"
  | "npm"
  | "x"
  | "rikkahub"
  | "email"
  | "generic";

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

const STREAMING_FAVICON_DEBOUNCE_MS = 220;
const MAX_DOMAIN_MEMO_SIZE = 600;
/**
 * 限制同源 `/api/site-favicon` 并发在途请求数：WebView2 对同一 HTTP/1.1 origin（`127.0.0.1:PORT`）
 * 最多 6 条并发连接，给 SSE 流与其他 API 请求留出余量，避免慢速海外站点图标排满连接池。
 * 槽位在 img load/error 或组件卸载/域名切换时释放，安全超时兜底。
 */
export const MAX_CONCURRENT_FAVICON_LOADS = 2;
const FAVICON_SLOT_SAFETY_TIMEOUT_MS = 3_500;
const loadedFaviconDomains = new Set<string>();
const failedFaviconDomains = new Set<string>();
let activeFaviconLoads = 0;
const pendingFaviconWaiters: Array<() => void> = [];

export function acquireFaviconLoadSlot(onGrant: () => void): () => void {
  let granted = false;
  let released = false;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  const release = () => {
    if (released) return;
    released = true;
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    if (!granted) {
      const idx = pendingFaviconWaiters.indexOf(grant);
      if (idx >= 0) pendingFaviconWaiters.splice(idx, 1);
      return;
    }
    activeFaviconLoads = Math.max(0, activeFaviconLoads - 1);
    const next = pendingFaviconWaiters.shift();
    if (next) next();
  };

  const grant = () => {
    if (released) return;
    granted = true;
    activeFaviconLoads += 1;
    safetyTimer = setTimeout(release, FAVICON_SLOT_SAFETY_TIMEOUT_MS);
    onGrant();
  };

  if (activeFaviconLoads < MAX_CONCURRENT_FAVICON_LOADS) {
    grant();
  } else {
    pendingFaviconWaiters.push(grant);
  }
  return release;
}

function rememberDomain(set: Set<string>, domain: string): void {
  if (set.has(domain)) return;
  if (set.size >= MAX_DOMAIN_MEMO_SIZE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(domain);
}

export function resetSiteFaviconMemoForTests(): void {
  loadedFaviconDomains.clear();
  failedFaviconDomains.clear();
  activeFaviconLoads = 0;
  pendingFaviconWaiters.length = 0;
}

/**
 * 纯前端提取可安全拉取图标的公网域名（零 node:* 依赖）。
 * 私网/回环/纯 IP/未闭合的流式残缺主机名（如 `https://lobehub.c`）一律返回 null。
 */
export function extractPublicFaviconDomain(rawUrlOrHost: string | null | undefined): string | null {
  const trimmed = String(rawUrlOrHost ?? "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  const isFullUrl = /^https?:\/\//i.test(trimmed);
  try {
    parsed = isFullUrl ? new URL(trimmed) : new URL(`https://${trimmed}`);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!isFullUrl && (parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash)) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (!host || host.length > 253 || !host.includes(".")) return null;
  if (host.includes(":") || host.startsWith("[") || /^[\d.]+$/.test(host)) return null;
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

export function inferBuiltinIconKindFromDomain(domain: string | null): BuiltinLinkEntityKind {
  if (!domain) return "generic";
  if (domain === "github.com" || domain === "gist.github.com") return "github";
  if (domain === "gitlab.com" || domain.endsWith(".gitlab.com")) return "gitlab";
  if (domain === "linear.app" || domain.endsWith(".linear.app")) return "linear";
  if (domain === "npmjs.com" || domain.endsWith(".npmjs.com")) return "npm";
  if (domain === "x.com" || domain === "twitter.com") return "x";
  if (
    domain === "rikkahub-desktop.pages.dev" ||
    domain === "rikkahub.com" ||
    domain === "rikkahub.ai" ||
    domain === "rikka-ai.com"
  ) {
    return "rikkahub";
  }
  return "generic";
}

function GitHubGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.649.5.5 5.649.5 12c0 5.084 3.297 9.395 7.868 10.916.575.106.786-.25.786-.555 0-.274-.01-1-.016-1.963-3.2.695-3.876-1.542-3.876-1.542-.523-1.33-1.278-1.684-1.278-1.684-1.044-.714.079-.699.079-.699 1.155.081 1.763 1.186 1.763 1.186 1.026 1.759 2.692 1.25 3.349.956.104-.743.401-1.25.73-1.538-2.555-.29-5.242-1.278-5.242-5.686 0-1.256.449-2.283 1.185-3.088-.119-.29-.513-1.461.112-3.046 0 0 .966-.309 3.167 1.18a10.99 10.99 0 0 1 2.883-.388c.978.005 1.963.132 2.883.388 2.199-1.489 3.164-1.18 3.164-1.18.627 1.585.233 2.756.114 3.046.738.805 1.184 1.832 1.184 3.088 0 4.419-2.691 5.392-5.254 5.677.413.356.781 1.057.781 2.131 0 1.539-.014 2.78-.014 3.158 0 .308.208.667.792.554C20.206 21.391 23.5 17.082 23.5 12 23.5 5.649 18.351.5 12 .5Z" />
    </svg>
  );
}

function GitLabGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        d="m22.65 14.39-2.22-6.83-2.24-6.9a.42.42 0 0 0-.8 0l-2.24 6.9H8.85L6.61.66a.42.42 0 0 0-.8 0l-2.24 6.9-2.22 6.83a.84.84 0 0 0 .31.94L12 22.84l10.34-7.51a.84.84 0 0 0 .31-.94Z"
        fill="#E24329"
      />
      <path d="m12 22.84 3.15-15.28h6.28L12 22.84Z" fill="#FC6D26" />
      <path d="m12 22.84-9.43-15.28h6.28L12 22.84Z" fill="#FC6D26" />
    </svg>
  );
}

function LinearGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M2.11 13.53a10.03 10.03 0 0 0 8.36 8.36L2.11 13.53Zm-.1-2.18 10.64 10.64c.53-.03 1.05-.1 1.56-.21L2.22 9.79c-.11.51-.18 1.03-.21 1.56Zm.66-3.28L15.93 21.33c.47-.16.92-.36 1.36-.59L3.26 6.71c-.23.44-.43.89-.59 1.36Zm1.54-2.66L18.59 19.8c.4-.28.78-.59 1.13-.93L5.14 4.28c-.34.35-.65.73-.93 1.13ZM6.39 3.18 20.82 17.61A9.97 9.97 0 0 0 12 2a9.97 9.97 0 0 0-5.61 1.18Z" />
    </svg>
  );
}

function NpmGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <rect x="2" y="2" width="20" height="20" rx="3" fill="#CB3837" />
      <path d="M6.5 6.5h11v11h-2.75V9.25H12v8.25H6.5v-11Z" fill="#FFFFFF" />
    </svg>
  );
}

function XGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.451-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117L17.083 19.77Z" />
    </svg>
  );
}

export interface SiteFaviconProps {
  /** 完整 URL 或已提取的域名 */
  urlOrDomain?: string | null;
  /** 可选显式实体类别（如 email / github / linear） */
  kind?: BuiltinLinkEntityKind;
  /** 是否处于流式生长块（开启 220ms 域名防抖，避免半截后缀如 .co 误发请求） */
  isAnimating?: boolean;
  className?: string;
  fallbackClassName?: string;
}

export const SiteFavicon = React.memo(function SiteFavicon({
  urlOrDomain,
  kind,
  isAnimating = false,
  className,
  fallbackClassName,
}: SiteFaviconProps) {
  const domain = React.useMemo(() => extractPublicFaviconDomain(urlOrDomain), [urlOrDomain]);
  const resolvedKind =
    kind && kind !== "generic" ? kind : inferBuiltinIconKindFromDomain(domain);

  const isAlreadyLoaded = Boolean(domain && loadedFaviconDomains.has(domain));
  const isAlreadyFailed = Boolean(domain && failedFaviconDomains.has(domain));

  const [settledDomain, setSettledDomain] = React.useState<string | null>(() => {
    if (!domain) return null;
    if (!isAnimating || isAlreadyLoaded) return domain;
    return null;
  });
  const [loadedSrcDomain, setLoadedSrcDomain] = React.useState<string | null>(() =>
    isAlreadyLoaded ? domain : null,
  );
  const [failedSrcDomain, setFailedSrcDomain] = React.useState<string | null>(() =>
    isAlreadyFailed ? domain : null,
  );
  const [slotGrantedDomain, setSlotGrantedDomain] = React.useState<string | null>(null);
  const slotReleaseRef = React.useRef<(() => void) | null>(null);

  React.useEffect(() => {
    if (!domain || resolvedKind !== "generic") {
      setSettledDomain(null);
      return;
    }
    if (failedFaviconDomains.has(domain)) {
      setFailedSrcDomain(domain);
      setSettledDomain(domain);
      return;
    }
    if (loadedFaviconDomains.has(domain) || !isAnimating) {
      setSettledDomain(domain);
      if (loadedFaviconDomains.has(domain)) {
        setLoadedSrcDomain(domain);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      setSettledDomain(domain);
    }, STREAMING_FAVICON_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [domain, isAnimating, resolvedKind]);

  // 流式防抖期间 settledDomain 仍是旧域名，只有与当前域名一致时才申请槽位/挂载请求。
  const activeDomain = settledDomain === domain ? domain : null;

  React.useEffect(() => {
    if (
      !activeDomain ||
      resolvedKind !== "generic" ||
      failedFaviconDomains.has(activeDomain) ||
      loadedFaviconDomains.has(activeDomain)
    ) {
      return;
    }
    const release = acquireFaviconLoadSlot(() => {
      setSlotGrantedDomain(activeDomain);
    });
    slotReleaseRef.current = release;
    return () => {
      release();
      if (slotReleaseRef.current === release) {
        slotReleaseRef.current = null;
      }
    };
  }, [activeDomain, resolvedKind]);

  const boxClass = cn("relative inline-flex size-3.5 shrink-0 items-center justify-center select-none", className);

  if (resolvedKind === "email") {
    return (
      <span className={boxClass} aria-hidden="true">
        <Mail className={cn("size-full text-[var(--ds-icon)]", fallbackClassName)} />
      </span>
    );
  }
  if (resolvedKind === "github") {
    return (
      <span className={boxClass} aria-hidden="true">
        <GitHubGlyph className="size-full text-[var(--ds-text-primary)] opacity-85" />
      </span>
    );
  }
  if (resolvedKind === "gitlab") {
    return (
      <span className={boxClass} aria-hidden="true">
        <GitLabGlyph className="size-full" />
      </span>
    );
  }
  if (resolvedKind === "linear") {
    return (
      <span className={boxClass} aria-hidden="true">
        <LinearGlyph className="size-full text-[var(--ds-text-primary)] opacity-85" />
      </span>
    );
  }
  if (resolvedKind === "npm") {
    return (
      <span className={boxClass} aria-hidden="true">
        <NpmGlyph className="size-full" />
      </span>
    );
  }
  if (resolvedKind === "x") {
    return (
      <span className={boxClass} aria-hidden="true">
        <XGlyph className="size-full text-[var(--ds-text-primary)] opacity-85" />
      </span>
    );
  }
  if (resolvedKind === "rikkahub") {
    return (
      <span className={boxClass} aria-hidden="true">
        <AppBrandIcon className="size-full shrink-0" />
      </span>
    );
  }

  const hasFailed = Boolean(domain && (failedSrcDomain === domain || failedFaviconDomains.has(domain)));
  const hasLoaded = Boolean(
    activeDomain && !hasFailed && (loadedSrcDomain === activeDomain || loadedFaviconDomains.has(activeDomain)),
  );
  const faviconSrc =
    activeDomain && !hasFailed && (hasLoaded || slotGrantedDomain === activeDomain)
      ? appendWebAuthQuery(`/api/site-favicon?domain=${encodeURIComponent(activeDomain)}`)
      : null;

  return (
    <span className={boxClass} aria-hidden="true">
      {!hasLoaded ? (
        <Globe className={cn("size-full text-[var(--ds-icon)]", fallbackClassName)} />
      ) : null}
      {faviconSrc ? (
        <img
          key={activeDomain}
          src={faviconSrc}
          alt=""
          draggable={false}
          decoding="async"
          style={{ colorScheme: "inherit" }}
          className={cn(
            "rk-site-favicon size-full rounded-[3px] object-contain",
            hasLoaded ? "opacity-100" : "pointer-events-none absolute inset-0 opacity-0",
          )}
          onLoad={(event) => {
            slotReleaseRef.current?.();
            slotReleaseRef.current = null;
            const img = event.currentTarget;
            if (
              (img.naturalWidth > 0 && img.naturalWidth < 8) ||
              (img.naturalHeight > 0 && img.naturalHeight < 8)
            ) {
              if (activeDomain) rememberDomain(failedFaviconDomains, activeDomain);
              setFailedSrcDomain(activeDomain);
              return;
            }
            if (activeDomain) rememberDomain(loadedFaviconDomains, activeDomain);
            setLoadedSrcDomain(activeDomain);
          }}
          onError={() => {
            slotReleaseRef.current?.();
            slotReleaseRef.current = null;
            if (activeDomain) rememberDomain(failedFaviconDomains, activeDomain);
            setFailedSrcDomain(activeDomain);
          }}
        />
      ) : null}
    </span>
  );
});
