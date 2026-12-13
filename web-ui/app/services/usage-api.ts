// services/usage-api.ts — 供应商用量/余额前端统一接口层（面向设置页及未来状态栏/侧栏/悬浮卡）。
// 仅提供类型化 RPC + SSE 订阅 + 浏览器安全的能力预解析导出，不绑死任何具体展示形态。

import {
  hasCustomUserBalanceOption,
  resolveUsageCapability,
} from "@server/model-providers/usage/probe-meta";
import {
  hostOfBaseUrl,
  oauthFlowIdOf,
  type DetectedRelayProtocol,
  type UsageAdvancedProfile,
  type UsageAmount,
  type UsageAxis,
  type UsageCapability,
  type UsageFailureCode,
  type UsageFailureInfo,
  type UsageMode,
  type UsageProbeMeta,
  type UsageReading,
  type UsageReadingWithNotes,
  type UsageRouteKind,
  type UsageSnapshot,
  type UsageSnapshotStatus,
  type UsageWindow,
} from "@server/model-providers/usage/types";
import api from "./api";
import { onAppEvent } from "./app-events";

export { hasCustomUserBalanceOption, hostOfBaseUrl, oauthFlowIdOf, resolveUsageCapability };
export type {
  DetectedRelayProtocol,
  UsageAdvancedProfile,
  UsageAmount,
  UsageAxis,
  UsageCapability,
  UsageFailureCode,
  UsageFailureInfo,
  UsageMode,
  UsageProbeMeta,
  UsageReading,
  UsageReadingWithNotes,
  UsageRouteKind,
  UsageSnapshot,
  UsageSnapshotStatus,
  UsageWindow,
};

export interface ProvidersUsagePayload {
  readonly snapshots: Record<string, UsageSnapshot>;
  readonly capabilities: Record<string, UsageCapability>;
}

/** 读取单个供应商的当前缓存快照（未查过返回 status:"idle"）。 */
export function getProviderUsageSnapshot(providerId: string): Promise<UsageSnapshot> {
  return api.get<UsageSnapshot>(`settings/provider/usage?providerId=${encodeURIComponent(providerId)}`);
}

/** 刷新单个供应商的用量/余额快照（服务端永远返回五态 UsageSnapshot，保留 stale 旧值与结构化 failure）。 */
export function refreshProviderUsageSnapshot(
  providerId: string,
  opts: { axis?: UsageAxis; force?: boolean; maxAgeMs?: number } = {},
): Promise<UsageSnapshot> {
  return api.post<UsageSnapshot>(
    "settings/provider/usage",
    {
      providerId,
      ...(opts.axis ? { axis: opts.axis } : {}),
      ...(opts.force !== undefined ? { force: opts.force } : {}),
      ...(opts.maxAgeMs !== undefined ? { maxAgeMs: opts.maxAgeMs } : {}),
    },
    { timeout: false },
  );
}

/** 一次性拉取全量供应商缓存快照与能力预解析（供未来状态栏/侧栏首帧水合）。 */
export function listProvidersUsage(): Promise<ProvidersUsagePayload> {
  return api.get<ProvidersUsagePayload>("settings/providers/usage");
}

/** 批量刷新指定或全部已启用供应商的用量快照（服务端有界并发 + 遵守 Retry-After/maxAgeMs 门控）。 */
export function refreshProvidersUsage(
  opts: { providerIds?: string[]; force?: boolean; maxAgeMs?: number } = {},
): Promise<{ snapshots: Record<string, UsageSnapshot> }> {
  return api.post<{ snapshots: Record<string, UsageSnapshot> }>(
    "settings/providers/usage/refresh",
    opts,
    { timeout: false },
  );
}

/** 订阅服务端 /api/events 的 provider_usage 增量快照推送，返回取消订阅函数。 */
export function subscribeProviderUsage(listener: (snapshot: UsageSnapshot) => void): () => void {
  return onAppEvent("provider_usage", listener);
}
