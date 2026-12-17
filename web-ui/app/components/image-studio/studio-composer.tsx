import * as React from "react";
import {
  AlertTriangle,
  Copy,
  Eraser,
  FolderOpen,
  History,
  Link2,
  Loader2,
  Paintbrush,
  Undo2,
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
  PromptSparkleIcon,
  SendArrowUpIcon,
} from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SearchInput } from "~/components/ui/search-input";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";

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
  inspectorVisible = true,
  onUploadFiles,
  onAddRecentArtworkAsReference,
  onImportReferenceUrl,
  onRemoveReference,
  onClearReferences,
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
  /** 当左侧专业参数面板折叠或窄屏隐藏时，底部指令栏自动补位紧凑模型/参数/参考图触发器。 */
  inspectorVisible?: boolean;
  onUploadFiles: (files: File[] | FileList) => Promise<void>;
  onAddRecentArtworkAsReference: (artwork: GeneratedImage) => void;
  onImportReferenceUrl: (url: string) => Promise<void>;
  onRemoveReference: (id: number) => void;
  onClearReferences: () => void;
  onClearMask: () => void;
  onSubmit: () => void;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useTranslation();
  const sendOnEnter = useSettingsStore((s) => s.settings?.displaySetting.sendOnEnter ?? true);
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

  React.useLayoutEffect(() => {
    const el = resolvedTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(148, Math.max(46, el.scrollHeight));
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
    <div className="mx-auto w-full max-w-3xl px-4 pt-1 pb-3">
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

      {/* 与主对话页 ChatInput 1:1 同源光学浮起输入框材质 */}
      <div className="chat-input-box relative flex flex-col rounded-[var(--ds-chat-composer-radius)] bg-[var(--ds-chat-composer-surface)] px-3.5 pt-2.5 pb-2 transition-shadow">
        {maskAsset ? (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] px-2.5 py-1.5 text-xs text-[var(--ds-text-primary)]">
            <span className="flex min-w-0 items-center gap-1.5">
              <Paintbrush className="size-3.5 shrink-0 text-[var(--ds-brand-primary)]" />
              <span className="truncate">{t("common:image_page.inpaint_active_hint")}</span>
            </span>
            <button
              type="button"
              onClick={onClearMask}
              className="shrink-0 text-xs text-[var(--ds-text-secondary)] transition-colors hover:text-[var(--ds-text-primary)]"
            >
              {t("common:image_page.clear_mask")}
            </button>
          </div>
        ) : !inspectorVisible && (hasReferences || editBlocked || missingRequiredReference) ? (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ds-divider)] pb-2">
            {editBlocked ? (
              <div className="flex w-full items-center justify-between gap-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-warning-bg)] px-2.5 py-1.5 text-xs text-[var(--ds-warning)]">
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  <AlertTriangle className="size-3.5 shrink-0" />
                  <span className="truncate">{t("common:image_page.reference_edit_blocked")}</span>
                </span>
                <button
                  type="button"
                  onClick={onClearReferences}
                  className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
                >
                  {t("common:image_page.clear_references")}
                </button>
              </div>
            ) : missingRequiredReference ? (
              <div className="flex w-full items-center justify-between gap-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-warning-bg)] px-2.5 py-1.5 text-xs text-[var(--ds-warning)]">
                <span className="truncate">{t("common:image_page.reference_required_for_model")}</span>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
                >
                  {t("common:image_page.add_reference_now")}
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {referenceImages.map((item) => (
                  <div
                    key={item.id}
                    className="group/ref relative size-10 overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-300)] shadow-[var(--ds-input-shadow)]"
                  >
                    <img
                      src={appendWebAuthQuery(item.url)}
                      alt={item.fileName}
                      className="size-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() => onRemoveReference(item.id)}
                      aria-label={t("common:image_page.remove_image")}
                      className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-[var(--ds-radius-sm)] bg-black/60 text-white"
                    >
                      <X className="size-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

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
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            const isModEnter = e.ctrlKey || e.metaKey;
            const shouldSubmit = isModEnter || (sendOnEnter ? !e.shiftKey : e.shiftKey);
            if (!shouldSubmit) return;
            e.preventDefault();
            if (canSubmit) {
              onSubmit();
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
          className="max-h-36 min-h-[46px] w-full resize-none border-0 bg-transparent px-0.5 py-0.5 text-sm leading-relaxed text-[var(--ds-text-primary)] placeholder:text-[var(--ds-text-tertiary)] focus:outline-none"
        />

        {/* 底部工具行：与主对话输入框左下/右下图标按钮完全对齐（常态透明无底色，消除多余胶囊感） */}
        <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-0.5">
            {capability.canEdit ? (
              <Popover open={refPopoverOpen} onOpenChange={setRefPopoverOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("common:image_page.reference_image")}
                    className={cn(
                      "toolbar-btn size-8",
                      hasReferences
                        ? "text-[var(--ds-brand-primary)]"
                        : "text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]",
                    )}
                  >
                    <HairlinePlusIcon className="size-4" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" side="top" className="w-72 space-y-3 p-3">
                  <Button
                    type="button"
                    variant="tertiary"
                    size="sm"
                    onClick={() => {
                      setRefPopoverOpen(false);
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
                              setRefPopoverOpen(false);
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

            <div className={cn("flex items-center gap-0.5", inspectorVisible && "lg:hidden")}>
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
          </div>

          {/* 右簇：清空 + 历史提示词 + AI 润色 + 与主对话完全同款圆形上箭头发送钮 */}
          <div className="flex items-center gap-0.5">
            {prompt.trim() ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={t("common:image_page.clear_prompt")}
                aria-label={t("common:image_page.clear_prompt")}
                onClick={() => {
                  onPromptChange("");
                  setPreOptimizePrompt(null);
                  requestAnimationFrame(() => resolvedTextareaRef.current?.focus());
                }}
                className="toolbar-btn size-8 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              >
                <Eraser className="size-3.5" />
              </Button>
            ) : null}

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
                    className="toolbar-btn size-8 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                  >
                    <History className="size-4" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" side="top" className="w-88 space-y-2 p-2.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-compact font-medium text-[var(--ds-text-primary)]">
                      {t("common:image_page.prompt_history")}
                    </span>
                  </div>
                  <SearchInput
                    value={historyQuery}
                    onValueChange={setHistoryQuery}
                    clearLabel={t("common:image_page.cancel")}
                    placeholder={t("common:image_page.prompt_history_search")}
                  />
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
                              <div className="mt-1 text-mini text-[var(--ds-text-tertiary)]">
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
                              className="flex size-6 shrink-0 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-tertiary)] opacity-0 transition-opacity group-hover/hp:opacity-100 hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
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
                size="icon-sm"
                title={t("common:image_page.undo_optimize")}
                aria-label={t("common:image_page.undo_optimize")}
                onClick={() => {
                  onPromptChange(preOptimizePrompt);
                  setPreOptimizePrompt(null);
                }}
                className="toolbar-btn size-8 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              >
                <Undo2 className="size-3.5" />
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
              className="toolbar-btn size-8 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
            >
              {optimizing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <PromptSparkleIcon className="size-4" />
              )}
            </Button>

            {/* 与主对话页输入框右下角完全一致的 32px 发送圆钮 */}
            <Button
              type="button"
              size="icon-sm"
              disabled={!canSubmit}
              onClick={onSubmit}
              title={
                hasReferences
                  ? t("common:image_page.edit")
                  : t("common:image_page.generate")
              }
              aria-label={
                hasReferences
                  ? t("common:image_page.edit")
                  : t("common:image_page.generate")
              }
              className="ml-0.5 size-8 rounded-full bg-[var(--ds-action-primary)] text-[var(--ds-action-primary-text)] shadow-xs disabled:opacity-30"
            >
              <SendArrowUpIcon className="size-4" />
            </Button>
          </div>
        </div>
      </div>

      <div className="mt-1.5 text-center text-mini text-[var(--ds-composer-hint-text)] select-none">
        {t(
          sendOnEnter
            ? "common:image_page.composer_shortcut_enter_hint"
            : "common:image_page.composer_shortcut_shift_hint",
        )}
      </div>
    </div>
  );
}
