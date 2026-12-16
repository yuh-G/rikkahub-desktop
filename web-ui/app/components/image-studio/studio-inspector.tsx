import * as React from "react";
import {
  AlertTriangle,
  Check,
  Dices,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  Paintbrush,
  RotateCcw,
  Sparkles,
  WandSparkles,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { normalizeImageAspectRatio } from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import { ImageModelPicker } from "~/components/image-studio/studio-controls";
import type {
  GeneratedImage,
  ImageAspectRatio,
  ImageBackgroundOption,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageModelOption,
  ImageOutputFormat,
  ImageQualityOption,
  ImageResolutionTier,
  ImageStyleOption,
  UploadedImageAsset,
} from "~/components/image-studio/types";
import { HairlinePlusIcon } from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

function qualityLabel(q: ImageQualityOption, t: ReturnType<typeof useTranslation>["t"]): string {
  switch (q) {
    case "standard":
      return t("common:image_page.quality_standard");
    case "hd":
      return t("common:image_page.quality_hd");
    case "high":
      return t("common:image_page.quality_high");
    case "medium":
      return t("common:image_page.quality_medium");
    case "low":
      return t("common:image_page.quality_low");
    case "auto":
    default:
      return t("common:image_page.quality_auto");
  }
}

function backgroundLabel(bg: ImageBackgroundOption, t: ReturnType<typeof useTranslation>["t"]): string {
  switch (bg) {
    case "opaque":
      return t("common:image_page.bg_opaque");
    case "transparent":
      return t("common:image_page.bg_transparent");
    case "auto":
    default:
      return t("common:image_page.bg_auto");
  }
}

function styleLabel(s: ImageStyleOption, t: ReturnType<typeof useTranslation>["t"]): string {
  return s === "natural"
    ? t("common:image_page.style_natural")
    : t("common:image_page.style_vivid");
}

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
 * 将模型能力、底图/多参考图槽位、比例图形矩阵、清晰度、透明底、Seed 锁定等专业控制项平铺展开，
 * 彻底告别在伪聊天小气泡中层层翻找参数的割裂感。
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
  const [addPopoverOpen, setAddPopoverOpen] = React.useState(false);
  const [urlInput, setUrlInput] = React.useState("");
  const [importingUrl, setImportingUrl] = React.useState(false);

  const activeRatio = normalizeImageAspectRatio(params.aspectRatio ?? capability.defaultAspectRatio);
  const hasReferences = referenceImages.length > 0;
  const maxRefs = Math.max(1, capability.maxReferenceImages || 4);
  const editBlocked = hasReferences && selectedModel !== undefined && !capability.canEdit;
  const missingRequiredReference =
    !hasReferences && selectedModel !== undefined && capability.requiresReferenceImages === true;

  const hasCustomizations =
    activeRatio !== capability.defaultAspectRatio ||
    count !== 1 ||
    (params.resolution && params.resolution !== capability.defaultResolution) ||
    (params.quality && params.quality !== capability.defaultQuality) ||
    (params.background && params.background !== capability.defaultBackground) ||
    (params.outputFormat && params.outputFormat !== capability.defaultOutputFormat) ||
    (params.style && params.style !== capability.defaultStyle) ||
    Boolean(params.negativePrompt?.trim()) ||
    (params.seed !== undefined && params.seed !== null);

  const handleImportUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || importingUrl) return;
    setImportingUrl(true);
    try {
      await onImportReferenceUrl(trimmed);
      setUrlInput("");
      setAddPopoverOpen(false);
    } finally {
      setImportingUrl(false);
    }
  };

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

      {/* 顶部模式指示头 + 一键重置 */}
      <div className="flex items-center justify-between border-b border-[var(--ds-divider)] px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium",
              maskAsset
                ? "bg-[var(--ds-brand-primary)] text-[var(--ds-brand-primary-text)]"
                : hasReferences
                  ? "bg-[var(--ds-pill-bg)] text-[var(--ds-brand-primary)]"
                  : "bg-[var(--ds-on-surface)] text-[var(--ds-text-secondary)]",
            )}
          >
            {maskAsset ? (
              <Paintbrush className="size-3" />
            ) : hasReferences ? (
              <WandSparkles className="size-3" />
            ) : (
              <Sparkles className="size-3" />
            )}
            <span>
              {maskAsset
                ? t("common:image_page.mode_inpaint_tag")
                : hasReferences
                  ? t("common:image_page.mode_i2i_tag")
                  : t("common:image_page.mode_t2i_tag")}
            </span>
          </span>
        </div>

        {hasCustomizations ? (
          <button
            type="button"
            onClick={onResetParams}
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          >
            <RotateCcw className="size-3" />
            <span>{t("common:image_page.params_reset")}</span>
          </button>
        ) : null}
      </div>

      <ScrollArea data-studio-scroll="" className="min-h-0 flex-1">
        <div className="space-y-4 p-3.5">
          {/* 1. 模型选择与场景默认联动 */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.model")}
              </span>
              {modelResolutionBadge === "scene_default" ? (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--ds-on-surface)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--ds-text-tertiary)]">
                  <Check className="size-2.5 text-[var(--ds-brand-primary)]" />
                  {t("common:image_page.scene_default_badge")}
                </span>
              ) : modelResolutionBadge === "chat_fallback" ? (
                <span className="rounded-full bg-[var(--ds-on-surface)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--ds-text-tertiary)]">
                  {t("common:image_page.chat_fallback_badge")}
                </span>
              ) : selectedModel ? (
                <button
                  type="button"
                  onClick={() => onSaveAsSceneDefault(selectedModel.id)}
                  className="rounded-full px-1.5 py-0.5 text-[0.6875rem] text-[var(--ds-brand-primary)] transition-colors hover:bg-[var(--ds-on-surface)]"
                >
                  {t("common:image_page.set_as_scene_default")}
                </button>
              ) : null}
            </div>

            <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] p-1">
              <ImageModelPicker
                models={models}
                selectedModel={selectedModel}
                onSelectModel={onSelectModel}
                fullWidth
              />
            </div>
          </section>

          {/* 2. 底图与多参考图槽位 */}
          {capability.canEdit || hasReferences || missingRequiredReference ? (
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                  {t("common:image_page.base_reference_section")}
                </span>
                <div className="flex items-center gap-1.5">
                  {capability.canEdit ? (
                    <span className="font-mono text-[0.6875rem] tabular-nums text-[var(--ds-text-tertiary)]">
                      {referenceImages.length}/{maxRefs}
                    </span>
                  ) : null}
                  {hasReferences ? (
                    <button
                      type="button"
                      onClick={onClearReferences}
                      className="rounded-full px-1.5 py-0.5 text-[0.6875rem] text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                    >
                      {t("common:image_page.clear_references")}
                    </button>
                  ) : null}
                </div>
              </div>

              {missingRequiredReference && !uploadingReferences ? (
                <div className="flex items-center justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-2.5 py-2 text-xs text-[var(--ds-text-secondary)]">
                  <span className="leading-snug">
                    {t("common:image_page.reference_required_for_model")}
                  </span>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="shrink-0 rounded-full bg-[var(--ds-brand-primary)] px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--ds-brand-primary-text)]"
                  >
                    {t("common:image_page.add_reference_now")}
                  </button>
                </div>
              ) : null}

              {editBlocked ? (
                <div className="space-y-1.5 rounded-[var(--ds-radius-md)] bg-amber-500/12 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                  <div className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span className="leading-snug">
                      {t("common:image_page.reference_edit_blocked")}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={onClearReferences}
                    className="rounded-full bg-amber-500/18 px-2.5 py-0.5 text-[0.6875rem] font-medium transition-colors hover:bg-amber-500/28"
                  >
                    {t("common:image_page.clear_references")}
                  </button>
                </div>
              ) : null}

              <div className="grid grid-cols-3 gap-1.5">
                {referenceImages.map((item, idx) => (
                  <div
                    key={`${item.id}-${idx}`}
                    className="group/ref relative aspect-square overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)]"
                  >
                    <img
                      src={appendWebAuthQuery(item.url)}
                      alt={item.fileName}
                      className="size-full object-cover"
                    />
                    {idx === 0 ? (
                      <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/60 px-1 py-0.5 text-center text-[0.625rem] font-medium text-white backdrop-blur-xs">
                        {maskAsset
                          ? t("common:image_page.mask_active")
                          : t("common:image_page.primary_base_badge")}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onRemoveReference(item.id)}
                      title={t("common:image_page.remove_image")}
                      aria-label={t("common:image_page.remove_image")}
                      className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-black/65 text-white opacity-0 transition-opacity group-hover/ref:opacity-100 hover:bg-black/85"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                ))}

                {uploadingReferences ? (
                  <div className="flex aspect-square flex-col items-center justify-center gap-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] text-[0.6875rem] text-[var(--ds-text-secondary)]">
                    <Loader2 className="size-4 animate-spin" />
                  </div>
                ) : null}

                {capability.canEdit && referenceImages.length < maxRefs ? (
                  <Popover open={addPopoverOpen} onOpenChange={setAddPopoverOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        aria-label={t("common:image_page.reference_image")}
                        className="flex aspect-square flex-col items-center justify-center gap-1 rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-divider)] bg-[var(--ds-surface-300)]/75 text-[0.6875rem] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
                      >
                        <HairlinePlusIcon className="size-4" />
                        <span>{t("common:image_page.reference_image")}</span>
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" side="right" className="w-72 space-y-3 p-3">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setAddPopoverOpen(false);
                          fileInputRef.current?.click();
                        }}
                        className="w-full justify-start gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-3 text-xs hover:bg-[var(--ds-on-surface-hover)]"
                      >
                        <FolderOpen className="size-3.5 text-[var(--ds-icon)]" />
                        <span>{t("common:image_page.reference_upload_local")}</span>
                      </Button>

                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1 text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                          <Link2 className="size-3" />
                          <span>{t("common:image_page.reference_import_url")}</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={urlInput}
                            onChange={(e) => setUrlInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleImportUrl();
                              }
                            }}
                            placeholder={t("common:image_page.reference_url_placeholder")}
                            className="h-8 flex-1 border-0 bg-[var(--ds-surface-300)] text-xs shadow-none focus-visible:ring-1"
                          />
                          <Button
                            type="button"
                            size="compact"
                            disabled={!urlInput.trim() || importingUrl}
                            onClick={() => void handleImportUrl()}
                            className="h-8 shrink-0 rounded-[var(--ds-radius-md)] px-2.5 text-xs"
                          >
                            {importingUrl ? <Loader2 className="size-3.5 animate-spin" /> : null}
                            {t("common:image_page.reference_url_confirm")}
                          </Button>
                        </div>
                      </div>

                      {recentArtworks.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                            {t("common:image_page.reference_pick_recent")}
                          </div>
                          <div className="grid grid-cols-4 gap-1.5">
                            {recentArtworks.slice(0, 8).map((art) => (
                              <button
                                key={art.id}
                                type="button"
                                onClick={() => {
                                  onAddRecentArtworkAsReference(art);
                                  setAddPopoverOpen(false);
                                }}
                                title={art.prompt}
                                className="aspect-square overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)] transition-transform hover:scale-[1.03]"
                              >
                                <img
                                  src={appendWebAuthQuery(art.url)}
                                  alt={art.prompt}
                                  loading="lazy"
                                  className="size-full object-cover"
                                />
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </PopoverContent>
                  </Popover>
                ) : null}
              </div>

              {maskAsset ? (
                <div className="flex items-center justify-between rounded-[var(--ds-radius-md)] bg-[var(--ds-pill-bg)] px-2.5 py-1.5 text-xs text-[var(--ds-brand-primary)]">
                  <span className="flex items-center gap-1.5 font-medium">
                    <Paintbrush className="size-3" />
                    {t("common:image_page.mask_active")}
                  </span>
                  <button
                    type="button"
                    onClick={onClearMask}
                    className="rounded-full px-1.5 py-0.5 text-[0.6875rem] hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    {t("common:image_page.clear_mask")}
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* 3. 画幅比例图形矩阵 */}
          <section className="space-y-1.5">
            <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
              {t("common:image_page.ratio")}
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {capability.aspectRatios.map((ratio: ImageAspectRatio) => {
                const selected = activeRatio === ratio;
                return (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() => onPatchParams({ aspectRatio: ratio })}
                    className={cn(
                      "flex h-8 items-center justify-center gap-1.5 rounded-[var(--ds-radius-md)] px-2 text-xs tabular-nums transition-colors",
                      selected
                        ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                        : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                    )}
                  >
                    <AspectRatioGlyph ratio={ratio} />
                    <span>{ratio === "auto" ? t("common:image_page.ratio_auto") : ratio}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 4. 生成张数 (1..maxCount) */}
          {capability.maxCount > 1 ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.count")}
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {Array.from({ length: capability.maxCount }, (_, i) => i + 1).map((n) => {
                  const selected = count === n;
                  return (
                    <button
                      key={n}
                      type="button"
                      onClick={() => onChangeCount(n)}
                      className={cn(
                        "flex h-7 items-center justify-center rounded-[var(--ds-radius-md)] text-xs tabular-nums transition-colors",
                        selected
                          ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                          : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {t("common:image_page.count_unit", { count: n })}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 5. 清晰度档位 (1K / 2K / 4K) */}
          {capability.resolutions.length > 0 ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.resolution")}
              </div>
              <div
                className="grid gap-1.5"
                style={{
                  gridTemplateColumns: `repeat(${capability.resolutions.length}, minmax(0, 1fr))`,
                }}
              >
                {capability.resolutions.map((res: ImageResolutionTier) => {
                  const selected = (params.resolution ?? capability.defaultResolution) === res;
                  return (
                    <button
                      key={res}
                      type="button"
                      onClick={() => onPatchParams({ resolution: res })}
                      className={cn(
                        "flex h-7 items-center justify-center rounded-[var(--ds-radius-md)] text-xs tabular-nums transition-colors",
                        selected
                          ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                          : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {res}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 6. 画质精细度 */}
          {capability.qualities.length > 0 ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.quality")}
              </div>
              <div
                className="grid gap-1.5"
                style={{
                  gridTemplateColumns: `repeat(${Math.min(3, capability.qualities.length)}, minmax(0, 1fr))`,
                }}
              >
                {capability.qualities.map((q: ImageQualityOption) => {
                  const selected = (params.quality ?? capability.defaultQuality) === q;
                  return (
                    <button
                      key={q}
                      type="button"
                      onClick={() => onPatchParams({ quality: q })}
                      className={cn(
                        "flex h-7 items-center justify-center rounded-[var(--ds-radius-md)] px-1.5 text-xs transition-colors",
                        selected
                          ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                          : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {qualityLabel(q, t)}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 7. 背景透明通道 */}
          {capability.backgrounds.length > 0 ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.background")}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {capability.backgrounds.map((bg: ImageBackgroundOption) => {
                  const selected = (params.background ?? capability.defaultBackground) === bg;
                  return (
                    <button
                      key={bg}
                      type="button"
                      onClick={() => onPatchParams({ background: bg })}
                      className={cn(
                        "flex h-7 items-center justify-center rounded-[var(--ds-radius-md)] px-1.5 text-xs transition-colors",
                        selected
                          ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                          : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {backgroundLabel(bg, t)}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 8. 输出格式 */}
          {capability.outputFormats.length > 0 ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.output_format")}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {capability.outputFormats.map((fmt: ImageOutputFormat) => {
                  const selected = (params.outputFormat ?? capability.defaultOutputFormat) === fmt;
                  const blockedByAlpha = params.background === "transparent" && fmt === "jpeg";
                  return (
                    <button
                      key={fmt}
                      type="button"
                      disabled={blockedByAlpha}
                      onClick={() => onPatchParams({ outputFormat: fmt })}
                      className={cn(
                        "flex h-7 items-center justify-center rounded-[var(--ds-radius-md)] text-xs uppercase transition-colors disabled:cursor-not-allowed disabled:opacity-35",
                        selected
                          ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                          : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {fmt}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 9. 视觉风格 */}
          {capability.styles.length > 0 ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.style")}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {capability.styles.map((st: ImageStyleOption) => {
                  const selected = (params.style ?? capability.defaultStyle) === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      onClick={() => onPatchParams({ style: st })}
                      className={cn(
                        "flex h-7 items-center justify-center rounded-[var(--ds-radius-md)] text-xs transition-colors",
                        selected
                          ? "bg-[var(--ds-brand-primary)] font-medium text-[var(--ds-brand-primary-text)]"
                          : "bg-[var(--ds-surface-300)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {styleLabel(st, t)}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 10. 随机种子与一键锁定 */}
          {capability.canSeed ? (
            <section className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                  {t("common:image_page.seed")}
                </span>
                <button
                  type="button"
                  onClick={onToggleSeedLock}
                  title={t("common:image_page.seed_lock")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] transition-colors",
                    seedLocked
                      ? "bg-[var(--ds-pill-bg)] font-medium text-[var(--ds-brand-primary)]"
                      : "text-[var(--ds-text-tertiary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  {seedLocked ? <Lock className="size-3" /> : <LockOpen className="size-3" />}
                  <span>
                    {seedLocked
                      ? t("common:image_page.seed_locked")
                      : t("common:image_page.seed_lock")}
                  </span>
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  type="number"
                  min={0}
                  max={2147483647}
                  value={
                    params.seed !== undefined && params.seed !== null ? String(params.seed) : ""
                  }
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    if (!raw) {
                      onPatchParams({ seed: null });
                      return;
                    }
                    const num = Number.parseInt(raw, 10);
                    if (Number.isFinite(num) && num >= 0) {
                      onPatchParams({ seed: num });
                    }
                  }}
                  placeholder={t("common:image_page.seed_placeholder")}
                  className="h-8 flex-1 border-0 bg-[var(--ds-surface-300)] font-mono text-xs tabular-nums shadow-none focus-visible:ring-1"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  title={t("common:image_page.seed_randomize")}
                  aria-label={t("common:image_page.seed_randomize")}
                  onClick={() =>
                    onPatchParams({ seed: Math.floor(Math.random() * 1_000_000_000) })
                  }
                  className="size-8 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
                >
                  <Dices className="size-3.5" />
                </Button>
              </div>
            </section>
          ) : null}

          {/* 11. 反向提示词 */}
          {capability.canNegativePrompt ? (
            <section className="space-y-1.5">
              <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
                {t("common:image_page.negative_prompt")}
              </div>
              <Textarea
                rows={2}
                value={params.negativePrompt ?? ""}
                onChange={(e) => onPatchParams({ negativePrompt: e.target.value })}
                placeholder={t("common:image_page.negative_prompt_placeholder")}
                className="min-h-16 resize-none border-0 bg-[var(--ds-surface-300)] p-2 text-xs leading-relaxed shadow-none focus-visible:ring-1"
              />
            </section>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
