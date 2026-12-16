import * as React from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores/app-store";

// 三维语境动态问候引擎:
// 1. 6 大自然时段(dawn / morning / noon / afternoon / evening / lateNight)
// 2. 双容器语境(chat 温润陪伴思辨 / workspace 沉静创造构建)
// 3. 约 25% 签位(第 4 签)在用户设置了非默认昵称时自然轻唤昵称,默认昵称自动回退无名变体
// 4. 按 seedKey(如 draftKey)稳定锁签 + 跨新标签页自动避重轮换,重渲染与分栏拖拽零闪烁跳变。

export type GreetingPeriod = "dawn" | "morning" | "noon" | "afternoon" | "evening" | "lateNight";
export type GreetingScope = "chat" | "workspace";

const SLOT_COUNT = 4;
const DEFAULT_USER_NAMES = new Set(["用户", "user", "default"]);

const assignedSlotBySeed = new Map<string, number>();
const lastSlotByPool = new Map<string, number>();

export function resolveGreetingPeriod(hour: number, minute = 0): GreetingPeriod {
  const totalMinutes = hour * 60 + minute;
  if (totalMinutes >= 300 && totalMinutes < 540) return "dawn"; // 05:00 - 08:59
  if (totalMinutes >= 540 && totalMinutes < 720) return "morning"; // 09:00 - 11:59
  if (totalMinutes >= 720 && totalMinutes < 840) return "noon"; // 12:00 - 13:59
  if (totalMinutes >= 840 && totalMinutes < 1080) return "afternoon"; // 14:00 - 17:59
  if (totalMinutes >= 1080 && totalMinutes < 1350) return "evening"; // 18:00 - 22:29
  return "lateNight"; // 22:30 - 04:59
}

export function normalizeCustomGreetingName(rawName: string | null | undefined): string | null {
  const trimmed = rawName?.trim() ?? "";
  if (!trimmed) return null;
  if (DEFAULT_USER_NAMES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

export function allocateGreetingSlot(
  seedKey: string | null | undefined,
  scope: GreetingScope,
  period: GreetingPeriod,
  random: () => number = Math.random,
): number {
  const poolKey = `${scope}:${period}`;
  if (seedKey) {
    const fullSeed = `${poolKey}:${seedKey}`;
    const existing = assignedSlotBySeed.get(fullSeed);
    if (existing !== undefined) return existing;
    const prev = lastSlotByPool.get(poolKey);
    const offset = 1 + (Math.floor(random() * (SLOT_COUNT - 1)) % (SLOT_COUNT - 1));
    const next = prev === undefined ? Math.floor(random() * SLOT_COUNT) % SLOT_COUNT : (prev + offset) % SLOT_COUNT;
    if (assignedSlotBySeed.size > 256) {
      const oldest = assignedSlotBySeed.keys().next().value;
      if (oldest !== undefined) assignedSlotBySeed.delete(oldest);
    }
    assignedSlotBySeed.set(fullSeed, next);
    lastSlotByPool.set(poolKey, next);
    return next;
  }

  const prev = lastSlotByPool.get(poolKey);
  const next = prev === undefined ? 0 : (prev + 1) % SLOT_COUNT;
  lastSlotByPool.set(poolKey, next);
  return next;
}

export function resolveEditorialGreeting(options: {
  scope: GreetingScope;
  period: GreetingPeriod;
  slot: number;
  customName: string | null;
  t: TFunction<"page">;
}): string {
  const { scope, period, customName, t } = options;
  const normalizedSlot = ((options.slot % SLOT_COUNT) + SLOT_COUNT) % SLOT_COUNT;

  // 槽位 0..2 为无名社论签;槽位 3(25%)在存在自定义昵称时渲染亲和带名签,否则渲染第 4 条无名签。
  if (normalizedSlot === 3 && customName) {
    return t(`conversations.greeting.${scope}.${period}.named`, { name: customName });
  }
  return t(`conversations.greeting.${scope}.${period}.${normalizedSlot}`);
}

export interface EmptyGreetingProps {
  scope?: GreetingScope;
  seedKey?: string | null;
  className?: string;
}

export function EmptyGreeting({ scope = "chat", seedKey, className }: EmptyGreetingProps) {
  const { t } = useTranslation("page");
  const rawNickname = useSettingsStore((state) => state.settings?.displaySetting.userNickname);
  const customName = normalizeCustomGreetingName(rawNickname);

  const period = React.useMemo(() => {
    const now = new Date();
    return resolveGreetingPeriod(now.getHours(), now.getMinutes());
  }, [seedKey, scope]);

  const slot = React.useMemo(
    () => allocateGreetingSlot(seedKey, scope, period),
    [seedKey, scope, period],
  );

  const line = resolveEditorialGreeting({ scope, period, slot, customName, t });

  return (
    <h1
      data-empty-hero-title=""
      style={{ textShadow: "var(--ds-hero-text-shadow)" }}
      className={cn(
        "ds-cjk-no-orphan text-xl font-medium tracking-[-0.03em] text-[var(--ds-hero-text)] transition-colors",
        className,
      )}
    >
      {line}
    </h1>
  );
}
