// model-providers/models-endpoint.ts — 模型列表端点归一化解析（零 Node/Bun 依赖，前后端共享）。
//
// 为什么独立抽离？
// 1. 部分官方多协议镜像（月之暗面 /anthropic、阿里云百炼 /apps/anthropic、小米 MiMo /anthropic）
//    仅在 Anthropic 路径下实现 /v1/messages，其 /models 接口仍挂在标准 OpenAI 路径下并要求 Bearer 鉴权；
// 2. 部分官方兼容网关（火山方舟 *.volces.com 的 /api/compatible 与 /api/coding）虽在原路径下提供
//    /v1/models，但该接口忽略 x-api-key，必须携带 Authorization: Bearer 鉴权头；
// 3. 未知第三方中转站以常见 Anthropic 兼容子路径（/anthropic、/claude、/coding 等）结尾时，
//    resolveModelsEndpointCandidates 自动追加剥离后缀后的 /v1/models 与 /models 候选；
// 4. 前后端共同导入此单一事实源，确保设置页「模型列表 URL」预览与服务端实际出站请求 100% 一致。

export interface ResolvedModelsEndpoint {
  readonly endpoint: string;
  /** 映射到 OpenAI 风格官方 /models 端点或网关要求 Bearer 鉴权时为 true：Claude 格式需改发 Authorization: Bearer 头。 */
  readonly requiresBearerAuth: boolean;
}

interface ClaudeModelsEndpointRule {
  readonly matchHost: (host: string) => boolean;
  readonly matchPathNoV1?: (pathNoV1: string) => boolean;
  readonly resolve: (parsed: URL, baseNoV1: string) => ResolvedModelsEndpoint;
}

const CLAUDE_MODELS_ENDPOINT_RULES: readonly ClaudeModelsEndpointRule[] = [
  {
    // 月之暗面：/anthropic/v1/models 404，模型列表位于 /v1/models 且要求 Bearer。
    matchHost: (host) => host === "api.moonshot.cn" || host === "api.moonshot.ai",
    matchPathNoV1: (path) => path === "/anthropic",
    resolve: (parsed) => ({ endpoint: `${parsed.origin}/v1/models`, requiresBearerAuth: true }),
  },
  {
    // 阿里云百炼：/apps/anthropic/v1/models 404，模型列表位于 /compatible-mode/v1/models 且要求 Bearer。
    matchHost: (host) => host === "dashscope.aliyuncs.com" || host === "dashscope-intl.aliyuncs.com",
    matchPathNoV1: (path) => path === "/apps/anthropic",
    resolve: (parsed) => ({ endpoint: `${parsed.origin}/compatible-mode/v1/models`, requiresBearerAuth: true }),
  },
  {
    // 小米 MiMo：/anthropic/v1/models 404，模型列表位于 /v1/models 且要求 Bearer。
    matchHost: (host) => host === "api.xiaomimimo.com" || host === "token-plan-cn.xiaomimimo.com",
    matchPathNoV1: (path) => path === "/anthropic",
    resolve: (parsed) => ({ endpoint: `${parsed.origin}/v1/models`, requiresBearerAuth: true }),
  },
  {
    // 火山方舟：/api/compatible/v1/models 与 /api/coding/v1/models 存在，但实测忽略 x-api-key，必须带 Bearer。
    matchHost: (host) => host.endsWith(".volces.com"),
    resolve: (_parsed, baseNoV1) => ({ endpoint: `${baseNoV1}/v1/models`, requiresBearerAuth: true }),
  },
];

/** 常见 Anthropic 协议兼容子路径后缀（按长度降序，最长前缀优先匹配），404/405 时剥离回退根路径。 */
const KNOWN_CLAUDE_COMPAT_SUFFIXES = [
  "/api/claudecode",
  "/api/anthropic",
  "/apps/anthropic",
  "/api/compatible",
  "/api/coding",
  "/claudecode",
  "/anthropic",
  "/step_plan",
  "/coding",
  "/claude",
] as const;

export function resolveModelsEndpoint(
  type: string | undefined,
  baseUrl: string | undefined,
): ResolvedModelsEndpoint {
  const kind = (type || "openai").trim() || "openai";
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) {
    return {
      endpoint: kind === "google" ? "/models?pageSize=100" : "/models",
      requiresBearerAuth: false,
    };
  }
  if (kind === "google") {
    return { endpoint: `${base}/models?pageSize=100`, requiresBearerAuth: false };
  }
  if (kind === "claude") {
    const baseNoV1 = base.replace(/\/v1$/i, "");
    try {
      const parsed = new URL(base);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
        const pathNoV1 = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "").toLowerCase();
        for (const rule of CLAUDE_MODELS_ENDPOINT_RULES) {
          if (rule.matchHost(host) && (!rule.matchPathNoV1 || rule.matchPathNoV1(pathNoV1))) {
            return rule.resolve(parsed, baseNoV1);
          }
        }
      }
    } catch {
      // 非法或半成品 URL 回落标准 claude 路径拼接，不阻断编辑期实时预览。
    }
    return { endpoint: `${baseNoV1}/v1/models`, requiresBearerAuth: false };
  }
  return { endpoint: `${base}/models`, requiresBearerAuth: false };
}

/** 生成按优先级排列的模型列表候选端点：
 *  1) 首项恒为 resolveModelsEndpoint（与设置页预览 100% 对齐）；
 *  2) Claude 格式下若 baseUrl 以常见兼容子路径结尾，追加剥离后缀后的 /v1/models 与 /models 兜底（404/405 时按序尝试）。 */
export function resolveModelsEndpointCandidates(
  type: string | undefined,
  baseUrl: string | undefined,
): readonly ResolvedModelsEndpoint[] {
  const primary = resolveModelsEndpoint(type, baseUrl);
  const kind = (type || "openai").trim() || "openai";
  if (kind !== "claude") return [primary];

  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) return [primary];

  const baseNoV1 = base.replace(/\/v1$/i, "");
  let parsed: URL;
  try {
    parsed = new URL(baseNoV1);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [primary];
  } catch {
    // 非法 URL 仅保留首候选，交由 fetch 侧报出原始错误。
    return [primary];
  }

  const lower = baseNoV1.toLowerCase();
  let strippedRoot = "";
  for (const suffix of KNOWN_CLAUDE_COMPAT_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      strippedRoot = baseNoV1.slice(0, baseNoV1.length - suffix.length).replace(/\/+$/, "");
      break;
    }
  }
  if (!strippedRoot || !strippedRoot.includes("://")) return [primary];
  try {
    const check = new URL(strippedRoot);
    if (!check.hostname) return [primary];
  } catch {
    // 剥离后缀后失去主机名时不追加无效候选。
    return [primary];
  }

  const candidates: ResolvedModelsEndpoint[] = [primary];
  const pushUnique = (item: ResolvedModelsEndpoint) => {
    if (!candidates.some((existing) => existing.endpoint === item.endpoint)) {
      candidates.push(item);
    }
  };
  pushUnique({ endpoint: `${strippedRoot}/v1/models`, requiresBearerAuth: true });
  if (!/\/v\d+$/i.test(strippedRoot)) {
    pushUnique({ endpoint: `${strippedRoot}/models`, requiresBearerAuth: true });
  }
  return candidates;
}
