import * as React from "react";
import { AlertTriangle, Loader2, Paintbrush, RotateCcw, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { normalizeImageAspectRatio } from "@server/media/image-capabilities";
import {
  ImageModelPicker,
  ReferenceAddPopover,
  StudioParameterSections,
} from "~/components/image-studio/studio-controls";
import type {
  GeneratedImage,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageModelOption,
  UploadedImageAsset,
} from "~/components/image-studio/types";
import { HairlinePlusIcon } from "~/components/ui/app-icons";
import { ScrollArea } from "~/components/ui/scroll-area";
import { appendWebAuthQuery } from "~/services/api";

export interface StudioInspectorProps {
  models: readonly ImageModelOption[];
  selectedModel: ImageModelOption | undefined;
  modelResolutionBadge: "scene_default" | "chat_fallback" | "override" | null;
  onSelectModel: (modelUuid: string) => void;
  onSaveAsSceneDefault: (modelUuid: string) => void;
  capability: ImageModelCapabilitySpec;
  params: ImageGenerationParams;
  count: number;
  seedLocked: boolean;
  onToggleSeedLock: () => void;
  onPatchParams: (patch: Partial<ImageGenerationParams>) => void;
  onChangeCount: (next: number) => void;
  onResetParams: () => void;
  referenceImages: readonly UploadedImageAsset[];
  maskAsset: UploadedImageAsset | null;
  hasActiveMask?: boolean;
  uploadingReferences: boolean;
  recentArtworks: readonly GeneratedImage[];
  onUploadFiles: (files: File[] | FileList) => Promise<void>;
  onAddRecentArtworkAsReference: (artwork: GeneratedImage) => void;
  onImportReferenceUrl: (url: string) => Promise<void>;
  onRemoveReference: (fileId: number) => void;
  onClearReferences: () => void;
  onClearMask: () => void;
}

/**
 * 专业画板工作台左侧操控台 (Studio Inspector)：
 * 严格遵循 RikkaHub 2.0 建筑感无盒子行式规范与全局字体体系，与 StudioParamsPopover 共享单源参数与参考图选取控件。
 */
export function StudioInspector({
  models,
  selectedModel,
  modelResolutionBadge,
  onSelectModel,
  onSaveAsSceneDefault,
  capability,
  params,
  count,
  seedLocked,
  onToggleSeedLock,
  onPatchParams,
  onChangeCount,
  onResetParams,
  referenceImages,
  maskAsset,
  hasActiveMask,
  uploadingReferences,
  recentArtworks,
  onUploadFiles,
  onAddRecentArtworkAsReference,
  onImportReferenceUrl,
  onRemoveReference,
  onClearReferences,
  onClearMask,
}: StudioInspectorProps) {
  const { t } = useTranslation();
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const activeRatio = normalizeImageAspectRatio(
    params.aspectRatio ?? capability.defaultAspectRatio,
  );
  const maxRefs = Math.max(1, capability.maxReferenceImages || 1);
  const hasReferences = referenceImages.length > 0;
  const maskEnabled = hasActiveMask ?? Boolean(maskAsset);
  const editBlocked = hasReferences && selectedModel !== undefined && !capability.canEdit;
  const missingRequiredReference =
    !hasReferences && selectedModel !== undefined && capability.requiresReferenceImages === true;

  const hasCustomizations =
    activeRatio !== capability.defaultAspectRatio ||
    count !== 1 ||
    seedLocked ||
    (params.resolution && params.resolution !== capability.defaultResolution) ||
    (params.quality && params.quality !== capability.defaultQuality) ||
    (params.background && params.background !== capability.defaultBackground) ||
    (params.outputFormat && params.outputFormat !== capability.defaultOutputFormat) ||
    (params.style && params.style !== capability.defaultStyle) ||
    Boolean(params.negativePrompt?.trim()) ||
    (params.seed !== undefined && params.seed !== null);

  return (
    <div data-testid="studio-inspector" className="flex h-full min-h-0 flex-col">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = e.target.files;
          if (files && files.length > 0) {
            void onUploadFiles(files);
          }
          e.target.value = "";
        }}
      />

      <ScrollArea data-studio-scroll="" className="min-h-0 flex-1">
        <div className="divide-y divide-[var(--ds-divider)] px-4 pb-4">
          {/* 1. 生图模型与场景默认关联 */}
          <section className="space-y-2 py-3.5 first:pt-2">
            <div className="flex min-h-5 items-center justify-between gap-2">
              <span className="text-compact font-medium text-[var(--ds-text-primary)]">
                {t("common:image_page.model")}
              </span>
              {(modelResolutionBadge === "override" || modelResolutionBadge === null) &&
              selectedModel ? (
                <button
                  type="button"
                  onClick={() => onSaveAsSceneDefault(selectedModel.id)}
                  className="text-xs font-medium text-[var(--ds-brand-primary)] transition-opacity hover:opacity-80"
                >
                  {t("common:image_page.set_as_scene_default")}
                </button>
              ) : modelResolutionBadge === "chat_fallback" ? (
                <span className="text-mini text-[var(--ds-text-tertiary)]">
                  {t("common:image_page.chat_fallback_badge")}
                </span>
              ) : hasCustomizations ? (
                <button
                  type="button"
                  onClick={onResetParams}
                  className="inline-flex items-center gap-1 text-xs text-[var(--ds-text-tertiary)] transition-colors hover:text-[var(--ds-text-primary)]"
                >
                  <RotateCcw className="size-3" />
                  <span>{t("common:image_page.params_reset")}</span>
                </button>
              ) : null}
            </div>

            <ImageModelPicker
              models={models}
              selectedModel={selectedModel}
              onSelectModel={onSelectModel}
              fullWidth
              side="bottom"
            />
          </section>

          {/* 2. 底图与参考素材槽位 */}
          {capability.canEdit || hasReferences || missingRequiredReference ? (
            <section className="space-y-2.5 py-3.5">
              <div className="flex min-h-5 items-center justify-between gap-2">
                <span className="text-compact font-medium text-[var(--ds-text-primary)]">
                  {t("common:image_page.base_reference_section")}
                </span>
                <div className="flex items-center gap-2">
                  {capability.canEdit ? (
                    <span className="text-xs tabular-nums text-[var(--ds-text-tertiary)]">
                      {referenceImages.length} / {maxRefs}
                    </span>
                  ) : null}
                  {hasReferences ? (
                    <button
                      type="button"
                      onClick={onClearReferences}
                      className="text-xs text-[var(--ds-text-tertiary)] transition-colors hover:text-[var(--ds-text-primary)]"
                    >
                      {t("common:image_page.clear_references")}
                    </button>
                  ) : null}
                </div>
              </div>

              {missingRequiredReference && !uploadingReferences ? (
                <div className="flex items-center justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-warning-bg)] px-2.5 py-2 text-xs text-[var(--ds-warning)]">
                  <span className="leading-snug">
                    {t("common:image_page.reference_required_for_model")}
                  </span>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
                  >
                    {t("common:image_page.add_reference_now")}
                  </button>
                </div>
              ) : null}

              {editBlocked ? (
                <div className="space-y-1.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-warning-bg)] p-2.5 text-xs text-[var(--ds-warning)]">
                  <div className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span className="leading-snug">
                      {t("common:image_page.reference_edit_blocked")}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={onClearReferences}
                    className="font-medium underline underline-offset-2 hover:opacity-80"
                  >
                    {t("common:image_page.clear_references")}
                  </button>
                </div>
              ) : null}

              <div className="grid grid-cols-3 gap-1.5">
                {referenceImages.map((item, idx) => (
                  <div
                    key={`${item.id}-${idx}`}
                    className="group/ref relative aspect-square overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-input)] shadow-[var(--ds-input-shadow)]"
                  >
                    <img
                      src={appendWebAuthQuery(item.url)}
                      alt={item.fileName}
                      className="size-full object-cover"
                    />
                    {idx === 0 ? (
                      <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/55 px-1 py-0.5 text-center text-micro text-white backdrop-blur-xs">
                        {maskEnabled
                          ? t("common:image_page.mask_active")
                          : t("common:image_page.primary_base_badge")}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onRemoveReference(item.id)}
                      title={t("common:image_page.remove_image")}
                      aria-label={t("common:image_page.remove_image")}
                      className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-[var(--ds-radius-sm)] bg-black/60 text-white opacity-0 transition-opacity group-hover/ref:opacity-100 hover:bg-black/80"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                ))}

                {uploadingReferences ? (
                  <div className="flex aspect-square items-center justify-center rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] text-[var(--ds-text-secondary)]">
                    <Loader2 className="size-4 animate-spin" />
                  </div>
                ) : null}

                {capability.canEdit && referenceImages.length < maxRefs ? (
                  <ReferenceAddPopover
                    side="right"
                    currentCount={referenceImages.length}
                    maxRefs={maxRefs}
                    recentArtworks={recentArtworks}
                    onPickLocalFiles={() => fileInputRef.current?.click()}
                    onImportReferenceUrl={onImportReferenceUrl}
                    onAddRecentArtworkAsReference={onAddRecentArtworkAsReference}
                  >
                    <button
                      type="button"
                      aria-label={t("common:image_page.reference_image")}
                      className="flex aspect-square flex-col items-center justify-center gap-1 rounded-[var(--ds-radius-sm)] border border-dashed border-[var(--ds-divider)] text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                    >
                      <HairlinePlusIcon className="size-4" />
                      <span>{t("common:image_page.reference_image")}</span>
                    </button>
                  </ReferenceAddPopover>
                ) : null}
              </div>

              {maskEnabled ? (
                <div className="flex items-center justify-between rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] px-2.5 py-1.5 text-xs text-[var(--ds-text-primary)]">
                  <span className="flex items-center gap-1.5">
                    <Paintbrush className="size-3.5 text-[var(--ds-brand-primary)]" />
                    <span>{t("common:image_page.mask_active")}</span>
                  </span>
                  <button
                    type="button"
                    onClick={onClearMask}
                    className="text-xs text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
                  >
                    {t("common:image_page.clear_mask")}
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* 3..6. 共享生成参数表单 */}
          <StudioParameterSections
            divided
            capability={capability}
            params={params}
            count={count}
            seedLocked={seedLocked}
            onToggleSeedLock={onToggleSeedLock}
            onPatchParams={onPatchParams}
            onChangeCount={onChangeCount}
          />
        </div>
      </ScrollArea>
    </div>
  );
}
