// model-providers/usage/probes/github-copilot-usage.ts — GitHub Copilot 订阅用量探针。
//
// 端点（VS Code Copilot Chat 同款）：
//   GET https://api.{domain}/copilot_internal/user
// 鉴权：使用 GitHub OAuth gho_ 令牌（pi 将其存在 credential.refresh 字段）与 Copilot 客户端头。
//
// 关键防呆：
// 1. Free 档的 copilot_plan 同样报 "individual"，必须优先读 access_type_sku 区分 Free/Pro/Pro+；
// 2. quota_snapshots 中 has_quota === false 表示该套餐不含此项（entitlement 为 0），必须跳过，
//    绝不能把 0/0 算成「已用 100%」。

import type { Provider } from "../../../foundation/types";
import { usageHttpFailure } from "../http";
import { asFiniteNumber, isRecord, nonEmptyString } from "../parse-utils";
import { matchesWindowProbe, USAGE_PROBE_META } from "../probe-meta";
import type { UsageProbe, UsageProbeContext } from "../registry";
import {
  parseUsageResetTimestamp,
  remainingToUsedPercent,
  UsageProbeError,
  usagePercent,
  type UsageAmount,
  type UsageProbeResult,
  type UsageWindow,
  USAGE_MONTHLY_MINUTES,
} from "../types";

const COPILOT_USAGE_HEADERS = {
  Accept: "application/json",
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;

function normalizeCopilotDomain(input: string | undefined): string | null {
  if (!input?.trim()) return null;
  const trimmed = input.trim();
  try {
    const parsed = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    return host || null;
  } catch {
    // 非法企业域名回退 github.com，不中断查询。
    return null;
  }
}

function resolveCopilotPlanType(payload: Record<string, unknown>): string | undefined {
  const sku = (nonEmptyString(payload.access_type_sku) ?? "").toLowerCase();
  if (sku) {
    if (sku.includes("free_limited") || sku.includes("free")) return "Copilot Free";
    if (sku.includes("pro_plus") || sku.includes("max")) return "Copilot Pro+";
    if (sku.includes("enterprise")) return "Copilot Enterprise";
    if (sku.includes("business")) return "Copilot Business";
  }
  const plan = (nonEmptyString(payload.copilot_plan) ?? "").toLowerCase();
  if (!plan) return undefined;
  if (plan === "free" || plan === "free_limited") return "Copilot Free";
  if (plan === "individual") return "Copilot Pro";
  if (plan === "individual_pro_plus" || plan === "pro_plus") return "Copilot Pro+";
  if (plan === "business") return "Copilot Business";
  if (plan === "enterprise") return "Copilot Enterprise";
  return nonEmptyString(payload.copilot_plan) ?? undefined;
}

export const githubCopilotUsageProbe: UsageProbe = {
  meta: USAGE_PROBE_META.githubCopilot,
  matches: (provider) => matchesWindowProbe(USAGE_PROBE_META.githubCopilot.id, provider),
  async fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult> {
    if (!provider.oauth) {
      throw new UsageProbeError("请先完成 Copilot 订阅登录后再查询用量", "unavailable", "not_signed_in");
    }
    const credential = await ctx.oauthCredential(provider);
    const token = String(credential.refresh || credential.access || "").trim();
    if (!token) {
      throw new UsageProbeError("Copilot 订阅凭据缺失，请重新登录", "unavailable", "not_signed_in");
    }

    const domain = normalizeCopilotDomain(credential.enterpriseUrl) ?? "github.com";
    const url = `https://api.${domain}/copilot_internal/user`;
    const response = await ctx.http(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...COPILOT_USAGE_HEADERS,
      },
    });
    if (!response.ok) {
      throw usageHttpFailure(response.status, response.text, response.headers.get("retry-after"), ctx.now());
    }
    if (!isRecord(response.json)) {
      throw new UsageProbeError("Copilot 用量响应不是 JSON 对象", "unavailable", "parse_error");
    }
    const payload = response.json;
    const snapshots = isRecord(payload.quota_snapshots) ? payload.quota_snapshots : null;
    if (!snapshots) {
      throw new UsageProbeError("Copilot 响应缺少 quota_snapshots 字段", "unavailable", "parse_error");
    }

    const resetsAt = parseUsageResetTimestamp(payload.quota_reset_date);
    const windows: UsageWindow[] = [];
    let hasUnlimitedQuota = false;

    for (const [key, label] of [
      ["premium_interactions", "Premium"],
      ["chat", "Chat"],
      ["completions", "Completions"],
    ] as const) {
      const detail = isRecord(snapshots[key]) ? snapshots[key] : null;
      if (!detail) continue;
      if (detail.has_quota === false) continue;
      if (detail.unlimited === true) {
        hasUnlimitedQuota = true;
        continue;
      }
      const percentRemaining = asFiniteNumber(detail.percent_remaining);
      let usedPercent = percentRemaining !== null ? remainingToUsedPercent(percentRemaining) : null;
      if (usedPercent === null) {
        const entitlement = asFiniteNumber(detail.entitlement);
        const remaining = asFiniteNumber(detail.remaining);
        if (entitlement !== null && entitlement > 0 && remaining !== null) {
          usedPercent = usagePercent(((entitlement - remaining) / entitlement) * 100);
        }
      }
      if (usedPercent === null) continue;
      windows.push({
        kind: "monthly",
        usedPercent,
        windowMinutes: USAGE_MONTHLY_MINUTES,
        label,
        ...(resetsAt !== null ? { resetsAt } : {}),
      });
    }

    const amounts: UsageAmount[] = [];
    if (windows.length === 0 && hasUnlimitedQuota) {
      amounts.push({ kind: "credits", unlimited: true });
    }
    if (windows.length === 0 && amounts.length === 0) {
      throw new UsageProbeError("Copilot 订阅响应没有可用的配额读数", "unavailable", "parse_error");
    }

    const planType = resolveCopilotPlanType(payload);
    return {
      windows,
      ...(amounts.length > 0 ? { amounts } : {}),
      ...(planType ? { planType } : {}),
      preview: response.text,
    };
  },
};
