import * as React from "react";

import { ArrowLeft, Check, CheckSquare, Download, ImagePlus, Loader2, Monitor, Moon, Palette, Sun, Trash2, WandSparkles, X } from "lucide-react";
import { Link } from "react-router";
import { SettingsLink } from "~/components/settings/settings-link";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import { AnimatePresence, motion } from "motion/react";

import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogContent, DialogTitle } from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { IconSwap } from "~/components/ui/motion";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { StatusBadge } from "~/components/ui/status-badge";
import { Textarea } from "~/components/ui/textarea";
import {
  BUILTIN_COLOR_THEME_CATALOG,
  ThemeSwatchCircle,
  useResolvedThemeMode,
  useTheme,
} from "~/components/theme-provider";
import { normalizeImageForModelUpload } from "~/lib/image-normalize";
import { getModelDisplayName } from "~/lib/display";
import { MOTION_DURATION, MOTION_EASE, MOTION_TRANSITION, useStableDialogData } from "~/lib/motion";
import api, { appendWebAuthQuery } from "~/services/api";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores/app-store";
import { confirmDialog } from "~/stores/confirm-store";
import { useElapsedSeconds } from "~/hooks/use-elapsed-since";
import { serverNow } from "~/lib/utils";
import type { ProviderModel } from "~/types";
import i18n from "~/i18n";

interface UploadedFile {
  id: number;
  url: string;
  fileName: string;
  mime: string;
  size: number;
}

interface GeneratedImage {
  id: string;
  prompt: string;
  fileId: number;
  url: string;
  fileName: string;
  mime: string;
  model: string;
  modelId: string;
  type: "image_generation" | "image_edit";
  sourceFileIds: number[];
  sourcePaths?: string;
  createdAt: number;
}

type ImageModelOption = ProviderModel & {
  providerId: string;
  providerName: string;
  providerType?: string;
};

const ASPECT_RATIOS = [
  { value: "square", labelKey: "common:image_page.ratio_square", description: "1024x1024" },
  {
    value: "landscape",
    labelKey: "common:image_page.ratio_landscape",
    description: "1536x1024 / 16:9",
  },
  {
    value: "portrait",
    labelKey: "common:image_page.ratio_portrait",
    description: "1024x1536 / 9:16",
  },
];

export function meta() {
  return [{ title: `${i18n.t("common:image_page.title")} - RikkaHub` }];
}

function modelLabel(model: ProviderModel, fallback: string) {
  return getModelDisplayName(model?.displayName, model?.modelId) || fallback;
}

/** 域10-2:生成中的占位卡——骨架 + 已等待秒数(每秒 tick)+ 取消按钮。
 *  从骨架屏里直接取消,比去输入区找按钮更符合"等待中的注意力就在这里"。 */
function GeneratingPlaceholderCard({
  startedAt,
  onCancel,
}: {
  startedAt: string;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const elapsedSeconds = useElapsedSeconds(startedAt, null);
  return (
    <article className="overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-tool-card-shadow)]">
      <div className="relative">
        <Skeleton className="aspect-square w-full rounded-none" />
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
          {elapsedSeconds !== null ? (
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {t("image_page.waiting_seconds", { seconds: elapsedSeconds })}
            </span>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onCancel}
            className="mt-1 rounded-full"
          >
            <X className="size-3.5" />
            {t("image_page.cancel")}
          </Button>
        </div>
      </div>
      <div className="space-y-2 p-3">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </article>
  );
}

export default function ImagesPage() {
  const { t } = useTranslation();
  const settings = useSettingsStore((state) => state.settings);
  const setSettings = useSettingsStore((state) => state.setSettings);
  const { theme, setTheme, colorTheme, setColorTheme } = useTheme();
  const resolvedThemeMode = useResolvedThemeMode();
  const [prompt, setPrompt] = React.useState("");
  const [numberOfImages, setNumberOfImages] = React.useState("1");
  const [aspectRatio, setAspectRatio] = React.useState("square");
  const [referenceImages, setReferenceImages] = React.useState<UploadedFile[]>([]);
  const [images, setImages] = React.useState<GeneratedImage[]>([]);
  const [generating, setGenerating] = React.useState(false);
  // 域10-2:取消与耗时。startedAt 用服务器对齐时钟(serverNow),与全站耗时口径一致。
  const [generatingStartedAt, setGeneratingStartedAt] = React.useState<string | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  // 图片多选(台账 §1.9):右键卡片进入选择模式,点选切换,Esc/取消退出。
  // selectedIds 存图片 id(string,与服务端 GeneratedImage.id 一致),选择态与数据解耦。
  const [selectionMode, setSelectionMode] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<string>>(new Set());
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [previewImage, setPreviewImage] = React.useState<GeneratedImage | null>(null);
  const activePreview = useStableDialogData(previewImage);

  const clearSelection = React.useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelect = React.useCallback((imageId: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(imageId)) next.delete(imageId);
      else next.add(imageId);
      return next;
    });
  }, []);

  const beginSelection = React.useCallback((imageId: string) => {
    setSelectionMode(true);
    setSelectedIds(new Set([imageId]));
  }, []);

  // Esc 退出选择模式(对齐 Android BackHandler);选择数据随列表刷新自动剔除已删项。
  React.useEffect(() => {
    if (!selectionMode) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectionMode, clearSelection]);

  const deleteSelected = React.useCallback(async () => {
    const ids = [...selectedIds];
    if (ids.length === 0 || batchBusy) return;
    if (!(await confirmDialog({
      title: t("image_page.delete_selected_confirm", { count: ids.length }),
      danger: true, action: "delete",
    }))) return;
    setBatchBusy(true);
    try {
      await api.post("images/batch-delete", { ids });
      setImages((current) => current.filter((item) => !selectedIds.has(item.id)));
      toast.success(t("image_page.delete_selected_done", { count: ids.length }));
      clearSelection();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("image_page.generate_failed"));
    } finally {
      setBatchBusy(false);
    }
  }, [selectedIds, batchBusy, t, clearSelection]);

  const downloadSelected = React.useCallback(() => {
    const chosen = images.filter((item) => selectedIds.has(item.id));
    if (chosen.length === 0) return;
    // 浏览器多文件下载:逐张触发 <a download>(同源 /api/files 走 web 鉴权,拼 access_token)。
    chosen.forEach((item, index) => {
      setTimeout(() => {
        const anchor = document.createElement("a");
        anchor.href = appendWebAuthQuery(item.url);
        anchor.download = item.fileName || `image-${item.id}`;
        anchor.rel = "noreferrer";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      }, index * 150);
    });
    toast.success(t("image_page.download_started", { count: chosen.length }));
  }, [images, selectedIds, t]);

  const imageModels = React.useMemo<ImageModelOption[]>(() => {
    if (!settings) return [];
    return settings.providers
      .filter((provider) => provider.enabled !== false)
      .flatMap((provider) =>
        provider.models
          .filter(
            (model) =>
              model.type === "IMAGE" ||
              model.outputModalities?.includes("IMAGE") ||
              model.tools?.some(
                (tool) => String(tool.type ?? "").toLowerCase() === "image_generation",
              ),
          )
          .map((model) => ({
            ...model,
            providerId: provider.id,
            providerName: provider.name,
            providerType: String(provider.type ?? ""),
          })),
      );
  }, [settings]);

  const selectedModel = imageModels.find((model) => model.id === settings?.imageGenerationModelId);
  const selectedModelCanEdit = selectedModel?.providerType === "openai";
  const editBlocked = referenceImages.length > 0 && selectedModel ? !selectedModelCanEdit : false;

  const refreshImages = React.useCallback(async () => {
    const response = await api.get<{ images: GeneratedImage[] }>("images");
    setImages(response.images);
  }, []);

  React.useEffect(() => {
    void refreshImages().catch((error: Error) => toast.error(error.message));
  }, [refreshImages]);

  const selectModel = React.useCallback(
    async (modelId: string) => {
      if (!settings) return;
      const next = { ...settings, imageGenerationModelId: modelId };
      setSettings(next);
      await api.post("settings/default-models", {
        chatModelId: settings.chatModelId,
        fastModelId: settings.fastModelId,
        translateModeId: settings.translateModeId,
        imageGenerationModelId: modelId,
        ocrModelId: settings.ocrModelId,
        compressModelId: settings.compressModelId,
        titlePrompt: settings.titlePrompt,
        translatePrompt: settings.translatePrompt,
        suggestionPrompt: settings.suggestionPrompt,
        ocrPrompt: settings.ocrPrompt,
        compressPrompt: settings.compressPrompt,
      });
    },
    [setSettings, settings],
  );

  const uploadReferenceImages = React.useCallback(
    async (files: FileList | null) => {
      if (!files?.length) return;
      const form = new FormData();
      for (const file of Array.from(files).slice(0, 16 - referenceImages.length)) {
        const normalized = await normalizeImageForModelUpload(file);
        form.append("files", normalized, normalized.name);
      }
      const response = await api.postMultipart<{ files: UploadedFile[] }>("files/upload", form, {
        timeout: false,
      });
      setReferenceImages((current) => [...current, ...response.files].slice(0, 16));
    },
    [referenceImages.length],
  );

  const generate = React.useCallback(async () => {
    if (!prompt.trim()) {
      toast.error(t("image_page.no_prompt"));
      return;
    }
    if (!settings?.imageGenerationModelId) {
      toast.error(t("image_page.no_model"));
      return;
    }
    if (editBlocked) {
      toast.error(t("image_page.edit_blocked_msg"));
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setGeneratingStartedAt(new Date(serverNow()).toISOString());
    setGenerating(true);
    try {
      const response = await api.post<{ images: GeneratedImage[] }>(
        "images/generate",
        {
          prompt: prompt.trim(),
          numberOfImages: Number(numberOfImages),
          aspectRatio,
          referenceFileIds: referenceImages.map((image) => image.id),
        },
        { timeout: false, signal: controller.signal },
      );
      setImages((current) => [...response.images, ...current]);
      toast.success(
        referenceImages.length ? t("image_page.edit_done") : t("image_page.generate_done"),
      );
    } catch (error) {
      // 主动取消:ky 抛 AbortError / 后端回 499;其余错误照常 toast。root.tsx 的
      // unhandledrejection 已忽略 AbortError,这里再 toast.info 告诉用户取消了。
      const isAbort =
        (error instanceof DOMException && error.name === "AbortError") ||
        (error instanceof Error && error.name === "AbortError");
      if (isAbort || controller.signal.aborted) {
        toast.info(t("image_page.cancelled"));
      } else {
        toast.error(error instanceof Error ? error.message : t("image_page.generate_failed"));
      }
    } finally {
      abortRef.current = null;
      setGenerating(false);
      setGeneratingStartedAt(null);
    }
  }, [
    aspectRatio,
    editBlocked,
    numberOfImages,
    prompt,
    referenceImages,
    settings?.imageGenerationModelId,
    t,
  ]);

  const cancelGenerate = React.useCallback(() => {
    abortRef.current?.abort();
  }, []);

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      {/* 问题7(2.0.0 内测):镶边结构与主界面对齐——侧栏通顶(顶行兼窗口拖拽区),
          窗控条只嵌在右侧内容列顶部,不再横贯全宽把侧栏压下一条。 */}
      <aside
        data-sidebar-surface=""
        data-app-titlebar=""
        className="hidden w-[300px] shrink-0 flex-col bg-sidebar px-4 pb-3 pt-1 md:flex"
      >
        <SidebarBrandRow />
        <div className="mt-2 flex items-center justify-between" {...windowDragRegionProps()}>
          <Button asChild size="icon-sm" variant="ghost" className="rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]">
            <Link
              to="/"
              aria-label={t("image_page.back_to_chat")}
              title={t("image_page.back_to_chat")}
            >
              <ArrowLeft className="size-4" strokeWidth={1.75} />
            </Link>
          </Button>
          <Button asChild variant="tertiary" size="compact">
            <SettingsLink search="?section=models&sub=scenes">{t("image_page.model_settings")}</SettingsLink>
          </Button>
        </div>
        <div className="mt-6 space-y-1">
          <div className="flex items-center gap-2 text-xl font-medium tracking-[-0.03em] text-[var(--ds-text-primary)]">
            <WandSparkles className="size-5 text-primary" strokeWidth={1.75} />
            {t("image_page.title")}
          </div>
          <div className="text-xs leading-relaxed text-[var(--ds-text-secondary)]">{t("image_page.description")}</div>
        </div>
        <div className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-[var(--ds-text-secondary)]">{t("image_page.model")}</div>
            <Select
              value={settings?.imageGenerationModelId || ""}
              onValueChange={(value) => void selectModel(value)}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder={t("image_page.select_image_model")} />
              </SelectTrigger>
              <SelectContent>
                {imageModels.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    <span className="flex items-center gap-2">
                      <AIIcon name={model.providerName || model.displayName} className="size-4" />
                      {model.providerName ? `${model.providerName} / ` : ""}
                      {modelLabel(model, t("image_page.not_selected"))}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {imageModels.length === 0 ? (
              <div className="text-xs text-[var(--ds-text-tertiary)]">
                {t("image_page.model_empty_hint")}
              </div>
            ) : null}
            {selectedModel && !selectedModelCanEdit ? (
              <div className="text-xs text-[var(--ds-text-tertiary)]">
                {t("image_page.model_edit_only_hint")}
              </div>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-[var(--ds-text-secondary)]">{t("image_page.count")}</div>
              <Select value={numberOfImages} onValueChange={setNumberOfImages}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[1, 2, 3, 4].map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-[var(--ds-text-secondary)]">{t("image_page.ratio")}</div>
              <Select value={aspectRatio} onValueChange={setAspectRatio}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ASPECT_RATIOS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {t(item.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        <div className="mt-auto flex items-center justify-between pt-4">
          <div className="flex items-center gap-1">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                  aria-label={t("conversation_sidebar.theme_color")}
                >
                  <Palette className="size-4" strokeWidth={1.75} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-52">
                {BUILTIN_COLOR_THEME_CATALOG.map((option) => {
                  const active = option.id === colorTheme;
                  const swatch = option.preview[resolvedThemeMode];
                  return (
                    <DropdownMenuItem
                      key={option.id}
                      data-active={active || undefined}
                      onSelect={() => setColorTheme(option.id)}
                    >
                      <ThemeSwatchCircle bg={swatch.bg} accent={swatch.accent} size="sm" />
                      <span className="min-w-0 flex-1 truncate">{t(`conversation_sidebar.${option.labelKey}`)}</span>
                      {active ? <Check className="size-3.5 text-[var(--ds-brand-primary)]" /> : null}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              aria-label={t(
                theme === "dark"
                  ? "conversation_sidebar.theme_dark"
                  : theme === "system"
                    ? "conversation_sidebar.theme_system"
                    : "conversation_sidebar.theme_light",
              )}
              title={t(
                theme === "dark"
                  ? "conversation_sidebar.theme_dark"
                  : theme === "system"
                    ? "conversation_sidebar.theme_system"
                    : "conversation_sidebar.theme_light",
              )}
              onClick={() =>
                setTheme(theme === "light" ? "dark" : theme === "dark" ? "system" : "light")
              }
            >
              {theme === "dark" ? (
                <Moon className="size-4" strokeWidth={1.75} />
              ) : theme === "system" ? (
                <Monitor className="size-4" strokeWidth={1.75} />
              ) : (
                <Sun className="size-4" strokeWidth={1.75} />
              )}
            </Button>
          </div>
          <span className="select-none text-xs text-[var(--ds-text-tertiary)]">RikkaHub</span>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <WindowControlsBar className="mt-1.5 mr-2" data-app-titlebar="" />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ds-surface-200)] md:mb-2 md:mr-2 md:rounded-[var(--ds-radius-lg)] md:shadow-[var(--ds-elevation-100)]">
        <div className="space-y-2.5 border-b px-4 py-3 md:hidden">
          <div className="flex items-center justify-between">
            <Link className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground" to="/">
              <ArrowLeft className="size-4" />
              {t("image_page.back_to_chat")}
            </Link>
            <SettingsLink className="text-sm text-muted-foreground transition-colors hover:text-foreground" search="?section=models&sub=scenes">
              {t("image_page.model_settings")}
            </SettingsLink>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-2">
            <Select
              value={settings?.imageGenerationModelId || ""}
              onValueChange={(value) => void selectModel(value)}
            >
              <SelectTrigger className="h-8 w-full min-w-0 text-xs">
                <SelectValue placeholder={t("image_page.select_image_model")} />
              </SelectTrigger>
              <SelectContent>
                {imageModels.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    <span className="flex items-center gap-2">
                      <AIIcon name={model.providerName || model.displayName} className="size-4" />
                      {model.providerName ? `${model.providerName} / ` : ""}
                      {modelLabel(model, t("image_page.not_selected"))}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={numberOfImages} onValueChange={setNumberOfImages}>
              <SelectTrigger className="h-8 w-16 text-xs" aria-label={t("image_page.count")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[1, 2, 3, 4].map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={aspectRatio} onValueChange={setAspectRatio}>
              <SelectTrigger className="h-8 w-24 text-xs" aria-label={t("image_page.ratio")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ASPECT_RATIOS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {t(item.labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <ScrollArea className="rk-content-enter flex-1">
          <div className="mx-auto max-w-6xl space-y-6 p-4 pb-8 md:px-6 md:pt-6">
            <section className="chat-input-box rounded-[var(--ds-chat-composer-radius)] bg-[var(--ds-surface-input)] p-3.5">
              <Textarea
                autoFocus
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    (event.metaKey || event.ctrlKey) &&
                    event.key === "Enter" &&
                    !event.nativeEvent.isComposing &&
                    !generating &&
                    prompt.trim() &&
                    settings?.imageGenerationModelId &&
                    !editBlocked
                  ) {
                    event.preventDefault();
                    void generate();
                  }
                }}
                placeholder={t("image_page.prompt_placeholder")}
                className="min-h-24 resize-none border-0 bg-transparent p-1 text-sm leading-relaxed shadow-none hover:shadow-none focus-visible:shadow-none placeholder:text-muted-foreground/60 focus-visible:ring-0"
              />
              {referenceImages.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-2.5 px-1">
                  {referenceImages.map((image) => (
                    <div
                      key={image.id}
                      className="group relative size-20 overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-300)] shadow-[var(--ds-tool-card-shadow)]"
                    >
                      <img
                        src={appendWebAuthQuery(image.url)}
                        alt={image.fileName}
                        className="size-full object-cover"
                      />
                      <button
                        type="button"
                        className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-[var(--ds-surface-elevated)] text-[var(--ds-text-secondary)] opacity-0 shadow-[var(--ds-elevation-100)] transition-[opacity,scale,color] duration-(--ds-duration-fast) ease-(--ds-ease-swift) group-hover:opacity-100 hover:text-[var(--ds-danger)] focus-visible:opacity-100 active:scale-90 [@media(hover:none)]:opacity-100"
                        onClick={() =>
                          setReferenceImages((current) =>
                            current.filter((item) => item.id !== image.id),
                          )
                        }
                        aria-label={t("image_page.remove_image")}
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={inputRef}
                    className="sr-only"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    onChange={(event) => void uploadReferenceImages(event.target.files)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 rounded-full bg-[var(--ds-on-surface)] px-3 text-xs text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
                    onClick={() => inputRef.current?.click()}
                    disabled={
                      referenceImages.length >= 16 ||
                      generating ||
                      Boolean(selectedModel && !selectedModelCanEdit)
                    }
                  >
                    <ImagePlus className="size-3.5 text-[var(--ds-icon)]" strokeWidth={1.75} />
                    {t("image_page.reference_image")}
                  </Button>
                  <Select value={aspectRatio} onValueChange={setAspectRatio}>
                    <SelectTrigger
                      aria-label={t("image_page.ratio")}
                      className="h-8 w-auto gap-1.5 rounded-full bg-[var(--ds-on-surface)] px-3 text-xs shadow-none hover:bg-[var(--ds-on-surface-hover)] hover:shadow-none"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ASPECT_RATIOS.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {t(item.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select value={numberOfImages} onValueChange={setNumberOfImages}>
                    <SelectTrigger
                      aria-label={t("image_page.count")}
                      className="h-8 w-auto gap-1 rounded-full bg-[var(--ds-on-surface)] px-2.5 text-xs tabular-nums shadow-none hover:bg-[var(--ds-on-surface-hover)] hover:shadow-none"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {[1, 2, 3, 4].map((value) => (
                        <SelectItem key={value} value={String(value)}>
                          {value} ×
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {referenceImages.length > 0 ? (
                    <span className="px-1 text-xs tabular-nums text-[var(--ds-text-tertiary)]">
                      {t("image_page.reference_kept", { count: referenceImages.length })}
                    </span>
                  ) : null}
                  {editBlocked ? (
                    <span className="px-1 text-xs text-destructive">
                      {t("image_page.reference_edit_blocked")}
                    </span>
                  ) : null}
                </div>
                <Button
                  type="button"
                  onClick={() => (generating ? cancelGenerate() : void generate())}
                  variant={generating ? "tertiary" : "default"}
                  className="h-8 rounded-full px-4"
                  disabled={
                    !generating &&
                    (!prompt.trim() || !settings?.imageGenerationModelId || editBlocked)
                  }
                >
                  <IconSwap activeKey={generating ? "cancel" : "generate"}>
                    {generating ? (
                      <X className="size-4" />
                    ) : (
                      <WandSparkles className="size-4" strokeWidth={1.75} />
                    )}
                  </IconSwap>
                  {generating
                    ? t("image_page.cancel")
                    : referenceImages.length
                      ? t("image_page.edit")
                      : t("image_page.generate")}
                </Button>
              </div>
            </section>

            {images.length > 0 ? (
              selectionMode ? (
                <div className="flex items-center gap-2 rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] px-3.5 py-2 shadow-[var(--ds-elevation-100)]">
                  <Button type="button" variant="ghost" size="sm" className="rounded-full" onClick={clearSelection} disabled={batchBusy}>
                    <X className="size-4" />
                    {t("image_page.cancel")}
                  </Button>
                  <span className="text-sm font-medium tabular-nums">
                    {t("image_page.selected_count", { count: selectedIds.size })}
                  </span>
                  <div className="ml-auto flex items-center gap-2">
                    <Button
                      type="button"
                      variant="tertiary"
                      size="compact"
                      disabled={batchBusy || selectedIds.size === images.length}
                      onClick={() => setSelectedIds(new Set(images.map((item) => item.id)))}
                    >
                      <CheckSquare className="size-4" />
                      {t("image_page.select_all")}
                    </Button>
                    <Button
                      type="button"
                      variant="tertiary"
                      size="compact"
                      disabled={batchBusy || selectedIds.size === 0}
                      onClick={downloadSelected}
                    >
                      <Download className="size-4" />
                      {t("image_page.download_selected")}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="compact"
                      disabled={batchBusy || selectedIds.size === 0}
                      onClick={() => void deleteSelected()}
                    >
                      {batchBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                      {t("image_page.delete_selected")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between">
                  <span className="text-xs tabular-nums text-[var(--ds-text-tertiary)]">
                    {t("image_page.total_count", { count: images.length })}
                  </span>
                  <Button type="button" variant="tertiary" size="compact" onClick={() => setSelectionMode(true)}>
                    <CheckSquare className="size-3.5" />
                    {t("image_page.select")}
                  </Button>
                </div>
              )
            ) : null}

            <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {generating &&
                generatingStartedAt &&
                Array.from({ length: Number(numberOfImages) }).map((_, index) => (
                  <GeneratingPlaceholderCard
                    key={`skeleton-${index}`}
                    startedAt={generatingStartedAt}
                    onCancel={cancelGenerate}
                  />
                ))}
              <AnimatePresence mode="popLayout">
              {images.map((image, index) => {
                const selected = selectedIds.has(image.id);
                return (
                <motion.article
                  key={image.id}
                  layout="position"
                  initial={{ opacity: 0, scale: 0.96, y: 8 }}
                  animate={{
                    opacity: 1,
                    scale: 1,
                    y: 0,
                    // 错峰封顶 8 张(约 0.24s):仅作用于入场,退场立即响应不继承延迟。
                    transition: {
                      duration: MOTION_DURATION.base,
                      delay: Math.min(index, 8) * 0.03,
                      ease: MOTION_EASE.soft,
                    },
                  }}
                  exit={{ opacity: 0, scale: 0.96, transition: MOTION_TRANSITION.exitFast }}
                  transition={{ layout: MOTION_TRANSITION.layout }}
                  className={cn(
                    "group overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-elevated)] shadow-[var(--ds-tool-card-shadow)] transition-shadow duration-(--ds-duration-fast) ease-(--ds-ease-swift) hover:shadow-[var(--ds-elevation-200)]",
                    selectionMode && "cursor-pointer",
                    selected && "ring-2 ring-primary/60",
                  )}
                  onContextMenu={(event) => {
                    // 桌面端「长按」等价物:右键进入选择模式并选中该张。
                    event.preventDefault();
                    if (!selectionMode) beginSelection(image.id);
                  }}
                  onClick={() => {
                    if (selectionMode) toggleSelect(image.id);
                  }}
                >
                  <div className="relative block bg-[var(--ds-surface-300)]">
                    {selectionMode ? (
                      <div className="pointer-events-none absolute inset-0 z-10">
                        <Checkbox
                          checked={selected}
                          className="absolute right-2.5 top-2.5 size-5 bg-background/90 shadow"
                          aria-label={t("image_page.select")}
                        />
                      </div>
                    ) : (
                      <div className="pointer-events-none absolute top-2 right-2 z-10 flex items-center gap-1 rounded-full bg-black/55 p-1 text-white opacity-0 backdrop-blur-md transition-opacity duration-(--ds-duration-fast) group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                        <a
                          href={appendWebAuthQuery(image.url)}
                          download={image.fileName || `image-${image.id}`}
                          rel="noreferrer"
                          onClick={(event) => event.stopPropagation()}
                          className="flex size-7 items-center justify-center rounded-full transition-colors hover:bg-white/20"
                          aria-label={t("image_page.download_selected")}
                        >
                          <Download className="size-3.5" />
                        </a>
                        <button
                          type="button"
                          onClick={async (event) => {
                            event.stopPropagation();
                            if (!(await confirmDialog({ title: t("image_page.delete_confirm"), danger: true, action: "delete" }))) return;
                            try {
                              await api.delete(`images/${image.id}`);
                              setImages((current) => current.filter((item) => item.id !== image.id));
                              toast.success(t("image_page.delete_done"));
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : t("image_page.delete_failed"));
                            }
                          }}
                          className="flex size-7 items-center justify-center rounded-full transition-colors hover:bg-red-500/80"
                          aria-label={t("image_page.delete")}
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    )}
                    {selectionMode ? (
                      <img
                        src={appendWebAuthQuery(image.url)}
                        alt={image.prompt}
                        className="aspect-square w-full object-contain"
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setPreviewImage(image)}
                        className="block w-full cursor-zoom-in overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <img
                          src={appendWebAuthQuery(image.url)}
                          alt={image.prompt}
                          className="aspect-square w-full object-contain transition-transform duration-(--ds-duration-base) ease-(--ds-ease-soft) group-hover:scale-[1.02]"
                        />
                      </button>
                    )}
                  </div>
                  <div className="space-y-2 p-3.5">
                    <div className="line-clamp-2 text-compact leading-relaxed text-[var(--ds-text-primary)]">{image.prompt}</div>
                    <div className="flex items-center justify-between gap-2 text-xs text-[var(--ds-text-tertiary)]">
                      <span className="truncate">{image.model}</span>
                      <StatusBadge tone={image.type === "image_edit" ? "brand" : "neutral"}>
                        {image.type === "image_edit"
                          ? t("image_page.badge_edit")
                          : t("image_page.badge_generate")}
                      </StatusBadge>
                    </div>
                  </div>
                </motion.article>
                );
              })}
              </AnimatePresence>
            </section>
            {images.length === 0 && !generating ? (
              <div className="rounded-[var(--ds-radius-lg)] border border-dashed border-[var(--ds-divider)] p-10 text-center text-sm text-[var(--ds-text-secondary)]">
                {t("image_page.empty")}
              </div>
            ) : null}
          </div>
        </ScrollArea>
      </main>
      </div>
      <Dialog open={previewImage !== null} onOpenChange={(open) => { if (!open) setPreviewImage(null); }}>
        <DialogContent
          className="max-h-[90vh] max-w-[90vw] w-fit overflow-hidden border-0 bg-transparent p-0 shadow-none sm:max-w-[90vw]"
          showCloseButton={false}
        >
          <DialogTitle className="sr-only">{activePreview?.prompt || t("image_page.title")}</DialogTitle>
          {activePreview ? (
            <div className="relative flex flex-col items-center">
              <div className="absolute right-2 top-2 z-10 flex items-center gap-1.5">
                <a
                  href={appendWebAuthQuery(activePreview.url)}
                  download={activePreview.fileName || `image-${activePreview.id}`}
                  rel="noreferrer"
                  className="flex size-8 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-[background-color,scale] duration-(--ds-duration-fast) ease-(--ds-ease-swift) hover:bg-black/75 active:scale-95"
                  aria-label={t("image_page.download_selected")}
                >
                  <Download className="size-4" />
                </a>
                <button
                  type="button"
                  onClick={() => setPreviewImage(null)}
                  aria-label={t("image_page.close")}
                  className="flex size-8 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-[background-color,scale] duration-(--ds-duration-fast) ease-(--ds-ease-swift) hover:bg-black/75 active:scale-95"
                >
                  <X className="size-4" />
                </button>
              </div>
              <img
                src={appendWebAuthQuery(activePreview.url)}
                alt={activePreview.prompt}
                className="max-h-[82vh] max-w-[88vw] rounded-lg object-contain shadow-dialog"
              />
              {activePreview.prompt ? (
                <div className="mt-2 max-w-2xl rounded-lg bg-black/65 px-3 py-1.5 text-center text-xs text-white/90 backdrop-blur-sm">
                  {activePreview.prompt}
                </div>
              ) : null}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
