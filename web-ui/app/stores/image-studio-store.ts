import { toast } from "sonner";
import { create } from "zustand";

import {
  normalizeImageAspectRatio,
  sanitizeParamsForCapability,
} from "@server/media/image-capabilities";
import { formatImageModelLabel } from "~/components/image-studio/studio-controls";
import type {
  GeneratedImage,
  ImageCreationSession,
  ImageGalleryFilter,
  ImageGenerationParams,
  ImageModelCapabilitySpec,
  ImageModelOption,
  ImageStudioPrimaryMode,
  PendingImageBatch,
  UploadedImageAsset,
} from "~/components/image-studio/types";
import i18n from "~/i18n";
import { extractErrorMessage } from "~/lib/error";
import { serverNow } from "~/lib/utils";
import api from "~/services/api";

interface ImageStudioStoreState {
  hydrated: boolean;
  images: GeneratedImage[];
  sessions: ImageCreationSession[];

  /** 顶层唯一正交视图模式：专业画板工作台 ("studio") vs 全局作品库 ("library")。 */
  primaryMode: ImageStudioPrimaryMode;
  galleryFilter: ImageGalleryFilter;
  searchQuery: string;

  /** 画板工作台当前检视态：空白新画板 / 选中某幅作品 / 选中某组生成中任务。 */
  isBlankCanvas: boolean;
  selectedArtworkId: string | null;
  selectedPendingBatchId: string | null;
  /** 本次会话新出炉作品 ID 集（驱动从水波纹中柔焦浮现的光学过渡）。 */
  newlyRevealedIds: ReadonlySet<string>;

  /** 工作台局部模型覆盖（null 表示自动遵循「场景模型:图像生成 → 主对话生图模型兜底」规则）。 */
  studioModelOverrideId: string | null;

  // 常驻操控草稿态（跨路由切回主对话不断流、生成后保留 Prompt 便于连续锁 Seed 调参抽卡）
  prompt: string;
  count: number;
  seedLocked: boolean;
  params: ImageGenerationParams;
  referenceImages: UploadedImageAsset[];
  maskAsset: UploadedImageAsset | null;

  /** 从画室/作品库一键「发送到对话」的待挂载图像资产（主对话页挂载后即时消费清空）。 */
  pendingChatHandoff: UploadedImageAsset | null;

  /** 在飞并发生成批次（不随 /images 路由卸载而中止）。 */
  pendingBatches: PendingImageBatch[];

  setImages: (updater: GeneratedImage[] | ((prev: GeneratedImage[]) => GeneratedImage[])) => void;
  setPrimaryMode: (mode: ImageStudioPrimaryMode) => void;
  setGalleryFilter: (filter: ImageGalleryFilter) => void;
  setSearchQuery: (q: string) => void;

  startNewBlankCanvas: () => void;
  selectArtworkOnCanvas: (artwork: GeneratedImage | null) => void;
  selectPendingBatchOnCanvas: (batchId: string | null) => void;
  setStudioModelOverrideId: (modelUuid: string | null) => void;

  setPrompt: (next: string) => void;
  setCount: (next: number) => void;
  setSeedLocked: (locked: boolean | ((prev: boolean) => boolean)) => void;
  setParams: (
    updater: ImageGenerationParams | ((prev: ImageGenerationParams) => ImageGenerationParams),
  ) => void;
  setReferenceImages: (
    updater: UploadedImageAsset[] | ((prev: UploadedImageAsset[]) => UploadedImageAsset[]),
  ) => void;
  setMaskAsset: (next: UploadedImageAsset | null) => void;

  setPendingChatHandoff: (asset: UploadedImageAsset | null) => void;
  consumePendingChatHandoff: () => UploadedImageAsset | null;

  /** 将任意作品完整载入画板精修（恢复该图到画板、挂载为主底图并同步其提示词与参数）。 */
  loadArtworkIntoStudio: (
    artwork: GeneratedImage,
    capability: ImageModelCapabilitySpec,
    asBaseForEdit?: boolean,
  ) => void;

  /** 从主对话任意图片（本地文件 URL / 内联 Base64 / 外链）一键送入画板精修。 */
  openExternalImageInStudio: (rawUrl: string) => Promise<void>;

  refreshStudioData: () => Promise<void>;
  dispatchGenerationBatch: (spec: {
    promptText: string;
    modelOption: ImageModelOption;
    fallbackChatModelUuid?: string;
    parentImageId?: string;
    batchCount: number;
    batchParams: ImageGenerationParams;
    refs: UploadedImageAsset[];
    mask: UploadedImageAsset | null;
    reuseBatchId?: string;
  }) => Promise<void>;
  cancelPendingBatch: (batchId: string) => void;
  dismissPendingBatch: (batchId: string) => void;
}

export const useImageStudioStore = create<ImageStudioStoreState>((set, get) => ({
  hydrated: false,
  images: [],
  sessions: [],

  primaryMode: "studio",
  galleryFilter: "all",
  searchQuery: "",

  isBlankCanvas: false,
  selectedArtworkId: null,
  selectedPendingBatchId: null,
  newlyRevealedIds: new Set<string>(),

  studioModelOverrideId: null,

  prompt: "",
  count: 1,
  seedLocked: false,
  params: { aspectRatio: "1:1" },
  referenceImages: [],
  maskAsset: null,

  pendingChatHandoff: null,
  pendingBatches: [],

  setImages: (updater) =>
    set((s) => {
      const nextImages = typeof updater === "function" ? updater(s.images) : updater;
      const stillHasSelected =
        s.selectedArtworkId !== null && nextImages.some((img) => img.id === s.selectedArtworkId);
      return {
        images: nextImages,
        selectedArtworkId: stillHasSelected
          ? s.selectedArtworkId
          : s.isBlankCanvas
            ? null
            : (nextImages[0]?.id ?? null),
      };
    }),

  setPrimaryMode: (primaryMode) => set({ primaryMode }),
  setGalleryFilter: (galleryFilter) => set({ galleryFilter }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),

  startNewBlankCanvas: () =>
    set({
      primaryMode: "studio",
      isBlankCanvas: true,
      selectedArtworkId: null,
      selectedPendingBatchId: null,
      referenceImages: [],
      maskAsset: null,
    }),

  selectArtworkOnCanvas: (artwork) =>
    set({
      primaryMode: "studio",
      isBlankCanvas: artwork === null,
      selectedArtworkId: artwork?.id ?? null,
      selectedPendingBatchId: null,
    }),

  selectPendingBatchOnCanvas: (batchId) =>
    set({
      primaryMode: "studio",
      isBlankCanvas: false,
      selectedPendingBatchId: batchId,
    }),

  setStudioModelOverrideId: (studioModelOverrideId) => set({ studioModelOverrideId }),

  setPrompt: (prompt) => set({ prompt }),
  setCount: (count) => set({ count }),
  setSeedLocked: (updater) =>
    set((s) => ({
      seedLocked: typeof updater === "function" ? updater(s.seedLocked) : updater,
    })),
  setParams: (updater) =>
    set((s) => ({
      params: typeof updater === "function" ? updater(s.params) : updater,
    })),
  setReferenceImages: (updater) =>
    set((s) => ({
      referenceImages: typeof updater === "function" ? updater(s.referenceImages) : updater,
    })),
  setMaskAsset: (maskAsset) => set({ maskAsset }),

  setPendingChatHandoff: (pendingChatHandoff) => set({ pendingChatHandoff }),
  consumePendingChatHandoff: () => {
    const current = get().pendingChatHandoff;
    if (current) {
      set({ pendingChatHandoff: null });
    }
    return current;
  },

  loadArtworkIntoStudio: (artwork, capability, asBaseForEdit = true) => {
    const baseAsset: UploadedImageAsset = {
      id: artwork.fileId,
      url: artwork.url,
      fileName: artwork.fileName,
      mime: artwork.mime,
    };
    const maxRefs = Math.max(1, capability.maxReferenceImages || 4);
    set((s) => ({
      primaryMode: "studio",
      isBlankCanvas: false,
      selectedArtworkId: artwork.id,
      selectedPendingBatchId: null,
      prompt: artwork.prompt || s.prompt,
      maskAsset: null,
      params: sanitizeParamsForCapability(
        {
          aspectRatio: normalizeImageAspectRatio(
            artwork.aspectRatio ?? capability.defaultAspectRatio,
          ),
          resolution: artwork.resolution as ImageGenerationParams["resolution"],
          quality: artwork.quality as ImageGenerationParams["quality"],
          background: artwork.background as ImageGenerationParams["background"],
          style: artwork.style as ImageGenerationParams["style"],
          negativePrompt: artwork.negativePrompt,
          seed: s.seedLocked ? s.params.seed : (artwork.seed ?? null),
        },
        capability,
      ),
      referenceImages:
        asBaseForEdit && capability.canEdit
          ? [baseAsset, ...s.referenceImages.filter((it) => it.id !== baseAsset.id)].slice(
              0,
              maxRefs,
            )
          : s.referenceImages,
    }));
  },

  openExternalImageInStudio: async (rawUrl) => {
    const response = await api.post<{
      file: UploadedImageAsset;
      artwork?: GeneratedImage;
    }>("images/ensure-asset", { url: rawUrl });

    set((s) => {
      const matched =
        response.artwork ?? s.images.find((img) => img.fileId === response.file.id) ?? null;
      return {
        primaryMode: "studio",
        isBlankCanvas: matched === null,
        selectedArtworkId: matched?.id ?? null,
        selectedPendingBatchId: null,
        maskAsset: null,
        referenceImages: [response.file],
        ...(matched?.prompt && !s.prompt.trim() ? { prompt: matched.prompt } : {}),
      };
    });
  },

  refreshStudioData: async () => {
    const wasHydrated = get().hydrated;
    const response = await api.get<{
      images: GeneratedImage[];
      sessions?: ImageCreationSession[];
    }>("images");
    const loadedImages = response.images ?? [];
    const loadedSessions = response.sessions ?? [];

    set((s) => {
      let nextSelectedId = s.selectedArtworkId;
      if (
        !wasHydrated &&
        nextSelectedId === null &&
        !s.isBlankCanvas &&
        s.referenceImages.length === 0 &&
        loadedImages.length > 0
      ) {
        nextSelectedId = loadedImages[0]!.id;
      } else if (
        nextSelectedId !== null &&
        !loadedImages.some((img) => img.id === nextSelectedId)
      ) {
        nextSelectedId = s.isBlankCanvas ? null : (loadedImages[0]?.id ?? null);
      }

      return {
        hydrated: true,
        images: loadedImages,
        sessions: loadedSessions,
        selectedArtworkId: nextSelectedId,
      };
    });
  },

  dispatchGenerationBatch: async (spec) => {
    const trimmedPrompt = spec.promptText.trim();
    if (!trimmedPrompt) {
      toast.error(i18n.t("common:image_page.no_prompt"));
      return;
    }

    const batchId =
      spec.reuseBatchId ||
      `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const controller = new AbortController();
    const pendingItem: PendingImageBatch = {
      batchId,
      parentImageId: spec.parentImageId,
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

    // 提交生成后画板立即切入该批次的谷歌风格水波纹等待图框；
    // 专业工作台常驻保留 Prompt 文本（方便锁 Seed 微调措辞连续抽卡），仅清理一次性涂抹遮罩。
    set((s) => ({
      primaryMode: "studio",
      isBlankCanvas: false,
      selectedPendingBatchId: batchId,
      maskAsset: null,
      pendingBatches: [...s.pendingBatches.filter((b) => b.batchId !== batchId), pendingItem],
    }));

    try {
      const response = await api.post<{
        images: GeneratedImage[];
        sessions?: ImageCreationSession[];
      }>(
        "images/generate",
        {
          prompt: trimmedPrompt,
          modelUuid: spec.modelOption.id,
          fallbackChatModelUuid: spec.fallbackChatModelUuid,
          parentImageId: spec.parentImageId,
          origin: { surface: "studio" },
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
          batchId,
        },
        { timeout: false, signal: controller.signal },
      );

      const firstNew = response.images[0] ?? null;
      set((s) => {
        const incomingIds = new Set(response.images.map((img) => img.id));
        const nextRevealed = new Set(s.newlyRevealedIds);
        for (const id of incomingIds) nextRevealed.add(id);
        const wasWatchingThisBatch = s.selectedPendingBatchId === batchId;
        const remainingRunning = s.pendingBatches.filter(
          (b) => b.batchId !== batchId && b.status === "running",
        );

        return {
          pendingBatches: s.pendingBatches.filter((b) => b.batchId !== batchId),
          images: [...response.images, ...s.images.filter((img) => !incomingIds.has(img.id))],
          newlyRevealedIds: nextRevealed,
          ...(wasWatchingThisBatch
            ? {
                selectedPendingBatchId: remainingRunning[0]?.batchId ?? null,
                selectedArtworkId: firstNew?.id ?? s.selectedArtworkId,
                isBlankCanvas: false,
              }
            : {}),
          ...(s.seedLocked && firstNew?.seed !== undefined && s.params.seed == null
            ? { params: { ...s.params, seed: firstNew.seed } }
            : {}),
          ...(response.sessions ? { sessions: response.sessions } : {}),
        };
      });

      toast.success(
        spec.refs.length > 0
          ? i18n.t("common:image_page.edit_done")
          : i18n.t("common:image_page.generate_done"),
      );
    } catch (err) {
      const isAbort =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && err.name === "AbortError");
      if (isAbort) {
        set((s) => ({
          pendingBatches: s.pendingBatches.filter((b) => b.batchId !== batchId),
          ...(s.selectedPendingBatchId === batchId
            ? {
                selectedPendingBatchId: null,
                isBlankCanvas: s.selectedArtworkId === null,
              }
            : {}),
        }));
        toast.info(i18n.t("common:image_page.cancelled"));
      } else {
        const msg = extractErrorMessage(err, i18n.t("common:image_page.generate_failed"));
        set((s) => ({
          pendingBatches: s.pendingBatches.map((b) =>
            b.batchId === batchId ? { ...b, status: "failed", error: msg } : b,
          ),
        }));
        toast.error(msg);
      }
    }
  },

  cancelPendingBatch: (batchId) => {
    const target = get().pendingBatches.find((b) => b.batchId === batchId);
    target?.controller.abort();
  },

  dismissPendingBatch: (batchId) =>
    set((s) => ({
      pendingBatches: s.pendingBatches.filter((b) => b.batchId !== batchId),
      ...(s.selectedPendingBatchId === batchId
        ? {
            selectedPendingBatchId: null,
            isBlankCanvas: s.selectedArtworkId === null,
          }
        : {}),
    })),
}));
