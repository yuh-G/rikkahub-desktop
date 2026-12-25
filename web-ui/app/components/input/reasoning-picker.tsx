import * as React from "react";

import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { ReasoningGaugeIcon } from "~/components/ui/app-icons";
import { DropdownMenuSeparator } from "~/components/ui/dropdown-menu";
import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import { useCurrentModel } from "~/hooks/use-current-model";
import {
  projectDisplayReasoningLevel,
  useModelReasoningSpec,
} from "~/hooks/use-model-reasoning-spec";
import { extractErrorMessage } from "~/lib/error";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import type { ProviderModel } from "~/types";

// 模型菜单底部内联思考强度滑轨（Codex 风格饱满胶囊滑槽 + RikkaHub 菜单体系融合）：
// 18px 厚胶囊内凹底槽 + 22px 立体纯白正圆球滑块（首尾完全包覆轨道半圆头零外溢，首尾刻度与轨道半圆心严格同心），
// 槽内 4px 内嵌微刻度点，常规开启档随当前主题有彩种子色耦合填充 + 峰值「最大 (max)」档 OKLCH 同源动态星云极光与微星尘，
// 右侧挡位读数色彩与轨道语义联动，拖拽 1:1 连续跟手、松手柔和磁吸、乐观提交零闪灰。

type ReasoningLevel = "off" | "auto" | "low" | "medium" | "high" | "xhigh" | "max";

const REASONING_LEVELS: ReasoningLevel[] = ["off", "auto", "low", "medium", "high", "xhigh", "max"];

const TRACK_HEIGHT_PX = 18;

const REASONING_GAUGE_ANGLE: Readonly<Record<ReasoningLevel, number>> = {
  off: -68,
  auto: 0,
  low: -42,
  medium: -14,
  high: 18,
  xhigh: 44,
  max: 68,
};

/** 持久化值与 locale 键的归一边界：数据层允许大写枚举（AUTO/OFF…，与 Android 对齐的
 *  存储格式，跨端备份依赖它），展示层所有键拼接与档位对比必须先过这里。 */
function normalizeLevel(level: string | null | undefined): ReasoningLevel | null {
  const normalized = String(level ?? "").toLowerCase();
  return (REASONING_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningLevel)
    : null;
}

interface ReasoningPreset {
  key: ReasoningLevel;
  label: string;
}

/** 将指针横坐标映射到有效轨道行程的归一化比例 [0, 1]。 */
export function pointerXToSliderRatio(clientX: number, trackLeft: number, trackWidth: number): number {
  if (!Number.isFinite(trackWidth) || trackWidth <= 0) return 0;
  const raw = (clientX - trackLeft) / trackWidth;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(1, raw));
}

/** 将归一化比例 [0, 1] 吸附到最近的离散挡位索引 [0, count - 1]。 */
export function sliderRatioToIndex(ratio: number, count: number): number {
  if (count <= 1) return 0;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return Math.round(clamped * (count - 1));
}

/** 计算胶囊槽内已激活填充带的 CSS 宽度表达式（r=0 时刚好藏于圆球下，r=1 时 100% 满槽）。 */
export function computeCapsuleFillWidth(ratio: number, trackHeightPx = TRACK_HEIGHT_PX): string {
  const r = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const tailPx = Number(((1 - r) * trackHeightPx).toFixed(3));
  const pct = Number((r * 100).toFixed(3));
  return tailPx === 0 ? `${pct}%` : `calc(${pct}% + ${tailPx}px)`;
}

function isReasoningModel(model: ProviderModel | null): boolean {
  if (!model) return false;
  // The model.abilities array is authoritative: backend `enrichModel` infers it on fetch, the
  // startup migration backfills stale state, and the provider settings UI lets users override
  // by hand. Honor the user's choice — don't fall back to an id heuristic that could override
  // an explicit unselect.
  return (model.abilities ?? []).includes("REASONING");
}

function useReasoningPresets(): ReasoningPreset[] {
  const { t } = useTranslation("input");
  return React.useMemo<ReasoningPreset[]>(
    () =>
      REASONING_LEVELS.map((key) => ({
        key,
        label: t(`reasoning.presets.${key}.label`),
      })),
    [t],
  );
}

/** 当前思考强度的展示标签;模型不支持推理或无可调思考档位时返回 null(模型胶囊隐藏后缀)。 */
export function useCurrentReasoningLabel(): string | null {
  const { t } = useTranslation("input");
  const { currentAssistant } = useCurrentAssistant();
  const { currentModel, currentProvider } = useCurrentModel();
  const { selectableLevels, host } = useModelReasoningSpec(currentModel, currentProvider);
  if (!isReasoningModel(currentModel) || selectableLevels.length <= 1) return null;
  const level = projectDisplayReasoningLevel(currentAssistant?.reasoningLevel, selectableLevels, host);
  return t(`reasoning.presets.${level}.label`);
}

export interface ReasoningSubmenuProps {
  disabled?: boolean;
  /** /thinking 指令打开菜单时自动聚焦到底部思考滑杆。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

function resolveLevelTextColorClass(level: ReasoningLevel): string {
  if (level === "off") return "text-[var(--ds-text-tertiary)]";
  if (level === "max") return "text-[var(--ds-reasoning-peak-text)]";
  return "text-[var(--ds-reasoning-text)]";
}

/** 模型菜单底部的 Codex 风格厚胶囊思考滑轨（18px 胶囊槽 + 22px 圆球 + 峰值星云流光 + 悬停预览）。 */
export function ReasoningSubmenu({ disabled = false, open }: ReasoningSubmenuProps) {
  const { t } = useTranslation("input");
  const { currentAssistant } = useCurrentAssistant();
  const { currentModel, currentProvider } = useCurrentModel();
  const allReasoningPresets = useReasoningPresets();
  const { selectableLevels, host } = useModelReasoningSpec(currentModel, currentProvider);
  const sliderRef = React.useRef<HTMLDivElement | null>(null);
  const trackSpanRef = React.useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = React.useRef<number | null>(null);
  const commitSeqRef = React.useRef(0);

  const canUse = Boolean(currentAssistant && !disabled);
  const canReasoning = isReasoningModel(currentModel);

  const reasoningPresets = React.useMemo(
    () =>
      selectableLevels.length > 0
        ? allReasoningPresets.filter((preset) => selectableLevels.includes(preset.key))
        : allReasoningPresets,
    [allReasoningPresets, selectableLevels],
  );

  const rawStoredLevel = normalizeLevel(currentAssistant?.reasoningLevel) ?? "auto";
  const currentLevel = projectDisplayReasoningLevel(
    currentAssistant?.reasoningLevel,
    selectableLevels,
    host,
  ) as ReasoningLevel;
  const committedIndex = Math.max(
    0,
    reasoningPresets.findIndex((preset) => preset.key === currentLevel),
  );

  const [optimisticIndex, setOptimisticIndex] = React.useState<number | null>(null);
  const [dragRatio, setDragRatio] = React.useState<number | null>(null);
  const [hoverIndex, setHoverIndex] = React.useState<number | null>(null);

  // 切换模型或助手时重置本地交互态，避免跨模型残留旧索引。
  React.useEffect(() => {
    commitSeqRef.current += 1;
    activePointerIdRef.current = null;
    setOptimisticIndex(null);
    setDragRatio(null);
    setHoverIndex(null);
  }, [currentAssistant?.id, currentModel?.id]);

  const hasAdjustableLevels = canReasoning && reasoningPresets.length > 1;

  React.useEffect(() => {
    if (!open || !hasAdjustableLevels) return;
    const raf = requestAnimationFrame(() => {
      sliderRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, hasAdjustableLevels]);

  const updateReasoningLevelMutation = useMutation({
    mutationFn: ({
      assistantId,
      reasoningLevel,
    }: {
      assistantId: string;
      reasoningLevel: ReasoningLevel;
      seq: number;
    }) =>
      api.post<{ status: string }>("settings/assistant/thinking-budget", {
        assistantId,
        reasoningLevel,
      }),
    onError: (updateError, variables) => {
      if (commitSeqRef.current !== variables.seq) return;
      setOptimisticIndex(null);
      toast.error(extractErrorMessage(updateError, t("reasoning.update_failed")));
    },
    onSuccess: async (_data, variables) => {
      await refreshSettingsStore();
      if (commitSeqRef.current === variables.seq) {
        setOptimisticIndex(null);
      }
    },
  });

  if (!hasAdjustableLevels) return null;

  const count = reasoningPresets.length;
  const maxIndex = count - 1;
  const selectedIndex = Math.min(optimisticIndex ?? committedIndex, maxIndex);
  const isDragging = dragRatio !== null;
  const dragNearestIndex = isDragging ? sliderRatioToIndex(dragRatio, count) : null;
  const effectiveIndex = dragNearestIndex ?? selectedIndex;
  const isHoverPreviewing = !isDragging && hoverIndex !== null && hoverIndex !== selectedIndex;
  const displayedIndex = isHoverPreviewing ? hoverIndex : effectiveIndex;
  const displayedPreset =
    reasoningPresets[displayedIndex] ?? reasoningPresets[selectedIndex] ?? reasoningPresets[0]!;
  const effectivePreset = reasoningPresets[effectiveIndex] ?? reasoningPresets[0]!;
  const visualRatio = isDragging ? dragRatio : selectedIndex / maxIndex;
  const hasVisibleFill = visualRatio > 0.006 && !(effectivePreset.key === "off" && !isDragging);
  const isPeakActive = effectivePreset.key === "max" && hasVisibleFill;

  const readRatioFromClientX = (clientX: number): number => {
    const rect = trackSpanRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return selectedIndex / maxIndex;
    return pointerXToSliderRatio(clientX, rect.left, rect.width);
  };

  const commitIndex = (index: number) => {
    if (!canUse || !currentAssistant) return;
    const clamped = Math.max(0, Math.min(maxIndex, index));
    const target = reasoningPresets[clamped];
    if (!target) return;
    if (optimisticIndex === null && target.key === currentLevel && target.key === rawStoredLevel) {
      return;
    }
    setOptimisticIndex(clamped);
    const seq = ++commitSeqRef.current;
    updateReasoningLevelMutation.mutate({
      assistantId: currentAssistant.id,
      reasoningLevel: target.key,
      seq,
    });
  };

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (!canUse || event.button !== 0) return;
    event.preventDefault();
    activePointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // jsdom 或非指针环境忽略
    }
    const ratio = readRatioFromClientX(event.clientX);
    setHoverIndex(null);
    setDragRatio(ratio);
  };

  const handleTrackPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (!canUse) return;
    const ratio = readRatioFromClientX(event.clientX);
    if (activePointerIdRef.current === event.pointerId) {
      setDragRatio(ratio);
      return;
    }
    if (event.pointerType === "mouse") {
      setHoverIndex(sliderRatioToIndex(ratio, count));
    }
  };

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    event.stopPropagation();
    if (activePointerIdRef.current !== event.pointerId) return;
    activePointerIdRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
    const ratio = readRatioFromClientX(event.clientX);
    setDragRatio(null);
    if (commit) {
      commitIndex(sliderRatioToIndex(ratio, count));
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canUse) return;
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      next = Math.max(0, selectedIndex - 1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      next = Math.min(maxIndex, selectedIndex + 1);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = maxIndex;
    }
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (next !== selectedIndex) {
      commitIndex(next);
    }
  };

  const thumbPercent = `${visualRatio * 100}%`;
  const fillWidth = computeCapsuleFillWidth(visualRatio, TRACK_HEIGHT_PX);
  const gaugeAngle = REASONING_GAUGE_ANGLE[displayedPreset.key] ?? 0;

  return (
    <>
      <DropdownMenuSeparator />
      <div
        className="px-[10px] pt-2 pb-1.5 select-none"
        onPointerDown={(event) => event.stopPropagation()}
        onPointerMove={(event) => event.stopPropagation()}
      >
        {/* 顶栏与上方 ds-menu-item 严格共享 18px 图标槽 + 10px 间距与 13px 字号；右侧读数随挡位联动 */}
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-2.5 text-compact text-[var(--ds-text-primary)]">
            <span className="flex w-[18px] shrink-0 items-center justify-center">
              <ReasoningGaugeIcon
                angle={gaugeAngle}
                className={cn(
                  "size-4 transition-[color,opacity] duration-(--ds-duration-fast)",
                  displayedPreset.key === "off"
                    ? "text-[var(--ds-icon)] opacity-65"
                    : "text-[var(--ds-icon)]",
                )}
              />
            </span>
            <span>{t("reasoning.title")}</span>
          </span>
          <span className="grid shrink-0 justify-items-end text-right text-compact">
            {reasoningPresets.map((candidate) => (
              <span
                key={candidate.key}
                aria-hidden="true"
                className="invisible col-start-1 row-start-1 font-medium"
              >
                {candidate.label}
              </span>
            ))}
            <span
              className={cn(
                "col-start-1 row-start-1 font-medium transition-[color,opacity] duration-(--ds-duration-fast)",
                resolveLevelTextColorClass(displayedPreset.key),
                isHoverPreviewing && "opacity-75",
              )}
            >
              {displayedPreset.label}
            </span>
          </span>
        </div>

        {/* 24px 整数高热区；px-[11px](11px = 22px 圆球半径)使首尾圆球外缘与顶栏左右边界严格齐平 */}
        <div
          ref={sliderRef}
          role="slider"
          tabIndex={canUse ? 0 : -1}
          aria-label={t("reasoning.title")}
          aria-valuemin={0}
          aria-valuemax={maxIndex}
          aria-valuenow={effectiveIndex}
          aria-valuetext={effectivePreset.label}
          aria-disabled={!canUse || undefined}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={(event) => finishDrag(event, true)}
          onPointerCancel={(event) => finishDrag(event, false)}
          onPointerLeave={() => {
            if (!isDragging) setHoverIndex(null);
          }}
          onKeyDown={handleKeyDown}
          className={cn(
            "group/reasoning-slider relative mt-2 block h-6 w-full touch-none px-[11px] outline-none",
            !canUse
              ? "pointer-events-none opacity-40"
              : isDragging
                ? "cursor-grabbing"
                : "cursor-pointer",
          )}
        >
          <div ref={trackSpanRef} className="relative h-full w-full">
            {/* 18px 饱满内凹胶囊滑槽：-inset-x-[9px](9px = 轨道半圆半径)，首尾半圆弧圆心与 0%/100% 刻度圆心严格重合，且圆球停在两端时将其完全包覆 */}
            <div className="pointer-events-none absolute -inset-x-[9px] top-[3px] h-[18px] overflow-hidden rounded-full bg-[var(--ds-reasoning-track)] shadow-[var(--ds-reasoning-track-ring)]">
              <div
                className={cn(
                  "relative h-full rounded-full bg-[image:var(--ds-reasoning-fill)]",
                  hasVisibleFill ? "opacity-100" : "opacity-0",
                  !isDragging && "transition-[width,opacity] duration-(--ds-duration-fast) ease-[var(--ds-ease-soft)]",
                )}
                style={{ width: fillWidth }}
              >
                {/* 峰值「最大 (max)」档位动态流动星云与双层视差闪烁星尘（仅激活时运行合成层动画） */}
                {isPeakActive ? (
                  <div
                    aria-hidden="true"
                    className="absolute inset-0 overflow-hidden rounded-full animate-in fade-in duration-(--ds-duration-expand)"
                  >
                    <div className="rk-reasoning-peak-stream" />
                    <div className="rk-reasoning-peak-aurora" />
                    <div className="rk-reasoning-peak-stars-far" />
                    <div className="rk-reasoning-peak-stars-near" />
                  </div>
                ) : null}
              </div>
            </div>

            {/* 槽内 4px 内嵌圆刻度点：与 18px 轨道维持 7px 整数对称边距，圆球所在处与峰值星云态自动隐入 */}
            {reasoningPresets.map((preset, idx) => {
              const tickRatio = idx / maxIndex;
              const isUnderThumb = Math.abs(tickRatio - visualRatio) < 0.055;
              const isPassed = hasVisibleFill && tickRatio < visualRatio;
              const isHoveredTick = isHoverPreviewing && hoverIndex === idx;
              return (
                <span
                  key={preset.key}
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute top-[10px] z-[1] size-1 -translate-x-1/2 rounded-full transition-[transform,opacity,background-color] duration-(--ds-duration-fast)",
                    isUnderThumb || (isPeakActive && !isHoveredTick)
                      ? "scale-75 opacity-0"
                      : isPassed
                        ? cn(
                            "bg-[var(--ds-reasoning-tick-passed)]",
                            isHoveredTick && "scale-125 bg-white/85",
                          )
                        : cn(
                            "bg-[var(--ds-reasoning-tick)]",
                            isHoveredTick &&
                              "scale-125 bg-[color-mix(in_srgb,var(--ds-text-primary)_50%,transparent)]",
                          ),
                  )}
                  style={{ left: `${tickRatio * 100}%` }}
                />
              );
            })}

            {/* 22px 立体纯净白正圆滑块：top-[1px](整数居中，较轨道上下微浮 2px) */}
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute top-[1px] z-[2] size-[22px] -translate-x-1/2 rounded-full bg-white shadow-[var(--ds-reasoning-thumb-shadow)]",
                isDragging
                  ? "scale-[1.08] transition-[transform,box-shadow] duration-(--ds-duration-micro)"
                  : "transition-[left,transform,box-shadow] duration-(--ds-duration-fast) ease-[var(--ds-ease-soft)] group-hover/reasoning-slider:scale-[1.04] group-focus-visible/reasoning-slider:ring-2 group-focus-visible/reasoning-slider:ring-[var(--ring)]",
              )}
              style={{ left: thumbPercent }}
            />
          </div>
        </div>
      </div>
    </>
  );
}
