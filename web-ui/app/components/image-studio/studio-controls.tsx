import * as React from "react";
import {
  Check,
  ChevronDown,
  Dices,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { normalizeImageAspectRatio } from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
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
} from "~/components/image-studio/types";
import { SettingsLink } from "~/components/settings/settings-link";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SearchInput } from "~/components/ui/search-input";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { getModelDisplayName } from "~/lib/display";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

export function formatImageModelLabel(
  model: ImageModelOption | undefined,
  fallback: string,
): string {
  if (!model) return fallback;
  return getModelDisplayName(model.displayName, model.modelId) || fallback;
}

export function qualityOptionLabel(
  q: ImageQualityOption,
  t: ReturnType<typeof useTranslation>["t"],
): string {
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

export function backgroundOptionLabel(
  bg: ImageBackgroundOption,
  t: ReturnType<typeof useTranslation>["t"],
): string {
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

export function styleOptionLabel(
  s: ImageStyleOption,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  return s === "natural"
    ? t("common:image_page.style_natural")
    : t("common:image_page.style_vivid");
}

/**
 * 按供应商分组、带实时搜索与能力摘要的生图模型选择器。
 * - fullWidth 模式（左栏操控台）：严格对齐全应用 SelectTrigger / DsInput 材质（12px 圆角 + 0.5px 光学描边阴影三态）；
 * - 行内紧凑模式（折叠态输入框工具条）：与主对话输入框左下角选择器同构。
 */
export function ImageModelPicker({
  models,
  selectedModel,
  onSelectModel,
  disabled = false,
  fullWidth = false,
  side = "top",
}: {
  models: readonly ImageModelOption[];
  selectedModel: ImageModelOption | undefined;
  onSelectModel: (modelUuid: string) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  side?: "top" | "bottom" | "right" | "left";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");

  React.useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const grouped = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const groups = new Map<
      string,
      { providerId: string; providerName: string; items: ImageModelOption[] }
    >();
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
        {fullWidth ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={t("common:image_page.select_image_model")}
            className="group/imgmodel flex h-9 w-full items-center justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-input)] px-2.5 text-left text-compact text-[var(--ds-text-primary)] shadow-[var(--ds-input-shadow)] transition-[color,box-shadow,opacity] outline-none hover:shadow-[var(--ds-input-shadow-hover)] focus-visible:shadow-[var(--ds-input-shadow-focus)] active:opacity-80 active:duration-0 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="flex min-w-0 items-center gap-2">
              {selectedModel ? (
                <AIIcon
                  name={
                    selectedModel.displayName ||
                    selectedModel.modelId ||
                    selectedModel.providerName
                  }
                  role="model"
                  size={16}
                  className="shrink-0"
                />
              ) : null}
              <span className="min-w-0 truncate">
                {selectedModel
                  ? formatImageModelLabel(selectedModel, t("common:image_page.select_image_model"))
                  : t("common:image_page.select_image_model")}
              </span>
            </span>
            <ChevronDown className="size-4 shrink-0 text-[var(--ds-text-tertiary)] opacity-60 transition-transform duration-(--ds-duration-fast) ease-(--ds-ease-soft) group-data-[state=open]/imgmodel:rotate-180" />
          </button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={t("common:image_page.select_image_model")}
            className="group/imgmodel toolbar-btn h-8 max-w-[230px] gap-1.5 px-2.5 text-compact font-medium text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface)]"
          >
            {selectedModel ? (
              <AIIcon
                name={
                  selectedModel.displayName ||
                  selectedModel.modelId ||
                  selectedModel.providerName
                }
                role="model"
                size={16}
                className="shrink-0"
              />
            ) : null}
            <span className="min-w-0 truncate">
              {selectedModel
                ? formatImageModelLabel(selectedModel, t("common:image_page.select_image_model"))
                : t("common:image_page.select_image_model")}
            </span>
            <ChevronDown className="size-3.5 shrink-0 opacity-60 transition-transform duration-(--ds-duration-fast) group-data-[state=open]/imgmodel:rotate-180" />
          </Button>
        )}
      </PopoverTrigger>

      <PopoverContent align="start" side={side} className="w-80 p-1.5">
        {models.length === 0 ? (
          <div className="space-y-2.5 p-3 text-center">
            <p className="text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {t("common:image_page.model_empty_hint")}
            </p>
            <Button asChild variant="tertiary" size="compact" onClick={() => setOpen(false)}>
              <SettingsLink search="?section=models">
                {t("common:image_page.go_configure_models")}
              </SettingsLink>
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {models.length > 4 ? (
              <div className="px-1 pt-0.5">
                <SearchInput
                  value={query}
                  onValueChange={setQuery}
                  clearLabel={t("common:image_page.cancel")}
                  placeholder={t("common:image_page.search_model_placeholder")}
                />
              </div>
            ) : null}

            <ScrollArea data-studio-scroll="" className="max-h-72">
              {grouped.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--ds-text-tertiary)]">
                  {t("common:image_page.no_matching_model")}
                </div>
              ) : (
                <div className="space-y-1.5 px-0.5 py-1">
                  {grouped.map((group) => (
                    <div key={group.providerId} className="space-y-0.5">
                      <div className="flex items-center gap-1.5 px-2 py-1 text-mini font-medium text-[var(--ds-text-tertiary)]">
                        <AIIcon name={group.providerName} role="provider" size={14} />
                        <span className="truncate">{group.providerName}</span>
                      </div>
                      {group.items.map((item) => {
                        const active = item.id === selectedModel?.id;
                        const cap = item.capability;
                        const capTokens = [
                          ...(cap.canEdit ? [t("common:image_page.cap_edit")] : []),
                          ...(cap.canMask ? [t("common:image_page.cap_mask")] : []),
                          ...(cap.backgrounds.includes("transparent")
                            ? [t("common:image_page.cap_alpha")]
                            : []),
                          ...(cap.resolutions.includes("4K")
                            ? ["4K"]
                            : cap.resolutions.includes("2K")
                              ? ["2K"]
                              : []),
                        ];
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              onSelectModel(item.id);
                              setOpen(false);
                            }}
                            className={cn(
                              "ds-menu-item flex w-full items-center gap-2 px-2 py-1.5 text-left text-compact",
                              active &&
                                "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]",
                            )}
                          >
                            <AIIcon
                              name={item.displayName || item.modelId || item.providerName}
                              role="model"
                              size={16}
                              className="shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate">
                                {formatImageModelLabel(item, item.modelId)}
                              </div>
                              {capTokens.length > 0 ? (
                                <div className="truncate text-mini text-[var(--ds-text-tertiary)]">
                                  {capTokens.join(" · ")}
                                </div>
                              ) : null}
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

/**
 * 窄窗口 / 左侧栏收起时的紧凑参数浮窗（采用与应用设置页一致的 SegmentedControl / Select / DsInput 原语）。
 */
/**
 * 左栏操控台与折叠态浮层共享的参数表单：单源维护画幅比例、生成张数、清晰度、精细度、背景透明、输出格式、风格、随机种子锁定与反向提示词。
 */
export function StudioParameterSections({
  capability,
  params,
  count,
  seedLocked = false,
  onToggleSeedLock,
  onPatchParams,
  onChangeCount,
  divided = false,
}: {
  capability: ImageModelCapabilitySpec;
  params: ImageGenerationParams;
  count: number;
  seedLocked?: boolean;
  onToggleSeedLock?: () => void;
  onPatchParams: (patch: Partial<ImageGenerationParams>) => void;
  onChangeCount: (next: number) => void;
  /** 左栏操控台使用分隔线区块；折叠浮层使用紧凑间距。 */
  divided?: boolean;
}) {
  const { t } = useTranslation();
  const activeRatio = normalizeImageAspectRatio(params.aspectRatio ?? capability.defaultAspectRatio);
  const labelClass = divided
    ? "text-compact font-medium text-[var(--ds-text-primary)]"
    : "text-xs font-medium text-[var(--ds-text-secondary)]";
  const sectionClass = divided ? "space-y-2.5 py-3.5" : "space-y-2";

  const countItems = React.useMemo(
    () =>
      Array.from({ length: capability.maxCount }, (_, i) => {
        const n = i + 1;
        return { value: String(n), label: String(n) };
      }),
    [capability.maxCount],
  );

  const hasRenderOptions =
    capability.resolutions.length > 0 ||
    capability.qualities.length > 0 ||
    capability.backgrounds.length > 0 ||
    capability.outputFormats.length > 0 ||
    capability.styles.length > 0;

  return (
    <>
      <section className={divided ? "space-y-2 py-3.5" : "space-y-1.5"}>
        <div className={labelClass}>{t("common:image_page.ratio")}</div>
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

      {capability.maxCount > 1 ? (
        <section className={divided ? "space-y-2 py-3.5" : "space-y-1.5"}>
          <div className={labelClass}>{t("common:image_page.count")}</div>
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

      {hasRenderOptions ? (
        <section className={cn(sectionClass, "space-y-3")}>
          {capability.resolutions.length > 0 ? (
            <div className="space-y-1.5">
              <div className={labelClass}>{t("common:image_page.resolution")}</div>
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
              <div className={labelClass}>{t("common:image_page.quality")}</div>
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
              <div className={labelClass}>{t("common:image_page.background")}</div>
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
              <div className={labelClass}>{t("common:image_page.output_format")}</div>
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
              <div className={labelClass}>{t("common:image_page.style")}</div>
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

      {capability.canSeed || capability.canNegativePrompt ? (
        <section className={cn(sectionClass, "space-y-3")}>
          {capability.canSeed ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className={labelClass}>{t("common:image_page.seed")}</span>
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
                  className={cn(
                    "tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
                    onToggleSeedLock ? "pr-14" : "pr-9",
                  )}
                />
                <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5">
                  {onToggleSeedLock ? (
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
                      {seedLocked ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5" />}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title={t("common:image_page.seed_randomize")}
                    aria-label={t("common:image_page.seed_randomize")}
                    onClick={() => onPatchParams({ seed: Math.floor(Math.random() * 1_000_000_000) })}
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
              <div className={labelClass}>{t("common:image_page.negative_prompt")}</div>
              <Textarea
                rows={2}
                value={params.negativePrompt ?? ""}
                onChange={(e) => onPatchParams({ negativePrompt: e.target.value })}
                placeholder={t("common:image_page.negative_prompt_placeholder")}
                className={cn(
                  "resize-none leading-relaxed",
                  divided ? "min-h-16 text-compact" : "min-h-14 text-xs",
                )}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

/**
 * 左栏操控台与底部指令栏共享的「添加参考图（本地上传 / URL 导入 / 近期画板作品）」弹出面板，
 * 统一容量上限门控，满额时直接给出友好提示而不发起多余下载。
 */
export function ReferenceAddPopover({
  side = "top",
  currentCount,
  maxRefs,
  recentArtworks,
  onPickLocalFiles,
  onImportReferenceUrl,
  onAddRecentArtworkAsReference,
  children,
}: {
  side?: "top" | "right" | "bottom" | "left";
  currentCount: number;
  maxRefs: number;
  recentArtworks: readonly GeneratedImage[];
  onPickLocalFiles: () => void;
  onImportReferenceUrl: (url: string) => Promise<void>;
  onAddRecentArtworkAsReference: (artwork: GeneratedImage) => void;
  children: React.ReactElement;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [urlInput, setUrlInput] = React.useState("");
  const [importingUrl, setImportingUrl] = React.useState(false);
  const atCapacity = currentCount >= maxRefs;

  const handleImportUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || importingUrl) return;
    if (currentCount >= maxRefs) {
      toast.info(t("common:image_page.reference_limit_hint", { count: currentCount, max: maxRefs }));
      setOpen(false);
      return;
    }
    setImportingUrl(true);
    try {
      await onImportReferenceUrl(trimmed);
      setUrlInput("");
      setOpen(false);
    } finally {
      setImportingUrl(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next && atCapacity) {
          toast.info(t("common:image_page.reference_limit_hint", { count: currentCount, max: maxRefs }));
          return;
        }
        setOpen(next);
        if (!next) setUrlInput("");
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" side={side} className="w-72 space-y-3 p-3">
        <Button
          type="button"
          variant="tertiary"
          size="sm"
          onClick={() => {
            setOpen(false);
            onPickLocalFiles();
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
                    setOpen(false);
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
  );
}

export function StudioParamsPopover({
  capability,
  params,
  count,
  seedLocked = false,
  onToggleSeedLock,
  onPatchParams,
  onChangeCount,
  onReset,
  disabled = false,
}: {
  capability: ImageModelCapabilitySpec;
  params: ImageGenerationParams;
  count: number;
  seedLocked?: boolean;
  onToggleSeedLock?: () => void;
  onPatchParams: (patch: Partial<ImageGenerationParams>) => void;
  onChangeCount: (next: number) => void;
  onReset: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const activeRatio = normalizeImageAspectRatio(params.aspectRatio ?? capability.defaultAspectRatio);
  const ratioText = activeRatio === "auto" ? t("common:image_page.ratio_auto") : activeRatio;

  const summaryTokens = [
    ratioText,
    ...(params.resolution ? [params.resolution] : []),
    ...(params.quality && params.quality !== "auto" && params.quality !== "standard"
      ? [qualityOptionLabel(params.quality, t)]
      : []),
    ...(params.background === "transparent" ? [t("common:image_page.cap_alpha")] : []),
    `${count}×`,
  ];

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
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={t("common:image_page.params_button_label")}
          className={cn(
            "toolbar-btn h-8 gap-1.5 px-2.5 text-xs tabular-nums transition-colors",
            hasCustomizations
              ? "bg-[var(--ds-on-surface)] font-medium text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface-hover)]"
              : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
          )}
        >
          <AspectRatioGlyph ratio={activeRatio} className="text-[var(--ds-icon)]" />
          <span>{summaryTokens.join(" · ")}</span>
          <SlidersHorizontal className="size-3.5 opacity-60" />
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        className="max-h-[min(70vh,520px)] w-80 space-y-3.5 overflow-y-auto p-3.5"
      >
        <div className="flex items-center justify-between">
          <span className="text-compact font-medium text-[var(--ds-text-primary)]">
            {t("common:image_page.params_title")}
          </span>
          {hasCustomizations ? (
            <button
              type="button"
              onClick={onReset}
              className="inline-flex items-center gap-1 rounded-[var(--ds-radius-sm)] px-1.5 py-0.5 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              <RotateCcw className="size-3" />
              {t("common:image_page.params_reset")}
            </button>
          ) : null}
        </div>

        <StudioParameterSections
          capability={capability}
          params={params}
          count={count}
          seedLocked={seedLocked}
          onToggleSeedLock={onToggleSeedLock}
          onPatchParams={onPatchParams}
          onChangeCount={onChangeCount}
        />
      </PopoverContent>
    </Popover>
  );
}
