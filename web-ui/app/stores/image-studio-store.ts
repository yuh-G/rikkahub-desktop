import { toast } from "sonner";
import { create } from "zustand";

import { formatImageModelLabel } from "~/components/image-studio/studio-controls";
import type {
  GeneratedImage,
  ImageCreationSession,
  ImageGalleryFilter,
  ImageGenerationParams,
  ImageModelOption,
  ImageStudioViewMode,
  PendingImageBatch,
  UploadedImageAsset,
} from "~/components/image-studio/types";
import i18n from "~/i18n";
import { extractErrorMessage } from "~/lib/error";
import { serverNow } from "~/lib/utils";
import api from "~/services/api";

export type ActiveStudioBucket =
  | { kind: "new" }
  | { kind: "all" }
  | { kind: "legacy" }
  | { kind: "session"; sessionId: string };

interface ImageStudioStoreState {
  hydrated: boolean;
  images: GeneratedImage[];
  sessions: ImageCreationSession[];
  activeBucket: ActiveStudioBucket;
  viewMode: ImageStudioViewMode;
  galleryFilter: ImageGalleryFilter;
  searchQuery: string;

  // 工作台草稿态（跨路由切换常驻保留，回聊一会儿再回画室不丢任何字与参考图）
  prompt: string;
  count: number;
  params: ImageGenerationParams;
  referenceImages: UploadedImageAsset[];
  maskAsset: UploadedImageAsset | null;

  // 在飞并发生成批次（不随 /images 路由卸载而中止，后台完成后照常落库并弹出通知）
  pendingBatches: PendingImageBatch[];

  setImages: (updater: GeneratedImage[] | ((prev: GeneratedImage[]) => GeneratedImage[])) => void;
  setSessions: (
    updater: ImageCreationSession[] | ((prev: ImageCreationSession[]) => ImageCreationSession[]),
  ) => void;
  setActiveBucket: (bucket: ActiveStudioBucket) => void;
  setViewMode: (mode: ImageStudioViewMode) => void;
  setGalleryFilter: (filter: ImageGalleryFilter) => void;
  setSearchQuery: (q: string) => void;

  setPrompt: (next: string) => void;
  setCount: (next: number) => void;
  setParams: (
    updater: ImageGenerationParams | ((prev: ImageGenerationParams) => ImageGenerationParams),
  ) => void;
  setReferenceImages: (
    updater: UploadedImageAsset[] | ((prev: UploadedImageAsset[]) => UploadedImageAsset[]),
  ) => void;
  setMaskAsset: (next: UploadedImageAsset | null) => void;

  refreshStudioData: () => Promise<void>;
  dispatchGenerationBatch: (spec: {
    promptText: string;
    modelOption: ImageModelOption;
    batchCount: number;
    batchParams: ImageGenerationParams;
    refs: UploadedImageAsset[];
    mask: UploadedImageAsset | null;
    targetSessionId?: string;
    reuseBatchId?: string;
    clearComposerOnStart?: boolean;
  }) => Promise<void>;
  cancelPendingBatch: (batchId: string) => void;
  dismissPendingBatch: (batchId: string) => void;
}

export const useImageStudioStore = create<ImageStudioStoreState>((set, get) => ({
  hydrated: false,
  images: [],
  sessions: [],
  activeBucket: { kind: "new" },
  viewMode: "feed",
  galleryFilter: "all",
  searchQuery: "",

  prompt: "",
  count: 1,
  params: { aspectRatio: "1:1" },
  referenceImages: [],
  maskAsset: null,

  pendingBatches: [],

  setImages: (updater) =>
    set((s) => ({
      images: typeof updater === "function" ? updater(s.images) : updater,
    })),
  setSessions: (updater) =>
    set((s) => ({
      sessions: typeof updater === "function" ? updater(s.sessions) : updater,
    })),
  setActiveBucket: (activeBucket) => set({ activeBucket }),
  setViewMode: (viewMode) => set({ viewMode }),
  setGalleryFilter: (galleryFilter) => set({ galleryFilter }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),

  setPrompt: (prompt) => set({ prompt }),
  setCount: (count) => set({ count }),
  setParams: (updater) =>
    set((s) => ({
      params: typeof updater === "function" ? updater(s.params) : updater,
    })),
  setReferenceImages: (updater) =>
    set((s) => ({
      referenceImages: typeof updater === "function" ? updater(s.referenceImages) : updater,
    })),
  setMaskAsset: (maskAsset) => set({ maskAsset }),

  refreshStudioData: async () => {
    const wasHydrated = get().hydrated;
    const response = await api.get<{
      images: GeneratedImage[];
      sessions?: ImageCreationSession[];
    }>("images");
    const loadedImages = response.images ?? [];
    const loadedSessions = response.sessions ?? [];
    set((s) => {
      let nextBucket = s.activeBucket;
      // 首次进入页面时若已有历史作品，直接切入最近主题或全部历史作品流，让用户一眼看到自己的作品与历史提示词
      if (!wasHydrated && s.activeBucket.kind === "new" && s.pendingBatches.length === 0) {
        if (loadedSessions.length > 0) {
          nextBucket = { kind: "session", sessionId: loadedSessions[0]!.id };
        } else if (loadedImages.length > 0) {
          nextBucket = { kind: "all" };
        }
      }
      return {
        hydrated: true,
        images: loadedImages,
        sessions: loadedSessions,
        activeBucket: nextBucket,
      };
    });
  },

  dispatchGenerationBatch: async (spec) => {
    const trimmedPrompt = spec.promptText.trim();
    if (!trimmedPrompt) {
      toast.error(i18n.t("common:image_page.no_prompt"));
      return;
    }

    let sessionId = spec.targetSessionId;
    if (!sessionId) {
      try {
        const created = await api.post<{ session: ImageCreationSession }>("images/sessions", {
          title: trimmedPrompt.replace(/\s+/g, " ").slice(0, 28),
        });
        sessionId = created.session.id;
        set((s) => ({
          sessions: [created.session, ...s.sessions.filter((it) => it.id !== created.session.id)],
          activeBucket: { kind: "session", sessionId: created.session.id },
          viewMode: "feed",
        }));
      } catch {
        // 退回服务端自动补建会话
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

    set((s) => ({
      pendingBatches: [...s.pendingBatches.filter((b) => b.batchId !== batchId), pendingItem],
      ...(spec.clearComposerOnStart ? { prompt: "", maskAsset: null } : {}),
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

      set((s) => {
        const incomingIds = new Set(response.images.map((img) => img.id));
        return {
          pendingBatches: s.pendingBatches.filter((b) => b.batchId !== batchId),
          images: [...response.images, ...s.images.filter((img) => !incomingIds.has(img.id))],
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
    })),
}));
