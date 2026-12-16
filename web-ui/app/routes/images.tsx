import * as React from "react";
import {
  ArrowLeft,
  Check,
  Download,
  FolderClock,
  ImagePlus,
  LayoutGrid,
  Loader2,
  MoreHorizontal,
  Pencil,
  Rows3,
  Trash2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { toast } from "sonner";

import {
  isImageCapableModel,
  normalizeImageAspectRatio,
  resolveImageModelCapability,
  sanitizeParamsForCapability,
  type ImageModelCapabilitySpec,
} from "@server/media/image-capabilities";
import { ThemeModeToggle } from "~/components/conversation-sidebar";
import { ArtworkLightbox } from "~/components/image-studio/artwork-lightbox";
import {
  CreationBatchCard,
  GalleryArtworkCard,
  PendingBatchCard,
  StudioEmptyHero,
} from "~/components/image-studio/creation-cards";
import { MaskEditorDialog } from "~/components/image-studio/mask-editor-dialog";
import { formatImageModelLabel } from "~/components/image-studio/studio-controls";
import { StudioComposer } from "~/components/image-studio/studio-composer";
import {
  downloadArtworkBlob,
  groupImagesIntoBatches,
  type CreationBatchGroup,
  type GeneratedImage,
  type ImageCreationSession,
  type ImageGalleryFilter,
  type ImageGenerationParams,
  type ImageModelOption,
  type ImageStudioViewMode,
  type PendingImageBatch,
  type UploadedImageAsset,
} from "~/components/image-studio/types";
import { SettingsLink } from "~/components/settings/settings-link";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import {
  BUILTIN_COLOR_THEME_CATALOG,
  ThemeSwatchCircle,
  useActiveWallpaperMode,
  useResolvedThemeMode,
  useTheme,
} from "~/components/theme-provider";
import {
  ChecklistSelectIcon,
  ChromaticLensIcon,
  ComposeNewIcon,
  ImageCanvasIcon,
  OpticalSearchIcon,
  SelectionBoxIcon,
  SettingsHexNutIcon,
  SidebarToggleIcon,
} from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { WallpaperSettingsDialog } from "~/components/wallpaper-settings";
import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import i18n from "~/i18n";
import { extractErrorMessage } from "~/lib/error";
import { normalizeImageForModelUpload } from "~/lib/image-normalize";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { cn, serverNow } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import { confirmDialog } from "~/stores/confirm-store";

type ActiveStudioBucket =
  | { kind: "new" }
  | { kind: "all" }
  | { kind: "legacy" }
  | { kind: "session"; sessionId: string };

const FALLBACK_CAPABILITY: ImageModelCapabilitySpec = resolveImageModelCapability(undefined, undefined);

export function meta() {
  return [{ title: `${i18n.t("common:image_page.title")} - RikkaHub` }];
}

/**
 * 「通透画境」壁纸主舞台对齐层：通过 ResizeObserver 使主卡高清背景与全窗口毛玻璃底壳严格 1:1 像素对齐。
 */
const StudioWallpaperPaneUnderlay = React.memo(function StudioWallpaperPaneUnderlay({
  isHero,
}: {
  isHero: boolean;
}) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const sharpImgRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const box = containerRef.current;
    const img = sharpImgRef.current;
    if (!box || !img) return;

    const shell = box.closest("[data-app-shell]") as HTMLElement | null;
    const syncGeometry = () => {
      const boxRect = box.getBoundingClientRect();
      const shellRect = shell
        ? shell.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      if (shellRect.width <= 0 || shellRect.height <= 0) return;
      img.style.width = `${shellRect.width.toFixed(2)}px`;
      img.style.height = `${shellRect.height.toFixed(2)}px`;
      img.style.left = `${(shellRect.left - boxRect.left).toFixed(2)}px`;
      img.style.top = `${(shellRect.top - boxRect.top).toFixed(2)}px`;
    };

    syncGeometry();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncGeometry) : null;
    ro?.observe(box);
    if (shell) ro?.observe(shell);
    window.addEventListener("resize", syncGeometry);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncGeometry);
    };
  }, []);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-clip"
    >
      <div
        ref={sharpImgRef}
        className="absolute inset-0 bg-cover bg-center bg-no-repeat"
        style={{ backgroundImage: "var(--ds-wallpaper-pane-image)" }}
      />
      <div
        className="absolute inset-0"
        style={{
          background: isHero
            ? "var(--ds-wallpaper-hero-cushion)"
            : "var(--ds-wallpaper-reading-scrim)",
        }}
      />
    </div>
  );
});

export default function ImagesPage() {
  const { t } = useTranslation();
  const settings = useSettingsStore((state) => state.settings);
  const activeWallpaperMode = useActiveWallpaperMode();
  const { colorTheme, setColorTheme, userThemes } = useTheme();
  const resolvedThemeMode = useResolvedThemeMode();

  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(false);
  const [wallpaperDialogOpen, setWallpaperDialogOpen] = React.useState(false);

  // 数据源：作品与创作主题
  const [images, setImages] = React.useState<GeneratedImage[]>([]);
  const [sessions, setSessions] = React.useState<ImageCreationSession[]>([]);
  const [activeBucket, setActiveBucket] = React.useState<ActiveStudioBucket>({ kind: "new" });
  const [viewMode, setViewMode] = React.useState<ImageStudioViewMode>("feed");
  const [galleryFilter, setGalleryFilter] = React.useState<ImageGalleryFilter>("all");
  const [searchQuery, setSearchQuery] = React.useState("");

  // 工作台输入状态
  const [prompt, setPrompt] = React.useState("");
  const [count, setCount] = React.useState(1);
  const [params, setParams] = React.useState<ImageGenerationParams>({ aspectRatio: "1:1" });
  const [referenceImages, setReferenceImages] = React.useState<UploadedImageAsset[]>([]);
  const [maskAsset, setMaskAsset] = React.useState<UploadedImageAsset | null>(null);
  const [maskDialogOpen, setMaskDialogOpen] = React.useState(false);
  const [uploadingReferences, setUploadingReferences] = React.useState(false);

  // 非阻塞并发生成批次队列
  const [pendingBatches, setPendingBatches] = React.useState<PendingImageBatch[]>([]);

  // 舞台交互态：拖拽上传、灯箱检视、批量管理、主题重命名
  const [dragActive, setDragActive] = React.useState(false);
  const dragDepthRef = React.useRef(0);
  const [lightboxArtwork, setLightboxArtwork] = React.useState<GeneratedImage | null>(null);
  const [selectionMode, setSelectionMode] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<string>>(new Set());
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [renamingSession, setRenamingSession] = React.useState<ImageCreationSession | null>(null);
  const [renameDraft, setRenameDraft] = React.useState("");

  const composerTextareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const feedEndRef = React.useRef<HTMLDivElement | null>(null);

  // 1. 单源生图模型发现（自动覆盖官方/国内厂商/第三方中转站的生图模型）
  const imageModels = React.useMemo<ImageModelOption[]>(() => {
    if (!settings) return [];
    const out: ImageModelOption[] = [];
    for (const provider of settings.providers) {
      if (provider.enabled === false) continue;
      for (const model of provider.models ?? []) {
        if (!isImageCapableModel(model, provider)) continue;
        const capability = resolveImageModelCapability(provider, model);
        out.push({
          ...model,
          providerId: provider.id,
          providerName: provider.name,
          providerType: String(provider.type ?? ""),
          providerBaseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : undefined,
          providerOAuthFlow:
            typeof provider.oauthFlow === "string" ? provider.oauthFlow : undefined,
          capability,
        });
      }
    }
    return out;
  }, [settings]);

  const selectedModel = React.useMemo<ImageModelOption | undefined>(() => {
    if (imageModels.length === 0) return undefined;
    const configured = imageModels.find((m) => m.id === settings?.imageGenerationModelId);
    return configured ?? imageModels[0];
  }, [imageModels, settings?.imageGenerationModelId]);

  const capability = selectedModel?.capability ?? FALLBACK_CAPABILITY;

  // 模型切换时自动清洗不兼容的画幅、清晰度与张数参数
  React.useEffect(() => {
    setParams((prev) => sanitizeParamsForCapability(prev, capability));
    setCount((prev) => Math.max(1, Math.min(capability.maxCount, prev)));
    if (!capability.canMask) {
      setMaskAsset(null);
    }
  }, [capability]);

  // 2. 初始化拉取作品与主题，若已有最近创作主题则优雅保持「新建创作」就绪态同时侧栏展示全部主题
  const refreshStudioData = React.useCallback(async () => {
    const response = await api.get<{
      images: GeneratedImage[];
      sessions?: ImageCreationSession[];
    }>("images");
    setImages(response.images ?? []);
    setSessions(response.sessions ?? []);
  }, []);

  React.useEffect(() => {
    void refreshStudioData().catch((err) => {
      toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
    });
  }, [refreshStudioData, t]);

  // 组件卸载时中止仍在飞行的请求句柄
  const pendingRef = React.useRef<PendingImageBatch[]>([]);
  pendingRef.current = pendingBatches;
  React.useEffect(() => {
    return () => {
      for (const b of pendingRef.current) {
        if (b.status === "running") b.controller.abort();
      }
    };
  }, []);

  // 3. 选择模型：仅增量提交 imageGenerationModelId，绝不以陈旧快照覆盖其他默认模型配置
  const handleSelectModel = React.useCallback(
    async (modelUuid: string) => {
      patchSettingsLocal({ imageGenerationModelId: modelUuid });
      try {
        await api.post("settings/default-models", { imageGenerationModelId: modelUuid });
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
      }
    },
    [t],
  );

  // 4. 参考图上传、剪贴板粘贴、直链导入与近期作品复用
  const maxRefLimit = Math.max(1, capability.maxReferenceImages || 4);

  const handleUploadFiles = React.useCallback(
    async (inputFiles: File[] | FileList) => {
      const list = Array.from(inputFiles).filter((f) => f.type.startsWith("image/"));
      if (list.length === 0) return;
      const remaining = Math.max(0, maxRefLimit - referenceImages.length);
      if (remaining === 0) {
        toast.info(
          t("common:image_page.reference_limit_hint", {
            count: referenceImages.length,
            max: maxRefLimit,
          }),
        );
        return;
      }
      setUploadingReferences(true);
      try {
        const form = new FormData();
        for (const file of list.slice(0, remaining)) {
          const normalized = await normalizeImageForModelUpload(file);
          form.append("files", normalized, normalized.name);
        }
        const response = await api.postMultipart<{ files: UploadedImageAsset[] }>(
          "files/upload",
          form,
          { timeout: false },
        );
        setReferenceImages((curr) => [...curr, ...response.files].slice(0, maxRefLimit));
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
      } finally {
        setUploadingReferences(false);
      }
    },
    [maxRefLimit, referenceImages.length, t],
  );

  const handleImportReferenceUrl = React.useCallback(
    async (rawUrl: string) => {
      try {
        const response = await api.post<{ file: UploadedImageAsset }>("images/import-url", {
          url: rawUrl,
        });
        setReferenceImages((curr) => {
          const deduped = curr.filter((it) => it.id !== response.file.id);
          return [...deduped, response.file].slice(0, maxRefLimit);
        });
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
        throw err;
      }
    },
    [maxRefLimit, t],
  );

  const handleUseArtworkAsReference = React.useCallback(
    (artwork: GeneratedImage) => {
      const asset: UploadedImageAsset = {
        id: artwork.fileId,
        url: artwork.url,
        fileName: artwork.fileName,
        mime: artwork.mime,
      };
      setReferenceImages((curr) => {
        if (curr[0]?.id !== asset.id) {
          setMaskAsset(null);
        }
        const without = curr.filter((it) => it.id !== asset.id);
        return [asset, ...without].slice(0, maxRefLimit);
      });
      if (viewMode === "gallery") {
        setViewMode("feed");
        if (artwork.sessionId) {
          setActiveBucket({ kind: "session", sessionId: artwork.sessionId });
        } else {
          setActiveBucket({ kind: "new" });
        }
      }
      toast.success(t("common:image_page.added_as_reference"));
      requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [maxRefLimit, t, viewMode],
  );

  const handleReuseArtworkParams = React.useCallback(
    (artwork: GeneratedImage) => {
      setPrompt(artwork.prompt);
      const targetModel =
        imageModels.find((m) => m.id === artwork.modelId || m.modelId === artwork.modelId) ??
        selectedModel;
      if (targetModel && targetModel.id !== selectedModel?.id) {
        void handleSelectModel(targetModel.id);
      }
      const nextCap = targetModel?.capability ?? capability;
      setParams(
        sanitizeParamsForCapability(
          {
            aspectRatio: normalizeImageAspectRatio(artwork.aspectRatio ?? nextCap.defaultAspectRatio),
            resolution: artwork.resolution as ImageGenerationParams["resolution"],
            quality: artwork.quality as ImageGenerationParams["quality"],
            background: artwork.background as ImageGenerationParams["background"],
            style: artwork.style as ImageGenerationParams["style"],
            negativePrompt: artwork.negativePrompt,
            seed: artwork.seed ?? null,
          },
          nextCap,
        ),
      );
      if (artwork.sourceFileIds && artwork.sourceFileIds.length > 0) {
        setReferenceImages(
          artwork.sourceFileIds.slice(0, nextCap.maxReferenceImages || 4).map((fid) => ({
            id: fid,
            url: `/api/files/${fid}/content`,
            fileName: `ref-${fid}.png`,
            mime: "image/png",
          })),
        );
      }
      if (viewMode === "gallery") {
        setViewMode("feed");
      }
      toast.success(t("common:image_page.params_reused"));
      requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [capability, handleSelectModel, imageModels, selectedModel, t, viewMode],
  );

  const handleRemoveReference = React.useCallback((fileId: number) => {
    setReferenceImages((curr) => {
      if (curr[0]?.id === fileId) {
        setMaskAsset(null);
      }
      return curr.filter((it) => it.id !== fileId);
    });
  }, []);

  // 5. 非阻塞并发生成调度器（支持同一主题或新建主题连续并发提交多组生图任务）
  const dispatchGenerationBatch = React.useCallback(
    async (spec: {
      promptText: string;
      modelOption: ImageModelOption;
      batchCount: number;
      batchParams: ImageGenerationParams;
      refs: UploadedImageAsset[];
      mask: UploadedImageAsset | null;
      targetSessionId?: string;
      reuseBatchId?: string;
    }) => {
      const trimmedPrompt = spec.promptText.trim();
      if (!trimmedPrompt) {
        toast.error(t("common:image_page.no_prompt"));
        return;
      }

      // 若当前处于「新建创作」或「全部画廊」，自动为其开辟一个专属创作主题并切入
      let sessionId = spec.targetSessionId;
      if (!sessionId) {
        try {
          const created = await api.post<{ session: ImageCreationSession }>("images/sessions", {
            title: trimmedPrompt.replace(/\s+/g, " ").slice(0, 28),
          });
          sessionId = created.session.id;
          setSessions((prev) => [
            created.session,
            ...prev.filter((s) => s.id !== created.session.id),
          ]);
          setActiveBucket({ kind: "session", sessionId });
          setViewMode("feed");
        } catch {
          // 即使离线/异常也允许退回服务端自动补建会话
        }
      }

      const batchId =
        spec.reuseBatchId ||
        `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const controller = new AbortController();
      const pendingItem: PendingImageBatch = {
        batchId,
        sessionId,
        prompt: trimmedPrompt,
        modelUuid: spec.modelOption.id,
        modelLabel: formatImageModelLabel(spec.modelOption, spec.modelOption.modelId),
        providerName: spec.modelOption.providerName,
        count: spec.batchCount,
        params: { ...spec.batchParams },
        referenceImages: [...spec.refs],
        maskAsset: spec.mask,
        startedAtIso: new Date(serverNow()).toISOString(),
        status: "running",
        controller,
      };

      setPendingBatches((prev) => [...prev.filter((b) => b.batchId !== batchId), pendingItem]);
      requestAnimationFrame(() => {
        feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
      });

      try {
        const response = await api.post<{
          images: GeneratedImage[];
          sessions?: ImageCreationSession[];
        }>(
          "images/generate",
          {
            prompt: trimmedPrompt,
            modelUuid: spec.modelOption.id,
            numberOfImages: spec.batchCount,
            aspectRatio: spec.batchParams.aspectRatio,
            resolution: spec.batchParams.resolution,
            quality: spec.batchParams.quality,
            background: spec.batchParams.background,
            style: spec.batchParams.style,
            outputFormat: spec.batchParams.outputFormat,
            negativePrompt: spec.batchParams.negativePrompt,
            seed: spec.batchParams.seed,
            referenceFileIds: spec.refs.map((r) => r.id),
            maskFileId: spec.mask?.id,
            sessionId,
            batchId,
          },
          { timeout: false, signal: controller.signal },
        );

        setPendingBatches((prev) => prev.filter((b) => b.batchId !== batchId));
        setImages((prev) => {
          const incomingIds = new Set(response.images.map((img) => img.id));
          return [...response.images, ...prev.filter((img) => !incomingIds.has(img.id))];
        });
        if (response.sessions) {
          setSessions(response.sessions);
        }
        toast.success(
          spec.refs.length > 0
            ? t("common:image_page.edit_done")
            : t("common:image_page.generate_done"),
        );
      } catch (err) {
        const isAbort =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          setPendingBatches((prev) => prev.filter((b) => b.batchId !== batchId));
          toast.info(t("common:image_page.cancelled"));
        } else {
          const msg = extractErrorMessage(err, t("common:image_page.generate_failed"));
          setPendingBatches((prev) =>
            prev.map((b) =>
              b.batchId === batchId ? { ...b, status: "failed", error: msg } : b,
            ),
          );
          toast.error(msg);
        }
      }
    },
    [t],
  );

  const handleSubmitFromComposer = React.useCallback(() => {
    if (!selectedModel) {
      toast.error(t("common:image_page.no_model"));
      return;
    }
    const targetSessionId =
      activeBucket.kind === "session" ? activeBucket.sessionId : undefined;
    void dispatchGenerationBatch({
      promptText: prompt,
      modelOption: selectedModel,
      batchCount: count,
      batchParams: params,
      refs: referenceImages,
      mask: maskAsset,
      targetSessionId,
    });
  }, [
    activeBucket,
    count,
    dispatchGenerationBatch,
    maskAsset,
    params,
    prompt,
    referenceImages,
    selectedModel,
    t,
  ]);

  const handleRerunBatch = React.useCallback(
    (batch: CreationBatchGroup) => {
      const modelOpt =
        imageModels.find((m) => m.id === batch.modelId || m.modelId === batch.modelId) ??
        selectedModel;
      if (!modelOpt) {
        toast.error(t("common:image_page.no_model"));
        return;
      }
      const refs: UploadedImageAsset[] = (batch.sourceFileIds ?? []).map((fid) => ({
        id: fid,
        url: `/api/files/${fid}/content`,
        fileName: `ref-${fid}.png`,
        mime: "image/png",
      }));
      void dispatchGenerationBatch({
        promptText: batch.prompt,
        modelOption: modelOpt,
        batchCount: Math.max(1, Math.min(modelOpt.capability.maxCount, batch.images.length)),
        batchParams: sanitizeParamsForCapability(
          {
            aspectRatio: normalizeImageAspectRatio(batch.aspectRatio),
            resolution: batch.resolution as ImageGenerationParams["resolution"],
            quality: batch.quality as ImageGenerationParams["quality"],
            background: batch.background as ImageGenerationParams["background"],
            style: batch.style as ImageGenerationParams["style"],
            negativePrompt: batch.negativePrompt,
          },
          modelOpt.capability,
        ),
        refs,
        mask: null,
        targetSessionId:
          activeBucket.kind === "session" ? activeBucket.sessionId : batch.sessionId,
      });
    },
    [activeBucket, dispatchGenerationBatch, imageModels, selectedModel, t],
  );

  // 6. 删除与批量管理
  const clearSelection = React.useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  React.useEffect(() => {
    if (!selectionMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectionMode, clearSelection]);

  const handleDeleteArtworks = React.useCallback(
    async (targetIds: string[], confirmTitle: string) => {
      if (targetIds.length === 0 || batchBusy) return;
      if (
        !(await confirmDialog({
          title: confirmTitle,
          danger: true,
          action: "delete",
        }))
      ) {
        return;
      }
      setBatchBusy(true);
      try {
        await api.post("images/batch-delete", { ids: targetIds });
        const idSet = new Set(targetIds);
        setImages((curr) => curr.filter((img) => !idSet.has(img.id)));
        setLightboxArtwork((curr) => (curr && idSet.has(curr.id) ? null : curr));
        setSelectedIds((curr) => {
          const next = new Set(curr);
          for (const id of targetIds) next.delete(id);
          return next;
        });
        toast.success(
          targetIds.length > 1
            ? t("common:image_page.delete_selected_done", { count: targetIds.length })
            : t("common:image_page.delete_done"),
        );
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.delete_failed")));
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, t],
  );

  const handleDownloadSelected = React.useCallback(async () => {
    const chosen = images.filter((item) => selectedIds.has(item.id));
    if (chosen.length === 0) return;
    toast.success(t("common:image_page.download_started", { count: chosen.length }));
    for (const item of chosen) {
      try {
        await downloadArtworkBlob(item.url, item.fileName, item.mime);
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
        break;
      }
    }
  }, [images, selectedIds, t]);

  const handleDeleteSession = React.useCallback(
    async (session: ImageCreationSession) => {
      if (
        !(await confirmDialog({
          title: t("common:image_page.delete_session_confirm", { title: session.title }),
          danger: true,
          action: "delete",
        }))
      ) {
        return;
      }
      try {
        await api.delete(`images/sessions/${encodeURIComponent(session.id)}`);
        setSessions((prev) => prev.filter((s) => s.id !== session.id));
        setImages((prev) => prev.filter((img) => img.sessionId !== session.id));
        if (activeBucket.kind === "session" && activeBucket.sessionId === session.id) {
          setActiveBucket({ kind: "new" });
        }
        toast.success(t("common:image_page.session_deleted"));
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.delete_failed")));
      }
    },
    [activeBucket, t],
  );

  const handleConfirmRenameSession = React.useCallback(async () => {
    if (!renamingSession) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    try {
      const res = await api.post<{ session: ImageCreationSession }>("images/sessions", {
        id: renamingSession.id,
        title: trimmed,
      });
      setSessions((prev) =>
        prev.map((s) => (s.id === res.session.id ? res.session : s)),
      );
      setRenamingSession(null);
    } catch (err) {
      toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
    }
  }, [renameDraft, renamingSession, t]);

  // 7. 派生视图过滤与分组
  const legacyImages = React.useMemo(
    () => images.filter((img) => !img.sessionId),
    [images],
  );

  const sessionStats = React.useMemo(() => {
    const map = new Map<string, { count: number; coverUrl?: string }>();
    for (const img of images) {
      if (!img.sessionId) continue;
      const cur = map.get(img.sessionId);
      if (!cur) {
        map.set(img.sessionId, { count: 1, coverUrl: img.url });
      } else {
        cur.count += 1;
      }
    }
    return map;
  }, [images]);

  const runningSessionIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const b of pendingBatches) {
      if (b.status === "running" && b.sessionId) ids.add(b.sessionId);
    }
    return ids;
  }, [pendingBatches]);

  const runningBatchCount = React.useMemo(
    () => pendingBatches.filter((b) => b.status === "running").length,
    [pendingBatches],
  );

  const scopedImages = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return images.filter((img) => {
      if (activeBucket.kind === "new") return false;
      if (activeBucket.kind === "legacy" && img.sessionId) return false;
      if (activeBucket.kind === "session" && img.sessionId !== activeBucket.sessionId) {
        return false;
      }
      if (galleryFilter === "generation" && img.type !== "image_generation") return false;
      if (galleryFilter === "edit" && img.type !== "image_edit") return false;
      if (
        q &&
        !img.prompt.toLowerCase().includes(q) &&
        !img.model.toLowerCase().includes(q) &&
        !(img.providerName ?? "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [activeBucket, galleryFilter, images, searchQuery]);

  const scopedPendingBatches = React.useMemo(() => {
    return pendingBatches.filter((b) => {
      if (activeBucket.kind === "all") return true;
      if (activeBucket.kind === "session") return b.sessionId === activeBucket.sessionId;
      if (activeBucket.kind === "new") return !b.sessionId;
      return false;
    });
  }, [activeBucket, pendingBatches]);

  // 创作流按时间升序排列（最新一轮紧挨底部工作台，符合连续改图心流）；画廊墙按最新优先展示
  const feedBatches = React.useMemo(
    () => groupImagesIntoBatches(scopedImages, "asc"),
    [scopedImages],
  );

  const activeSessionObj =
    activeBucket.kind === "session"
      ? sessions.find((s) => s.id === activeBucket.sessionId)
      : undefined;

  const stageTitle =
    activeBucket.kind === "new"
      ? t("common:image_page.new_session")
      : activeBucket.kind === "all"
        ? t("common:image_page.all_gallery")
        : activeBucket.kind === "legacy"
          ? t("common:image_page.legacy_archive")
          : activeSessionObj?.title || t("common:image_page.untitled_session");

  const isFeedEmpty =
    viewMode === "feed" && feedBatches.length === 0 && scopedPendingBatches.length === 0;

  return (
    <div
      data-app-shell=""
      className="relative flex h-full flex-col overflow-clip bg-[var(--ds-app-shell-surface)] text-foreground"
    >
      {/* 全窗口自定义壁纸底壳（与主对话界面 1:1 连续） */}
      {activeWallpaperMode ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 overflow-clip"
        >
          <div
            className="absolute inset-0 bg-cover bg-center bg-no-repeat"
            style={{ backgroundImage: "var(--ds-wallpaper-underlay-image)" }}
          />
          <div
            className="absolute inset-0"
            style={{ background: "var(--ds-wallpaper-underlay-wash)" }}
          />
        </div>
      ) : null}

      {/* 顶带：品牌 Logo 与窗口控制钮与主对话页严格同坐标 */}
      <div
        data-app-titlebar=""
        {...windowDragRegionProps()}
        className="relative z-[1] flex h-[var(--app-band-h)] shrink-0 select-none items-start"
      >
        <SidebarBrandRow className="ml-4 mt-1" />
        <WindowControlsBar className="ml-auto mt-1.5 mr-2" />
      </div>

      <WallpaperSettingsDialog
        open={wallpaperDialogOpen}
        onOpenChange={setWallpaperDialogOpen}
      />

      {/* 重命名创作主题模态框 */}
      <Dialog
        open={renamingSession !== null}
        onOpenChange={(open) => !open && setRenamingSession(null)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("common:image_page.rename_session")}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleConfirmRenameSession();
              }
            }}
            placeholder={t("common:image_page.untitled_session")}
          />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setRenamingSession(null)}>
              {t("common:image_page.cancel")}
            </Button>
            <Button
              type="button"
              disabled={!renameDraft.trim()}
              onClick={() => void handleConfirmRenameSession()}
            >
              OK
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 双浮卡空间主体 */}
      <div className="relative z-[1] flex min-h-0 flex-1 gap-2 overflow-clip px-2 pb-2">
        {/* 左侧悬浮圆角工作室侧栏卡 */}
        {!sidebarCollapsed ? (
          <aside
            data-sidebar-surface=""
            className="hidden w-[256px] shrink-0 flex-col overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-sidebar-surface)] shadow-[var(--ds-sidebar-shadow)] md:flex"
          >
            {/* 侧栏顶栏：返回主对话 + 收起侧栏 */}
            <div className="flex items-center justify-between px-3 pt-3 pb-2">
              <Button
                asChild
                variant="ghost"
                size="compact"
                className="h-8 gap-1.5 rounded-full px-2.5 text-xs text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <Link to="/">
                  <ArrowLeft className="size-3.5" />
                  <span>{t("common:image_page.back_to_chat")}</span>
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => setSidebarCollapsed(true)}
                aria-label="Toggle sidebar"
                className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              >
                <SidebarToggleIcon className="size-4" />
              </Button>
            </div>

            {/* 核心入口胶囊组 */}
            <div className="mx-3 space-y-0.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-1.5">
              <button
                type="button"
                onClick={() => {
                  setActiveBucket({ kind: "new" });
                  setViewMode("feed");
                  clearSelection();
                  requestAnimationFrame(() => composerTextareaRef.current?.focus());
                }}
                className={cn(
                  "flex h-8 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-[0.8125rem] transition-colors",
                  activeBucket.kind === "new" && viewMode === "feed"
                    ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                    : "text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface-hover)]",
                )}
              >
                <ComposeNewIcon className="size-4 shrink-0 text-[var(--ds-icon)]" />
                <span className="truncate">{t("common:image_page.new_session")}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveBucket({ kind: "all" });
                  setViewMode("gallery");
                  clearSelection();
                }}
                className={cn(
                  "flex h-8 w-full items-center justify-between gap-2 rounded-[10px] px-2.5 text-[0.8125rem] transition-colors",
                  activeBucket.kind === "all"
                    ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                    : "text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface-hover)]",
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <LayoutGrid className="size-4 shrink-0 text-[var(--ds-icon)]" strokeWidth={1.6} />
                  <span className="truncate">{t("common:image_page.all_gallery")}</span>
                </span>
                {images.length > 0 ? (
                  <span className="text-[0.6875rem] tabular-nums text-[var(--ds-text-tertiary)]">
                    {images.length}
                  </span>
                ) : null}
              </button>
            </div>

            {/* 创作主题滚动列表 */}
            <div className="mt-4 mb-1 flex items-center justify-between px-4">
              <span className="text-[0.6875rem] font-medium text-[var(--ds-text-tertiary)]">
                {t("common:image_page.sessions_heading")}
              </span>
            </div>

            <ScrollArea className="min-h-0 flex-1 px-2">
              <div className="space-y-0.5 px-1 pb-3">
                {sessions.length === 0 && legacyImages.length === 0 ? (
                  <p className="px-2 py-4 text-xs leading-relaxed text-[var(--ds-text-tertiary)]">
                    {t("common:image_page.no_sessions")}
                  </p>
                ) : null}

                {sessions.map((session) => {
                  const selected =
                    activeBucket.kind === "session" && activeBucket.sessionId === session.id;
                  const stat = sessionStats.get(session.id);
                  const isRunning = runningSessionIds.has(session.id);

                  return (
                    <div
                      key={session.id}
                      className={cn(
                        "group/sess relative flex items-center gap-2.5 rounded-[var(--ds-radius-md)] px-2 py-1.5 transition-colors",
                        selected
                          ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                          : "text-[var(--ds-text-primary)] hover:bg-[var(--ds-on-surface)]",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setActiveBucket({ kind: "session", sessionId: session.id });
                          setViewMode("feed");
                          clearSelection();
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <div className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)]">
                          {stat?.coverUrl ? (
                            <img
                              src={appendWebAuthQuery(stat.coverUrl)}
                              alt=""
                              className="size-full object-cover"
                            />
                          ) : (
                            <ImageCanvasIcon className="size-3.5 text-[var(--ds-icon)]" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[0.8125rem]">{session.title}</div>
                        </div>
                      </button>

                      {isRunning ? (
                        <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--ds-brand-primary)]" />
                      ) : stat?.count ? (
                        <span className="text-[0.6875rem] tabular-nums text-[var(--ds-text-tertiary)] group-hover/sess:opacity-0">
                          {stat.count}
                        </span>
                      ) : null}

                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label="Session menu"
                            className="absolute right-1.5 flex size-6 items-center justify-center rounded-md text-[var(--ds-text-secondary)] opacity-0 transition-opacity group-hover/sess:opacity-100 data-[state=open]:opacity-100 hover:bg-[var(--ds-on-surface-hover)] hover:text-[var(--ds-text-primary)]"
                          >
                            <MoreHorizontal className="size-3.5" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-40">
                          <DropdownMenuItem
                            onClick={() => {
                              setRenamingSession(session);
                              setRenameDraft(session.title);
                            }}
                          >
                            <Pencil className="size-3.5" />
                            <span>{t("common:image_page.rename_session")}</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => void handleDeleteSession(session)}
                          >
                            <Trash2 className="size-3.5" />
                            <span>{t("common:image_page.delete_session")}</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  );
                })}

                {legacyImages.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveBucket({ kind: "legacy" });
                      setViewMode("feed");
                      clearSelection();
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-[var(--ds-radius-md)] px-2 py-1.5 text-left transition-colors",
                      activeBucket.kind === "legacy"
                        ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                        : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
                    )}
                  >
                    <div className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md bg-[var(--ds-surface-300)] ring-1 ring-[var(--ds-divider)]">
                      {legacyImages[0]?.url ? (
                        <img
                          src={appendWebAuthQuery(legacyImages[0].url)}
                          alt=""
                          className="size-full object-cover"
                        />
                      ) : (
                        <FolderClock className="size-3.5 text-[var(--ds-icon)]" />
                      )}
                    </div>
                    <span className="min-w-0 flex-1 truncate text-[0.8125rem]">
                      {t("common:image_page.legacy_archive")}
                    </span>
                    <span className="text-[0.6875rem] tabular-nums text-[var(--ds-text-tertiary)]">
                      {legacyImages.length}
                    </span>
                  </button>
                ) : null}
              </div>
            </ScrollArea>

            {/* 侧栏底栏：与主对话侧栏保持完全一致的工具带 */}
            <div className="flex items-center gap-1 border-t border-[var(--ds-divider)] px-3 py-2">
              <Button
                asChild
                variant="ghost"
                size="icon-sm"
                className="size-8 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              >
                <SettingsLink
                  search="?section=models&sub=scenes"
                  title={t("common:image_page.model_settings")}
                  aria-label={t("common:image_page.model_settings")}
                >
                  <SettingsHexNutIcon className="size-4" />
                </SettingsLink>
              </Button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-8 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                    aria-label={t("common:conversation_sidebar.theme_color")}
                  >
                    <ChromaticLensIcon className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-56" side="top" align="start">
                  <DropdownMenuLabel>
                    {t("common:conversation_sidebar.theme_color")}
                  </DropdownMenuLabel>
                  {BUILTIN_COLOR_THEME_CATALOG.map((option) => {
                    const selected = option.id === colorTheme;
                    const swatch = option.preview[resolvedThemeMode];
                    return (
                      <DropdownMenuItem
                        key={option.id}
                        onClick={() => setColorTheme(option.id)}
                      >
                        <ThemeSwatchCircle bg={swatch.bg} accent={swatch.accent} size="sm" />
                        <span className="flex-1 truncate">
                          {t(`common:conversation_sidebar.${option.labelKey}`)}
                        </span>
                        <Check
                          className={
                            selected
                              ? "size-4 text-[var(--ds-brand-primary)]"
                              : "size-4 opacity-0"
                          }
                        />
                      </DropdownMenuItem>
                    );
                  })}
                  {userThemes.length > 0 ? (
                    <>
                      <DropdownMenuSeparator />
                      {userThemes.map((ut) => (
                        <DropdownMenuItem
                          key={ut.id}
                          onClick={() => setColorTheme(ut.id)}
                        >
                          <span className="flex-1 truncate">{ut.name}</span>
                          <Check
                            className={
                              ut.id === colorTheme
                                ? "size-4 text-[var(--ds-brand-primary)]"
                                : "size-4 opacity-0"
                            }
                          />
                        </DropdownMenuItem>
                      ))}
                    </>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setWallpaperDialogOpen(true)}>
                    <ImageCanvasIcon className="size-4" />
                    <span className="flex-1 truncate">
                      {t("common:conversation_sidebar.custom_wallpaper")}
                    </span>
                    {activeWallpaperMode ? (
                      <span className="size-1.5 shrink-0 rounded-full bg-[var(--ds-brand-primary)]" />
                    ) : null}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <ThemeModeToggle />

              <span className="ml-auto truncate text-xs text-[var(--ds-text-tertiary)] select-none">
                Studio
              </span>
            </div>
          </aside>
        ) : null}

        {/* 右侧主创作舞台圆角浮卡 */}
        <main
          data-primary-pane-frame=""
          onDragEnter={(e) => {
            if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
            e.preventDefault();
            dragDepthRef.current += 1;
            setDragActive(true);
          }}
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
            e.preventDefault();
          }}
          onDragLeave={(e) => {
            if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
            e.preventDefault();
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragActive(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            dragDepthRef.current = 0;
            setDragActive(false);
            if (e.dataTransfer?.files?.length) {
              void handleUploadFiles(e.dataTransfer.files);
            }
          }}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-primary-pane-surface)] shadow-[var(--ds-elevation-100)]"
        >
          {activeWallpaperMode === "pane" ? (
            <StudioWallpaperPaneUnderlay isHero={isFeedEmpty} />
          ) : null}

          {/* 全局拖入参考图毛玻璃浮层 */}
          {dragActive ? (
            <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-2 rounded-[var(--ds-radius-lg)] border-2 border-dashed border-[var(--ds-brand-primary)] bg-[var(--ds-surface-elevated)]/88 backdrop-blur-md">
              <ImagePlus className="size-8 text-[var(--ds-brand-primary)]" />
              <div className="text-sm font-medium text-[var(--ds-text-primary)]">
                {t("common:image_page.drop_overlay_title")}
              </div>
              <div className="text-xs text-[var(--ds-text-secondary)]">
                {t("common:image_page.drop_overlay_desc")}
              </div>
            </div>
          ) : null}

          {/* 舞台顶栏：标题、运行状态、创作流/画廊墙切换、搜索与筛选 */}
          <header className="relative z-[2] flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ds-divider)] px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Button
                asChild
                variant="ghost"
                size="icon-sm"
                className="size-7 rounded-full text-[var(--ds-icon)] md:hidden"
              >
                <Link to="/" aria-label={t("common:image_page.back_to_chat")}>
                  <ArrowLeft className="size-4" />
                </Link>
              </Button>

              {sidebarCollapsed ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setSidebarCollapsed(false)}
                  aria-label="Expand sidebar"
                  className="hidden size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] md:inline-flex"
                >
                  <SidebarToggleIcon collapsed className="size-4" />
                </Button>
              ) : null}

              <h1 className="truncate text-[0.9375rem] font-medium text-[var(--ds-text-primary)]">
                {stageTitle}
              </h1>

              {activeSessionObj ? (
                <button
                  type="button"
                  onClick={() => {
                    setRenamingSession(activeSessionObj);
                    setRenameDraft(activeSessionObj.title);
                  }}
                  title={t("common:image_page.rename_session")}
                  className="flex size-6 items-center justify-center rounded-full text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                >
                  <Pencil className="size-3" />
                </button>
              ) : null}

              {scopedImages.length > 0 ? (
                <span className="rounded-full bg-[var(--ds-on-surface)] px-2 py-0.5 text-[0.6875rem] tabular-nums text-[var(--ds-text-secondary)]">
                  {t("common:image_page.total_count", { count: scopedImages.length })}
                </span>
              ) : null}

              {runningBatchCount > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--ds-brand-primary)]/12 px-2.5 py-0.5 text-[0.6875rem] font-medium tabular-nums text-[var(--ds-brand-primary)]">
                  <Loader2 className="size-3 animate-spin" />
                  {t("common:image_page.running_batches", { count: runningBatchCount })}
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {/* 创作流 / 画廊墙 双模分段胶囊 */}
              <div className="inline-flex items-center rounded-full bg-[var(--ds-on-surface)] p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode("feed")}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors",
                    viewMode === "feed"
                      ? "bg-[var(--ds-surface-elevated)] font-medium text-[var(--ds-text-primary)] shadow-2xs"
                      : "text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  <Rows3 className="size-3.5" />
                  <span>{t("common:image_page.view_feed")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (activeBucket.kind === "new" && images.length > 0) {
                      setActiveBucket({ kind: "all" });
                    }
                    setViewMode("gallery");
                  }}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors",
                    viewMode === "gallery"
                      ? "bg-[var(--ds-surface-elevated)] font-medium text-[var(--ds-text-primary)] shadow-2xs"
                      : "text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  <LayoutGrid className="size-3.5" />
                  <span>{t("common:image_page.view_gallery")}</span>
                </button>
              </div>

              {/* 类型过滤 */}
              {images.length > 0 ? (
                <div className="hidden items-center rounded-full bg-[var(--ds-on-surface)] p-0.5 lg:inline-flex">
                  {(
                    [
                      ["all", "common:image_page.filter_all"],
                      ["generation", "common:image_page.filter_generate"],
                      ["edit", "common:image_page.filter_edit"],
                    ] as const
                  ).map(([key, labelKey]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setGalleryFilter(key)}
                      className={cn(
                        "h-7 rounded-full px-2.5 text-xs transition-colors",
                        galleryFilter === key
                          ? "bg-[var(--ds-surface-elevated)] font-medium text-[var(--ds-text-primary)] shadow-2xs"
                          : "text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]",
                      )}
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
              ) : null}

              {/* 搜索提示词/模型 */}
              {images.length > 0 ? (
                <div className="relative hidden sm:block">
                  <OpticalSearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--ds-icon)]" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t("common:image_page.search_placeholder")}
                    className="h-8 w-40 rounded-full bg-[var(--ds-on-surface)] pr-3 pl-7 text-xs text-[var(--ds-text-primary)] placeholder:text-[var(--ds-text-tertiary)] focus:w-52 focus:outline-none focus:ring-1 focus:ring-[var(--ds-divider)] transition-[width]"
                  />
                </div>
              ) : null}

              {/* 批量多选开关 */}
              {scopedImages.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  onClick={() => (selectionMode ? clearSelection() : setSelectionMode(true))}
                  className={cn(
                    "h-8 gap-1.5 rounded-full px-2.5 text-xs",
                    selectionMode
                      ? "bg-[var(--ds-on-surface-active)] font-medium text-[var(--ds-text-primary)]"
                      : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  <ChecklistSelectIcon className="size-3.5" />
                  <span className="hidden sm:inline">{t("common:image_page.select")}</span>
                </Button>
              ) : null}
            </div>
          </header>

          {/* 批量管理悬浮横栏 */}
          {selectionMode ? (
            <div className="relative z-[2] flex flex-wrap items-center gap-2 border-b border-[var(--ds-divider)] bg-[var(--ds-surface-elevated)] px-4 py-2">
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={clearSelection}
                disabled={batchBusy}
                className="rounded-full"
              >
                <X className="size-3.5" />
                <span>{t("common:image_page.cancel")}</span>
              </Button>
              <span className="text-xs font-medium tabular-nums text-[var(--ds-text-primary)]">
                {t("common:image_page.selected_count", { count: selectedIds.size })}
              </span>
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="tertiary"
                  size="compact"
                  disabled={batchBusy || selectedIds.size === scopedImages.length}
                  onClick={() => setSelectedIds(new Set(scopedImages.map((it) => it.id)))}
                  className="rounded-full"
                >
                  <SelectionBoxIcon
                    checked={
                      scopedImages.length > 0 && selectedIds.size === scopedImages.length
                    }
                    className="size-3.5"
                  />
                  <span>{t("common:image_page.select_all")}</span>
                </Button>
                <Button
                  type="button"
                  variant="tertiary"
                  size="compact"
                  disabled={batchBusy || selectedIds.size === 0}
                  onClick={() => void handleDownloadSelected()}
                  className="rounded-full"
                >
                  <Download className="size-3.5" />
                  <span>{t("common:image_page.download_selected")}</span>
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="compact"
                  disabled={batchBusy || selectedIds.size === 0}
                  onClick={() =>
                    void handleDeleteArtworks(
                      [...selectedIds],
                      t("common:image_page.delete_selected_confirm", {
                        count: selectedIds.size,
                      }),
                    )
                  }
                  className="rounded-full"
                >
                  {batchBusy ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="size-3.5" />
                  )}
                  <span>{t("common:image_page.delete_selected")}</span>
                </Button>
              </div>
            </div>
          ) : null}

          {/* 主内容滚动舞台 */}
          <ScrollArea className="relative z-[1] min-h-0 flex-1">
            {viewMode === "feed" ? (
              isFeedEmpty ? (
                <StudioEmptyHero
                  onPickTemplate={({ prompt: tplPrompt, aspectRatio }) => {
                    setPrompt(tplPrompt);
                    setParams((prev) =>
                      sanitizeParamsForCapability({ ...prev, aspectRatio }, capability),
                    );
                    requestAnimationFrame(() => composerTextareaRef.current?.focus());
                  }}
                />
              ) : (
                <div className="mx-auto max-w-4xl space-y-4 px-4 py-5">
                  {feedBatches.map((batch) => (
                    <CreationBatchCard
                      key={batch.batchId}
                      batch={batch}
                      selectionMode={selectionMode}
                      selectedIds={selectedIds}
                      onToggleSelect={(id) =>
                        setSelectedIds((curr) => {
                          const next = new Set(curr);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          return next;
                        })
                      }
                      onBeginSelection={(id) => {
                        setSelectionMode(true);
                        setSelectedIds(new Set([id]));
                      }}
                      onPreview={setLightboxArtwork}
                      onUseAsReference={handleUseArtworkAsReference}
                      onReuseParams={handleReuseArtworkParams}
                      onRerunBatch={handleRerunBatch}
                      onDeleteSingle={(art) =>
                        void handleDeleteArtworks(
                          [art.id],
                          t("common:image_page.delete_selected_confirm", { count: 1 }),
                        )
                      }
                      onDeleteBatch={(b) =>
                        void handleDeleteArtworks(
                          b.images.map((it) => it.id),
                          t("common:image_page.delete_batch_confirm", {
                            count: b.images.length,
                          }),
                        )
                      }
                    />
                  ))}

                  {scopedPendingBatches.map((pending) => (
                    <PendingBatchCard
                      key={pending.batchId}
                      batch={pending}
                      onCancel={(bid) => {
                        const target = pendingBatches.find((b) => b.batchId === bid);
                        target?.controller.abort();
                      }}
                      onRetry={(failed) => {
                        const modelOpt =
                          imageModels.find((m) => m.id === failed.modelUuid) ?? selectedModel;
                        if (!modelOpt) return;
                        void dispatchGenerationBatch({
                          promptText: failed.prompt,
                          modelOption: modelOpt,
                          batchCount: failed.count,
                          batchParams: failed.params,
                          refs: failed.referenceImages,
                          mask: failed.maskAsset ?? null,
                          targetSessionId: failed.sessionId,
                          reuseBatchId: failed.batchId,
                        });
                      }}
                      onDismiss={(bid) =>
                        setPendingBatches((prev) => prev.filter((b) => b.batchId !== bid))
                      }
                    />
                  ))}
                  <div ref={feedEndRef} className="h-1" />
                </div>
              )
            ) : scopedImages.length === 0 ? (
              <div className="flex min-h-[320px] flex-col items-center justify-center gap-2 px-4 py-16 text-center">
                <ImageCanvasIcon className="size-8 text-[var(--ds-text-tertiary)]" />
                <p className="text-sm text-[var(--ds-text-secondary)]">
                  {t("common:image_page.empty_gallery")}
                </p>
              </div>
            ) : (
              <div className="mx-auto max-w-6xl px-4 py-5">
                <div className="columns-1 gap-3 sm:columns-2 lg:columns-3 xl:columns-4">
                  {scopedImages.map((artwork) => (
                    <GalleryArtworkCard
                      key={artwork.id}
                      artwork={artwork}
                      selectionMode={selectionMode}
                      selected={selectedIds.has(artwork.id)}
                      onToggleSelect={(id) =>
                        setSelectedIds((curr) => {
                          const next = new Set(curr);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          return next;
                        })
                      }
                      onBeginSelection={(id) => {
                        setSelectionMode(true);
                        setSelectedIds(new Set([id]));
                      }}
                      onPreview={setLightboxArtwork}
                      onUseAsReference={handleUseArtworkAsReference}
                      onDelete={(art) =>
                        void handleDeleteArtworks(
                          [art.id],
                          t("common:image_page.delete_selected_confirm", { count: 1 }),
                        )
                      }
                    />
                  ))}
                </div>
              </div>
            )}
          </ScrollArea>

          {/* 底部常驻悬浮创作工作台（创作流模式下停靠底部） */}
          {viewMode === "feed" ? (
            <div className="relative z-[2] shrink-0">
              <StudioComposer
                prompt={prompt}
                onPromptChange={setPrompt}
                models={imageModels}
                selectedModel={selectedModel}
                onSelectModel={(uuid) => void handleSelectModel(uuid)}
                capability={capability}
                params={params}
                count={count}
                onPatchParams={(patch) =>
                  setParams((prev) => sanitizeParamsForCapability({ ...prev, ...patch }, capability))
                }
                onChangeCount={(n) => setCount(Math.max(1, Math.min(capability.maxCount, n)))}
                onResetParams={() => {
                  setCount(1);
                  setParams(sanitizeParamsForCapability({}, capability));
                }}
                referenceImages={referenceImages}
                maskAsset={maskAsset}
                uploadingReferences={uploadingReferences}
                recentArtworks={images}
                onUploadFiles={handleUploadFiles}
                onAddRecentArtworkAsReference={handleUseArtworkAsReference}
                onImportReferenceUrl={handleImportReferenceUrl}
                onRemoveReference={handleRemoveReference}
                onClearReferences={() => {
                  setReferenceImages([]);
                  setMaskAsset(null);
                }}
                onOpenMaskEditor={() => setMaskDialogOpen(true)}
                onClearMask={() => setMaskAsset(null)}
                onSubmit={handleSubmitFromComposer}
                textareaRef={composerTextareaRef}
              />
            </div>
          ) : null}
        </main>
      </div>

      {/* 局部涂抹重绘遮罩编辑器 */}
      <MaskEditorDialog
        open={maskDialogOpen}
        onOpenChange={setMaskDialogOpen}
        sourceImage={referenceImages[0] ?? null}
        onApplyMask={(uploadedMask) => setMaskAsset(uploadedMask)}
      />

      {/* 双栏沉浸式灯箱与作品元数据检视器 */}
      <ArtworkLightbox
        artwork={lightboxArtwork}
        galleryList={scopedImages.length > 0 ? scopedImages : images}
        onSelectArtwork={setLightboxArtwork}
        onClose={() => setLightboxArtwork(null)}
        onUseAsReference={handleUseArtworkAsReference}
        onReuseParams={handleReuseArtworkParams}
        onDelete={(art) =>
          void handleDeleteArtworks(
            [art.id],
            t("common:image_page.delete_selected_confirm", { count: 1 }),
          )
        }
      />
    </div>
  );
}
