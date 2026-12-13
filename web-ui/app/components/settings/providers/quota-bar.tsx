// components/settings/providers/quota-bar.tsx — 连接区底部无框内联自动额度条与自动触发状态机。
//
// 产品原则（方案 A · 无卡片行式）：
// 1. 贴合设置页全局无框行式版式：不用灰底盒子、不放抢层级的「额度查询」大标题，
//    以极细顶部分隔线安静融于「连接」区底部；
// 2. 窗口进度统一按「剩余百分比」展示（满额度 = 100% 满条，<=20% 预警，<=5% 警示），
//    显式标注「剩余 xx%」，与「账户余额（还剩多少钱）」心智统一；
// 3. 100% 未消耗窗口不展示虚假整窗重置倒计时；精简零头（不出现「5 小时 0 分」），不截断重置时间；
// 4. 未知中转站无数据时 0px 隐形；已知第一方/订阅在可重试失败时保留安静内联提示与刷新入口，
//    且重新选中时按冷却自动重试，彻底消除 0px 死锁。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { RotateCw } from "lucide-react";
import {
  getProviderUsageSnapshot,
  oauthFlowIdOf,
  refreshProviderUsageSnapshot,
  resolveUsageCapability,
  subscribeProviderUsage,
  type UsageAmount,
  type UsageCapability,
  type UsageFailureCode,
  type UsageSnapshot,
} from "~/services/usage-api";
import type { ProviderProfile } from "~/types";
import {
  isReadyForAutoQuota,
  resetDurationParts,
  usageConfigFingerprint,
  windowRemainingPercent,
} from "~/components/settings/providers/common";

const AUTO_QUOTA_TTL_MS = 180_000;
const ACTIVITY_QUOTA_TTL_MS = 60_000;
const ERROR_RETRY_COOLDOWN_MS = 15_000;

/** 确定性无需自动重试/无需展示告警的失败码（未订阅/无限额/缺凭据/官方无接口/已关闭）。 */
const NON_RETRYABLE_AUTO_CODES = new Set<UsageFailureCode>([
  "not_configured",
  "not_supported",
  "not_signed_in",
  "missing_credentials",
  "no_plan",
  "unlimited_token",
]);

export interface ProviderAutoQuotaState {
  readonly snapshot: UsageSnapshot | null;
  readonly refreshing: boolean;
  readonly manualError: string | null;
  readonly refreshManual: () => Promise<void>;
  readonly notifySaved: (savedDraft: ProviderProfile) => void;
  readonly notifyActivity: () => void;
}

/** 供应商额度自动查询与实时 SSE 同步 hook。 */
export function useProviderAutoQuota({
  draft,
  signedIn,
  onBeforeManualRefresh,
}: {
  draft: ProviderProfile | null;
  signedIn: boolean;
  onBeforeManualRefresh: () => Promise<void>;
}): ProviderAutoQuotaState {
  const { t } = useTranslation();
  const providerId = draft?.id ?? "";
  const [snapshot, setSnapshot] = React.useState<UsageSnapshot | null>(null);
  const [refreshing, setRefreshing] = React.useState(false);
  const [manualError, setManualError] = React.useState<string | null>(null);

  const providerIdRef = React.useRef(providerId);
  providerIdRef.current = providerId;
  const draftRef = React.useRef(draft);
  draftRef.current = draft;
  const snapshotRef = React.useRef(snapshot);
  snapshotRef.current = snapshot;
  const lastFingerprintRef = React.useRef("");
  const lastSignedInRef = React.useRef(signedIn);

  const runSilentRefresh = React.useCallback(
    async (targetId: string, opts: { force: boolean; maxAgeMs?: number }) => {
      if (!targetId) return;
      setRefreshing(true);
      try {
        const next = await refreshProviderUsageSnapshot(targetId, {
          axis: "all",
          force: opts.force,
          ...(opts.maxAgeMs !== undefined ? { maxAgeMs: opts.maxAgeMs } : {}),
        });
        if (providerIdRef.current !== targetId) return;
        setSnapshot(next);
        if (next.status === "ok" || next.reading) setManualError(null);
      } catch {
        // 后台静默自动查询失败不弹 toast、不覆写已有读数，保持零打扰。
      } finally {
        if (providerIdRef.current === targetId) setRefreshing(false);
      }
    },
    [],
  );

  // SSE 增量同步：服务端任一路径（包括被动响应头捕获与批量刷新）更新后实时落盘到当前卡片。
  React.useEffect(() => {
    if (!providerId) return;
    return subscribeProviderUsage((incoming) => {
      if (incoming.providerId !== providerIdRef.current) return;
      setSnapshot(incoming);
      if (incoming.status === "ok" || incoming.reading) setManualError(null);
    });
  }, [providerId]);

  // 触发器 1：切换选中供应商 / 挂载时 0ms 读服务端缓存；idle、超 TTL 或可重试错误过冷却后静默刷新。
  React.useEffect(() => {
    setSnapshot(null);
    setManualError(null);
    setRefreshing(false);
    const currentDraft = draftRef.current;
    if (!providerId || !currentDraft) return;
    lastFingerprintRef.current = usageConfigFingerprint(currentDraft);
    lastSignedInRef.current = currentDraft.oauthStatus?.signedIn === true;

    let cancelled = false;
    void (async () => {
      try {
        const cached = await getProviderUsageSnapshot(providerId);
        if (cancelled || providerIdRef.current !== providerId) return;
        setSnapshot(cached);
        const cap = resolveUsageCapability(currentDraft);
        if (!isReadyForAutoQuota(currentDraft, cap)) return;
        const now = Date.now();
        const isIdleOrStaleOk =
          cached.status === "idle" ||
          (cached.status === "ok" &&
            cached.reading != null &&
            now - cached.reading.fetchedAt >= AUTO_QUOTA_TTL_MS);
        const isRetryableFailure =
          (cached.status === "error" ||
            (cached.status === "unavailable" &&
              (!cached.failure || !NON_RETRYABLE_AUTO_CODES.has(cached.failure.code)))) &&
          now - cached.updatedAt >= ERROR_RETRY_COOLDOWN_MS;
        if (isIdleOrStaleOk || isRetryableFailure) {
          await runSilentRefresh(providerId, {
            force: isRetryableFailure,
            maxAgeMs: AUTO_QUOTA_TTL_MS,
          });
        }
      } catch {
        // 首帧读取缓存失败安全跳过，不影响供应商详情页正常编辑。
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [providerId, runSilentRefresh]);

  // 触发器 3：OAuth 订阅登录态从 false → true 时立即后台静默刷新。
  React.useEffect(() => {
    if (lastSignedInRef.current === signedIn) return;
    lastSignedInRef.current = signedIn;
    const currentDraft = draftRef.current;
    if (!signedIn || !currentDraft || currentDraft.id !== providerId) return;
    const syncedDraft: ProviderProfile = {
      ...currentDraft,
      oauthStatus: currentDraft.oauthStatus ? { ...currentDraft.oauthStatus, signedIn: true } : currentDraft.oauthStatus,
    };
    const cap = resolveUsageCapability(syncedDraft);
    if (isReadyForAutoQuota(syncedDraft, cap)) {
      lastFingerprintRef.current = usageConfigFingerprint(syncedDraft);
      void runSilentRefresh(currentDraft.id, { force: true });
    }
  }, [signedIn, providerId, runSilentRefresh]);

  // 触发器 2：防抖自动保存落盘成功，若额度相关配置发生实质变化，立即后台静默重查。
  const notifySaved = React.useCallback(
    (savedDraft: ProviderProfile) => {
      if (savedDraft.id !== providerIdRef.current) return;
      const nextFingerprint = usageConfigFingerprint(savedDraft);
      if (nextFingerprint === lastFingerprintRef.current) return;
      lastFingerprintRef.current = nextFingerprint;
      const cap: UsageCapability = resolveUsageCapability(savedDraft);
      if (!isReadyForAutoQuota(savedDraft, cap)) {
        if (cap.usageMode === "off" || !cap.autoQueryable) {
          setSnapshot(null);
          setManualError(null);
        }
        return;
      }
      void runSilentRefresh(savedDraft.id, { force: true });
    },
    [runSilentRefresh],
  );

  // 触发器 4：获取模型列表成功 / 测试连接完成时顺手静默补刷或读取被动头快照。
  const notifyActivity = React.useCallback(() => {
    const currentDraft = draftRef.current;
    if (!currentDraft) return;
    const targetId = currentDraft.id;
    if (oauthFlowIdOf(currentDraft) === "openai-chatgpt") {
      void getProviderUsageSnapshot(targetId)
        .then((cached) => {
          if (providerIdRef.current === targetId && cached.reading) setSnapshot(cached);
        })
        .catch(() => {
          // 拾取被动头快照失败静默忽略，不打扰测试流程。
        });
      return;
    }
    const cap = resolveUsageCapability(currentDraft);
    if (!isReadyForAutoQuota(currentDraft, cap)) return;
    const cur = snapshotRef.current;
    if (!cur || cur.status === "idle") {
      void runSilentRefresh(targetId, { force: false, maxAgeMs: ACTIVITY_QUOTA_TTL_MS });
    }
  }, [runSilentRefresh]);

  // 手动刷新：先保存当前草稿，再 force: true 穿透缓存；失败时展示内联错误行。
  const refreshManual = React.useCallback(async () => {
    const currentDraft = draftRef.current;
    if (!currentDraft) return;
    const targetId = currentDraft.id;
    setRefreshing(true);
    setManualError(null);
    try {
      await onBeforeManualRefresh();
      lastFingerprintRef.current = usageConfigFingerprint(currentDraft);
      const next = await refreshProviderUsageSnapshot(targetId, { axis: "all", force: true });
      if (providerIdRef.current !== targetId) return;
      setSnapshot(next);
      if (next.status !== "ok" && !next.reading && next.failure && next.failure.code !== "unlimited_token") {
        setManualError(next.failure.message || t("settings:providers.quota_refresh_failed"));
      }
    } catch (error) {
      if (providerIdRef.current !== targetId) return;
      const message = error instanceof Error ? error.message : t("settings:providers.quota_refresh_failed");
      setManualError(message);
    } finally {
      if (providerIdRef.current === targetId) setRefreshing(false);
    }
  }, [onBeforeManualRefresh, t]);

  return {
    snapshot,
    refreshing,
    manualError,
    refreshManual,
    notifySaved,
    notifyActivity,
  };
}

function formatMoneyValue(value: number, currencyCode?: string): string {
  const num = value.toFixed(2);
  return currencyCode ? `${currencyCode} ${num}` : num;
}

function QuotaAmountInline({ amount }: { amount: UsageAmount }) {
  const { t } = useTranslation();
  if (amount.kind === "credits") {
    return (
      <span className="inline-flex items-baseline gap-1.5 tabular-nums">
        <span className="text-[var(--ds-text-secondary)]">
          {t("settings:providers.usage_amount_credits", {
            balance: amount.unlimited ? "∞" : amount.balance !== undefined ? amount.balance : "—",
          })}
        </span>
      </span>
    );
  }
  const label =
    amount.label ??
    (amount.labelKey
      ? t(`settings:providers.usage_amount_label.${amount.labelKey}`)
      : t("settings:providers.usage_amount_label.wallet"));

  if (amount.spent !== undefined && amount.spendLimit !== undefined) {
    const remaining = amount.usedPercent !== undefined ? windowRemainingPercent(amount.usedPercent) : null;
    return (
      <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums">
        <span className="text-[var(--ds-text-secondary)]">{label}</span>
        <span className="font-medium text-[var(--ds-text-primary)]">
          {formatMoneyValue(amount.spent, amount.currencyCode)} / {formatMoneyValue(amount.spendLimit, amount.currencyCode)}
        </span>
        {remaining !== null ? (
          <span className="text-[var(--ds-text-tertiary)]">
            {t("settings:providers.usage_remaining_pct", { percent: remaining })}
          </span>
        ) : null}
      </span>
    );
  }
  if (amount.balance === undefined && amount.spent !== undefined) {
    return (
      <span className="inline-flex items-baseline gap-2 tabular-nums">
        <span className="text-[var(--ds-text-secondary)]">{label}</span>
        <span className="font-medium text-[var(--ds-text-primary)]">
          {formatMoneyValue(amount.spent, amount.currencyCode)}
        </span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-baseline gap-2 tabular-nums">
      <span className="text-[var(--ds-text-secondary)]">{label}</span>
      <span className="font-medium text-[var(--ds-text-primary)]">
        {amount.balance !== undefined ? formatMoneyValue(amount.balance, amount.currencyCode) : "—"}
      </span>
    </span>
  );
}

/** 连接区底部无框内联额度行（方案 A）：去灰盒、去冗余标题、按剩余百分比展示，未知站点无数据时 0px 隐形。 */
export function ProviderQuotaBar({
  snapshot,
  capability,
  ready,
  refreshing,
  manualError,
  onRefresh,
}: {
  snapshot: UsageSnapshot | null;
  capability: UsageCapability;
  ready: boolean;
  refreshing: boolean;
  manualError: string | null;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const reading = snapshot?.reading ?? null;
  const isUnlimitedToken = !reading && snapshot?.failure?.code === "unlimited_token";
  const isKnownOfficialRoute =
    capability.routeKind === "first-party" || capability.routeKind === "oauth-window";
  const autoFailureMessage =
    !reading &&
    !manualError &&
    ready &&
    isKnownOfficialRoute &&
    snapshot?.failure &&
    !NON_RETRYABLE_AUTO_CODES.has(snapshot.failure.code)
      ? snapshot.failure.message
      : null;

  if (!reading && !isUnlimitedToken && !manualError && !autoFailureMessage) return null;

  const refreshButton = (
    <button
      type="button"
      onClick={onRefresh}
      disabled={refreshing}
      aria-label={t("settings:providers.quota_refresh")}
      title={t("settings:providers.quota_refresh")}
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] disabled:opacity-50"
    >
      <RotateCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
    </button>
  );

  if (isUnlimitedToken) {
    return (
      <div className="flex items-center justify-between gap-2 border-t border-[var(--ds-divider)] pt-3 text-xs text-[var(--ds-text-secondary)]">
        <span className="min-w-0 leading-relaxed">{t("settings:providers.quota_unlimited_token_hint")}</span>
        {refreshButton}
      </div>
    );
  }

  if (!reading && (manualError || autoFailureMessage)) {
    return (
      <div
        className={`flex items-center justify-between gap-2 border-t border-[var(--ds-divider)] pt-3 text-xs ${
          manualError ? "text-destructive" : "text-[var(--ds-text-tertiary)]"
        }`}
      >
        <span className="min-w-0 break-words">{manualError ?? autoFailureMessage}</span>
        {refreshButton}
      </div>
    );
  }

  if (!reading) return null;

  const now = Date.now();
  const formatLocalizedReset = (resetsAt: number | undefined, remainingPercent: number): string | null => {
    // 剩余 100% 时无需展示重置倒计时，同时屏蔽滚动窗口的整窗占位时间。
    if (remainingPercent >= 100) return null;
    const parts = resetDurationParts(resetsAt, now);
    if (!parts) return null;
    if (parts.days > 0) {
      return parts.hours > 0
        ? t("settings:providers.usage_duration_dh", { days: parts.days, hours: parts.hours })
        : t("settings:providers.usage_duration_d", { days: parts.days });
    }
    if (parts.hours > 0) {
      return parts.minutes > 0
        ? t("settings:providers.usage_duration_hm", { hours: parts.hours, minutes: parts.minutes })
        : t("settings:providers.usage_duration_h", { hours: parts.hours });
    }
    return t("settings:providers.usage_duration_m", { minutes: Math.max(1, parts.minutes) });
  };

  // 单行极简余额形态（无套餐窗、无 planType、无多行、无 stale/部分失败）→ 紧凑内联一行。
  const isSingleSimpleAmount =
    !reading.planType &&
    reading.windows.length === 0 &&
    reading.amounts.length === 1 &&
    snapshot?.status !== "stale" &&
    (reading.failures?.length ?? 0) === 0;

  if (isSingleSimpleAmount) {
    return (
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-[var(--ds-divider)] pt-3 text-xs">
        <QuotaAmountInline amount={reading.amounts[0]!} />
        {refreshButton}
      </div>
    );
  }

  const hasHeader = Boolean(reading.planType);
  const refreshInWindows = !hasHeader && reading.windows.length > 0;
  const refreshInAmounts = !hasHeader && reading.windows.length === 0;

  return (
    <div className="space-y-2 border-t border-[var(--ds-divider)] pt-3 text-xs">
      {hasHeader ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--ds-text-secondary)]">
            {t("settings:providers.usage_plan", { plan: reading.planType })}
          </span>
          {refreshButton}
        </div>
      ) : null}
      {reading.windows.length > 0 ? (
        <div className="flex items-start justify-between gap-2">
          <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(5.5rem,8rem)_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
            {reading.windows.map((window, index) => {
              const remaining = windowRemainingPercent(window.usedPercent);
              const reset = formatLocalizedReset(window.resetsAt, remaining);
              const windowLabel =
                window.label ??
                (window.labelKey
                  ? t(`settings:providers.usage_window_label.${window.labelKey}`)
                  : t(`settings:providers.usage_window_${window.kind}`));
              const barColor =
                remaining <= 5
                  ? "bg-[var(--ds-danger)]"
                  : remaining <= 20
                    ? "bg-[var(--ds-warning)]"
                    : "bg-[var(--ds-brand-primary)] opacity-85";
              const pctColor =
                remaining <= 5
                  ? "text-[var(--ds-danger)]"
                  : remaining <= 20
                    ? "text-[var(--ds-warning)]"
                    : "text-[var(--ds-text-primary)]";
              const resetText = reset ? t("settings:providers.usage_reset_in", { time: reset }) : "";
              return (
                <React.Fragment key={index}>
                  <span className="whitespace-nowrap text-[var(--ds-text-secondary)]">{windowLabel}</span>
                  <div className="h-1.5 overflow-hidden rounded-full bg-[var(--ds-on-surface-active)]">
                    <div
                      className={`h-full rounded-full transition-[width] duration-300 ${barColor}`}
                      style={{ width: `${remaining}%` }}
                    />
                  </div>
                  <span className={`whitespace-nowrap font-medium tabular-nums ${pctColor}`}>
                    {t("settings:providers.usage_remaining_pct", { percent: remaining })}
                  </span>
                  <span
                    className="min-w-0 truncate text-[var(--ds-text-tertiary)] tabular-nums"
                    title={resetText || undefined}
                  >
                    {resetText}
                  </span>
                </React.Fragment>
              );
            })}
          </div>
          {refreshInWindows ? refreshButton : null}
        </div>
      ) : null}
      {reading.amounts.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {reading.amounts.map((amount, index) => (
            <QuotaAmountInline key={index} amount={amount} />
          ))}
          {refreshInAmounts ? refreshButton : null}
        </div>
      ) : null}
      {(reading.failures ?? []).map((failure, index) => (
        <div key={index} className="text-[var(--ds-text-tertiary)]">
          {t("settings:providers.usage_partial_failure", { message: failure.message })}
        </div>
      ))}
      {snapshot?.status === "stale" && snapshot.failure ? (
        <div className="text-[var(--ds-text-tertiary)]">
          {t("settings:providers.usage_stale_notice", { message: snapshot.failure.message })}
        </div>
      ) : null}
    </div>
  );
}
