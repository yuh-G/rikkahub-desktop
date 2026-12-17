import * as React from "react";
import { Loader2, RefreshCw, ScanText, Settings2, Sparkles, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInRouterContext, useNavigate } from "react-router";
import { toast } from "sonner";

import { openSettings } from "~/components/settings/settings-link";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { getModelDisplayName } from "~/lib/display";
import { extractErrorMessage } from "~/lib/error";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { useSettingsStore } from "~/stores";
import { confirmDialog } from "~/stores/confirm-store";
import { openSettingsDialog } from "~/stores/settings-dialog-store";
import type {
  OcrFallbackErrorAnnotation,
  ProviderModel,
  Settings,
  UIMessageAnnotation,
} from "~/types";

interface VisionModelOption {
  id: string;
  modelId: string;
  displayName: string;
  providerName: string;
}

export function isVisionCapableTextModel(model: ProviderModel): boolean {
  if (model.type && model.type !== "CHAT") {
    return false;
  }
  const hasImageInput = (model.inputModalities ?? []).some(
    (item) => String(item).toUpperCase() === "IMAGE",
  );
  if (!hasImageInput) return false;
  if (Array.isArray(model.outputModalities) && model.outputModalities.length > 0) {
    return model.outputModalities.some((item) => String(item).toUpperCase() === "TEXT");
  }
  return true;
}

export function OcrFallbackCard({
  annotations,
  loading = false,
  hasLaterMessages = false,
  onRetry,
  settingsOverride,
}: {
  annotations: UIMessageAnnotation[] | undefined;
  loading?: boolean;
  hasLaterMessages?: boolean;
  onRetry?: () => void | Promise<void>;
  settingsOverride?: Settings | null;
}) {
  const { t } = useTranslation("message");
  const storeSettings = useSettingsStore((s) => s.settings);
  const settings = settingsOverride !== undefined ? settingsOverride : storeSettings;

  const annotation = React.useMemo(
    () =>
      (annotations ?? []).find(
        (item): item is OcrFallbackErrorAnnotation => item.type === "ocr_fallback_error",
      ) ?? null,
    [annotations],
  );

  const visionOptions = React.useMemo<VisionModelOption[]>(() => {
    const list: VisionModelOption[] = [];
    for (const provider of settings?.providers ?? []) {
      if (provider.enabled === false) continue;
      for (const m of provider.models ?? []) {
        if (!isVisionCapableTextModel(m)) continue;
        list.push({
          id: m.id,
          modelId: m.modelId,
          displayName: getModelDisplayName(m.displayName, m.modelId),
          providerName: provider.name,
        });
      }
    }
    return list;
  }, [settings?.providers]);

  const [selectedModelId, setSelectedModelId] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const inFlightRef = React.useRef(false);

  const configuredOcrId = settings?.ocrModelId?.trim() || "";
  const effectiveSelectedId = visionOptions.some((m) => m.id === selectedModelId)
    ? selectedModelId
    : visionOptions.some((m) => m.id === configuredOcrId)
      ? configuredOcrId
      : (visionOptions[0]?.id ?? "");
  const selectedOption = visionOptions.find((m) => m.id === effectiveSelectedId) ?? null;

  if (!annotation) return null;

  const isUnconfigured = annotation.reason === "unconfigured";
  const hasVisionModels = visionOptions.length > 0;
  const actionDisabled = loading || busy;

  const confirmTruncateIfNeeded = async (): Promise<boolean> => {
    if (!hasLaterMessages) return true;
    return confirmDialog({
      title: t("chat_message.regenerate_truncate_confirm"),
      danger: true,
    });
  };

  const handleSetDefaultAndRetry = async () => {
    if (!effectiveSelectedId || !onRetry || actionDisabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    const previousOcrModelId = settings?.ocrModelId ?? "";
    try {
      if (!(await confirmTruncateIfNeeded())) return;
      patchSettingsLocal({ ocrModelId: effectiveSelectedId });
      await api.post("settings/default-models", { ocrModelId: effectiveSelectedId });
      await onRetry();
    } catch (err) {
      patchSettingsLocal({ ocrModelId: previousOcrModelId });
      toast.error(extractErrorMessage(err, t("chat_message.action_failed")));
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const handleRetryOnly = async () => {
    if (!onRetry || actionDisabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    try {
      if (!(await confirmTruncateIfNeeded())) return;
      await onRetry();
    } catch (err) {
      toast.error(extractErrorMessage(err, t("chat_message.action_failed")));
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      data-testid={
        isUnconfigured ? "assistant-ocr-unconfigured-card" : "assistant-ocr-failed-card"
      }
      onClick={(e) => e.stopPropagation()}
      className="rk-content-enter mx-1 max-w-lg rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-3.5 shadow-[var(--ds-elevation-100)] ring-1 ring-inset ring-[var(--ds-divider)]"
    >
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-[var(--ds-radius-md)]",
            isUnconfigured
              ? "bg-[var(--ds-on-surface)] text-[var(--ds-brand-primary)]"
              : "bg-[var(--ds-warning-bg)] text-[var(--ds-warning)]",
          )}
        >
          {isUnconfigured ? (
            <ScanText className="size-3.5" />
          ) : (
            <TriangleAlert className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-compact font-medium text-[var(--ds-text-primary)]">
            {isUnconfigured ? t("ocr_card.unconfigured_title") : t("ocr_card.failed_title")}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed break-words text-[var(--ds-text-secondary)]">
            {isUnconfigured
              ? hasVisionModels
                ? t("ocr_card.unconfigured_pick_desc")
                : t("ocr_card.unconfigured_no_model_desc")
              : annotation.message || t("ocr_card.failed_default_desc")}
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {isUnconfigured && hasVisionModels && onRetry ? (
          <>
            <div className="min-w-44 flex-1">
              <Select
                value={effectiveSelectedId}
                onValueChange={setSelectedModelId}
                disabled={actionDisabled}
              >
                <SelectTrigger className="h-8 w-full text-xs">
                  <SelectValue placeholder={t("ocr_card.select_vision_model")}>
                    {selectedOption ? (
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <AIIcon
                          name={selectedOption.modelId || selectedOption.displayName}
                          role="model"
                          size={14}
                        />
                        <span className="truncate">{selectedOption.displayName}</span>
                        <span className="text-mini text-[var(--ds-text-tertiary)]">
                          · {selectedOption.providerName}
                        </span>
                      </span>
                    ) : null}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {visionOptions.map((item) => (
                    <SelectItem key={item.id} value={item.id} className="text-xs">
                      <span className="inline-flex items-center gap-1.5">
                        <AIIcon name={item.modelId || item.displayName} role="model" size={14} />
                        <span className="truncate">{item.displayName}</span>
                        <span className="text-mini text-[var(--ds-text-tertiary)]">
                          · {item.providerName}
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="button"
              size="compact"
              disabled={!effectiveSelectedId || actionDisabled}
              onClick={() => void handleSetDefaultAndRetry()}
            >
              {busy ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Sparkles className="size-3.5" />
              )}
              <span>{t("ocr_card.set_default_and_retry")}</span>
            </Button>
            <OpenSceneSettingsButton variant="ghost" />
          </>
        ) : (
          <>
            {onRetry ? (
              <Button
                type="button"
                variant="secondary"
                size="compact"
                disabled={actionDisabled}
                onClick={() => void handleRetryOnly()}
              >
                {busy ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                <span>{t("chat_message.retry")}</span>
              </Button>
            ) : null}
            <OpenSceneSettingsButton variant={onRetry ? "ghost" : "secondary"} />
          </>
        )}
      </div>
    </div>
  );
}

function OpenSceneSettingsButton({ variant }: { variant: "ghost" | "secondary" }) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return <OpenSceneSettingsFallbackButton variant={variant} />;
  }
  return <OpenSceneSettingsRouterButton variant={variant} />;
}

function OpenSceneSettingsFallbackButton({ variant }: { variant: "ghost" | "secondary" }) {
  const { t } = useTranslation("message");
  return (
    <Button
      type="button"
      variant={variant}
      size="compact"
      onClick={() => openSettingsDialog("?section=models&sub=scenes")}
    >
      <Settings2 className="size-3.5" />
      <span>{t("ocr_card.open_scene_settings")}</span>
    </Button>
  );
}

function OpenSceneSettingsRouterButton({ variant }: { variant: "ghost" | "secondary" }) {
  const { t } = useTranslation("message");
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      variant={variant}
      size="compact"
      onClick={() => openSettings(navigate, "?section=models&sub=scenes")}
    >
      <Settings2 className="size-3.5" />
      <span>{t("ocr_card.open_scene_settings")}</span>
    </Button>
  );
}
