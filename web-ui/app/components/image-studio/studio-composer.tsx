import * as React from "react";
import {
  AlertTriangle,
  Copy,
  FolderOpen,
  History,
  Link2,
  Loader2,
  Paintbrush,
  Undo2,
  WandSparkles,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  ImageModelPicker,
  StudioParamsPopover,
} from "~/components/image-studio/studio-controls";
import type {
  GeneratedImage,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageModelOption,
  UploadedImageAsset,
} from "~/components/image-studio/types";
import {
  HairlinePlusIcon,
  OpticalSearchIcon,
  PromptSparkleIcon,
  SendArrowUpIcon,
} from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";

export function StudioComposer({
  prompt,
  onPromptChange,
  models,
  selectedModel,
  onSelectModel,
  capability,
  params,
  count,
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
  onOpenMaskEditor,
  onClearMask,
  onSubmit,
  textareaRef,
}: {
  prompt: string;
  onPromptChange: (next: string) => void;
  models: readonly ImageModelOption[];
  selectedModel: ImageModelOption | undefined;
  onSelectModel: (modelUuid: string) => void;
  capability: ImageModelCapabilitySpec;
  params: ImageGenerationParams;
  count: number;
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
  onRemoveReference: (id: number) => void;
  onClearReferences: () => void;
  onOpenMaskEditor: () => void;
  onClearMask: () => void;
  onSubmit: () => void;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useTranslation();
  const internalTextareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const resolvedTextareaRef = textareaRef ?? internalTextareaRef;
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const [refPopoverOpen, setRefPopoverOpen] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [historyQuery, setHistoryQuery] = React.useState("");
  const [urlInput, setUrlInput] = React.useState("");
  const [importingUrl, setImportingUrl] = React.useState(false);
  const [optimizing, setOptimizing] = React.useState(false);
  const [preOptimizePrompt, setPreOptimizePrompt] = React.useState<string | null>(null);

  const uniqueHistoryPrompts = React.useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ id: string; prompt: string; model: string; createdAt: number }> = [];
    const q = historyQuery.trim().toLowerCase();
    for (const art of recentArtworks) {
      const p = art.prompt.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (q && !p.toLowerCase().includes(q) && !art.model.toLowerCase().includes(q)) {
        continue;
      }
      list.push({ id: art.id, prompt: p, model: art.model, createdAt: art.createdAt });
    }
    return list;
  }, [historyQuery, recentArtworks]);

  const hasReferences = referenceImages.length > 0;
  const editBlocked = hasReferences && selectedModel !== undefined && !capability.canEdit;
  const missingRequiredReference =
    !hasReferences && selectedModel !== undefined && capability.requiresReferenceImages === true;
  const maxRefs = Math.max(1, capability.maxReferenceImages || 4);

  // 自适应调整提示词输入框高度
  React.useLayoutEffect(() => {
    const el = resolvedTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(176, Math.max(52, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [prompt, resolvedTextareaRef]);

  const handleOptimizePrompt = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || optimizing) return;
    setOptimizing(true);
    try {
      const response = await api.post<{ prompt: string }>(
        "images/optimize-prompt",
        {
          prompt: trimmed,
          hasReferences,
        },
        { timeout: 45_000 },
      );
      const enhanced = response.prompt?.trim();
      if (enhanced && enhanced !== trimmed) {
        setPreOptimizePrompt(prompt);
        onPromptChange(enhanced);
        toast.success(t("common:image_page.optimize_done"));
      }
    } catch (err) {
      toast.error(extractErrorMessage(err, t("common:image_page.optimize_failed")));
    } finally {
      setOptimizing(false);
    }
  };

  const handleImportUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || importingUrl) return;
    setImportingUrl(true);
    try {
      await onImportReferenceUrl(trimmed);
      setUrlInput("");
      setRefPopoverOpen(false);
    } finally {
      setImportingUrl(false);
    }
  };

  const canSubmit =
    Boolean(prompt.trim()) &&
    Boolean(selectedModel) &&
    !editBlocked &&
    !missingRequiredReference &&
    !uploadingReferences;

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-2 pb-3">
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

      <div className="chat-input-box relative flex flex-col rounded-[var(--ds-chat-composer-radius)] bg-[var(--ds-chat-composer-surface)] px-3.5 pt-3 pb-2.5 transition-shadow">
        {/* 顶部参考图与局部遮罩托盘 */}
        {hasReferences || uploadingReferences || missingRequiredReference ? (
          <div className="mb-2.5 space-y-2 border-b border-[var(--ds-divider)] pb-2.5">
            {missingRequiredReference && !uploadingReferences ? (
              <div className="flex items-center justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-2.5 py-1.5 text-xs text-[var(--ds-text-secondary)]">
                <div className="flex min-w-0 items-center gap-1.5">
                  <WandSparkles className="size-3.5 shrink-0 text-[var(--ds-brand-primary)]" />
                  <span className="truncate">
                    {t("common:image_page.reference_required_for_model")}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="shrink-0 rounded-full bg-[var(--ds-brand-primary)] px-2.5 py-0.5 text-[0.6875rem] font-medium text-[var(--ds-brand-primary-text)] transition-opacity hover:opacity-90"
                >
                  {t("common:image_page.add_reference_now")}
                </button>
              </div>
            ) : null}

            {hasReferences || uploadingReferences ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {referenceImages.map((item, index) => (
                  <div
                    key={`${item.id}-${index}`}
                    className="group/ref relative size-14 shrink-0 overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)]"
                  >
                    <img
                      src={appendWebAuthQuery(item.url)}
                      alt={item.fileName}
                      className="size-full object-cover"
                    />
                    {index === 0 && maskAsset ? (
                      <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-[var(--ds-brand-primary)]/90 px-1 py-0.5 text-center text-[0.625rem] font-medium text-[var(--ds-brand-primary-text)]">
                        {t("common:image_page.mask_active")}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onRemoveReference(item.id)}
                      title={t("common:image_page.remove_image")}
                      aria-label={t("common:image_page.remove_image")}
                      className="absolute top-1 right-1 flex size-4.5 items-center justify-center rounded-full bg-black/65 text-white opacity-0 transition-opacity group-hover/ref:opacity-100 hover:bg-black/85"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                ))}

                {uploadingReferences ? (
                  <div className="flex h-14 items-center gap-1.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-3 text-xs text-[var(--ds-text-secondary)]">
                    <Loader2 className="size-3.5 animate-spin" />
                    <span>{t("common:image_page.reference_uploading")}</span>
                  </div>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                {capability.canMask && referenceImages.length > 0 ? (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="compact"
                      onClick={onOpenMaskEditor}
                      className={cn(
                        "h-7 gap-1 rounded-full px-2.5 text-xs",
                        maskAsset
                          ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                          : "bg-[var(--ds-on-surface)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      <Paintbrush className="size-3" />
                      {maskAsset
                        ? t("common:image_page.mask_active")
                        : t("common:image_page.edit_mask")}
                    </Button>
                    {maskAsset ? (
                      <button
                        type="button"
                        onClick={onClearMask}
                        title={t("common:image_page.clear_mask")}
                        aria-label={t("common:image_page.clear_mask")}
                        className="flex size-6 items-center justify-center rounded-full text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                      >
                        <X className="size-3" />
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {capability.canEdit ? (
                  <span className="px-1 text-[0.6875rem] tabular-nums text-[var(--ds-text-tertiary)]">
                    {t("common:image_page.reference_limit_hint", {
                      count: referenceImages.length,
                      max: maxRefs,
                    })}
                  </span>
                ) : null}
              </div>
            </div>
            ) : null}

            {editBlocked ? (
              <div className="flex items-center justify-between gap-2 rounded-[var(--ds-radius-md)] bg-amber-500/12 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300">
                <div className="flex min-w-0 items-center gap-1.5">
                  <AlertTriangle className="size-3.5 shrink-0" />
                  <span className="truncate">{t("common:image_page.reference_edit_blocked")}</span>
                </div>
                <button
                  type="button"
                  onClick={onClearReferences}
                  className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[0.6875rem] font-medium transition-colors hover:bg-amber-500/25"
                >
                  {t("common:image_page.clear_references")}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 自适应提示词编辑区 */}
        <textarea
          ref={(node) => {
            internalTextareaRef.current = node;
            if (textareaRef && "current" in textareaRef) {
              textareaRef.current = node;
            }
          }}
          rows={2}
          value={prompt}
          onChange={(e) => {
            onPromptChange(e.target.value);
            if (!e.target.value.trim()) {
              setPreOptimizePrompt(null);
            }
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              if (canSubmit) {
                onSubmit();
              }
            }
          }}
          onPaste={(e) => {
            const items = Array.from(e.clipboardData?.items ?? []);
            const imageFiles = items
              .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
              .map((it) => it.getAsFile())
              .filter((f): f is File => f !== null);
            if (imageFiles.length > 0) {
              e.preventDefault();
              void onUploadFiles(imageFiles);
            }
          }}
          placeholder={
            hasReferences
              ? t("common:image_page.prompt_edit_placeholder")
              : t("common:image_page.prompt_placeholder")
          }
          className="max-h-44 min-h-[52px] w-full resize-none border-0 bg-transparent px-0.5 py-0.5 text-[0.9375rem] leading-relaxed text-[var(--ds-text-primary)] placeholder:text-[var(--ds-text-tertiary)] focus:outline-none"
        />

        {/* 底部操控工具栏 */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
          {/* 左簇：+参考图 / 模型选择 / 参数浮窗 */}
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <Popover open={refPopoverOpen} onOpenChange={setRefPopoverOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("common:image_page.reference_image")}
                  className={cn(
                    "toolbar-btn h-8 gap-1 rounded-full px-2.5 text-xs transition-colors",
                    hasReferences
                      ? "bg-[var(--ds-on-surface)] font-medium text-[var(--ds-text-primary)]"
                      : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  <HairlinePlusIcon className="size-3.5" />
                  <span>{t("common:image_page.reference_image")}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" side="top" className="w-76 space-y-3 p-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setRefPopoverOpen(false);
                    fileInputRef.current?.click();
                  }}
                  className="w-full justify-start gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] px-3 text-xs hover:bg-[var(--ds-on-surface-hover)]"
                >
                  <FolderOpen className="size-3.5 text-[var(--ds-icon)]" />
                  <span>{t("common:image_page.reference_upload_local")}</span>
                </Button>

                {/* 图片 URL 直链导入 */}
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

                {/* 从近期作品一键选为参考图 */}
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
                            setRefPopoverOpen(false);
                          }}
                          title={art.prompt}
                          className="group/recent aspect-square overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)] transition-transform hover:scale-[1.03]"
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

            <ImageModelPicker
              models={models}
              selectedModel={selectedModel}
              onSelectModel={onSelectModel}
            />

            <StudioParamsPopover
              capability={capability}
              params={params}
              count={count}
              onPatchParams={onPatchParams}
              onChangeCount={onChangeCount}
              onReset={onResetParams}
            />
          </div>

          {/* 右簇：历史提示词抽屉 + AI 提示词润色（含一键撤销） + 非阻塞主发送按钮 */}
          <div className="flex items-center gap-1.5">
            {recentArtworks.length > 0 ? (
              <Popover
                open={historyOpen}
                onOpenChange={(open) => {
                  setHistoryOpen(open);
                  if (!open) setHistoryQuery("");
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("common:image_page.prompt_history")}
                    className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                  >
                    <History className="size-4" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" side="top" className="w-88 space-y-2 p-2.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-xs font-medium text-[var(--ds-text-primary)]">
                      {t("common:image_page.prompt_history")}
                    </span>
                  </div>
                  <div className="relative">
                    <OpticalSearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--ds-icon)]" />
                    <Input
                      value={historyQuery}
                      onChange={(e) => setHistoryQuery(e.target.value)}
                      placeholder={t("common:image_page.prompt_history_search")}
                      className="h-8 border-0 bg-[var(--ds-surface-300)] pl-7 text-xs shadow-none focus-visible:ring-1"
                    />
                  </div>
                  <ScrollArea data-studio-scroll="" className="max-h-72">
                    {uniqueHistoryPrompts.length === 0 ? (
                      <div className="py-6 text-center text-xs text-[var(--ds-text-tertiary)]">
                        {t("common:image_page.prompt_history_empty")}
                      </div>
                    ) : (
                      <div className="space-y-1 pr-1">
                        {uniqueHistoryPrompts.map((entry) => (
                          <div
                            key={entry.id}
                            className="group/hp relative flex items-start gap-2 rounded-[var(--ds-radius-md)] p-2 transition-colors hover:bg-[var(--ds-on-surface)]"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                onPromptChange(entry.prompt);
                                setHistoryOpen(false);
                                requestAnimationFrame(() => resolvedTextareaRef.current?.focus());
                              }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="line-clamp-3 text-xs leading-relaxed break-words text-[var(--ds-text-primary)]">
                                {entry.prompt}
                              </div>
                              <div className="mt-1 text-[0.6875rem] text-[var(--ds-text-tertiary)]">
                                {entry.model}
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void navigator.clipboard.writeText(entry.prompt);
                                toast.success(t("common:image_page.prompt_copied"));
                              }}
                              title={t("common:image_page.copy_prompt")}
                              aria-label={t("common:image_page.copy_prompt")}
                              className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ds-text-tertiary)] opacity-0 transition-opacity group-hover/hp:opacity-100 hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
                            >
                              <Copy className="size-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </ScrollArea>
                </PopoverContent>
              </Popover>
            ) : null}

            {preOptimizePrompt !== null ? (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={() => {
                  onPromptChange(preOptimizePrompt);
                  setPreOptimizePrompt(null);
                }}
                className="h-8 gap-1 rounded-full px-2.5 text-xs text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <Undo2 className="size-3.5" />
                <span>{t("common:image_page.undo_optimize")}</span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!prompt.trim() || optimizing}
              title={
                optimizing
                  ? t("common:image_page.optimizing_prompt")
                  : t("common:image_page.optimize_prompt")
              }
              aria-label={t("common:image_page.optimize_prompt")}
              onClick={() => void handleOptimizePrompt()}
              className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              {optimizing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <PromptSparkleIcon className="size-4" />
              )}
            </Button>

            <Button
              type="button"
              size="sm"
              disabled={!canSubmit}
              onClick={onSubmit}
              className="h-8 gap-1.5 rounded-full bg-[var(--ds-brand-primary)] px-3.5 text-xs font-medium text-[var(--ds-brand-primary-text)] shadow-xs transition-transform hover:opacity-92 active:scale-[0.98] disabled:opacity-35"
            >
              {hasReferences ? (
                <WandSparkles className="size-3.5" />
              ) : (
                <SendArrowUpIcon className="size-3.5" />
              )}
              <span>
                {hasReferences
                  ? t("common:image_page.edit")
                  : t("common:image_page.generate")}
              </span>
            </Button>
          </div>
        </div>
      </div>

      <div className="mt-1.5 text-center text-[0.6875rem] text-[var(--ds-text-tertiary)] select-none">
        {t("common:image_page.composer_shortcut_hint")}
      </div>
    </div>
  );
}
