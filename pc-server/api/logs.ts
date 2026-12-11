// api/logs.ts — 请求日志与统计计数（addLog、stats 归一化）
// 纪律：只负责 state.logs / state.stats 的累加与归一化。

import type { RequestLog, RequestStats } from "../foundation/types";
import { id, isRecord } from "../foundation/utils";
import { scheduleThrottledSaveState, state } from "../persistence/json-store";

function classifyRequestGroup(kind: string, toolName: string): string {
  if (kind.startsWith("mcp:")) return "MCP 请求";
  if (kind.startsWith("search:") || kind.startsWith("tool:search") || kind.startsWith("tool:scrape") || toolName === "search_web" || toolName === "scrape_web") return "搜索引擎请求";
  return "模型请求";
}

export function defaultRequestStats(): RequestStats {
  return { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} };
}

// 把一条请求日志的计数累加进 stats(既用于实时累加,也用于老用户一次性迁移)。
function bumpStatsCounters(stats: RequestStats, log: { ok: boolean; providerName: string; kind?: string; toolName?: string }): void {
  stats.totalRequests += 1;
  if (!log.ok) stats.failedRequests += 1;
  const prov = stats.byProvider[log.providerName] ?? { ok: 0, failed: 0 };
  if (log.ok) prov.ok += 1; else prov.failed += 1;
  stats.byProvider[log.providerName] = prov;
  const group = classifyRequestGroup(String(log.kind ?? ""), String(log.toolName ?? ""));
  const grp = stats.byGroup[group] ?? { ok: 0, failed: 0 };
  if (log.ok) grp.ok += 1; else grp.failed += 1;
  stats.byGroup[group] = grp;
}

// 老用户的 state.json 没有 stats 字段(统计以前藏在持久化 logs 里)。加载时把旧 logs
// 的统计一次性累加进 stats —— 之后 logs 改内存态会丢弃,但累计统计得以保留,老用户重启
// 后统计页不会归零。新版本已有 stats 字段时直接沿用,不重复迁移(避免双算)。
export function normalizeRequestStats(raw: unknown, legacyLogs: RequestLog[]): RequestStats {
  if (isRecord(raw) && (typeof raw.totalRequests === "number" || isRecord(raw.byProvider) || isRecord(raw.byGroup))) {
    const base = defaultRequestStats();
    base.totalRequests = typeof raw.totalRequests === "number" ? raw.totalRequests : 0;
    base.failedRequests = typeof raw.failedRequests === "number" ? raw.failedRequests : 0;
    if (isRecord(raw.byProvider)) {
      for (const [k, v] of Object.entries(raw.byProvider)) {
        if (isRecord(v) && typeof v.ok === "number" && typeof v.failed === "number") base.byProvider[k] = { ok: v.ok, failed: v.failed };
      }
    }
    if (isRecord(raw.byGroup)) {
      for (const [k, v] of Object.entries(raw.byGroup)) {
        if (isRecord(v) && typeof v.ok === "number" && typeof v.failed === "number") base.byGroup[k] = { ok: v.ok, failed: v.failed };
      }
    }
    return base;
  }
  const migrated = defaultRequestStats();
  for (const log of legacyLogs) bumpStatsCounters(migrated, log);
  return migrated;
}

// ── 6-1 日志脱敏 ──────────────────────────────────────────────
// 调用方把真实凭据放在 headers/URL 里传入(search 17 引擎的 Bearer/x-api-key、
// MCP 自定义 headers、Google 系 URL ?key=)。logs 虽是内存态,但 /api/logs 全量
// 暴露给 Web UI:截图求助、远程部署(--host 0.0.0.0)都会泄露。在 addLog 入口
// 统一打码,内存里就不留明文。打码规则与 search 的 maskSearchKey 一致(首尾保留)。

const SENSITIVE_HEADER_RE = /key|token|secret|auth|cookie|password/i;
const SENSITIVE_QUERY_RE = /^(key|api[_-]?key|token|access[_-]?token|auth|secret|password|sig|signature)$/i;

function maskSecret(value: string): string {
  const v = value.trim();
  if (v.length === 0) return "";
  if (v.length <= 4) return `${v[0]}***`;
  if (v.length <= 8) return `${v.slice(0, 2)}***${v.slice(-2)}`;
  return `${v.slice(0, 3)}***${v.slice(-3)}`;
}

/** Authorization 类值保留 scheme(Bearer/Basic/Token),仅打码凭据本体。 */
function maskHeaderValue(value: string): string {
  const m = value.match(/^(Bearer|Basic|Token)\s+(.+)$/i);
  if (m) return `${m[1]} ${maskSecret(m[2]!)}`;
  return maskSecret(value);
}

export function sanitizeLogHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADER_RE.test(name) ? maskHeaderValue(value) : value;
  }
  return out;
}

/** 打码 URL query 中的敏感参数与 userinfo 密码;非法 URL 原样返回。 */
export function sanitizeLogUrl(url: string): string {
  try {
    const u = new URL(url);
    let changed = false;
    for (const [name, value] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_RE.test(name) && value) {
        u.searchParams.set(name, maskSecret(value));
        changed = true;
      }
    }
    if (u.password) {
      u.password = "***";
      changed = true;
    }
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

// ── PF.4 内存预算 ──────────────────────────────────────────────
// 日志留最近 LOG_LIMIT 条的基本信息;请求体与响应体合计超过预算时,从最旧的开始只释放正文,
// 条目留着(详情里显示「正文已释放」)。长会话里每次模型请求都带整段上下文,不限量的话 300 轮
// 会话的 100 条正文约 9600 万字符常驻内存。最新一条永远保留正文,哪怕它自己就超预算。
const LOG_LIMIT = 100;
export const LOG_BODY_BUDGET_CHARS = 16_000_000;
/** 列表里的错误文本只给一行摘要用;失败请求的 error 往往就是整段响应体,完整的在详情里。 */
const LIST_ERROR_CHARS = 1000;

/** 从最新往最旧累加正文字符数,超过预算之后(含越线的那条)的条目释放正文。logs 按新→旧排列。 */
export function releaseOldLogBodies(logs: RequestLog[], budget = LOG_BODY_BUDGET_CHARS): void {
  let used = 0;
  for (let i = 0; i < logs.length; i += 1) {
    const log = logs[i]!;
    if (log.bodiesReleased) continue;
    used += (log.requestBody?.length ?? 0) + (log.responseBody?.length ?? 0);
    if (i === 0 || used <= budget) continue;
    delete log.requestBody;
    delete log.responseBody;
    log.bodiesReleased = true;
  }
}

/** GET /api/logs 的列表项:不带正文(点开某一条才按 id 取详情),错误文本截短。 */
export function logListItem(log: RequestLog): RequestLog {
  const { requestBody: _requestBody, responseBody: _responseBody, ...item } = log;
  if (item.error && item.error.length > LIST_ERROR_CHARS) item.error = `${item.error.slice(0, LIST_ERROR_CHARS)}…`;
  return item;
}

export function addLog(input: Omit<RequestLog, "id" | "at">) {
  // 缓存预热重发(方案 §5.17.5)与用量/余额探针只进内存日志便于排障，不计入模型请求统计、
  // 也不因后台探针放大 state.json 写盘 IO。
  const skipStats = input.purpose === "cache_warm" || input.kind === "provider:usage" || input.kind === "provider:balance";
  if (!skipStats) bumpStatsCounters(state.stats, input);
  const entry: RequestLog = { id: id(), at: Date.now(), ...input, url: sanitizeLogUrl(input.url) };
  if (entry.requestHeaders) entry.requestHeaders = sanitizeLogHeaders(entry.requestHeaders);
  if (entry.responseHeaders) entry.responseHeaders = sanitizeLogHeaders(entry.responseHeaders);
  if (entry.requestBody !== undefined) entry.requestBodyLength = entry.requestBody.length;
  if (entry.responseBody !== undefined) entry.responseBodyLength = entry.responseBody.length;
  state.logs.unshift(entry);
  state.logs = state.logs.slice(0, LOG_LIMIT);
  releaseOldLogBodies(state.logs);
  // R1-6:每条请求日志一次全量 state 序列化落盘是放大的 IO(高频工具调用期尤甚),
  // 改节流保存——日志/计数是可容忍秒级丢失的非关键数据,与流式期间的既有节流语义一致。
  if (!skipStats) scheduleThrottledSaveState();
}
