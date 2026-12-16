import * as React from "react";
import { Check, ChevronDown, Dices, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";

import { normalizeImageAspectRatio } from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import type {
  ImageAspectRatio,
  ImageBackgroundOption,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageModelOption,
  ImageOutputFormat,
  ImageQualityOption,
  ImageResolutionTier,
  ImageStyleOption,
} from "~/components/image-studio/types";
import { SettingsLink } from "~/components/settings/settings-link";
import { AIIcon } from "~/components/ui/ai-icon";
import { OpticalSearchIcon } from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { getModelDisplayName } from "~/lib/display";
import { cn } from "~/lib/utils";

export function formatImageModelLabel(model: ImageModelOption | undefined, fallback: string): string {
  if (!model) return fallback;
  return getModelDisplayName(model.displayName, model.modelId) || fallback;
}

/**
 * 按供应商分组、带实时搜索与能力微标的生图模型选择器。
 */
export function ImageModelPicker({
  models,
  selectedModel,
  onSelectModel,
  disabled = false,
  fullWidth = false,
}: {
  models: readonly ImageModelOption[];
  selectedModel: ImageModelOption | undefined;
  onSelectModel: (modelUuid: string) => void;
  disabled?: boolean;
  fullWidth?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");

  React.useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const grouped = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const groups = new Map<string, { providerId: string; providerName: string; items: ImageModelOption[] }>();
    for (const item of models) {
      const display = formatImageModelLabel(item, item.modelId);
      if (
        q &&
        !display.toLowerCase().includes(q) &&
        !item.modelId.toLowerCase().includes(q) &&
        !item.providerName.toLowerCase().includes(q)
      ) {
        continue;
      }
      let bucket = groups.get(item.providerId);
      if (!bucket) {
        bucket = { providerId: item.providerId, providerName: item.providerName, items: [] };
        groups.set(item.providerId, bucket);
      }
      bucket.items.push(item);
    }
    return [...groups.values()];
  }, [models, query]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={t("common:image_page.select_image_model")}
          className={cn(
            "group/imgmodel toolbar-btn h-8 gap-1.5 rounded-full px-2.5 text-[0.8125rem] font-medium text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface)]",
            fullWidth ? "w-full justify-between rounded-[var(--ds-radius-sm)]" : "max-w-[230px]",
          )}
        >
          {selectedModel ? (
            <AIIcon
              name={selectedModel.displayName || selectedModel.modelId || selectedModel.providerName}
              role="model"
              size={18}
              className="shrink-0"
            />
          ) : null}
          <span className="min-w-0 truncate">
            {selectedModel
              ? formatImageModelLabel(selectedModel, t("common:image_page.select_image_model"))
              : t("common:image_page.select_image_model")}
          </span>
          <ChevronDown className="size-3 shrink-0 opacity-60 transition-transform duration-(--ds-duration-fast) group-data-[state=open]/imgmodel:rotate-180" />
        </Button>
      </PopoverTrigger>

      <PopoverContent align="start" side="top" className="w-80 p-1.5">
        {models.length === 0 ? (
          <div className="space-y-2.5 p-3 text-center">
            <p className="text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {t("common:image_page.model_empty_hint")}
            </p>
            <Button asChild variant="tertiary" size="compact" onClick={() => setOpen(false)}>
              <SettingsLink search="?section=models">{t("common:image_page.go_configure_models")}</SettingsLink>
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {models.length > 4 ? (
              <div className="relative px-1 pt-0.5">
                <OpticalSearchIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-[var(--ds-icon)]" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("common:image_page.search_model_placeholder")}
                  className="h-8 rounded-[var(--ds-radius-md)] border-0 bg-[var(--ds-surface-300)] pl-7 text-xs shadow-none focus-visible:ring-1"
                />
              </div>
            ) : null}

            <ScrollArea className="max-h-72">
              {grouped.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--ds-text-tertiary)]">
                  {t("common:image_page.no_matching_model")}
                </div>
              ) : (
                <div className="space-y-2 px-0.5 py-1">
                  {grouped.map((group) => (
                    <div key={group.providerId} className="space-y-0.5">
                      <div className="flex items-center gap-1.5 px-2 py-1 text-[0.6875rem] font-medium text-[var(--ds-text-tertiary)]">
                        <AIIcon name={group.providerName} role="provider" size={14} />
                        <span className="truncate">{group.providerName}</span>
                      </div>
                      {group.items.map((item) => {
                        const active = item.id === selectedModel?.id;
                        const cap = item.capability;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              onSelectModel(item.id);
                              setOpen(false);
                            }}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-[var(--ds-radius-md)] px-2 py-1.5 text-left text-[0.8125rem] transition-colors",
                              active
                                ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                                : "text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface)]",
                            )}
                          >
                            <AIIcon
                              name={item.displayName || item.modelId || item.providerName}
                              role="model"
                              size={18}
                              className="shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate">
                                {formatImageModelLabel(item, item.modelId)}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1">
                                {cap.canEdit ? (
                                  <span className="rounded bg-[var(--ds-on-surface)] px-1 py-0.2 text-[0.6875rem] text-[var(--ds-text-secondary)]">
                                    {t("common:image_page.cap_edit")}
                                  </span>
                                ) : null}
                                {cap.canMask ? (
                                  <span className="rounded bg-[var(--ds-on-surface)] px-1 py-0.2 text-[0.6875rem] text-[var(--ds-text-secondary)]">
                                    {t("common:image_page.cap_mask")}
                                  </span>
                                ) : null}
                                {cap.backgrounds.includes("transparent") ? (
                                  <span className="rounded bg-[var(--ds-on-surface)] px-1 py-0.2 text-[0.6875rem] text-[var(--ds-text-secondary)]">
                                    {t("common:image_page.cap_alpha")}
                                  </span>
                                ) : null}
                                {cap.resolutions.includes("2K") || cap.resolutions.includes("4K") ? (
                                  <span className="rounded bg-[var(--ds-on-surface)] px-1 py-0.2 text-[0.6875rem] text-[var(--ds-text-secondary)]">
                                    {cap.resolutions.includes("4K") ? "4K" : "2K"}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            {active ? (
                              <Check className="size-3.5 shrink-0 text-[var(--ds-brand-primary)]" />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </ScrollArea>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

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

/**
 * 模型能力自适应参数调控台浮窗：
 * 输入栏只露出紧凑摘要胶囊（如 `[▯ 16:9 · 2K · 2×]`），点开即见图形化比例矩阵、张数、清晰度、透明背景、随机种子与反向提示词。
 */
export function StudioParamsPopover({
  capability,
  params,
  count,
  onPatchParams,
  onChangeCount,
  onReset,
  disabled = false,
}: {
  capability: ImageModelCapabilitySpec;
  params: ImageGenerationParams;
  count: number;
  onPatchParams: (patch: Partial<ImageGenerationParams>) => void;
  onChangeCount: (next: number) => void;
  onReset: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const activeRatio = normalizeImageAspectRatio(params.aspectRatio ?? capability.defaultAspectRatio);
  const ratioText =
    activeRatio === "auto" ? t("common:image_page.ratio_auto") : activeRatio;

  const summaryTokens = [
    ratioText,
    ...(params.resolution ? [params.resolution] : []),
    ...(params.quality && params.quality !== "auto" && params.quality !== "standard"
      ? [qualityLabel(params.quality, t)]
      : []),
    ...(params.background === "transparent" ? [t("common:image_page.cap_alpha")] : []),
    `${count}×`,
  ];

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

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={t("common:image_page.params_button_label")}
          className={cn(
            "toolbar-btn h-8 gap-1.5 rounded-full px-2.5 text-xs tabular-nums transition-colors",
            hasCustomizations
              ? "bg-[var(--ds-on-surface)] font-medium text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface-hover)]"
              : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
          )}
        >
          <AspectRatioGlyph ratio={activeRatio} className="text-[var(--ds-icon)]" />
          <span>{summaryTokens.join(" · ")}</span>
          <SlidersHorizontal className="size-3 opacity-60" />
        </Button>
      </PopoverTrigger>

      <PopoverContent align="start" side="top" className="w-80 space-y-3.5 p-3.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-[var(--ds-text-primary)]">
            {t("common:image_page.params_title")}
          </span>
          {hasCustomizations ? (
            <button
              type="button"
              onClick={onReset}
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              <RotateCcw className="size-3" />
              {t("common:image_page.params_reset")}
            </button>
          ) : null}
        </div>

        {/* 1. 画幅比例图形矩阵 */}
        <div className="space-y-1.5">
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
        </div>

        {/* 2. 输出张数 (1..maxCount) */}
        <div className="space-y-1.5">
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
        </div>

        {/* 3. 分辨率档位 (1K / 2K / 4K) */}
        {capability.resolutions.length > 0 ? (
          <div className="space-y-1.5">
            <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
              {t("common:image_page.resolution")}
            </div>
            <div
              className="grid gap-1.5"
              style={{ gridTemplateColumns: `repeat(${capability.resolutions.length}, minmax(0, 1fr))` }}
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
          </div>
        ) : null}

        {/* 4. 画质精细度 */}
        {capability.qualities.length > 0 ? (
          <div className="space-y-1.5">
            <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
              {t("common:image_page.quality")}
            </div>
            <div
              className="grid gap-1.5"
              style={{ gridTemplateColumns: `repeat(${Math.min(4, capability.qualities.length)}, minmax(0, 1fr))` }}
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
          </div>
        ) : null}

        {/* 5. 背景透明通道 */}
        {capability.backgrounds.length > 0 ? (
          <div className="space-y-1.5">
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
          </div>
        ) : null}

        {/* 6. 输出格式 (PNG / WebP / JPEG; 透明背景时自动禁用无 Alpha 通道的 JPEG) */}
        {capability.outputFormats.length > 0 ? (
          <div className="space-y-1.5">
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
          </div>
        ) : null}

        {/* 7. 视觉风格 (DALL·E 3 vivid / natural) */}
        {capability.styles.length > 0 ? (
          <div className="space-y-1.5">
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
          </div>
        ) : null}

        {/* 7. 随机种子 */}
        {capability.canSeed ? (
          <div className="space-y-1.5">
            <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
              {t("common:image_page.seed")}
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={0}
                max={2147483647}
                value={params.seed !== undefined && params.seed !== null ? String(params.seed) : ""}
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
                onClick={() => onPatchParams({ seed: Math.floor(Math.random() * 1_000_000_000) })}
                className="size-8 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
              >
                <Dices className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : null}

        {/* 8. 反向提示词 */}
        {capability.canNegativePrompt ? (
          <div className="space-y-1.5">
            <div className="text-[0.6875rem] font-medium text-[var(--ds-text-secondary)]">
              {t("common:image_page.negative_prompt")}
            </div>
            <Textarea
              rows={2}
              value={params.negativePrompt ?? ""}
              onChange={(e) => onPatchParams({ negativePrompt: e.target.value })}
              placeholder={t("common:image_page.negative_prompt_placeholder")}
              className="min-h-14 resize-none border-0 bg-[var(--ds-surface-300)] p-2 text-xs leading-relaxed shadow-none focus-visible:ring-1"
            />
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
