// 对话内联生图工具卡片(generate_image):生成中水波纹画框 / 出图 / 待配置 / 待重试 四态。
// 数据契约与模型解析口径均与服务端同源(@server/tools/generate-image-contract、@server/media/image-capabilities)。

import * as React from "react";
import { Check, Copy, Download, ImageOff, RefreshCw, Settings2, Sparkles, WandSparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInRouterContext, useNavigate } from "react-router";
import { toast } from "sonner";

import {
  aspectRatioNumericValue,
  isImageCapableModel,
  normalizeImageAspectRatio,
  pickImageGenerationModel,
  type ImageAspectRatio,
} from "@server/media/image-capabilities";
import { parseGenerateImageToolInput, parseGenerateImageToolOutput } from "@server/tools/generate-image-contract";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import { WaterRippleWaitingFrame } from "~/components/image-studio/water-ripple-surface";
import { openSettings } from "~/components/settings/settings-link";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { COPY_FEEDBACK_MS } from "~/components/ui/copy-button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { copyTextToClipboard } from "~/lib/clipboard";
import { isImageUrlDecoded, markImageUrlDecoded } from "~/lib/decoded-image-cache";
import { getModelDisplayName } from "~/lib/display";
import { extractErrorMessage } from "~/lib/error";
import { resolveFileUrl } from "~/lib/files";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { useSettingsStore } from "~/stores";
import { useImageStudioStore } from "~/stores/image-studio-store";
import { openSettingsDialog } from "~/stores/settings-dialog-store";
import type { Settings, ToolPart as UIToolPart } from "~/types";

import {
  ChatImagePreviewDialog,
  downloadChatImage,
  OpenInStudioButton,
  type ChatImagePreviewItem,
} from "./chat-image-viewer";

interface ImageModelOption {
  id: string;
  modelId: string;
  displayName: string;
  providerName: string;
}

export interface GenerateImageToolCardProps {
  tool: UIToolPart;
  /** 所在消息是否仍在生成(决定「生成中」画框,并在回复结束前禁用原地重试——与服务端 409 规则一致)。 */
  messageGenerating?: boolean;
  conversationId?: string;
  activeChatModelId?: string | null;
  messageCreatedAt?: string;
  settingsOverride?: Settings | null;
}

export const GenerateImageToolCard = React.memo(function GenerateImageToolCard({
  tool,
  messageGenerating = false,
  conversationId,
  activeChatModelId,
  messageCreatedAt,
  settingsOverride,
}: GenerateImageToolCardProps) {
  const { t } = useTranslation("message");
  const storeSettings = useSettingsStore((s) => s.settings);
  const settings = settingsOverride !== undefined ? settingsOverride : storeSettings;

  const [localOutput, setLocalOutput] = React.useState<UIToolPart["output"] | null>(null);
  const [retryStartedAt, setRetryStartedAt] = React.useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = React.useState("");
  const retryInFlightRef = React.useRef(false);
  const prevServerOutputRef = React.useRef(tool.output);

  // toolCallId 切换或服务端推送了新的权威输出后，丢弃本地临时结果。
  React.useEffect(() => {
    setLocalOutput(null);
    prevServerOutputRef.current = tool.output;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool.toolCallId]);

  React.useEffect(() => {
    if (prevServerOutputRef.current !== tool.output) {
      prevServerOutputRef.current = tool.output;
      if (localOutput) setLocalOutput(null);
    }
  }, [localOutput, tool.output]);

  const output = localOutput ?? tool.output;
  const input = React.useMemo(() => parseGenerateImageToolInput(tool.input), [tool.input]);
  const parsed = React.useMemo(() => parseGenerateImageToolOutput(output), [output]);
  const payload = parsed.payload;

  const modelOptions = React.useMemo<ImageModelOption[]>(() => {
    const list: ImageModelOption[] = [];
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
  const effectiveSelectedId = modelOptions.some((m) => m.id === selectedModelId)
    ? selectedModelId
    : (modelOptions[0]?.id ?? "");

  const isRetrying = retryStartedAt !== null;
  const isRunning = (messageGenerating && output.length === 0) || isRetrying;
  // 从「生成中」切到「已出图」的那一刻播放一次光学渐显(实时出图与原地重试同理);历史消息打开时不播放。
  const [emerge, setEmerge] = React.useState(false);
  const wasRunningRef = React.useRef(isRunning);
  React.useEffect(() => {
    if (wasRunningRef.current && !isRunning && parsed.imageEntries.length > 0) setEmerge(true);
    wasRunningRef.current = isRunning;
  }, [isRunning, parsed.imageEntries.length]);
  const aspectRatio = normalizeImageAspectRatio(
    (payload && "aspect_ratio" in payload ? payload.aspect_ratio : undefined) ?? input.aspectRatio,
  );
  const prompt = (payload && "preserved_prompt" in payload ? payload.preserved_prompt : "") || input.prompt;

  const generate = React.useCallback(
    async (setAsDefaultModelUuid?: string) => {
      if (!conversationId || isRetrying || retryInFlightRef.current) return;
      retryInFlightRef.current = true;
      setRetryStartedAt(new Date().toISOString());
      const prevSceneModelId = settings?.imageGenerationModelId ?? "";
      try {
        if (setAsDefaultModelUuid) patchSettingsLocal({ imageGenerationModelId: setAsDefaultModelUuid });
        // 慢模型(高质量 gpt-image、异步轮询型供应商)常超过 30s:不设客户端超时,断连即中止上游。
        const res = await api.post<{ status: string; output?: UIToolPart["output"] }>(
          `conversations/${encodeURIComponent(conversationId)}/tool-generate-image`,
          { toolCallId: tool.toolCallId, ...(setAsDefaultModelUuid ? { setAsDefaultModelUuid } : {}) },
          { timeout: false },
        );
        if (Array.isArray(res.output) && res.output.length > 0) setLocalOutput(res.output);
        void useImageStudioStore.getState().refreshStudioData();
      } catch (err) {
        if (setAsDefaultModelUuid) patchSettingsLocal({ imageGenerationModelId: prevSceneModelId });
        toast.error(extractErrorMessage(err, t("tool_part.image_failed_title")));
      } finally {
        retryInFlightRef.current = false;
        setRetryStartedAt(null);
      }
    },
    [conversationId, isRetrying, settings?.imageGenerationModelId, t, tool.toolCallId],
  );

  if (isRunning) {
    const picked = settings
      ? pickImageGenerationModel(settings.providers ?? [], {
          overrideModelId: isRetrying && payload?.status === "skipped" ? effectiveSelectedId : undefined,
          sceneModelId: settings.imageGenerationModelId,
          fallbackChatModelId: activeChatModelId || settings.chatModelId,
        })
      : null;
    const toolStartedAt = typeof tool.metadata?.toolStartedAt === "string" ? tool.metadata.toolStartedAt : undefined;
    const waitingRatio = aspectRatioNumericValue(aspectRatio);
    return (
      <div
        data-testid="chat-generate-image-waiting"
        style={{ width: `min(100%, ${Math.round(420 * waitingRatio)}px)` }}
        className="my-2 max-w-md"
      >
        <WaterRippleWaitingFrame
          aspectRatioNum={waitingRatio}
          aspectRatioLabel={aspectRatio}
          modelLabel={
            picked ? getModelDisplayName(picked.model.displayName, picked.model.modelId) : t("tool_part.generate_image_title")
          }
          providerName={picked?.provider.name}
          prompt={prompt}
          count={1}
          startedAtIso={retryStartedAt ?? toolStartedAt ?? messageCreatedAt}
          className="w-full"
        />
      </div>
    );
  }

  if (parsed.imageEntries.length > 0) {
    const firstModel = parsed.imageEntries[0]?.metadata?.model;
    const modelName =
      payload?.status === "succeeded"
        ? payload.model
        : typeof firstModel === "string"
          ? firstModel
          : t("tool_part.generate_image_title");
    return (
      <SucceededArtwork
        urls={parsed.imageEntries.map((entry) => entry.url)}
        aspectRatio={aspectRatio}
        prompt={prompt}
        modelName={modelName}
        emerge={emerge}
      />
    );
  }

  const retryBlockedTitle = messageGenerating ? t("tool_part.image_retry_after_reply") : undefined;

  if (payload?.status === "skipped") {
    const hasModels = modelOptions.length > 0;
    return (
      <StatusCard
        testId="chat-generate-image-unconfigured"
        tone="setup"
        title={t("tool_part.image_unconfigured_title")}
        description={hasModels ? t("tool_part.image_unconfigured_desc") : t("tool_part.image_unconfigured_no_model_desc")}
        aspectRatio={aspectRatio}
        prompt={prompt}
      >
        {hasModels && conversationId ? (
          <>
            <div className="min-w-44 flex-1">
              <Select value={effectiveSelectedId} onValueChange={setSelectedModelId}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder={t("tool_part.image_select_model_placeholder")} />
                </SelectTrigger>
                <SelectContent>
                  {modelOptions.map((item) => (
                    <SelectItem key={item.id} value={item.id} className="text-xs">
                      <span className="inline-flex items-center gap-1.5">
                        <AIIcon name={item.modelId || item.displayName} role="model" size={14} />
                        <span className="truncate">{item.displayName}</span>
                        <span className="text-mini text-[var(--ds-text-tertiary)]">· {item.providerName}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="button"
              size="compact"
              disabled={!effectiveSelectedId || messageGenerating}
              title={retryBlockedTitle}
              onClick={() => void generate(effectiveSelectedId)}
            >
              <Sparkles className="size-3.5" />
              <span>{t("tool_part.image_set_default_and_generate")}</span>
            </Button>
          </>
        ) : (
          <OpenSettingsButton />
        )}
        <PrefillStudioButton prompt={prompt} aspectRatio={aspectRatio} />
      </StatusCard>
    );
  }

  return (
    <StatusCard
      testId="chat-generate-image-failed"
      tone="failed"
      title={t("tool_part.image_failed_title")}
      description={payload?.status === "failed" ? payload.error : parsed.legacyError || t("tool_part.not_executed")}
      aspectRatio={aspectRatio}
      prompt={prompt}
    >
      {conversationId ? (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          disabled={messageGenerating}
          title={retryBlockedTitle}
          onClick={() => void generate()}
        >
          <RefreshCw className="size-3.5" />
          <span>{t("tool_part.image_retry_now")}</span>
        </Button>
      ) : null}
      <PrefillStudioButton prompt={prompt} aspectRatio={aspectRatio} />
    </StatusCard>
  );
});

function useCopyPrompt(prompt: string) {
  const { t } = useTranslation("message");
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<number | null>(null);
  React.useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const copy = React.useCallback(async () => {
    if (!prompt) return;
    try {
      await copyTextToClipboard(prompt);
      setCopied(true);
      toast.success(t("tool_part.image_prompt_copied"));
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    } catch {
      /* 剪贴板权限受限时静默忽略 */
    }
  }, [prompt, t]);
  return { copied, copy };
}

function AspectBadge({ ratio }: { ratio: ImageAspectRatio }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-2 py-0.5 text-mini tabular-nums text-[var(--ds-text-secondary)]">
      <AspectRatioGlyph ratio={ratio} className="size-2.5" />
      <span>{ratio}</span>
    </span>
  );
}

/** 待配置 / 待重试共用外壳:克制的状态头 + 保留的提示词 + 操作区。 */
function StatusCard({
  testId,
  tone,
  title,
  description,
  aspectRatio,
  prompt,
  children,
}: {
  testId: string;
  tone: "setup" | "failed";
  title: string;
  description: string;
  aspectRatio: ImageAspectRatio;
  prompt: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation("message");
  const { copied, copy } = useCopyPrompt(prompt);
  return (
    <div
      data-testid={testId}
      className="my-2 max-w-md rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] p-3.5 shadow-[var(--ds-elevation-100)] ring-1 ring-inset ring-[var(--ds-divider)]"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-[var(--ds-radius-md)]",
              tone === "setup"
                ? "bg-[var(--ds-on-surface)] text-[var(--ds-brand-primary)]"
                : "bg-[var(--ds-warning-bg)] text-[var(--ds-warning)]",
            )}
          >
            {tone === "setup" ? <WandSparkles className="size-3.5" /> : <ImageOff className="size-3.5" />}
          </span>
          <div className="min-w-0">
            <div className="text-compact font-medium text-[var(--ds-text-primary)]">{title}</div>
            <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-[var(--ds-text-secondary)]">{description}</p>
          </div>
        </div>
        <AspectBadge ratio={aspectRatio} />
      </div>

      {prompt ? (
        <div className="mt-2.5 flex items-start justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2">
          <p className="line-clamp-2 min-w-0 flex-1 text-xs leading-relaxed text-[var(--ds-text-secondary)]">{prompt}</p>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title={t("tool_part.image_copy_prompt")}
            aria-label={t("tool_part.image_copy_prompt")}
            onClick={() => void copy()}
            className="shrink-0 text-[var(--ds-icon)]"
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          </Button>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

/** 出图成功:光学渐显大图 + 悬浮操作坞 + 底部模型与比例注脚。 */
function SucceededArtwork({
  urls,
  aspectRatio,
  prompt,
  modelName,
  emerge,
}: {
  urls: string[];
  aspectRatio: ImageAspectRatio;
  prompt: string;
  modelName: string;
  /** 从生成中切换到出图时播放一次渐显动画。 */
  emerge: boolean;
}) {
  const { t } = useTranslation("message");
  const { copied, copy } = useCopyPrompt(prompt);
  const [loaded, setLoaded] = React.useState<Record<string, boolean>>({});
  const [broken, setBroken] = React.useState<Record<string, boolean>>({});
  const [previewIndex, setPreviewIndex] = React.useState<number | null>(null);
  const alt = prompt || t("tool_part.generate_image_title");
  const ratioNum = aspectRatioNumericValue(aspectRatio);

  const previewItems = React.useMemo<ChatImagePreviewItem[]>(() => {
    const sharedMeta = (
      <>
        <AIIcon name={modelName} role="model" size={15} />
        <span className="truncate font-medium text-[var(--ds-text-primary)]">{modelName}</span>
        <span aria-hidden="true" className="text-[var(--ds-text-tertiary)]">
          ·
        </span>
        <span className="tabular-nums">{aspectRatio}</span>
      </>
    );
    return urls.map((url) => ({
      rawUrl: url,
      alt,
      prompt,
      aspectRatio,
      meta: sharedMeta,
    }));
  }, [alt, aspectRatio, modelName, prompt, urls]);

  return (
    <>
      <div data-testid="chat-generate-image-succeeded" className="my-2 flex w-fit max-w-md flex-col gap-1.5">
        <div className={cn("grid justify-items-start gap-2", urls.length > 1 && "grid-cols-2")}>
          {urls.map((url, index) => {
            const resolvedUrl = resolveFileUrl(url);
            const alreadyDecoded = isImageUrlDecoded(resolvedUrl);
            const isBroken = Boolean(broken[url]);
            const isLoaded = Boolean(loaded[url]) || alreadyDecoded;
            if (isBroken) {
              return (
                <div
                  key={`${url}-${index}`}
                  className="flex items-center gap-2 rounded-[var(--ds-radius-lg)] bg-[var(--ds-on-surface)] px-3 py-2.5 text-xs text-[var(--ds-text-secondary)]"
                >
                  <ImageOff className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  <span>{t("tool_part.image_failed_title")}</span>
                </div>
              );
            }
            return (
              <div
                key={`${url}-${index}`}
                className="group/gen-card relative w-fit max-w-full overflow-hidden rounded-[var(--ds-radius-lg)]"
              >
                {!isLoaded ? (
                  <Skeleton
                    style={{
                      width: `min(28rem, 100%, ${Math.round(440 * ratioNum)}px)`,
                      aspectRatio: `${ratioNum}`,
                    }}
                    className="rounded-[var(--ds-radius-lg)]"
                  />
                ) : null}
                <button
                  type="button"
                  onClick={() => setPreviewIndex(index)}
                  aria-label={t("tool_part.image_preview_title")}
                    className={cn(
                      "block w-fit max-w-full cursor-zoom-in overflow-hidden rounded-[var(--ds-radius-lg)] text-left transition-[opacity,filter] duration-150 hover:brightness-[0.98]",
                      isLoaded ? "opacity-100" : "pointer-events-none absolute inset-0 opacity-0",
                      emerge && !alreadyDecoded && "rk-artwork-emerge",
                    )}
                  >
                    <img
                      ref={(node) => {
                        if (node && node.complete && node.naturalWidth > 0) {
                          markImageUrlDecoded(resolvedUrl);
                          setLoaded((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
                        }
                      }}
                      src={resolvedUrl}
                      alt={alt}
                      onLoad={() => {
                        markImageUrlDecoded(resolvedUrl);
                        setLoaded((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
                      }}
                      onError={() => setBroken((prev) => (prev[url] ? prev : { ...prev, [url]: true }))}
                      className="block h-auto max-h-[440px] w-auto max-w-full rounded-[var(--ds-radius-lg)]"
                    />
                </button>
                {isLoaded ? (
                  <div className="pointer-events-none absolute top-2.5 right-2.5 flex items-center gap-0.5 rounded-[var(--ds-radius-md)] bg-black/62 p-1 text-white opacity-0 shadow-[var(--ds-elevation-200)] ring-1 ring-inset ring-white/15 backdrop-blur-md transition-opacity duration-150 group-focus-within/gen-card:pointer-events-auto group-focus-within/gen-card:opacity-100 group-hover/gen-card:pointer-events-auto group-hover/gen-card:opacity-100">
                    <OpenInStudioButton
                      rawUrl={url}
                      variant="overlay"
                      prompt={prompt}
                      aspectRatio={aspectRatio}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      title={t("tool_part.image_download")}
                      aria-label={t("tool_part.image_download")}
                      onClick={(event) => {
                        event.stopPropagation();
                        downloadChatImage(url, t("tool_part.image_download"));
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
            <AIIcon name={modelName} role="model" size={13} />
            <span className="truncate">{modelName}</span>
            <span aria-hidden="true">·</span>
            <AspectRatioGlyph ratio={aspectRatio} className="size-2.5" />
            <span>{aspectRatio}</span>
          </span>
          {prompt ? (
            <button
              type="button"
              onClick={() => void copy()}
              title={prompt}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-mini text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              <span>{t("tool_part.image_copy_prompt")}</span>
            </button>
          ) : null}
        </div>
      </div>

      <ChatImagePreviewDialog
        rawUrl={previewIndex !== null ? (urls[previewIndex] ?? null) : null}
        open={previewIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewIndex(null);
        }}
        alt={alt}
        prompt={prompt}
        aspectRatio={aspectRatio}
        items={previewItems}
        activeIndex={previewIndex ?? 0}
        onActiveIndexChange={setPreviewIndex}
      />
    </>
  );
}

function OpenSettingsButton() {
  const { t } = useTranslation("message");
  const inRouter = useInRouterContext();
  if (inRouter) return <OpenSettingsButtonInner />;
  return (
    <Button
      type="button"
      variant="secondary"
      size="compact"
      onClick={() => openSettingsDialog("?section=models&sub=scenes")}
    >
      <Settings2 className="size-3.5" />
      <span>{t("tool_part.image_open_settings")}</span>
    </Button>
  );
}

function OpenSettingsButtonInner() {
  const { t } = useTranslation("message");
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      variant="secondary"
      size="compact"
      onClick={() => openSettings(navigate, "?section=models&sub=scenes")}
    >
      <Settings2 className="size-3.5" />
      <span>{t("tool_part.image_open_settings")}</span>
    </Button>
  );
}

/** 把保留的提示词与比例带进专业画室的空白画布。 */
function PrefillStudioButton(props: { prompt: string; aspectRatio: ImageAspectRatio }) {
  const inRouter = useInRouterContext();
  return inRouter ? <PrefillStudioButtonInner {...props} /> : null;
}

function PrefillStudioButtonInner({ prompt, aspectRatio }: { prompt: string; aspectRatio: ImageAspectRatio }) {
  const { t } = useTranslation("message");
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      onClick={() => {
        const store = useImageStudioStore.getState();
        store.rememberChatPath();
        store.startNewBlankCanvas();
        store.setPrimaryMode("studio");
        if (prompt) store.setPrompt(prompt);
        store.setParams((prev) => ({ ...prev, aspectRatio }));
        navigate("/images");
      }}
    >
      <WandSparkles className="size-3.5" />
      <span>{t("tool_part.image_open_prompt_in_studio")}</span>
    </Button>
  );
}
