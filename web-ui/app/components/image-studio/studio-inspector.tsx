import * as React from "react";
import {
  AlertTriangle,
  Dices,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  Paintbrush,
  RotateCcw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { normalizeImageAspectRatio } from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import {
  backgroundOptionLabel,
  ImageModelPicker,
  qualityOptionLabel,
  styleOptionLabel,
} from "~/components/image-studio/studio-controls";
import type {
  GeneratedImage,
  ImageAspectRatio,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageModelOption,
  ImageOutputFormat,
  ImageQualityOption,
  ImageResolutionTier,
  UploadedImageAsset,
} from "~/components/image-studio/types";
import { HairlinePlusIcon } from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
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
 * 严格遵循 RikkaHub 2.0 建筑感无盒子行式规范与全局字体体系：
 * - 字段标题统一采用 `text-compact font-medium text-[var(--ds-text-primary)]`，零 `font-mono` 混用；
 * - 控件全面复用应用原生 `DsInput`、`Select`、`SegmentedControl` 阻尼滑块与抬升白卡微环，彻底清退杂乱彩色胶囊与深色大色块。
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

  const activeRatio = normalizeImageAspectRatio(
    params.aspectRatio ?? capability.defaultAspectRatio,
  );
  const maxRefs = Math.max(1, capability.maxReferenceImages || 1);
  const hasReferences = referenceImages.length > 0;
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

  const countItems = React.useMemo(
    () =>
      Array.from({ length: capability.maxCount }, (_, i) => {
        const n = i + 1;
        return { value: String(n), label: String(n) };
      }),
    [capability.maxCount],
  );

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

      <ScrollArea data-studio-scroll="" className="min-h-0 flex-1">
        <div className="divide-y divide-[var(--ds-divider)] px-4 pb-4">
          {/* 1. 生图模型与场景默认关联 */}
          <section className="space-y-2 py-3.5 first:pt-2">
            <div className="flex min-h-5 items-center justify-between gap-2">
              <span className="text-compact font-medium text-[var(--ds-text-primary)]">
                {t("common:image_page.model")}
              </span>
              {modelResolutionBadge === "override" && selectedModel ? (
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
                  <Popover open={addPopoverOpen} onOpenChange={setAddPopoverOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        aria-label={t("common:image_page.reference_image")}
                        className="flex aspect-square flex-col items-center justify-center gap-1 rounded-[var(--ds-radius-sm)] border border-dashed border-[var(--ds-divider)] text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                      >
                        <HairlinePlusIcon className="size-4" />
                        <span>{t("common:image_page.reference_image")}</span>
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" side="right" className="w-72 space-y-3 p-3">
                      <Button
                        type="button"
                        variant="tertiary"
                        size="sm"
                        onClick={() => {
                          setAddPopoverOpen(false);
                          fileInputRef.current?.click();
                        }}
                        className="w-full justify-start"
                      >
                        <FolderOpen className="size-3.5" />
                        <span>{t("common:image_page.reference_upload_local")}</span>
                      </Button>

                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1 text-xs font-medium text-[var(--ds-text-secondary)]">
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
                            className="flex-1"
                          />
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={!urlInput.trim() || importingUrl}
                            onClick={() => void handleImportUrl()}
                            className="shrink-0"
                          >
                            {importingUrl ? <Loader2 className="size-3.5 animate-spin" /> : null}
                            {t("common:image_page.reference_url_confirm")}
                          </Button>
                        </div>
                      </div>

                      {recentArtworks.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="text-xs font-medium text-[var(--ds-text-secondary)]">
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
                                className="aspect-square overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-300)] shadow-[var(--ds-input-shadow)] transition-opacity hover:opacity-85"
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

          {/* 3. 画幅比例矩阵（温润白卡抬升微环，零深色实心块） */}
          <section className="space-y-2 py-3.5">
            <div className="text-compact font-medium text-[var(--ds-text-primary)]">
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
                      "flex h-8 items-center justify-center gap-1.5 rounded-[var(--ds-radius-sm)] px-2 text-xs tabular-nums transition-[background-color,color,box-shadow]",
                      selected
                        ? "bg-[var(--ds-surface-elevated)] font-medium text-[var(--ds-text-primary)] shadow-[var(--ds-input-shadow-focus)]"
                        : "bg-[var(--ds-on-surface)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                    )}
                  >
                    <AspectRatioGlyph ratio={ratio} />
                    <span>{ratio === "auto" ? t("common:image_page.ratio_auto") : ratio}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 4. 生成张数（应用原生 SegmentedControl 滑块） */}
          {capability.maxCount > 1 ? (
            <section className="space-y-2 py-3.5">
              <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                {t("common:image_page.count")}
              </div>
              <SegmentedControl
                size="sm"
                stretch
                aria-label={t("common:image_page.count")}
                items={countItems}
                value={String(count)}
                onChange={(v) => onChangeCount(Number(v))}
              />
            </section>
          ) : null}

          {/* 5. 分辨率 / 画质 / 背景透明 / 输出格式 / 风格（仅当模型真实支持时渲染，原生滑块与下拉框） */}
          {capability.resolutions.length > 0 ||
          capability.qualities.length > 0 ||
          capability.backgrounds.length > 0 ||
          capability.outputFormats.length > 0 ||
          capability.styles.length > 0 ? (
            <section className="space-y-3 py-3.5">
              {capability.resolutions.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                    {t("common:image_page.resolution")}
                  </div>
                  <SegmentedControl
                    size="sm"
                    stretch
                    aria-label={t("common:image_page.resolution")}
                    items={capability.resolutions.map((res: ImageResolutionTier) => ({
                      value: res,
                      label: res,
                    }))}
                    value={params.resolution ?? capability.defaultResolution ?? null}
                    onChange={(res) => onPatchParams({ resolution: res })}
                  />
                </div>
              ) : null}

              {capability.qualities.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                    {t("common:image_page.quality")}
                  </div>
                  <Select
                    value={params.quality ?? capability.defaultQuality ?? "auto"}
                    onValueChange={(v) => onPatchParams({ quality: v as ImageQualityOption })}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {capability.qualities.map((q) => (
                        <SelectItem key={q} value={q}>
                          {qualityOptionLabel(q, t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              {capability.backgrounds.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                    {t("common:image_page.background")}
                  </div>
                  <SegmentedControl
                    size="sm"
                    stretch
                    aria-label={t("common:image_page.background")}
                    items={capability.backgrounds.map((bg) => ({
                      value: bg,
                      label: backgroundOptionLabel(bg, t),
                    }))}
                    value={params.background ?? capability.defaultBackground ?? null}
                    onChange={(bg) => onPatchParams({ background: bg })}
                  />
                </div>
              ) : null}

              {capability.outputFormats.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                    {t("common:image_page.output_format")}
                  </div>
                  <SegmentedControl
                    size="sm"
                    stretch
                    aria-label={t("common:image_page.output_format")}
                    items={capability.outputFormats.map((fmt: ImageOutputFormat) => ({
                      value: fmt,
                      label: fmt.toUpperCase(),
                      disabled: params.background === "transparent" && fmt === "jpeg",
                    }))}
                    value={params.outputFormat ?? capability.defaultOutputFormat ?? null}
                    onChange={(fmt) => onPatchParams({ outputFormat: fmt })}
                  />
                </div>
              ) : null}

              {capability.styles.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                    {t("common:image_page.style")}
                  </div>
                  <SegmentedControl
                    size="sm"
                    stretch
                    aria-label={t("common:image_page.style")}
                    items={capability.styles.map((st) => ({
                      value: st,
                      label: styleOptionLabel(st, t),
                    }))}
                    value={params.style ?? capability.defaultStyle ?? null}
                    onChange={(st) => onPatchParams({ style: st })}
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          {/* 6. 随机种子与反向提示词（内嵌式锁定/随机图标钮，与 PasswordInput 同构，零外挂胶囊） */}
          {capability.canSeed || capability.canNegativePrompt ? (
            <section className="space-y-3 py-3.5">
              {capability.canSeed ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-compact font-medium text-[var(--ds-text-primary)]">
                      {t("common:image_page.seed")}
                    </span>
                    {seedLocked ? (
                      <span className="text-mini font-medium text-[var(--ds-brand-primary)]">
                        {t("common:image_page.seed_locked")}
                      </span>
                    ) : null}
                  </div>
                  <div className="relative">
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
                      className="pr-14 tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    />
                    <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={
                          seedLocked
                            ? t("common:image_page.seed_locked")
                            : t("common:image_page.seed_lock")
                        }
                        aria-label={t("common:image_page.seed_lock")}
                        aria-pressed={seedLocked}
                        onClick={onToggleSeedLock}
                        className={cn(
                          seedLocked
                            ? "text-[var(--ds-brand-primary)]"
                            : "text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]",
                        )}
                      >
                        {seedLocked ? (
                          <Lock className="size-3.5" />
                        ) : (
                          <LockOpen className="size-3.5" />
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t("common:image_page.seed_randomize")}
                        aria-label={t("common:image_page.seed_randomize")}
                        onClick={() =>
                          onPatchParams({ seed: Math.floor(Math.random() * 1_000_000_000) })
                        }
                        className="text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                      >
                        <Dices className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}

              {capability.canNegativePrompt ? (
                <div className="space-y-1.5">
                  <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                    {t("common:image_page.negative_prompt")}
                  </div>
                  <Textarea
                    rows={2}
                    value={params.negativePrompt ?? ""}
                    onChange={(e) => onPatchParams({ negativePrompt: e.target.value })}
                    placeholder={t("common:image_page.negative_prompt_placeholder")}
                    className="min-h-16 resize-none text-compact leading-relaxed"
                  />
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
