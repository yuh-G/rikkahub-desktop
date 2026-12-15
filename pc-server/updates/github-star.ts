// updates/github-star.ts — 应用仓库 GitHub 星标状态预检与一键原地 Star
// 纪律：只针对项目自身仓库做轻量 REST 查询与点亮，走统一出站 fetchWithTimeout（自动继承应用代理配置），
// 任何凭据缺失、权限不足或网络异常均静默返回 false，交由前端无缝降级到浏览器打开仓库主页。

import process from "node:process";
import { fetchWithTimeout, type FetchWithTimeoutInit } from "../foundation/net";

export const RIKKAHUB_GITHUB_REPO = "yuh-G/rikkahub-desktop";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
} as const;

const GH_CLI_TIMEOUT_MS = 5_000;
const GITHUB_HTTP_TIMEOUT_MS = 10_000;
const GH_TOKEN_HIT_TTL_MS = 5 * 60_000;
const GH_TOKEN_MISS_TTL_MS = 30_000;
const STAR_TRUE_TTL_MS = 10 * 60_000;
const STAR_FALSE_TTL_MS = 60_000;

/**
 * 校验并构造 `user/starred/{owner}/{repo}` 路径。
 * "." 与 ".." 在 encodeURIComponent 后仍原样保留，会在 URL 归一化时逃逸出 user/starred，必须显式拦截。
 */
export function buildStarredPath(repository: string): string | null {
  const segments = repository.split("/");
  if (segments.length !== 2) return null;
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return `user/starred/${segments.map(encodeURIComponent).join("/")}`;
}

export interface GitHubStarDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly probeGhToken?: () => Promise<string | null>;
  readonly fetchFn?: (url: string, init: FetchWithTimeoutInit) => Promise<Response>;
  readonly now?: () => number;
}

/**
 * 静默调用本机 GitHub CLI (`gh auth token --hostname github.com`) 读取已登录凭据。
 * 该命令仅读取本机 gh 配置/系统凭据库，不发起网络请求；Windows 下启用 windowsHide 杜绝控制台闪窗。
 */
export async function probeLocalGhCliToken(timeoutMs = GH_CLI_TIMEOUT_MS): Promise<string | null> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore"> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    proc = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        GH_DEBUG: "",
        GH_PROMPT_DISABLED: "1",
        GH_ENTERPRISE_TOKEN: "",
        GITHUB_ENTERPRISE_TOKEN: "",
      },
    });
  } catch {
    return null;
  }

  let timedOut = false;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc?.kill();
      } catch {
        /* ignore */
      }
      resolve(null);
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([
      (async () => {
        const stdoutText = proc.stdout ? await new Response(proc.stdout).text() : "";
        const exitCode = await proc.exited;
        if (timedOut || exitCode !== 0) return null;
        const token = stdoutText.trim();
        return token.length > 0 ? token : null;
      })(),
      timeoutPromise,
    ]);
    return result;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface GitHubStarService {
  readonly checkStarred: (repository?: string, options?: { forceRefresh?: boolean }) => Promise<boolean>;
  readonly starRepository: (repository?: string) => Promise<boolean>;
  readonly resetCache: () => void;
}

export function createGitHubStarService(deps: GitHubStarDeps = {}): GitHubStarService {
  const getEnv = () => deps.env ?? process.env;
  const probeGh = deps.probeGhToken ?? (() => probeLocalGhCliToken());
  const doFetch = deps.fetchFn ?? ((url: string, init: FetchWithTimeoutInit) => fetchWithTimeout(url, init));
  const now = deps.now ?? (() => Date.now());

  let cachedGhToken: { value: string | null; expiresAt: number } | null = null;
  let inFlightGhProbe: Promise<string | null> | null = null;

  const starCache = new Map<string, { value: boolean; expiresAt: number }>();
  const inFlightChecks = new Map<string, Promise<boolean>>();
  let starGeneration = 0;

  async function getGhCliToken(): Promise<string | null> {
    const ts = now();
    if (cachedGhToken && cachedGhToken.expiresAt > ts) {
      return cachedGhToken.value;
    }
    inFlightGhProbe ??= probeGh()
      .catch(() => null)
      .then((token) => {
        const normalized = token?.trim() || null;
        cachedGhToken = {
          value: normalized,
          expiresAt: now() + (normalized ? GH_TOKEN_HIT_TTL_MS : GH_TOKEN_MISS_TTL_MS),
        };
        return normalized;
      })
      .finally(() => {
        inFlightGhProbe = null;
      });
    return inFlightGhProbe;
  }

  function invalidateGhTokenIfMatched(rejectedToken: string): void {
    if (cachedGhToken?.value === rejectedToken) {
      cachedGhToken = null;
    }
  }

  async function resolveCandidateTokens(): Promise<string[]> {
    const env = getEnv();
    const tokens: string[] = [];
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN"] as const) {
      const val = env[key]?.trim();
      if (val && !tokens.includes(val)) {
        tokens.push(val);
      }
    }
    const ghToken = await getGhCliToken();
    if (ghToken && !tokens.includes(ghToken)) {
      tokens.push(ghToken);
    }
    return tokens;
  }

  async function checkStarred(
    repository = RIKKAHUB_GITHUB_REPO,
    options?: { forceRefresh?: boolean },
  ): Promise<boolean> {
    const path = buildStarredPath(repository);
    if (!path) return false;

    if (!options?.forceRefresh) {
      const cached = starCache.get(path);
      if (cached && cached.expiresAt > now()) {
        return cached.value;
      }
    }

    const existing = inFlightChecks.get(path);
    if (existing) return existing;

    const generationAtStart = starGeneration;
    const checkPromise = (async (): Promise<boolean> => {
      const tokens = await resolveCandidateTokens();
      if (tokens.length === 0) return false;

      let starred = false;
      for (const token of tokens) {
        try {
          const response = await doFetch(`${GITHUB_API_BASE}/${path}`, {
            method: "GET",
            timeoutMs: GITHUB_HTTP_TIMEOUT_MS,
            headers: {
              ...GITHUB_API_HEADERS,
              Authorization: `Bearer ${token}`,
            },
          });
          if (response.status === 204) {
            starred = true;
            break;
          }
          if (response.status === 401) {
            invalidateGhTokenIfMatched(token);
          }
        } catch {
          // 网络超时或离线时继续尝试其余凭据或静默回退 false
        }
      }

      // 防止在途的只读预检晚于 starRepository() 返回而覆盖最新的 true 状态
      if (starGeneration === generationAtStart) {
        starCache.set(path, {
          value: starred,
          expiresAt: now() + (starred ? STAR_TRUE_TTL_MS : STAR_FALSE_TTL_MS),
        });
      }
      return starGeneration === generationAtStart ? starred : (starCache.get(path)?.value ?? starred);
    })().finally(() => {
      inFlightChecks.delete(path);
    });

    inFlightChecks.set(path, checkPromise);
    return checkPromise;
  }

  async function starRepository(repository = RIKKAHUB_GITHUB_REPO): Promise<boolean> {
    const path = buildStarredPath(repository);
    if (!path) return false;

    const tokens = await resolveCandidateTokens();
    if (tokens.length === 0) return false;

    for (const token of tokens) {
      try {
        // GitHub REST API 规范要求 PUT /user/starred/{owner}/{repo} 携带 Content-Length: 0，
        // 显式传空串 body + Content-Length 头防止部分代理网关报 411 Length Required。
        const response = await doFetch(`${GITHUB_API_BASE}/${path}`, {
          method: "PUT",
          body: "",
          timeoutMs: GITHUB_HTTP_TIMEOUT_MS,
          headers: {
            ...GITHUB_API_HEADERS,
            Authorization: `Bearer ${token}`,
            "Content-Length": "0",
          },
        });
        if (response.status === 204) {
          starGeneration += 1;
          starCache.set(path, {
            value: true,
            expiresAt: now() + STAR_TRUE_TTL_MS,
          });
          return true;
        }
        if (response.status === 401) {
          invalidateGhTokenIfMatched(token);
        }
      } catch {
        // 单一凭据网络异常时尝试下一候选凭据，全部失败则静默返回 false 由前端跳浏览器
      }
    }
    return false;
  }

  function resetCache(): void {
    cachedGhToken = null;
    inFlightGhProbe = null;
    starCache.clear();
    inFlightChecks.clear();
    starGeneration += 1;
  }

  return {
    checkStarred,
    starRepository,
    resetCache,
  };
}

const defaultGitHubStarService = createGitHubStarService();

export function checkGitHubRepositoryStarred(options?: { forceRefresh?: boolean }): Promise<boolean> {
  return defaultGitHubStarService.checkStarred(RIKKAHUB_GITHUB_REPO, options);
}

export function starGitHubRepository(): Promise<boolean> {
  return defaultGitHubStarService.starRepository(RIKKAHUB_GITHUB_REPO);
}
