import * as React from "react";
import {
  Check,
  Copy,
  Download,
  ImageOff,
  LoaderCircle,
  RefreshCw,
  Settings2,
  Sparkles,
  WandSparkles,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInRouterContext, useNavigate } from "react-router";
import { toast } from "sonner";

import {
  aspectRatioNumericValue,
  isImageCapableModel,
  normalizeImageAspectRatio,
} from "@server/media/image-capabilities";
import {
  parseGenerateImageToolInput,
  parseGenerateImageToolOutput,
} from "@server/tools/generate-image-contract";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import { WaterRippleWaitingFrame } from "~/components/image-studio/water-ripple-surface";
import { openSettings } from "~/components/settings/settings-link";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { copyTextToClipboard } from "~/lib/clipboard";
import { getModelDisplayName } from "~/lib/display";
import { extractErrorMessage } from "~/lib/error";
import { resolveFileUrl } from "~/lib/files";
import { fileExtensionFromMime } from "~/lib/image-download";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { useSettingsStore } from "~/stores";
import { useImageStudioStore } from "~/stores/image-studio-store";
import type { ToolPart as UIToolPart } from "~/types";

interface AvailableImageModelItem {
  id: string;
  modelId: string;
  displayName: string;
  providerName: string;
}

async function downloadArtworkUrl(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = `rikkahub-image-${Date.now()}.${fileExtensionFromMime(blob.type)}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function RouterAwareNavigateActions({
  mode,
  rawImageUrl,
  prompt,
  aspectRatio,
  onBeforeNavigate,
}: {
  mode: "edit-image" | "prefill-prompt" | "open-settings";
  rawImageUrl?: string;
  prompt?: string;
  aspectRatio?: string;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation("message");
  const navigate = useNavigate();
  const [busy, setBusy] = React.useState(false);

  if (mode === "open-settings") {
    return (
      <Button
        type="button"
        variant="secondary"
        size="compact"
        onClick={() => {
          onBeforeNavigate?.();
          openSettings(navigate, "?section=models&sub=default-models");
        }}
      >
        <Settings2 className="size-3.5" />
        <span>{t("tool_part.image_open_settings")}</span>
      </Button>
    );
  }

  if (mode === "prefill-prompt") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="compact"
        onClick={() => {
          const store = useImageStudioStore.getState();
          store.startNewBlankCanvas();
          store.setPrimaryMode("studio");
          if (prompt) store.setPrompt(prompt);
          if (aspectRatio) {
            const ratio = normalizeImageAspectRatio(aspectRatio);
            store.setParams((prev) => ({ ...prev, aspectRatio: ratio }));
          }
          onBeforeNavigate?.();
          navigate("/images");
        }}
      >
        <WandSparkles className="size-3.5" />
        <span>{t("tool_part.image_open_prompt_in_studio")}</span>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      disabled={busy || !rawImageUrl}
      onClick={async (e) => {
        e.stopPropagation();
        if (busy || !rawImageUrl) return;
        setBusy(true);
        try {
          await useImageStudioStore.getState().openExternalImageInStudio(rawImageUrl);
          onBeforeNavigate?.();
          navigate("/images");
        } catch (err) {
          toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
        } finally {
          setBusy(false);
        }
      }}
      className="h-7 gap-1.5 px-2 text-xs text-white hover:bg-white/15 hover:text-white"
    >
      {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <WandSparkles className="size-3.5" />}
      <span>{t("common:image_page.open_in_studio")}</span>
    </Button>
  );
}

export interface GenerateImageToolCardProps {
  tool: UIToolPart;
  loading?: boolean;
  conversationId?: string;
  activeChatModelId?: string | null;
  messageCreatedAt?: string;
  settingsOverride?: import("~/types").Settings | null;
}

export const GenerateImageToolCard = React.memo(function GenerateImageToolCard({
  tool,
  loading = false,
  conversationId,
  activeChatModelId,
  messageCreatedAt,
  settingsOverride,
}: GenerateImageToolCardProps) {
  const { t } = useTranslation("message");
  const inRouter = useInRouterContext();
  const storeSettings = useSettingsStore((s) => s.settings);
  const settings = settingsOverride !== undefined ? settingsOverride : storeSettings;

  const [localOutput, setLocalOutput] = React.useState<UIToolPart["output"] | null>(null);
  const [isRetrying, setIsRetrying] = React.useState(false);
  const [retryingStartedAt, setRetryingStartedAt] = React.useState<string | undefined>(undefined);
  const [selectedSetupModelId, setSelectedSetupModelId] = React.useState<string>("");
  const [copiedPrompt, setCopiedPrompt] = React.useState(false);
  const [previewUrl, setPreviewUrl] = React.useState<string | null>(null);
  const [previewRawUrl, setPreviewRawUrl] = React.useState<string | null>(null);
  const [loadedUrls, setLoadedUrls] = React.useState<Record<string, boolean>>({});
  const [emergeActive, setEmergeActive] = React.useState(false);

  React.useEffect(() => {
    if (localOutput && tool.output.some((p) => p.type === "image")) {
      setLocalOutput(null);
    }
  }, [localOutput, tool.output]);

  const effectiveOutput = localOutput ?? tool.output;
  const parsedInput = React.useMemo(() => parseGenerateImageToolInput(tool.input), [tool.input]);
  const parsedOutput = React.useMemo(
    () => parseGenerateImageToolOutput(effectiveOutput),
    [effectiveOutput],
  );

  const availableImageModels = React.useMemo<AvailableImageModelItem[]>(() => {
    const list: AvailableImageModelItem[] = [];
    for (const provider of settings?.providers ?? []) {
      if (provider.enabled === false) continue;
      for (const m of provider.models ?? []) {
        if (!isImageCapableModel(m, provider)) continue;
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

  const effectiveSelectedModelId = React.useMemo(() => {
    if (
      selectedSetupModelId &&
      availableImageModels.some((m) => m.id === selectedSetupModelId)
    ) {
      return selectedSetupModelId;
    }
    return availableImageModels[0]?.id ?? "";
  }, [availableImageModels, selectedSetupModelId]);

  const activeGeneratingModel = React.useMemo(() => {
    if (isRetrying && effectiveSelectedModelId) {
      const picked = availableImageModels.find((m) => m.id === effectiveSelectedModelId);
      if (picked) return picked;
    }
    const sceneId = settings?.imageGenerationModelId?.trim() || "";
    if (sceneId) {
      const sceneMatch = availableImageModels.find((m) => m.id === sceneId);
      if (sceneMatch) return sceneMatch;
    }
    const chatCandidate = activeChatModelId?.trim() || settings?.chatModelId?.trim() || "";
    if (chatCandidate) {
      const chatMatch = availableImageModels.find((m) => m.id === chatCandidate);
      if (chatMatch) return chatMatch;
    }
    return null;
  }, [
    activeChatModelId,
    availableImageModels,
    effectiveSelectedModelId,
    isRetrying,
    settings?.chatModelId,
    settings?.imageGenerationModelId,
  ]);

  const isRunning = (loading && effectiveOutput.length === 0) || isRetrying;
  const wasRunningRef = React.useRef(isRunning);
  React.useEffect(() => {
    if (wasRunningRef.current && !isRunning && parsedOutput.imageEntries.length > 0) {
      setEmergeActive(true);
    }
    wasRunningRef.current = isRunning;
  }, [isRunning, parsedOutput.imageEntries.length]);

  const aspectRatio = normalizeImageAspectRatio(
    (parsedOutput.payload && "aspect_ratio" in parsedOutput.payload
      ? parsedOutput.payload.aspect_ratio
      : undefined) ?? parsedInput.aspectRatio,
  );
  const aspectRatioNum = aspectRatioNumericValue(aspectRatio);
  const effectivePrompt =
    (parsedOutput.payload && "preserved_prompt" in parsedOutput.payload
      ? parsedOutput.payload.preserved_prompt
      : undefined) || parsedInput.prompt;

  const handleCopyPrompt = React.useCallback(async () => {
    if (!effectivePrompt) return;
    await copyTextToClipboard(effectivePrompt);
    setCopiedPrompt(true);
    toast.success(t("tool_part.image_prompt_copied"));
    window.setTimeout(() => setCopiedPrompt(false), COPY_FEEDBACK_MS);
  }, [effectivePrompt, t]);

  const handleInPlaceGenerate = React.useCallback(
    async (setAsDefaultUuid?: string) => {
      if (!conversationId || isRetrying) return;
      setIsRetrying(true);
      setRetryingStartedAt(new Date().toISOString());
      try {
        if (setAsDefaultUuid) {
          patchSettingsLocal({ imageGenerationModelId: setAsDefaultUuid });
        }
        const res = await api.post<{
          status: string;
          output?: UIToolPart["output"];
        }>(`conversations/${encodeURIComponent(conversationId)}/tool-generate-image`, {
          toolCallId: tool.toolCallId,
          ...(setAsDefaultUuid ? { setAsDefaultModelUuid: setAsDefaultUuid } : {}),
        });
        if (Array.isArray(res.output) && res.output.length > 0) {
          setLocalOutput(res.output);
        }
        void useImageStudioStore.getState().refreshStudioData();
      } catch (err) {
        toast.error(extractErrorMessage(err, t("tool_part.image_failed_title")));
      } finally {
        setIsRetrying(false);
        setRetryingStartedAt(undefined);
      }
    },
    [conversationId, isRetrying, tool.toolCallId],
  );

  // 1. 生成中 / 原地补画中：展示 Google 流体水波纹等待画框
  if (isRunning) {
    return (
      <div data-testid="chat-generate-image-waiting" className="my-2 w-full max-w-md">
        <WaterRippleWaitingFrame
          aspectRatioNum={aspectRatioNum}
          aspectRatioLabel={aspectRatio}
          modelLabel={activeGeneratingModel?.displayName || t("tool_part.generate_image_title")}
          providerName={activeGeneratingModel?.providerName}
          prompt={effectivePrompt}
          count={1}
          startedAtIso={retryingStartedAt ?? messageCreatedAt}
          className="max-h-[420px] w-full"
        />
      </div>
    );
  }

  // 2. 生成成功：光学渐显大图 + 右上角统一毛玻璃操作坞 + 底部轻量模型与比例注脚
  if (parsedOutput.imageEntries.length > 0) {
    const succeededModel =
      parsedOutput.payload?.status === "succeeded"
        ? parsedOutput.payload.model
        : typeof parsedOutput.imageEntries[0]?.metadata?.model === "string"
          ? String(parsedOutput.imageEntries[0].metadata.model)
          : t("tool_part.generate_image_title");

    return (
      <>
        <div
          data-testid="chat-generate-image-succeeded"
          className="my-2 flex max-w-md flex-col gap-1.5"
        >
          <div className={cn("grid gap-2", parsedOutput.imageEntries.length > 1 && "grid-cols-2")}>
            {parsedOutput.imageEntries.map((entry, idx) => {
              const resolvedUrl = resolveFileUrl(entry.url);
              const isLoaded = Boolean(loadedUrls[entry.url]);
              return (
                <div
                  key={`${entry.url}-${idx}`}
                  className="group/gen-card relative overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-200)] shadow-[var(--ds-elevation-100)] ring-1 ring-inset ring-[var(--ds-divider)]"
                >
                  {!isLoaded ? (
                    <Skeleton
                      style={{ aspectRatio: `${aspectRatioNum}` }}
                      className="max-h-[420px] w-full rounded-[var(--ds-radius-lg)]"
                    />
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      setPreviewUrl(resolvedUrl);
                      setPreviewRawUrl(entry.url);
                    }}
                    aria-label={t("tool_part.image_preview_title")}
                    className={cn(
                      "block w-full cursor-zoom-in text-left transition-[opacity,filter] duration-150 hover:brightness-[0.98]",
                      isLoaded ? "opacity-100" : "pointer-events-none absolute inset-0 opacity-0",
                      emergeActive && "rk-artwork-emerge",
                    )}
                  >
                    <img
                      src={resolvedUrl}
                      alt={effectivePrompt || t("tool_part.generate_image_title")}
                      onLoad={() =>
                        setLoadedUrls((prev) =>
                          prev[entry.url] ? prev : { ...prev, [entry.url]: true },
                        )
                      }
                      className="max-h-[440px] w-full object-contain"
                    />
                  </button>

                  {isLoaded ? (
                    <div className="pointer-events-none absolute top-2.5 right-2.5 flex items-center gap-0.5 rounded-[var(--ds-radius-md)] bg-black/62 p-1 text-white opacity-0 shadow-[var(--ds-elevation-200)] ring-1 ring-inset ring-white/15 backdrop-blur-md transition-opacity duration-150 group-focus-within/gen-card:pointer-events-auto group-focus-within/gen-card:opacity-100 group-hover/gen-card:pointer-events-auto group-hover/gen-card:opacity-100">
                      {inRouter ? (
                        <RouterAwareNavigateActions mode="edit-image" rawImageUrl={entry.url} />
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t("tool_part.image_download")}
                        aria-label={t("tool_part.image_download")}
                        onClick={(e) => {
                          e.stopPropagation();
                          void downloadArtworkUrl(resolvedUrl).catch((err) =>
                            toast.error(extractErrorMessage(err, t("tool_part.image_download"))),
                          );
                        }}
                        className="size-7 text-white hover:bg-white/15 hover:text-white"
                      >
                        <Download className="size-3.5" />
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-2 px-0.5 text-mini text-[var(--ds-text-tertiary)]">
            <span className="inline-flex min-w-0 items-center gap-1.5 tabular-nums">
              <AIIcon name={succeededModel} role="model" size={13} />
              <span className="truncate">{succeededModel}</span>
              <span aria-hidden="true">·</span>
              <AspectRatioGlyph ratio={aspectRatio} className="size-2.5" />
              <span>{aspectRatio}</span>
            </span>
            {effectivePrompt ? (
              <button
                type="button"
                onClick={() => void handleCopyPrompt()}
                title={effectivePrompt}
                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-mini text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                {copiedPrompt ? <Check className="size-3" /> : <Copy className="size-3" />}
                <span>{t("tool_part.image_copy_prompt")}</span>
              </button>
            ) : null}
          </div>
        </div>

        <Dialog
          open={Boolean(previewUrl)}
          onOpenChange={(open) => {
            if (!open) {
              setPreviewUrl(null);
              setPreviewRawUrl(null);
            }
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="max-h-[92vh] max-w-[92vw] border-0 bg-[var(--ds-surface-elevated)]/95 p-0 shadow-2xl backdrop-blur-xl"
          >
            <DialogTitle className="sr-only">{t("tool_part.image_preview_title")}</DialogTitle>
            <div className="flex items-center justify-between gap-3 border-b border-[var(--ds-divider)] px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--ds-text-secondary)]">
                <AIIcon name={succeededModel} role="model" size={15} />
                <span className="truncate font-medium text-[var(--ds-text-primary)]">
                  {succeededModel}
                </span>
                <span aria-hidden="true" className="text-[var(--ds-text-tertiary)]">
                  ·
                </span>
                <span className="tabular-nums">{aspectRatio}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {inRouter && previewRawUrl ? (
                  <PreviewOpenInStudioAction
                    rawUrl={previewRawUrl}
                    onDone={() => {
                      setPreviewUrl(null);
                      setPreviewRawUrl(null);
                    }}
                  />
                ) : null}
                {previewUrl ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    title={t("tool_part.image_download")}
                    aria-label={t("tool_part.image_download")}
                    onClick={() => {
                      void downloadArtworkUrl(previewUrl).catch((err) =>
                        toast.error(extractErrorMessage(err, t("tool_part.image_download"))),
                      );
                    }}
                  >
                    <Download className="size-4" />
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => {
                    setPreviewUrl(null);
                    setPreviewRawUrl(null);
                  }}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </div>
            <div className="flex max-h-[calc(92vh-52px)] items-center justify-center overflow-auto bg-black/5 p-4 dark:bg-black/30">
              {previewUrl ? (
                <img
                  src={previewUrl}
                  alt={effectivePrompt || t("tool_part.image_preview_title")}
                  className="max-h-[calc(92vh-80px)] max-w-full rounded-[var(--ds-radius-md)] object-contain"
                />
              ) : null}
            </div>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  // 3. 未配置默认生图模型 (status: "skipped")：克制内联快捷选模型 & 原地出图卡片
  if (parsedOutput.payload?.status === "skipped") {
    const hasModels = availableImageModels.length > 0;
    return (
      <div
        data-testid="chat-generate-image-unconfigured"
        className="my-2 max-w-md rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-3.5 shadow-[var(--ds-elevation-100)] ring-1 ring-inset ring-[var(--ds-divider)]"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] text-[var(--ds-brand-primary)]">
              <WandSparkles className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="text-compact font-medium text-[var(--ds-text-primary)]">
                {t("tool_part.image_unconfigured_title")}
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
                {hasModels
                  ? t("tool_part.image_unconfigured_desc")
                  : t("tool_part.image_unconfigured_no_model_desc")}
              </p>
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-2 py-0.5 text-mini tabular-nums text-[var(--ds-text-secondary)]">
            <AspectRatioGlyph ratio={aspectRatio} className="size-2.5" />
            <span>{aspectRatio}</span>
          </span>
        </div>

        {effectivePrompt ? (
          <div className="mt-2.5 flex items-start justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2">
            <p className="line-clamp-2 min-w-0 flex-1 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {effectivePrompt}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title={t("tool_part.image_copy_prompt")}
              aria-label={t("tool_part.image_copy_prompt")}
              onClick={() => void handleCopyPrompt()}
              className="shrink-0 text-[var(--ds-icon)]"
            >
              {copiedPrompt ? <Check className="size-3" /> : <Copy className="size-3" />}
            </Button>
          </div>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {hasModels && conversationId ? (
            <>
              <div className="min-w-44 flex-1">
                <Select value={effectiveSelectedModelId} onValueChange={setSelectedSetupModelId}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder={t("tool_part.image_select_model_placeholder")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableImageModels.map((item) => (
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
                disabled={!effectiveSelectedModelId}
                onClick={() => void handleInPlaceGenerate(effectiveSelectedModelId)}
              >
                <Sparkles className="size-3.5" />
                <span>{t("tool_part.image_set_default_and_generate")}</span>
              </Button>
            </>
          ) : inRouter ? (
            <RouterAwareNavigateActions mode="open-settings" />
          ) : null}

          {inRouter ? (
            <RouterAwareNavigateActions
              mode="prefill-prompt"
              prompt={effectivePrompt}
              aspectRatio={aspectRatio}
            />
          ) : null}
        </div>
      </div>
    );
  }

  // 4. 上游接口报错或中断未完成：安静克制的原地重试卡片（不闪红报警、不打断阅读心流）
  const errorMessage =
    parsedOutput.payload?.status === "failed"
      ? parsedOutput.payload.error
      : parsedOutput.legacyError || t("tool_part.not_executed");

  return (
    <div
      data-testid="chat-generate-image-failed"
      className="my-2 max-w-md rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-3.5 shadow-[var(--ds-elevation-100)] ring-1 ring-inset ring-[var(--ds-divider)]"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-[var(--ds-radius-md)] bg-[var(--ds-warning-bg)] text-[var(--ds-warning)]">
            <ImageOff className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="text-compact font-medium text-[var(--ds-text-primary)]">
              {t("tool_part.image_failed_title")}
            </div>
            <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {errorMessage}
            </p>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-2 py-0.5 text-mini tabular-nums text-[var(--ds-text-secondary)]">
          <AspectRatioGlyph ratio={aspectRatio} className="size-2.5" />
          <span>{aspectRatio}</span>
        </span>
      </div>

      {effectivePrompt ? (
        <div className="mt-2.5 flex items-start justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2">
          <p className="line-clamp-2 min-w-0 flex-1 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
            {effectivePrompt}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title={t("tool_part.image_copy_prompt")}
            aria-label={t("tool_part.image_copy_prompt")}
            onClick={() => void handleCopyPrompt()}
            className="shrink-0 text-[var(--ds-icon)]"
          >
            {copiedPrompt ? <Check className="size-3" /> : <Copy className="size-3" />}
          </Button>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {conversationId ? (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            onClick={() => void handleInPlaceGenerate()}
          >
            <RefreshCw className="size-3.5" />
            <span>{t("tool_part.image_retry_now")}</span>
          </Button>
        ) : null}
        {inRouter ? (
          <RouterAwareNavigateActions
            mode="prefill-prompt"
            prompt={effectivePrompt}
            aspectRatio={aspectRatio}
          />
        ) : null}
      </div>
    </div>
  );
});

function PreviewOpenInStudioAction({
  rawUrl,
  onDone,
}: {
  rawUrl: string;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [busy, setBusy] = React.useState(false);
  return (
    <Button
      type="button"
      variant="secondary"
      size="compact"
      disabled={busy}
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        try {
          await useImageStudioStore.getState().openExternalImageInStudio(rawUrl);
          onDone();
          navigate("/images");
        } catch (err) {
          toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <WandSparkles className="size-3.5" />}
      <span>{t("common:image_page.open_in_studio")}</span>
    </Button>
  );
}
