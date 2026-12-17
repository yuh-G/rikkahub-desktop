import * as React from "react";
import {
  ArrowLeft,
  Download,
  ExternalLink,
  ImagePlus,
  LayoutGrid,
  Loader2,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";

import {
  isImageCapableModel,
  normalizeImageAspectRatio,
  pickImageGenerationModel,
  resolveEffectiveImageProvider,
  resolveImageModelCapability,
  sanitizeParamsForCapability,
  type ImageModelCapabilitySpec,
} from "@server/media/image-capabilities";
import { ThemeModeToggle, ThemePaletteMenu } from "~/components/conversation-sidebar";
import { ArtworkLightbox } from "~/components/image-studio/artwork-lightbox";
import { GalleryArtworkCard } from "~/components/image-studio/creation-cards";
import { StudioArtboard } from "~/components/image-studio/studio-artboard";
import { StudioComposer } from "~/components/image-studio/studio-composer";
import { StudioFilmstrip } from "~/components/image-studio/studio-filmstrip";
import { StudioInspector } from "~/components/image-studio/studio-inspector";
import {
  distributeIntoColumns,
  downloadArtworkBlob,
  resolveMasonryColumnCount,
  type GeneratedImage,
  type ImageGalleryFilter,
  type ImageModelOption,
  type ImageStudioPrimaryMode,
  type PendingImageBatch,
  type UploadedImageAsset,
} from "~/components/image-studio/types";
import { SettingsLink } from "~/components/settings/settings-link";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import { useActiveWallpaperMode } from "~/components/theme-provider";
import {
  ChecklistSelectIcon,
  ImageCanvasIcon,
  SelectionBoxIcon,
  SettingsHexNutIcon,
  SidebarToggleIcon,
} from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SearchInput } from "~/components/ui/search-input";
import { SegmentedTabs } from "~/components/ui/segmented-tabs";
import { Sheet, SheetContent, SheetTitle } from "~/components/ui/sheet";
import {
  AppShellWallpaperUnderlay,
  WallpaperPaneStageUnderlay,
} from "~/components/wallpaper-underlay";
import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import i18n from "~/i18n";
import { extractErrorMessage } from "~/lib/error";
import { onHotkeyAction } from "~/lib/hotkey-events";
import { normalizeImageForModelUpload } from "~/lib/image-normalize";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import { confirmDialog } from "~/stores/confirm-store";
import { useImageStudioStore } from "~/stores/image-studio-store";

const FALLBACK_CAPABILITY: ImageModelCapabilitySpec = resolveImageModelCapability(
  undefined,
  undefined,
);

export function meta() {
  return [{ title: `${i18n.t("common:image_page.title")} - RikkaHub` }];
}

export default function ImagesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const settings = useSettingsStore((state) => state.settings);
  const activeWallpaperMode = useActiveWallpaperMode();

  const [inspectorCollapsed, setInspectorCollapsed] = React.useState(false);
  const [mobileInspectorOpen, setMobileInspectorOpen] = React.useState(false);
  const [preparingMask, setPreparingMask] = React.useState(false);

  // 窗口拉宽至桌面断点 (>= lg) 时自动关闭窄屏参数抽屉，避免遮挡桌面内联左栏
  React.useEffect(() => {
    if (!mobileInspectorOpen || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = (e: MediaQueryListEvent | MediaQueryList) => {
      if (e.matches) setMobileInspectorOpen(false);
    };
    onChange(mql);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [mobileInspectorOpen]);

  // 常驻单源画室状态机：唯一一级正交模式 primaryMode ("studio" | "library")
  // 画室域 (studioImages) 独占驱动画板、胶片条与最近参考图；会话域 (chatImages) 仅在作品库只读聚合。
  const studioImages = useImageStudioStore((s) => s.studioImages);
  const chatImages = useImageStudioStore((s) => s.chatImages);
  const primaryMode = useImageStudioStore((s) => s.primaryMode);
  const galleryFilter = useImageStudioStore((s) => s.galleryFilter);
  const searchQuery = useImageStudioStore((s) => s.searchQuery);
  const lastChatPath = useImageStudioStore((s) => s.lastChatPath);
  const isBlankCanvas = useImageStudioStore((s) => s.isBlankCanvas);
  const selectedArtworkId = useImageStudioStore((s) => s.selectedArtworkId);
  const selectedPendingBatchId = useImageStudioStore((s) => s.selectedPendingBatchId);
  const newlyRevealedIds = useImageStudioStore((s) => s.newlyRevealedIds);
  const studioModelOverrideId = useImageStudioStore((s) => s.studioModelOverrideId);
  const prompt = useImageStudioStore((s) => s.prompt);
  const count = useImageStudioStore((s) => s.count);
  const seedLocked = useImageStudioStore((s) => s.seedLocked);
  const params = useImageStudioStore((s) => s.params);
  const referenceImages = useImageStudioStore((s) => s.referenceImages);
  const maskAsset = useImageStudioStore((s) => s.maskAsset);
  const draftMask = useImageStudioStore((s) => s.draftMask);
  const pendingBatches = useImageStudioStore((s) => s.pendingBatches);
  const hasActiveMask = Boolean(maskAsset || draftMask);

  const setStudioImages = useImageStudioStore((s) => s.setStudioImages);
  const setPrimaryMode = useImageStudioStore((s) => s.setPrimaryMode);
  const setGalleryFilter = useImageStudioStore((s) => s.setGalleryFilter);
  const setSearchQuery = useImageStudioStore((s) => s.setSearchQuery);
  const consumeNewlyRevealed = useImageStudioStore((s) => s.consumeNewlyRevealed);
  const startNewBlankCanvas = useImageStudioStore((s) => s.startNewBlankCanvas);
  const selectArtworkOnCanvas = useImageStudioStore((s) => s.selectArtworkOnCanvas);
  const selectPendingBatchOnCanvas = useImageStudioStore((s) => s.selectPendingBatchOnCanvas);
  const setStudioModelOverrideId = useImageStudioStore((s) => s.setStudioModelOverrideId);
  const setPrompt = useImageStudioStore((s) => s.setPrompt);
  const setCount = useImageStudioStore((s) => s.setCount);
  const setSeedLocked = useImageStudioStore((s) => s.setSeedLocked);
  const setParams = useImageStudioStore((s) => s.setParams);
  const setReferenceImages = useImageStudioStore((s) => s.setReferenceImages);
  const setMaskAsset = useImageStudioStore((s) => s.setMaskAsset);
  const setDraftMask = useImageStudioStore((s) => s.setDraftMask);
  const loadArtworkIntoStudio = useImageStudioStore((s) => s.loadArtworkIntoStudio);
  const openExternalImageInStudio = useImageStudioStore((s) => s.openExternalImageInStudio);
  const refreshStudioData = useImageStudioStore((s) => s.refreshStudioData);
  const dispatchGenerationBatch = useImageStudioStore((s) => s.dispatchGenerationBatch);
  const cancelPendingBatch = useImageStudioStore((s) => s.cancelPendingBatch);
  const dismissPendingBatch = useImageStudioStore((s) => s.dismissPendingBatch);

  // 与设置页 (SettingsDialogBody) 严格同源的页签切换动效门控：
  // 首次进入路由直出零双重淡入；发生模式切换或二级筛选切换后，旧视图同帧移除、新视图以 .rk-content-enter (140ms var(--ds-ease-soft) 0.65→1 原地无位移纯透明度落定) 柔和承接。
  const initialModeRef = React.useRef<ImageStudioPrimaryMode>(primaryMode);
  const hasSwitchedModeRef = React.useRef(false);
  if (initialModeRef.current !== primaryMode) {
    hasSwitchedModeRef.current = true;
  }
  const animateModeSwitch = hasSwitchedModeRef.current;

  // 二级筛选切换动效仅在当前这一帧由 galleryFilter 改变触发时激活，避免从画板切入作品库时外层与内层双重叠加 0.65×0.65 透明度。
  const prevFilterRef = React.useRef<ImageGalleryFilter>(galleryFilter);
  const prevModeForFilterRef = React.useRef<ImageStudioPrimaryMode>(primaryMode);
  let animateFilterSwitch = false;
  if (prevModeForFilterRef.current !== primaryMode) {
    prevModeForFilterRef.current = primaryMode;
    prevFilterRef.current = galleryFilter;
  } else if (prevFilterRef.current !== galleryFilter) {
    animateFilterSwitch = true;
    prevFilterRef.current = galleryFilter;
  }

  const [uploadingReferences, setUploadingReferences] = React.useState(false);
  const [dragActive, setDragActive] = React.useState(false);
  const dragDepthRef = React.useRef(0);
  const [lightboxArtwork, setLightboxArtwork] = React.useState<GeneratedImage | null>(null);
  const [selectionMode, setSelectionMode] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<string>>(new Set());
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [masonryCols, setMasonryCols] = React.useState(4);

  const composerTextareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const quickUploadInputRef = React.useRef<HTMLInputElement | null>(null);
  const galleryHostRef = React.useRef<HTMLDivElement | null>(null);

  // 作品库先行后列自适应列数监听
  React.useEffect(() => {
    if (primaryMode !== "library") return;
    const host = galleryHostRef.current;
    if (!host) return;
    const updateCols = () => {
      const next = resolveMasonryColumnCount(host.clientWidth);
      setMasonryCols((prev) => (prev === next ? prev : next));
    };
    updateCols();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateCols);
    observer.observe(host);
    return () => observer.disconnect();
  }, [primaryMode]);

  // 1. 单源生图模型发现与严格优先级解析（与后端 ImageService 同源对齐：
  //    ① 画板显式选定 → ②【设置-模型-场景模型-图像生成】→ ③ 主对话生图模型智能兜底 → ④ 首个可用生图模型）
  const imageModels = React.useMemo<ImageModelOption[]>(() => {
    if (!settings) return [];
    const out: ImageModelOption[] = [];
    for (const provider of settings.providers) {
      if (provider.enabled === false) continue;
      for (const model of provider.models ?? []) {
        if (!isImageCapableModel(model, provider)) continue;
        const effProvider = resolveEffectiveImageProvider(provider, model);
        const capability = resolveImageModelCapability(effProvider, model);
        out.push({
          ...model,
          providerId: provider.id,
          providerName: provider.name,
          providerType: String(effProvider.type ?? ""),
          providerBaseUrl:
            typeof effProvider.baseUrl === "string" ? effProvider.baseUrl : undefined,
          providerOAuthFlow:
            typeof effProvider.oauthFlow === "string" ? effProvider.oauthFlow : undefined,
          capability,
        });
      }
    }
    return out;
  }, [settings]);

  const { selectedModel, modelResolutionBadge } = React.useMemo<{
    selectedModel: ImageModelOption | undefined;
    modelResolutionBadge: "scene_default" | "chat_fallback" | "override" | null;
  }>(() => {
    if (imageModels.length === 0 || !settings) {
      return { selectedModel: undefined, modelResolutionBadge: null };
    }
    const sceneId = settings.imageGenerationModelId?.trim() || "";
    const picked = pickImageGenerationModel(settings.providers ?? [], {
      overrideModelId: studioModelOverrideId ?? undefined,
      sceneModelId: sceneId || undefined,
      fallbackChatModelId: settings.chatModelId?.trim() || undefined,
    });
    if (picked) {
      const matched = imageModels.find((m) => m.id === picked.model.id);
      if (matched) {
        if (picked.source === "override") {
          return {
            selectedModel: matched,
            modelResolutionBadge:
              sceneId && (matched.id === sceneId || matched.modelId === sceneId)
                ? "scene_default"
                : "override",
          };
        }
        return {
          selectedModel: matched,
          modelResolutionBadge:
            picked.source === "scene_default" ? "scene_default" : "chat_fallback",
        };
      }
    }
    return { selectedModel: imageModels[0], modelResolutionBadge: null };
  }, [imageModels, settings, studioModelOverrideId]);

  const capability = selectedModel?.capability ?? FALLBACK_CAPABILITY;
  const selectedModelId = selectedModel?.id ?? null;

  React.useEffect(() => {
    setParams((prev) => sanitizeParamsForCapability(prev, capability, { preserveDraftText: true }));
    const storeState = useImageStudioStore.getState();
    const clampedCount = Math.max(1, Math.min(capability.maxCount, storeState.count));
    if (clampedCount !== storeState.count) setCount(clampedCount);
    if (!capability.canMask) {
      if (storeState.maskAsset) setMaskAsset(null);
      if (storeState.draftMask) setDraftMask(null);
    }
    if (capability.canEdit) {
      const maxCap = Math.max(1, capability.maxReferenceImages || 1);
      if (storeState.referenceImages.length > maxCap) {
        setReferenceImages((curr) => curr.slice(0, maxCap));
      }
    }
    // 仅在生效模型切换时归一化参数与参考图上限，避免 SSE settings 引用刷新重复冲刷草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModelId]);

  // 2. 拉取最新作品库
  React.useEffect(() => {
    void refreshStudioData().catch((err) => {
      toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
    });
  }, [refreshStudioData, t]);

  // 3. 响应从主对话传入的 `?refine=...` 图片直链参数（一键载入画板精修）
  const refineParam = searchParams.get("refine");
  React.useEffect(() => {
    if (!refineParam) return;
    const next = new URLSearchParams(searchParams);
    next.delete("refine");
    setSearchParams(next, { replace: true });
    void openExternalImageInStudio(refineParam)
      .then(() => {
        requestAnimationFrame(() => composerTextareaRef.current?.focus());
      })
      .catch((err) => {
        toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
      });
  }, [openExternalImageInStudio, refineParam, searchParams, setSearchParams, t]);

  // 4. 模型选择与场景默认保存
  const handleSaveAsSceneDefault = React.useCallback(
    async (modelUuid: string) => {
      patchSettingsLocal({ imageGenerationModelId: modelUuid });
      setStudioModelOverrideId(null);
      try {
        await api.post("settings/default-models", { imageGenerationModelId: modelUuid });
        toast.success(t("common:image_page.scene_default_saved"));
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
      }
    },
    [setStudioModelOverrideId, t],
  );

  const handleSelectModel = React.useCallback(
    (modelUuid: string) => {
      const currentSceneId = settings?.imageGenerationModelId?.trim() || "";
      if (!currentSceneId) {
        void handleSaveAsSceneDefault(modelUuid);
        return;
      }
      setStudioModelOverrideId(modelUuid === currentSceneId ? null : modelUuid);
    },
    [handleSaveAsSceneDefault, setStudioModelOverrideId, settings?.imageGenerationModelId],
  );

  // 5. 底图与参考素材上传/导入/复用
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
        if (primaryMode !== "studio") {
          setPrimaryMode("studio");
        }
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
      } finally {
        setUploadingReferences(false);
      }
    },
    [maxRefLimit, primaryMode, referenceImages.length, setPrimaryMode, setReferenceImages, t],
  );

  const handleImportReferenceUrl = React.useCallback(
    async (rawUrl: string) => {
      if (referenceImages.length >= maxRefLimit) {
        toast.info(
          t("common:image_page.reference_limit_hint", {
            count: referenceImages.length,
            max: maxRefLimit,
          }),
        );
        return;
      }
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
    [maxRefLimit, referenceImages.length, setReferenceImages, t],
  );

  const handleEnsureAssetAsPrimaryBase = React.useCallback(
    (asset: UploadedImageAsset) => {
      setReferenceImages((curr) => {
        if (curr[0]?.id === asset.id) return curr;
        setMaskAsset(null);
        setDraftMask(null);
        const without = curr.filter((it) => it.id !== asset.id);
        return [asset, ...without].slice(0, maxRefLimit);
      });
    },
    [maxRefLimit, setDraftMask, setMaskAsset, setReferenceImages],
  );

  const handleUseArtworkAsBase = React.useCallback(
    (artwork: GeneratedImage) => {
      const asset: UploadedImageAsset = {
        id: artwork.fileId,
        url: artwork.url,
        fileName: artwork.fileName,
        mime: artwork.mime,
      };
      handleEnsureAssetAsPrimaryBase(asset);
      selectArtworkOnCanvas(artwork);
      toast.success(t("common:image_page.added_as_reference"));
      requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [handleEnsureAssetAsPrimaryBase, selectArtworkOnCanvas, t],
  );

  const handleLoadArtworkIntoStudio = React.useCallback(
    (artwork: GeneratedImage, asBase = true) => {
      // 来自对话的只读投影图片：物理克隆独立底图开启全新画室创作（Copy-on-Edit，1 变 2，绝不覆盖原会话）
      if (artwork.readonly) {
        void openExternalImageInStudio(artwork.url, {
          prompt: artwork.prompt,
          aspectRatio: artwork.aspectRatio,
        })
          .then(() => {
            requestAnimationFrame(() => composerTextareaRef.current?.focus());
          })
          .catch((err) => {
            toast.error(extractErrorMessage(err, t("common:errors.read_image_failed")));
          });
        return;
      }
      const targetModel =
        imageModels.find((m) => m.id === artwork.modelId || m.modelId === artwork.modelId) ??
        selectedModel;
      if (targetModel && targetModel.id !== selectedModel?.id) {
        handleSelectModel(targetModel.id);
      }
      loadArtworkIntoStudio(artwork, targetModel?.capability ?? capability, asBase);
      requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [
      capability,
      handleSelectModel,
      imageModels,
      loadArtworkIntoStudio,
      openExternalImageInStudio,
      selectedModel,
      t,
    ],
  );

  const handleRemoveReference = React.useCallback(
    (fileId: number) => {
      setReferenceImages((curr) => {
        if (curr[0]?.id === fileId) {
          setMaskAsset(null);
          setDraftMask(null);
        }
        return curr.filter((it) => it.id !== fileId);
      });
    },
    [setDraftMask, setMaskAsset, setReferenceImages],
  );

  const handleClearMask = React.useCallback(() => {
    setMaskAsset(null);
    setDraftMask(null);
  }, [setDraftMask, setMaskAsset]);

  // 6. 返回进入前对话路由 & 定位原对话（单向只读溯源）
  const handleBackToChat = React.useCallback(() => {
    navigate(lastChatPath || "/");
  }, [lastChatPath, navigate]);

  const handleOpenSourceChat = React.useCallback(
    (conversationId: string) => {
      navigate(`/c/${encodeURIComponent(conversationId)}`);
    },
    [navigate],
  );

  // 7. 当前画板激活作品与父图血缘计算（严格仅消费画室域 studioImages）
  const activeArtwork = React.useMemo<GeneratedImage | null>(() => {
    if (isBlankCanvas || selectedArtworkId === null) return null;
    return studioImages.find((img) => img.id === selectedArtworkId) ?? studioImages[0] ?? null;
  }, [isBlankCanvas, selectedArtworkId, studioImages]);

  const handleToggleSeedLock = React.useCallback(() => {
    setSeedLocked((prev) => {
      const next = !prev;
      if (next && params.seed == null && activeArtwork?.seed !== undefined) {
        setParams((p) => ({ ...p, seed: activeArtwork.seed }));
      }
      return next;
    });
  }, [activeArtwork?.seed, params.seed, setParams, setSeedLocked]);

  const handlePatchDraftParams = React.useCallback(
    (patch: Partial<typeof params>) => {
      setParams((prev) =>
        sanitizeParamsForCapability({ ...prev, ...patch }, capability, {
          preserveDraftText: true,
        }),
      );
    },
    [capability, setParams],
  );

  const activePendingBatch = React.useMemo<PendingImageBatch | null>(() => {
    if (!selectedPendingBatchId) return null;
    return pendingBatches.find((b) => b.batchId === selectedPendingBatchId) ?? null;
  }, [pendingBatches, selectedPendingBatchId]);

  const runningBatchCount = React.useMemo(
    () => pendingBatches.filter((b) => b.status === "running").length,
    [pendingBatches],
  );

  // 8. 提交生图 / 改图 / 局部重绘
  const handleSubmitFromComposer = React.useCallback(() => {
    if (!selectedModel) {
      toast.error(t("common:image_page.no_model"));
      return;
    }
    const primaryBaseId = referenceImages[0]?.id;
    const matchedParent =
      primaryBaseId !== undefined
        ? studioImages.find((img) => img.fileId === primaryBaseId)?.id
        : undefined;

    void dispatchGenerationBatch({
      promptText: prompt,
      modelOption: selectedModel,
      fallbackChatModelUuid: settings?.chatModelId || undefined,
      parentImageId: matchedParent,
      batchCount: count,
      batchParams: params,
      refs: referenceImages,
      mask: maskAsset,
      draftMaskBlob: draftMask?.blob ?? null,
    });
  }, [
    count,
    dispatchGenerationBatch,
    draftMask?.blob,
    maskAsset,
    params,
    prompt,
    referenceImages,
    selectedModel,
    settings?.chatModelId,
    studioImages,
    t,
  ]);

  // 9. 删除与批量管理
  const clearSelection = React.useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  const handleDeleteArtworks = React.useCallback(
    async (targetIds: string[], confirmTitle: string) => {
      const writableIds = targetIds.filter((id) => !id.startsWith("chatproj:"));
      if (writableIds.length === 0 || batchBusy) return;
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
        await api.post("images/batch-delete", { ids: writableIds });
        const idSet = new Set(writableIds);
        setStudioImages((curr) => curr.filter((img) => !idSet.has(img.id)));
        setLightboxArtwork((curr) => (curr && idSet.has(curr.id) ? null : curr));
        setSelectedIds((curr) => {
          const next = new Set(curr);
          for (const id of writableIds) next.delete(id);
          return next;
        });
        toast.success(
          writableIds.length > 1
            ? t("common:image_page.delete_selected_done", { count: writableIds.length })
            : t("common:image_page.delete_done"),
        );
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.delete_failed")));
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, setStudioImages, t],
  );

  // 10. 作品库聚合视图（画室可写作品 + 来自对话的只读投影）与筛选派生
  const libraryImages = React.useMemo<GeneratedImage[]>(() => {
    if (chatImages.length === 0) return studioImages;
    if (studioImages.length === 0) return chatImages;
    return [...studioImages, ...chatImages].sort((a, b) => b.createdAt - a.createdAt);
  }, [chatImages, studioImages]);

  const filteredLibraryImages = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return libraryImages.filter((img) => {
      const isChat = Boolean(img.readonly || img.origin?.surface === "chat");
      if (galleryFilter === "chat" && !isChat) return false;
      if (galleryFilter === "studio" && isChat) return false;
      if (galleryFilter === "edit" && img.type !== "image_edit" && !img.parentImageId) {
        return false;
      }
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
  }, [galleryFilter, libraryImages, searchQuery]);

  const masonryColumns = React.useMemo(
    () => distributeIntoColumns(filteredLibraryImages, masonryCols),
    [filteredLibraryImages, masonryCols],
  );

  const hasActiveLibraryFilters = galleryFilter !== "all" || Boolean(searchQuery.trim());

  const visibleSelectedImages = React.useMemo(
    () => filteredLibraryImages.filter((item) => selectedIds.has(item.id)),
    [filteredLibraryImages, selectedIds],
  );

  const allFilteredSelected =
    filteredLibraryImages.length > 0 &&
    visibleSelectedImages.length === filteredLibraryImages.length;

  const writableSelectedIds = React.useMemo(
    () => visibleSelectedImages.filter((item) => !item.readonly).map((item) => item.id),
    [visibleSelectedImages],
  );

  const onlyReadonlySelected =
    visibleSelectedImages.length > 0 && writableSelectedIds.length === 0;
  const singleReadonlyChatId =
    onlyReadonlySelected && visibleSelectedImages.length === 1
      ? (visibleSelectedImages[0]?.origin?.conversationId ?? null)
      : null;

  const handleDownloadSelected = React.useCallback(async () => {
    if (visibleSelectedImages.length === 0) return;
    toast.success(t("common:image_page.download_started", { count: visibleSelectedImages.length }));
    for (const item of visibleSelectedImages) {
      try {
        await downloadArtworkBlob(item.url, item.fileName, item.mime);
      } catch (err) {
        toast.error(extractErrorMessage(err, t("common:image_page.generate_failed")));
        break;
      }
    }
  }, [t, visibleSelectedImages]);

  // 11. 接入全站快捷键与胶片上下方向键切图
  const hotkeyRef = React.useRef({
    clearSelection,
    setPrimaryMode,
    startNewBlankCanvas,
  });
  hotkeyRef.current = {
    clearSelection,
    setPrimaryMode,
    startNewBlankCanvas,
  };

  React.useEffect(() => {
    const offNew = onHotkeyAction("newConversation", () => {
      hotkeyRef.current.startNewBlankCanvas();
      hotkeyRef.current.clearSelection();
      requestAnimationFrame(() => composerTextareaRef.current?.focus());
    });
    const offSearch = onHotkeyAction("searchConversations", () => {
      hotkeyRef.current.setPrimaryMode("library");
      requestAnimationFrame(() => searchInputRef.current?.focus());
    });
    return () => {
      offNew();
      offSearch();
    };
  }, []);

  React.useEffect(() => {
    if (primaryMode !== "studio" || lightboxArtwork || studioImages.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "INPUT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const idx = activeArtwork ? studioImages.findIndex((it) => it.id === activeArtwork.id) : -1;
      if (idx < 0) return;
      const nextIdx = e.key === "ArrowUp" ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < studioImages.length) {
        e.preventDefault();
        selectArtworkOnCanvas(studioImages[nextIdx]!);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeArtwork, lightboxArtwork, primaryMode, selectArtworkOnCanvas, studioImages]);

  React.useEffect(() => {
    if (!selectionMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clearSelection, selectionMode]);

  const showDesktopInspector = primaryMode === "studio" && !inspectorCollapsed;

  const renderStudioInspector = () => (
    <StudioInspector
      models={imageModels}
      selectedModel={selectedModel}
      modelResolutionBadge={modelResolutionBadge}
      onSelectModel={handleSelectModel}
      onSaveAsSceneDefault={(uuid) => void handleSaveAsSceneDefault(uuid)}
      capability={capability}
      params={params}
      count={count}
      seedLocked={seedLocked}
      onToggleSeedLock={handleToggleSeedLock}
      onPatchParams={handlePatchDraftParams}
      onChangeCount={(n) => setCount(Math.max(1, Math.min(capability.maxCount, n)))}
      onResetParams={() => {
        setCount(1);
        setSeedLocked(false);
        setParams(sanitizeParamsForCapability({}, capability));
      }}
      referenceImages={referenceImages}
      maskAsset={maskAsset}
      hasActiveMask={hasActiveMask}
      uploadingReferences={uploadingReferences}
      recentArtworks={studioImages}
      onUploadFiles={handleUploadFiles}
      onAddRecentArtworkAsReference={handleUseArtworkAsBase}
      onImportReferenceUrl={handleImportReferenceUrl}
      onRemoveReference={handleRemoveReference}
      onClearReferences={() => {
        setReferenceImages([]);
        handleClearMask();
      }}
      onClearMask={handleClearMask}
    />
  );

  return (
    <div
      data-app-shell=""
      className="relative flex h-full flex-col overflow-clip bg-[var(--ds-app-shell-surface)] text-foreground"
    >
      <input
        ref={quickUploadInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = e.target.files;
          if (files && files.length > 0) {
            void handleUploadFiles(files);
          }
          e.target.value = "";
        }}
      />

      {/* 全窗口自定义壁纸底壳（与主对话界面 1:1 连续） */}
      <AppShellWallpaperUnderlay />

      {/* 顶带：品牌 Logo 与窗口控制钮严格同坐标 */}
      <div
        data-app-titlebar=""
        {...windowDragRegionProps()}
        className="relative z-[1] flex h-[var(--app-band-h)] shrink-0 select-none items-start"
      >
        <SidebarBrandRow className="ml-4 mt-1" />
        <WindowControlsBar className="ml-auto mt-1.5 mr-2" />
      </div>

      {/* 窄窗口响应式参数抽屉 */}
      <Sheet open={mobileInspectorOpen} onOpenChange={setMobileInspectorOpen}>
        <SheetContent
          side="left"
          showCloseButton={true}
          className="flex w-[284px] flex-col gap-0 border-r border-[var(--ds-divider)] bg-[var(--ds-sidebar-surface)] p-0"
        >
          <div className="flex h-11 shrink-0 items-center border-b border-[var(--ds-divider)] px-4">
            <SheetTitle className="text-compact font-medium text-[var(--ds-text-primary)]">
              {t("common:image_page.params_title")}
            </SheetTitle>
          </div>
          <div className="min-h-0 flex-1">{renderStudioInspector()}</div>
        </SheetContent>
      </Sheet>

      {/* 单一一体化工作台大浮卡外壳：画板工作台与作品库共享完全同源的顶栏锚点与材质体系 */}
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
        className="relative z-[1] mx-2 mb-2 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-primary-pane-surface)] shadow-[var(--ds-elevation-100)]"
      >
        {activeWallpaperMode === "pane" ? (
          <WallpaperPaneStageUnderlay
            isHero={primaryMode === "studio" && !activeArtwork && !activePendingBatch}
          />
        ) : null}

        {/* 全局拖拽图片直达画板精修浮层 */}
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

        {/* 常驻零位移三栏锚定顶栏：
            - 左锚点：[← 返回对话] 在两种模式下像素级固定不动，旁侧按需平滑浮现画板参数栏开关；
            - 中锚点：[画板工作台 | 作品库] 分段滑块居中锁定（切换模式或折叠侧栏均 0px 位移）；
            - 右锚点：[设置 / 主题色 / 明暗模式] 全局镀铬工具固定于右上角。 */}
        <header
          data-testid="image-studio-header"
          className="relative z-[2] flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--ds-divider)] px-3.5 sm:grid sm:grid-cols-[1fr_auto_1fr]"
        >
          {/* 左锚点 */}
          <div className="flex min-w-0 items-center gap-1.5 sm:justify-self-start">
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={handleBackToChat}
              className="h-8 shrink-0 gap-1.5 px-2.5 text-xs font-medium text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
            >
              <ArrowLeft className="size-3.5" />
              <span>{t("common:image_page.back_to_chat")}</span>
            </Button>

            {primaryMode === "studio" ? (
              <div
                className={cn(
                  "flex items-center gap-1.5",
                  animateModeSwitch && "rk-content-enter",
                )}
              >
                <span aria-hidden="true" className="h-4 w-px bg-[var(--ds-divider)]" />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setMobileInspectorOpen(true)}
                  aria-label={t("common:image_page.toggle_sidebar")}
                  title={t("common:image_page.toggle_sidebar")}
                  className="size-8 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)] lg:hidden"
                >
                  <SidebarToggleIcon collapsed className="size-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setInspectorCollapsed((v) => !v)}
                  aria-pressed={!inspectorCollapsed}
                  aria-label={t("common:image_page.toggle_sidebar")}
                  title={t("common:image_page.toggle_sidebar")}
                  className="hidden size-8 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)] lg:inline-flex"
                >
                  <SidebarToggleIcon collapsed={inspectorCollapsed} className="size-4" />
                </Button>
              </div>
            ) : null}
          </div>

          {/* 中锚点：双模式统一分段滑块 */}
          <div className="flex items-center justify-center sm:justify-self-center">
            <SegmentedTabs<ImageStudioPrimaryMode>
              size="default"
              aria-label={t("common:image_page.title")}
              value={primaryMode}
              onChange={(mode) => {
                setPrimaryMode(mode);
                if (mode === "studio") clearSelection();
              }}
              items={[
                {
                  value: "studio",
                  label: (
                    <>
                      <Sparkles className="size-3.5" />
                      <span>{t("common:image_page.mode_studio")}</span>
                    </>
                  ),
                },
                {
                  value: "library",
                  label: (
                    <>
                      <LayoutGrid className="size-3.5" />
                      <span>{t("common:image_page.mode_library")}</span>
                      {libraryImages.length > 0 ? (
                        <span className="text-mini font-normal tabular-nums text-[var(--ds-text-tertiary)]">
                          {libraryImages.length}
                        </span>
                      ) : null}
                    </>
                  ),
                },
              ]}
            />
          </div>

          {/* 右锚点：后台生成进度指示 + 常驻设置/主题工具带 */}
          <div className="flex min-w-0 items-center justify-end gap-1 sm:justify-self-end">
            {runningBatchCount > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const running = pendingBatches.find((b) => b.status === "running");
                  if (running) {
                    selectPendingBatchOnCanvas(running.batchId);
                  } else {
                    setPrimaryMode("studio");
                  }
                }}
                className="rk-content-enter mr-1 inline-flex h-7 items-center gap-1.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-2.5 text-xs tabular-nums text-[var(--ds-brand-primary)] transition-colors hover:bg-[var(--ds-on-surface-hover)]"
              >
                <Loader2 className="size-3.5 animate-spin" />
                <span className="hidden md:inline">
                  {t("common:image_page.running_batches", { count: runningBatchCount })}
                </span>
              </button>
            ) : null}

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

            <ThemePaletteMenu align="end" triggerClassName="size-8 rounded-full" />

            <ThemeModeToggle />
          </div>
        </header>

        {/* 主体舞台视口：与设置页 (SettingsDialogBody) 完全一致的原地零位移 .rk-content-enter 切换动效 */}
        {primaryMode === "studio" ? (
          /* ==================== 视图 1：专业画板工作台 (Studio) ==================== */
          <div
            key="studio"
            role="tabpanel"
            className={cn(
              "relative z-[1] flex min-h-0 flex-1 overflow-hidden",
              animateModeSwitch && "rk-content-enter",
            )}
          >
                {/* 左侧可阻尼折叠专业参数栏（内聚于同一工作台外壳，零硬切重排） */}
                <aside
                  data-sidebar-surface=""
                  aria-hidden={inspectorCollapsed || undefined}
                  inert={inspectorCollapsed || undefined}
                  className={cn(
                    "hidden h-full shrink-0 overflow-hidden border-r bg-[var(--ds-sidebar-surface)]/65 transition-[width,opacity,border-color] duration-(--ds-duration-base) ease-(--ds-ease-soft) motion-reduce:transition-none lg:flex lg:flex-col",
                    inspectorCollapsed
                      ? "w-0 border-r-transparent opacity-0"
                      : "w-[272px] border-r-[var(--ds-divider)] opacity-100",
                  )}
                >
                  <div
                    className={cn(
                      "flex h-full min-h-0 w-[272px] flex-col transition-transform duration-(--ds-duration-base) ease-(--ds-ease-soft) motion-reduce:transition-none",
                      inspectorCollapsed ? "-translate-x-3" : "translate-x-0",
                    )}
                  >
                    {renderStudioInspector()}
                  </div>
                </aside>

                {/* 中央交互式大画板 + 常驻专业指令台 */}
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  <StudioArtboard
                    activeArtwork={activeArtwork}
                    allArtworks={studioImages}
                    libraryTotalCount={libraryImages.length}
                    activePendingBatch={activePendingBatch}
                    primaryReference={referenceImages[0] ?? null}
                    maskAsset={maskAsset}
                    draftMask={draftMask}
                    capability={capability}
                    targetAspectRatio={normalizeImageAspectRatio(
                      params.aspectRatio ?? capability.defaultAspectRatio,
                    )}
                    newlyRevealedIds={newlyRevealedIds}
                    onConsumeRevealed={consumeNewlyRevealed}
                    showInspirations={!prompt.trim()}
                    onApplyInspiration={(tpl) => {
                      setPrompt(tpl.prompt);
                      setParams((prev) =>
                        sanitizeParamsForCapability(
                          { ...prev, aspectRatio: tpl.aspectRatio },
                          capability,
                          { preserveDraftText: true },
                        ),
                      );
                      requestAnimationFrame(() => composerTextareaRef.current?.focus());
                    }}
                    onCancelPending={cancelPendingBatch}
                    onRetryPending={(failed: PendingImageBatch) => {
                      const modelOpt =
                        imageModels.find((m) => m.id === failed.modelUuid) ?? selectedModel;
                      if (!modelOpt) return;
                      void dispatchGenerationBatch({
                        promptText: failed.prompt,
                        modelOption: modelOpt,
                        fallbackChatModelUuid: settings?.chatModelId || undefined,
                        parentImageId: failed.parentImageId,
                        batchCount: failed.count,
                        batchParams: failed.params,
                        refs: failed.referenceImages,
                        mask: failed.maskAsset ?? null,
                        draftMaskBlob: failed.draftMaskBlob ?? null,
                        reuseBatchId: failed.batchId,
                      });
                    }}
                    onDismissPending={dismissPendingBatch}
                    onUseArtworkAsBase={handleUseArtworkAsBase}
                    onEnsureAssetAsPrimaryBase={handleEnsureAssetAsPrimaryBase}
                    onApplyMaskAsset={setMaskAsset}
                    onApplyDraftMask={setDraftMask}
                    onPreparingMaskChange={setPreparingMask}
                    onReuseParams={(art) => handleLoadArtworkIntoStudio(art, false)}
                    onLockArtworkSeed={(seed) => {
                      setSeedLocked(true);
                      setParams((prev) => ({ ...prev, seed }));
                    }}
                    onDeleteArtwork={(art) =>
                      void handleDeleteArtworks(
                        [art.id],
                        t("common:image_page.delete_confirm"),
                      )
                    }
                    onPickUploadFiles={() => quickUploadInputRef.current?.click()}
                    onSwitchToLibrary={() => setPrimaryMode("library")}
                  />

                  <div className="relative z-[2] shrink-0">
                    <StudioComposer
                      prompt={prompt}
                      onPromptChange={setPrompt}
                      models={imageModels}
                      selectedModel={selectedModel}
                      onSelectModel={handleSelectModel}
                      capability={capability}
                      params={params}
                      count={count}
                      seedLocked={seedLocked}
                      onToggleSeedLock={handleToggleSeedLock}
                      onPatchParams={handlePatchDraftParams}
                      onChangeCount={(n) =>
                        setCount(Math.max(1, Math.min(capability.maxCount, n)))
                      }
                      onResetParams={() => {
                        setCount(1);
                        setSeedLocked(false);
                        setParams(sanitizeParamsForCapability({}, capability));
                      }}
                      referenceImages={referenceImages}
                      maskAsset={maskAsset}
                      hasActiveMask={hasActiveMask}
                      preparingMask={preparingMask}
                      uploadingReferences={uploadingReferences}
                      recentArtworks={studioImages}
                      inspectorVisible={showDesktopInspector}
                      onUploadFiles={handleUploadFiles}
                      onAddRecentArtworkAsReference={handleUseArtworkAsBase}
                      onImportReferenceUrl={handleImportReferenceUrl}
                      onRemoveReference={handleRemoveReference}
                      onClearReferences={() => {
                        setReferenceImages([]);
                        handleClearMask();
                      }}
                      onClearMask={handleClearMask}
                      onSubmit={handleSubmitFromComposer}
                      textareaRef={composerTextareaRef}
                    />
                  </div>
                </div>

                {/* 右侧紧凑胶片与版本演进条 */}
                <StudioFilmstrip
                  artworks={studioImages}
                  pendingBatches={pendingBatches}
                  selectedArtworkId={activeArtwork?.id ?? null}
                  selectedPendingBatchId={selectedPendingBatchId}
                  isBlankCanvas={
                    isBlankCanvas && referenceImages.length === 0 && !activePendingBatch
                  }
                  onNewBlankCanvas={() => {
                    startNewBlankCanvas();
                    requestAnimationFrame(() => composerTextareaRef.current?.focus());
                  }}
                  onSelectArtwork={(art) => selectArtworkOnCanvas(art)}
                  onSelectPendingBatch={(batchId) => selectPendingBatchOnCanvas(batchId)}
                  onDeleteArtwork={(art) =>
                    void handleDeleteArtworks(
                      [art.id],
                      t("common:image_page.delete_confirm"),
                    )
                  }
                />
              </div>
            ) : (
              /* ==================== 视图 2：全局统一作品库 (Library) ==================== */
              <div
                key="library"
                role="tabpanel"
                className={cn(
                  "relative z-[1] flex min-h-0 flex-1 flex-col overflow-hidden",
                  animateModeSwitch && "rk-content-enter",
                )}
              >
                {/* 作品库专属二级控制栏：全宽自适应筛选标签 + 搜索框 + 批量管理（与顶栏解耦，窄窗口亦不丢失筛选能力） */}
                {libraryImages.length > 0 ? (
                  <div className="relative z-[2] flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--ds-divider)] bg-[var(--ds-sidebar-surface)]/40 px-4 py-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="-mx-1 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                        <SegmentedTabs<ImageGalleryFilter>
                          size="sm"
                          aria-label={t("common:image_page.mode_library")}
                          value={galleryFilter}
                          onChange={setGalleryFilter}
                          items={[
                            { value: "all", label: t("common:image_page.filter_all") },
                            { value: "studio", label: t("common:image_page.filter_studio") },
                            { value: "chat", label: t("common:image_page.filter_chat") },
                            { value: "edit", label: t("common:image_page.filter_edit") },
                          ]}
                        />
                      </div>
                      <span className="hidden text-xs tabular-nums text-[var(--ds-text-tertiary)] md:inline">
                        {t("common:image_page.total_count", {
                          count: filteredLibraryImages.length,
                        })}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="w-44 sm:w-56">
                        <SearchInput
                          ref={searchInputRef}
                          value={searchQuery}
                          onValueChange={setSearchQuery}
                          clearLabel={t("common:image_page.cancel")}
                          placeholder={t("common:image_page.search_placeholder")}
                        />
                      </div>

                      {filteredLibraryImages.length > 0 || selectionMode ? (
                        <Button
                          type="button"
                          variant={selectionMode ? "secondary" : "tertiary"}
                          size="compact"
                          onClick={() => (selectionMode ? clearSelection() : setSelectionMode(true))}
                        >
                          <ChecklistSelectIcon className="size-3.5" />
                          <span>{t("common:image_page.select")}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {/* 阻尼高度展开/收起的批量管理操作条 */}
                <Collapse open={selectionMode} className="relative z-[2] shrink-0">
                  <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ds-divider)] bg-[var(--ds-surface-elevated)] px-4 py-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="compact"
                      onClick={clearSelection}
                      disabled={batchBusy}
                    >
                      <X className="size-3.5" />
                      <span>{t("common:image_page.cancel")}</span>
                    </Button>
                    <span className="text-xs font-medium tabular-nums text-[var(--ds-text-primary)]">
                      {t("common:image_page.selected_count", {
                        count: visibleSelectedImages.length,
                      })}
                    </span>
                    {onlyReadonlySelected ? (
                      <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-[var(--ds-text-secondary)]">
                        <span aria-hidden="true" className="text-[var(--ds-text-tertiary)]">
                          ·
                        </span>
                        <span>{t("common:image_page.chat_readonly_hint")}</span>
                        {singleReadonlyChatId ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="compact"
                            onClick={() => handleOpenSourceChat(singleReadonlyChatId)}
                            className="h-6 px-2 text-xs text-[var(--ds-brand-primary)]"
                          >
                            <ExternalLink className="size-3" />
                            <span>{t("common:image_page.open_source_chat")}</span>
                          </Button>
                        ) : null}
                      </span>
                    ) : null}

                    <div className="ml-auto flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="tertiary"
                        size="compact"
                        disabled={batchBusy || filteredLibraryImages.length === 0}
                        onClick={() =>
                          setSelectedIds((curr) => {
                            const next = new Set(curr);
                            if (allFilteredSelected) {
                              for (const it of filteredLibraryImages) next.delete(it.id);
                            } else {
                              for (const it of filteredLibraryImages) next.add(it.id);
                            }
                            return next;
                          })
                        }
                      >
                        <SelectionBoxIcon checked={allFilteredSelected} className="size-3.5" />
                        <span>
                          {t(
                            allFilteredSelected
                              ? "common:image_page.deselect_all"
                              : "common:image_page.select_all",
                          )}
                        </span>
                      </Button>
                      <Button
                        type="button"
                        variant="tertiary"
                        size="compact"
                        disabled={batchBusy || visibleSelectedImages.length === 0}
                        onClick={() => void handleDownloadSelected()}
                      >
                        <Download className="size-3.5" />
                        <span>{t("common:image_page.download_selected")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="compact"
                        disabled={batchBusy || writableSelectedIds.length === 0}
                        title={
                          onlyReadonlySelected
                            ? t("common:image_page.chat_readonly_hint")
                            : undefined
                        }
                        onClick={() =>
                          void handleDeleteArtworks(
                            writableSelectedIds,
                            t("common:image_page.delete_selected_confirm", {
                              count: writableSelectedIds.length,
                            }),
                          )
                        }
                      >
                        {batchBusy ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="size-3.5" />
                        )}
                        <span>
                          {t("common:image_page.delete_selected")}
                          {writableSelectedIds.length > 0 &&
                          writableSelectedIds.length < visibleSelectedImages.length
                            ? ` (${writableSelectedIds.length})`
                            : ""}
                        </span>
                      </Button>
                    </div>
                  </div>
                </Collapse>

                <ScrollArea data-studio-scroll="" className="relative z-[1] min-h-0 flex-1">
                  <div ref={galleryHostRef} className="mx-auto w-full max-w-7xl px-4 py-5">
                    {libraryImages.length === 0 ? (
                      <div className="flex min-h-[360px] flex-col items-center justify-center gap-3 py-16 text-center">
                        <div className="flex size-11 items-center justify-center rounded-2xl bg-[var(--ds-on-surface)] text-[var(--ds-icon)]">
                          <ImageCanvasIcon className="size-5" />
                        </div>
                        <p className="text-sm text-[var(--ds-text-secondary)]">
                          {t("common:image_page.empty_library_title")}
                        </p>
                        <Button
                          type="button"
                          variant="secondary"
                          size="compact"
                          onClick={() => setPrimaryMode("studio")}
                        >
                          <Sparkles className="size-3.5" />
                          <span>{t("common:image_page.mode_studio")}</span>
                        </Button>
                      </div>
                    ) : filteredLibraryImages.length === 0 ? (
                      <div className="flex min-h-[320px] flex-col items-center justify-center gap-3 py-14 text-center">
                        <div className="flex size-11 items-center justify-center rounded-2xl bg-[var(--ds-on-surface)] text-[var(--ds-icon)]">
                          <ImageCanvasIcon className="size-5" />
                        </div>
                        <p className="text-sm text-[var(--ds-text-secondary)]">
                          {t("common:image_page.empty_filtered_gallery")}
                        </p>
                        {hasActiveLibraryFilters ? (
                          <Button
                            type="button"
                            variant="tertiary"
                            size="compact"
                            onClick={() => {
                              setGalleryFilter("all");
                              setSearchQuery("");
                            }}
                          >
                            <RotateCcw className="size-3.5" />
                            <span>{t("common:image_page.reset_filters")}</span>
                          </Button>
                        ) : null}
                      </div>
                    ) : (
                      <div
                        key={galleryFilter}
                        style={{
                          gridTemplateColumns: `repeat(${masonryColumns.length}, minmax(0, 1fr))`,
                        }}
                        className={cn(
                          "grid items-start gap-3.5",
                          animateFilterSwitch && "rk-content-enter",
                        )}
                      >
                        {masonryColumns.map((column, colIdx) => (
                          <div
                            key={`col-${colIdx}`}
                            className="flex min-w-0 flex-col gap-3.5"
                          >
                            {column.map((artwork) => (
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
                                onLoadIntoStudio={(art) => handleLoadArtworkIntoStudio(art, true)}
                                onOpenSourceChat={handleOpenSourceChat}
                                onDelete={(art) =>
                                  void handleDeleteArtworks(
                                    [art.id],
                                    t("common:image_page.delete_confirm"),
                                  )
                                }
                              />
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </ScrollArea>
              </div>
            )}
      </main>

      {/* 作品库大图检视灯箱 */}
      <ArtworkLightbox
        artwork={lightboxArtwork}
        galleryList={filteredLibraryImages.length > 0 ? filteredLibraryImages : libraryImages}
        onSelectArtwork={setLightboxArtwork}
        onClose={() => setLightboxArtwork(null)}
        onLoadIntoStudio={(art) => handleLoadArtworkIntoStudio(art, true)}
        onOpenSourceChat={handleOpenSourceChat}
        onDelete={(art) =>
          void handleDeleteArtworks(
            [art.id],
            t("common:image_page.delete_confirm"),
          )
        }
      />
    </div>
  );
}
