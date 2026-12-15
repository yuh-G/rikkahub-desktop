import * as React from "react";

import { useMutation } from "@tanstack/react-query";
import {
  Brain,
  BrainCircuit,
  Lightbulb,
  LightbulbOff,
  LoaderCircle,
  Sparkles,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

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
import { DropdownMenuSeparator } from "~/components/ui/dropdown-menu";
import { Slider } from "~/components/ui/slider";

// 模型菜单底部内联思考强度滑杆:直接嵌在模型主菜单底部,根据当前模型真实支持的思考挡位
// 动态收缩离散刻度点,一步拖拽或点刻度即可切换,无需钻入三级子菜单;模型胶囊经
// useCurrentReasoningLabel 显示非破坏性投影后的"模型名 · 强度"后缀。

type ReasoningLevel = "off" | "auto" | "low" | "medium" | "high" | "xhigh" | "max";

/** 持久化值与 locale 键的归一边界：数据层允许大写枚举（AUTO/OFF…，与 Android 对齐的
 *  存储格式，跨端备份依赖它），展示层所有键拼接与档位对比必须先过这里。 */
function normalizeLevel(level: string | null | undefined): ReasoningLevel | null {
  const normalized = String(level ?? "").toLowerCase();
  return (REASONING_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningLevel)
    : null;
}

const REASONING_LEVELS: ReasoningLevel[] = ["off", "auto", "low", "medium", "high", "xhigh", "max"];

interface ReasoningPreset {
  key: ReasoningLevel;
  label: string;
}

function isReasoningModel(model: ProviderModel | null): boolean {
  if (!model) return false;
  // The model.abilities array is authoritative: backend `enrichModel` infers it on fetch, the
  // startup migration backfills stale state, and the provider settings UI lets users override
  // by hand. Honor the user's choice — don't fall back to an id heuristic that could override
  // an explicit unselect.
  return (model.abilities ?? []).includes("REASONING");
}

function ReasoningIcon({ level, className }: { level: ReasoningLevel; className?: string }) {
  const props = { className: cn("size-4", className) };
  switch (level) {
    case "off":
      return <LightbulbOff {...props} />;
    case "auto":
      return <Sparkles {...props} />;
    case "low":
      return <Lightbulb {...props} />;
    case "medium":
      return <Lightbulb {...props} />;
    case "high":
      return <BrainCircuit {...props} />;
    case "xhigh":
      return <Brain {...props} />;
    case "max":
      return <BrainCircuit {...props} />;
  }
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

/** 模型菜单底部的内联思考强度滑杆(按当前模型支持的真实挡位动态渲染离散刻度点,一步直达)。 */
export function ReasoningSubmenu({ disabled = false, open }: ReasoningSubmenuProps) {
  const { t } = useTranslation("input");
  const { currentAssistant } = useCurrentAssistant();
  const { currentModel, currentProvider } = useCurrentModel();
  const allReasoningPresets = useReasoningPresets();
  const { selectableLevels, host } = useModelReasoningSpec(currentModel, currentProvider);
  const sliderWrapRef = React.useRef<HTMLDivElement | null>(null);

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
  const [draftIndex, setDraftIndex] = React.useState(committedIndex);

  React.useEffect(() => {
    setDraftIndex(committedIndex);
  }, [committedIndex]);

  const hasAdjustableLevels = canReasoning && reasoningPresets.length > 1;

  React.useEffect(() => {
    if (!open || !hasAdjustableLevels) return;
    const raf = requestAnimationFrame(() => {
      const thumb = sliderWrapRef.current?.querySelector<HTMLElement>('[role="slider"]');
      thumb?.focus({ preventScroll: true });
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
    }) =>
      api.post<{ status: string }>("settings/assistant/thinking-budget", {
        assistantId,
        reasoningLevel,
      }),
    onError: (updateError) => {
      setDraftIndex(committedIndex);
      toast.error(extractErrorMessage(updateError, t("reasoning.update_failed")));
    },
    onSuccess: async () => {
      await refreshSettingsStore();
    },
  });
  const loading = updateReasoningLevelMutation.isPending;

  if (!hasAdjustableLevels) return null;

  const clampedDraftIndex = Math.min(draftIndex, reasoningPresets.length - 1);
  const activePreset =
    reasoningPresets[clampedDraftIndex] ??
    reasoningPresets[committedIndex] ??
    reasoningPresets[0]!;

  const commitIndex = (index: number) => {
    if (!canUse || !currentAssistant) return;
    const target = reasoningPresets[index];
    if (!target) return;
    setDraftIndex(index);
    if (target.key === currentLevel && target.key === rawStoredLevel) return;
    updateReasoningLevelMutation.mutate({
      assistantId: currentAssistant.id,
      reasoningLevel: target.key,
    });
  };

  return (
    <>
      <DropdownMenuSeparator />
      <div
        ref={sliderWrapRef}
        className="px-2.5 pt-1.5 pb-2 select-none"
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (
            event.key === "ArrowLeft" ||
            event.key === "ArrowRight" ||
            event.key === "Home" ||
            event.key === "End"
          ) {
            event.stopPropagation();
          }
        }}
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ds-text-primary)]">
            <ReasoningIcon level={activePreset.key} className="size-3.5 text-[var(--ds-icon)]" />
            <span>{t("reasoning.title")}</span>
          </span>
          <span className="inline-flex items-center gap-1 font-medium text-[var(--ds-brand-primary)]">
            {loading ? <LoaderCircle className="size-3 animate-spin" /> : null}
            <span>{activePreset.label}</span>
          </span>
        </div>

        <div className="mt-2.5 px-0.5">
          <Slider
            value={[clampedDraftIndex]}
            min={0}
            max={reasoningPresets.length - 1}
            step={1}
            disabled={!canUse || loading}
            aria-label={t("reasoning.title")}
            onValueChange={(next) => {
              if (typeof next[0] === "number") setDraftIndex(next[0]);
            }}
            onValueCommit={(next) => {
              if (typeof next[0] === "number") commitIndex(next[0]);
            }}
          />
          <div className="mt-1.5 flex items-center justify-between px-1">
            {reasoningPresets.map((preset, idx) => {
              const passed = idx <= clampedDraftIndex;
              return (
                <button
                  key={preset.key}
                  type="button"
                  disabled={!canUse || loading}
                  aria-label={`${t("reasoning.title")}: ${preset.label}`}
                  onClick={() => commitIndex(idx)}
                  className="group/tick flex size-3 items-center justify-center rounded-full focus:outline-none"
                >
                  <span
                    data-ds-round-control="true"
                    className={cn(
                      "size-1 rounded-full transition-colors",
                      passed
                        ? "bg-[var(--ds-brand-primary)]"
                        : "bg-[var(--ds-on-surface-active)] group-hover/tick:bg-[var(--ds-icon)]",
                    )}
                  />
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
