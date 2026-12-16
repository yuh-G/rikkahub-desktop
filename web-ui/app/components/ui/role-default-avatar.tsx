import * as React from "react";

import {
  ASSISTANT_BAUHAUS_PRESET_COUNT,
  assistantBauhausPresetFromSeed,
  resolveAssistantBauhausPresets,
} from "@server/assets/icon-rules";

import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores";

export type DefaultAvatarRole = "user" | "assistant" | "model" | "provider" | "search";

const PERSONA_TOKEN_SETS = [
  { bg: "var(--ds-persona-0-bg)", main: "var(--ds-persona-0-main)", sub: "var(--ds-persona-0-sub)" },
  { bg: "var(--ds-persona-1-bg)", main: "var(--ds-persona-1-main)", sub: "var(--ds-persona-1-sub)" },
  { bg: "var(--ds-persona-2-bg)", main: "var(--ds-persona-2-main)", sub: "var(--ds-persona-2-sub)" },
  { bg: "var(--ds-persona-3-bg)", main: "var(--ds-persona-3-main)", sub: "var(--ds-persona-3-sub)" },
  { bg: "var(--ds-persona-4-bg)", main: "var(--ds-persona-4-main)", sub: "var(--ds-persona-4-sub)" },
  { bg: "var(--ds-persona-5-bg)", main: "var(--ds-persona-5-main)", sub: "var(--ds-persona-5-sub)" },
] as const;

const assistantPresetsCache = new WeakMap<readonly { id: string }[], Map<string, number>>();

function getCachedAssistantBauhausPresets(list: readonly { id: string }[]): Map<string, number> {
  let cached = assistantPresetsCache.get(list);
  if (!cached) {
    cached = resolveAssistantBauhausPresets(list.map((item) => item.id));
    assistantPresetsCache.set(list, cached);
  }
  return cached;
}

/** 读取某助手稳定的包豪斯预设号(0..5)。返回值是原始数值,Zustand Object.is 短路不引起多余重绘。 */
export function useAssistantBauhausPreset(assistantId?: string | null, fallbackSeed?: string): number {
  const targetId = assistantId?.trim();
  return useSettingsStore((state) => {
    if (!targetId) {
      return assistantBauhausPresetFromSeed(fallbackSeed || "default");
    }
    const list = state.settings?.assistants;
    if (list && list.length > 0) {
      const hit = getCachedAssistantBauhausPresets(list).get(targetId);
      if (typeof hit === "number") return hit;
    }
    return assistantBauhausPresetFromSeed(targetId);
  });
}

export interface RoleDefaultAvatarProps {
  role: DefaultAvatarRole;
  /** role="assistant" 时使用的 0..5 预设编号(不传则默认 0)。 */
  assistantPreset?: number;
  /** 微尺寸(<=24px,如输入框工具栏/菜单行)开启光学饱满度补偿与加粗物理细边。 */
  compact?: boolean;
  className?: string;
}

function renderAssistantGeometry(preset: number) {
  const index = ((preset % ASSISTANT_BAUHAUS_PRESET_COUNT) + ASSISTANT_BAUHAUS_PRESET_COUNT) % ASSISTANT_BAUHAUS_PRESET_COUNT;
  const palette = PERSONA_TOKEN_SETS[index]!;
  const eye = "var(--ds-persona-eye)";

  switch (index) {
    case 0:
      return (
        <>
          <rect width="48" height="48" fill={palette.bg} />
          <path d="M0 26 L48 16 L48 48 L0 48 Z" fill={palette.main} />
          <circle cx="35" cy="14" r="10" fill={palette.sub} />
          <rect x="17.5" y="27" width="3.2" height="6.5" rx="1.6" fill={eye} />
          <rect x="25.5" y="27" width="3.2" height="6.5" rx="1.6" fill={eye} />
        </>
      );
    case 1:
      return (
        <>
          <rect width="48" height="48" fill={palette.bg} />
          <rect x="22" width="26" height="48" fill={palette.sub} />
          <circle cx="21" cy="28" r="16" fill={palette.main} />
          <circle cx="17.5" cy="26.5" r="2.2" fill={eye} />
          <circle cx="25.5" cy="26.5" r="2.2" fill={eye} />
        </>
      );
    case 2:
      return (
        <>
          <rect width="48" height="48" fill={palette.bg} />
          <circle cx="24" cy="38" r="22" fill={palette.main} />
          <path d="M0 0 L26 0 L0 26 Z" fill={palette.sub} />
          <rect x="18" y="25" width="3.2" height="6.2" rx="1.6" fill={eye} />
          <rect x="26.8" y="25" width="3.2" height="6.2" rx="1.6" fill={eye} />
        </>
      );
    case 3:
      return (
        <>
          <rect width="48" height="48" fill={palette.bg} />
          <path d="M0 0 L48 48 L0 48 Z" fill={palette.main} />
          <circle cx="33" cy="17" r="11.5" fill={palette.sub} />
          <circle cx="15.5" cy="30" r="2.2" fill={eye} />
          <circle cx="23" cy="30" r="2.2" fill={eye} />
        </>
      );
    case 4:
      return (
        <>
          <rect width="48" height="48" fill={palette.bg} />
          <rect y="22" width="48" height="26" fill={palette.main} />
          <path d="M12 22 A12 12 0 0 1 36 22 Z" fill={palette.sub} />
          <rect x="18.5" y="28" width="3.1" height="5.8" rx="1.55" fill={eye} />
          <rect x="26.4" y="28" width="3.1" height="5.8" rx="1.55" fill={eye} />
        </>
      );
    default:
      return (
        <>
          <rect width="48" height="48" fill={palette.bg} />
          <circle cx="28" cy="26" r="17.5" fill={palette.main} />
          <circle cx="11" cy="14" r="9" fill={palette.sub} />
          <circle cx="23.5" cy="24.5" r="2.1" fill={eye} />
          <circle cx="31" cy="24.5" r="2.1" fill={eye} />
        </>
      );
  }
}

export function RoleDefaultAvatar({
  role,
  assistantPreset = 0,
  compact = false,
  className,
}: RoleDefaultAvatarProps) {
  const reactId = React.useId().replaceAll(":", "");
  const clipId = `rk-av-clip-${reactId}`;
  const maskId = `rk-av-mask-${reactId}`;

  const paper1 = "var(--ds-avatar-paper-1)";
  const paper2 = "var(--ds-avatar-paper-2)";
  const ink = "var(--ds-avatar-ink)";
  const accent = "var(--ds-avatar-accent)";
  const rim = "var(--ds-avatar-rim)";

  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      data-role-avatar={role}
      className={cn("block size-full shrink-0 rounded-full select-none", className)}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="24" cy="24" r="24" />
        </clipPath>
        {role === "search" ? (
          <mask id={maskId}>
            <rect width="48" height="48" fill="white" />
            {compact ? (
              <path
                d="M -3 33.2 Q 23.5 27.4 50 10.6 L 50 19.6 Q 25.5 36.8 -3 41.8 Z"
                fill="black"
              />
            ) : (
              <path
                d="M -2 36.2 Q 23.5 31.2 49 14.5 Q 25.5 36.2 -2 40.5 Z"
                fill="black"
                stroke="black"
                strokeWidth="3.2"
              />
            )}
          </mask>
        ) : null}
      </defs>

      <g clipPath={`url(#${clipId})`}>
        {role === "user" ? (
          <>
            <rect width="24" height="48" fill={paper1} />
            <rect x="24" width="24" height="48" fill={paper2} />
            <circle cx="28.5" cy="16.8" r="9.6" fill={accent} fillOpacity="0.24" />
            <path d="M 4.2 49 A 19.8 19.8 0 0 1 43.8 49 Z" fill={ink} />
            <path d="M 24 39.8 L 19 30 L 29 30 Z" fill={accent} />
            <circle cx="24" cy="17.8" r="7.5" fill={ink} />
          </>
        ) : role === "assistant" ? (
          renderAssistantGeometry(assistantPreset)
        ) : role === "provider" ? (
          /* 几何云 A: 双色暖纸底 + 右上信号太阳圆 + 底部全出血深墨双拱几何云 */
          <>
            <rect width="24" height="48" fill={paper1} />
            <rect x="24" width="24" height="48" fill={paper2} />
            <circle cx="34.5" cy="14.8" r="5.4" fill={accent} />
            <circle cx="18.2" cy="34" r="13.8" fill={ink} />
            <circle cx="32.5" cy="36.8" r="11.2" fill={ink} />
            <rect x="0" y="34" width="48" height="15" fill={ink} />
          </>
        ) : role === "search" ? (
          /* 星轨 C · 一笔掠影: 纯净暖纸底 + 左下全出血星球 + 横掠球面的单道流线星轨(微尺寸自动做光学饱满度补偿) */
          compact ? (
            <>
              <rect width="48" height="48" fill={paper1} />
              <circle cx="23" cy="29.5" r="18.2" fill={ink} mask={`url(#${maskId})`} />
              <path d="M -2 35.0 Q 23.5 29.5 49 12.6 L 49 17.6 Q 25 34.8 -2 39.8 Z" fill={accent} />
            </>
          ) : (
            <>
              <rect width="48" height="48" fill={paper1} />
              <circle cx="21" cy="33.5" r="16.5" fill={ink} mask={`url(#${maskId})`} />
              <path d="M -2 36.5 Q 23.5 31.5 49 14.8 L 49 18.2 Q 25 35.8 -2 40.2 Z" fill={accent} />
            </>
          )
        ) : (
          /* 模型默认: 棱镜 C · 一线流光 */
          compact ? (
            <>
              <rect width="48" height="48" fill={paper1} />
              <path d="M -1 30.2 L 15.2 25.2 L 15.2 28.8 L -1 33.8 Z" fill={ink} fillOpacity="0.44" />
              <path d="M 28.4 21.8 L 49 14.6 L 49 22.4 L 31.8 28.8 Z" fill={accent} />
              <path d="M 5 49 L 23.5 11.5 L 42 49 Z" fill={ink} />
            </>
          ) : (
            <>
              <rect width="48" height="48" fill={paper1} />
              <path d="M -1 31.5 L 15.5 26.5 L 15.5 29.3 L -1 34.3 Z" fill={ink} fillOpacity="0.38" />
              <path d="M 29.2 23.2 L 49 16.2 L 49 22.8 L 32.2 29.2 Z" fill={accent} />
              <path d="M 6 49 L 23.5 14.5 L 41 49 Z" fill={ink} />
            </>
          )
        )}
      </g>

      <circle
        cx="24"
        cy="24"
        r={compact ? "23.2" : "23.625"}
        stroke={rim}
        strokeWidth={compact ? "1.6" : "0.75"}
      />
    </svg>
  );
}
