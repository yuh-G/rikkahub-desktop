import * as React from "react";
import {
  SiteFavicon,
  inferBuiltinIconKindFromDomain,
  type BuiltinLinkEntityKind,
} from "~/components/ui/site-favicon";
import { cn } from "~/lib/utils";

export interface ParsedEntityLink {
  kind: BuiltinLinkEntityKind;
  domain?: string;
  /** 当链接无作者自定义锚文本（裸 URL）时展示的精简可读标签 */
  canonicalLabel: string;
  /** 悬停 title 展示的解码后完整目标地址 */
  tooltipUrl: string;
}

const GITHUB_RESERVED_TOP_SEGMENTS = new Set([
  "about",
  "codespaces",
  "collections",
  "copilot",
  "customer-stories",
  "discussions",
  "enterprise",
  "events",
  "explore",
  "features",
  "issues",
  "login",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "pulls",
  "readme",
  "search",
  "security",
  "settings",
  "signup",
  "sponsors",
  "stars",
  "topics",
  "trending",
  "watching",
]);

const GITLAB_RESERVED_TOP_SEGMENTS = new Set([
  "-",
  " abusive_reports",
  "admin",
  "dashboard",
  "explore",
  "groups",
  "help",
  "import",
  "oauth",
  "profile",
  "projects",
  "search",
  "snippets",
  "users",
]);

const MAX_GENERIC_BARE_LABEL_LEN = 52;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeDecodeURI(value: string): string {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

function stripWww(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

function parseNpmPackageName(segments: string[]): string | null {
  const pkgIndex = segments.indexOf("package");
  if (pkgIndex < 0) return null;
  const rest = segments.slice(pkgIndex + 1);
  if (rest.length === 0) return null;
  if (rest[0]!.startsWith("@") && rest.length >= 2) {
    return `${safeDecodeURIComponent(rest[0]!)}/${safeDecodeURIComponent(rest[1]!)}`;
  }
  return safeDecodeURIComponent(rest[0]!);
}

function parseFigmaFileTitle(segments: string[]): string | null {
  const kind = segments[0];
  if ((kind === "file" || kind === "design" || kind === "board" || kind === "proto") && segments[2]) {
    const decoded = safeDecodeURIComponent(segments[2]).replace(/[-_]+/g, " ").trim();
    return decoded || null;
  }
  return null;
}

function formatGenericBareUrlLabel(url: URL): string {
  const hostDisplay = stripWww(url.host);
  const cleanPath = safeDecodeURI(url.pathname).replace(/\/+$/, "");
  const queryAndHash = `${safeDecodeURI(url.search)}${safeDecodeURI(url.hash)}`;

  if (!cleanPath && !queryAndHash) {
    return hostDisplay;
  }

  const fullWithoutScheme = `${hostDisplay}${cleanPath}${queryAndHash}`;
  if (fullWithoutScheme.length <= MAX_GENERIC_BARE_LABEL_LEN) {
    return fullWithoutScheme;
  }

  // 带路径且超长时：优先保留 域名 + 末尾语义路径段（如 docs.anthropic.com/…/overview）
  const pathSegments = cleanPath.split("/").filter(Boolean);
  if (pathSegments.length >= 2) {
    const lastSeg = pathSegments[pathSegments.length - 1]!;
    const middleCompact = `${hostDisplay}/…/${lastSeg}`;
    if (middleCompact.length <= MAX_GENERIC_BARE_LABEL_LEN) {
      return middleCompact;
    }
  }

  return `${fullWithoutScheme.slice(0, MAX_GENERIC_BARE_LABEL_LEN - 1)}…`;
}

/**
 * 解析外链 URL 并提炼实体类别与语义化短标签。
 * 锚点链接(#...)、相对路径、非 http(s)/mailto 协议、Streamdown 流式占位符一律返回 null。
 */
export function parseEntityLink(href: string | undefined): ParsedEntityLink | null {
  const trimmed = String(href ?? "").trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("/")) return null;
  if (trimmed.startsWith("streamdown:")) return null;

  if (/^mailto:/i.test(trimmed)) {
    const email = safeDecodeURIComponent(trimmed.slice("mailto:".length).split("?")[0] ?? "").trim();
    return email
      ? {
          kind: "email",
          canonicalLabel: email,
          tooltipUrl: email,
        }
      : null;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const host = stripWww(url.hostname);
  const segments = url.pathname.split("/").filter(Boolean);
  const tooltipUrl = safeDecodeURI(url.toString());

  if (host === "github.com") {
    const [owner, repo, subType, subId, ...rest] = segments;
    if (owner && !GITHUB_RESERVED_TOP_SEGMENTS.has(owner.toLowerCase())) {
      if (repo) {
        const cleanRepo = repo.replace(/\.git$/i, "");
        if (
          (subType === "pull" || subType === "issues" || subType === "discussions") &&
          subId &&
          /^\d+$/.test(subId)
        ) {
          return {
            kind: "github",
            domain: host,
            canonicalLabel: `${owner}/${cleanRepo}#${subId}`,
            tooltipUrl,
          };
        }
        if (subType === "commit" && subId && /^[0-9a-f]{7,40}$/i.test(subId)) {
          return {
            kind: "github",
            domain: host,
            canonicalLabel: `${owner}/${cleanRepo}@${subId.slice(0, 7)}`,
            tooltipUrl,
          };
        }
        if (subType === "releases" && subId === "tag" && rest[0]) {
          return {
            kind: "github",
            domain: host,
            canonicalLabel: `${owner}/${cleanRepo}@${safeDecodeURIComponent(rest[0])}`,
            tooltipUrl,
          };
        }
        if ((subType === "blob" || subType === "tree") && subId) {
          if (rest.length > 0) {
            const leaf = safeDecodeURIComponent(rest[rest.length - 1]!);
            return {
              kind: "github",
              domain: host,
              canonicalLabel: `${owner}/${cleanRepo}/${leaf}`,
              tooltipUrl,
            };
          }
          return {
            kind: "github",
            domain: host,
            canonicalLabel: `${owner}/${cleanRepo}@${safeDecodeURIComponent(subId)}`,
            tooltipUrl,
          };
        }
        return {
          kind: "github",
          domain: host,
          canonicalLabel: `${owner}/${cleanRepo}`,
          tooltipUrl,
        };
      }
      return {
        kind: "github",
        domain: host,
        canonicalLabel: owner,
        tooltipUrl,
      };
    }
    return {
      kind: "github",
      domain: host,
      canonicalLabel: formatGenericBareUrlLabel(url),
      tooltipUrl,
    };
  }

  if (host === "gist.github.com") {
    const [owner, gistId] = segments;
    if (owner && gistId) {
      return {
        kind: "github",
        domain: host,
        canonicalLabel: `gist:${owner}/${gistId.slice(0, 7)}`,
        tooltipUrl,
      };
    }
  }

  if (host === "gitlab.com") {
    const dashIdx = segments.indexOf("-");
    const projectSegs = dashIdx >= 0 ? segments.slice(0, dashIdx) : segments;
    const actionSegs = dashIdx >= 0 ? segments.slice(dashIdx + 1) : [];
    if (
      projectSegs.length >= 2 &&
      !GITLAB_RESERVED_TOP_SEGMENTS.has(projectSegs[0]!.toLowerCase())
    ) {
      const projectPath = projectSegs.join("/").replace(/\.git$/i, "");
      if (actionSegs[0] === "merge_requests" && actionSegs[1] && /^\d+$/.test(actionSegs[1])) {
        return {
          kind: "gitlab",
          domain: host,
          canonicalLabel: `${projectPath}!${actionSegs[1]}`,
          tooltipUrl,
        };
      }
      if (actionSegs[0] === "issues" && actionSegs[1] && /^\d+$/.test(actionSegs[1])) {
        return {
          kind: "gitlab",
          domain: host,
          canonicalLabel: `${projectPath}#${actionSegs[1]}`,
          tooltipUrl,
        };
      }
      return {
        kind: "gitlab",
        domain: host,
        canonicalLabel: projectPath,
        tooltipUrl,
      };
    }
  }

  if (host === "linear.app") {
    const issueIdx = segments.indexOf("issue");
    const issueId = issueIdx >= 0 ? segments[issueIdx + 1] : undefined;
    if (issueId && /^[A-Za-z0-9]+-\d+$/.test(issueId)) {
      return {
        kind: "linear",
        domain: host,
        canonicalLabel: issueId.toUpperCase(),
        tooltipUrl,
      };
    }
  }

  if (host === "npmjs.com") {
    const pkgName = parseNpmPackageName(segments);
    if (pkgName) {
      return {
        kind: "npm",
        domain: host,
        canonicalLabel: pkgName,
        tooltipUrl,
      };
    }
  }

  if (host === "figma.com") {
    const figmaTitle = parseFigmaFileTitle(segments);
    if (figmaTitle) {
      return {
        kind: "generic",
        domain: host,
        canonicalLabel: figmaTitle,
        tooltipUrl,
      };
    }
  }

  return {
    kind: inferBuiltinIconKindFromDomain(host),
    domain: host,
    canonicalLabel: formatGenericBareUrlLabel(url),
    tooltipUrl,
  };
}

/**
 * 判断链接可见文本是否仅是原始裸 URL（未提供作者自定义标题）。
 * 兼容 remark/rehype 对非 ASCII 路径的百分号编码与末尾斜杠归一化差异。
 */
export function isBareUrlLinkText(childText: string, href: string): boolean {
  const trimmedText = childText.trim();
  const trimmedHref = href.trim();
  if (!trimmedText) return true;
  if (trimmedText === trimmedHref) return true;
  if (/^mailto:/i.test(trimmedHref)) {
    const rawMail = trimmedHref.slice("mailto:".length).split("?")[0]?.trim() ?? "";
    if (trimmedText === rawMail || trimmedText === `mailto:${rawMail}`) return true;
  }

  const normalizeComparable = (input: string): string | null => {
    try {
      const parsed = new URL(input);
      const path = safeDecodeURI(parsed.pathname).replace(/\/+$/, "");
      return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}${safeDecodeURI(parsed.search)}${safeDecodeURI(parsed.hash)}`;
    } catch {
      return null;
    }
  };

  const normText = normalizeComparable(trimmedText);
  const normHref = normalizeComparable(trimmedHref);
  if (normText && normHref && normText === normHref) return true;

  return safeDecodeURI(trimmedText).replace(/\/+$/, "") === safeDecodeURI(trimmedHref).replace(/\/+$/, "");
}

/** 若链接内部包裹了图片（如 README 徽章 `[![CI](badge.svg)](url)`），保持纯图片外链不插入前置小图标。 */
export function hasEmbeddedImageElement(node: React.ReactNode): boolean {
  if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some(hasEmbeddedImageElement);
  }
  if (React.isValidElement<{ children?: React.ReactNode; src?: unknown }>(node)) {
    if (node.type === "img" || typeof node.props?.src === "string") {
      return true;
    }
    return hasEmbeddedImageElement(node.props?.children);
  }
  return false;
}

export interface MarkdownEntityLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  parsed: ParsedEntityLink;
  childText: string;
  showIcon: boolean;
  isAnimating?: boolean;
}

export function MarkdownEntityLink({
  parsed,
  childText,
  showIcon,
  isAnimating = false,
  href,
  title,
  className,
  children,
  ...rest
}: MarkdownEntityLinkProps) {
  const useCanonicalLabel = isBareUrlLinkText(childText, href ?? "");
  const displayNode = useCanonicalLabel ? parsed.canonicalLabel : children;
  const effectiveTitle = title || parsed.tooltipUrl;

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={effectiveTitle}
      className={cn("rk-entity-link", className)}
      {...rest}
    >
      {showIcon ? (
        <span className="rk-entity-link-icon" aria-hidden="true">
          <SiteFavicon
            urlOrDomain={parsed.domain ?? href}
            kind={parsed.kind}
            isAnimating={isAnimating}
            className="size-full"
          />
        </span>
      ) : null}
      {displayNode}
    </a>
  );
}
