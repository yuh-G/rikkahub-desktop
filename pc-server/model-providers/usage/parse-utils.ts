// model-providers/usage/parse-utils.ts — 探针共享解析与凭据前置守卫（零运行时外部依赖）。
// 统一各探针的 JSON 对象/数值解析口径（兼容数值与数字字符串），避免各文件复制粘贴产生语义分歧。

import type { Provider } from "../../foundation/types";
import { UsageProbeError } from "./types";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 有限数值解析：兼容 JSON number 与上游常见的数字字符串（如 "42.5"）。 */
export function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** API Key 前置守卫：空 Key 直接 unavailable(missing_credentials)，不向网络发裸请求。 */
export function requireProviderApiKey(provider: Provider, label: string): string {
  const apiKey = String(provider.apiKey ?? "").trim();
  if (!apiKey) {
    throw new UsageProbeError(`请先填写 ${label} API Key 后再查询用量`, "unavailable", "missing_credentials", {
      missingField: "apiKey",
    });
  }
  return apiKey;
}
