import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { resolveImageModelCapability } from "@server/media/image-capabilities";
import { AspectRatioGlyph } from "~/components/image-studio/aspect-ratio-glyph";
import {
  CreationBatchCard,
  GalleryArtworkCard,
  PendingBatchCard,
  StudioEmptyHero,
} from "~/components/image-studio/creation-cards";
import { StudioArtboard } from "~/components/image-studio/studio-artboard";
import { StudioComposer } from "~/components/image-studio/studio-composer";
import { StudioFilmstrip } from "~/components/image-studio/studio-filmstrip";
import { StudioInspector } from "~/components/image-studio/studio-inspector";
import {
  distributeIntoColumns,
  groupImagesIntoBatches,
  resolveArtworkSourceUrl,
  resolveMasonryColumnCount,
  STUDIO_INSPIRATION_TEMPLATES,
  type GeneratedImage,
  type ImageModelOption,
  type PendingImageBatch,
} from "~/components/image-studio/types";
import {
  WaterRippleMiniThumb,
  WaterRippleWaitingFrame,
} from "~/components/image-studio/water-ripple-surface";
import { ImagePart } from "~/components/message/parts/image-part";
import {
  isVisionCapableTextModel,
  OcrFallbackCard,
} from "~/components/message/ocr-fallback-card";
import { TooltipProvider } from "~/components/ui/tooltip";
import "~/i18n";
import { useImageStudioStore } from "~/stores/image-studio-store";

function makeSampleImage(overrides: Partial<GeneratedImage> & { id: string }): GeneratedImage {
  return {
    id: overrides.id,
    prompt: overrides.prompt ?? "A sunlit Nordic fjord cabin",
    fileId: overrides.fileId ?? 101,
    url: overrides.url ?? "/api/files/101/content",
    fileName: overrides.fileName ?? "art.png",
    mime: overrides.mime ?? "image/png",
    model: overrides.model ?? "GPT Image 1.5",
    modelId: overrides.modelId ?? "gpt-image-1.5",
    providerName: overrides.providerName ?? "OpenAI",
    type: overrides.type ?? "image_generation",
    sourceFileIds: overrides.sourceFileIds ?? [],
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    ...overrides,
  };
}

describe("Image Creation Studio 前端核心契约", () => {
  test("groupImagesIntoBatches：新版按 batchId 精确聚合，旧版无 batchId 按 15 秒同参窗口智能归组", () => {
    const items: GeneratedImage[] = [
      // 并发交错的新版批次 A 与 B
      makeSampleImage({ id: "b2-2", batchId: "batch-B", prompt: "Prompt B", createdAt: 40_000 }),
      makeSampleImage({ id: "b1-2", batchId: "batch-A", prompt: "Prompt A", createdAt: 35_000 }),
      makeSampleImage({ id: "b2-1", batchId: "batch-B", prompt: "Prompt B", createdAt: 25_000 }),
      makeSampleImage({ id: "b1-1", batchId: "batch-A", prompt: "Prompt A", createdAt: 20_000 }),
      // 历史旧版无 batchId：同提示词 3 秒内连出 2 张应合并，超时 30 秒后的第 3 张应独立成组
      makeSampleImage({ id: "leg-3", prompt: "Legacy cat", createdAt: 100_000 }),
      makeSampleImage({ id: "leg-2", prompt: "Legacy cat", createdAt: 13_000 }),
      makeSampleImage({ id: "leg-1", prompt: "Legacy cat", createdAt: 10_000 }),
    ];

    const ascGroups = groupImagesIntoBatches(items, "asc");
    expect(ascGroups).toHaveLength(4);
    expect(ascGroups[0]!.images.map((i) => i.id)).toEqual(["leg-1", "leg-2"]);
    expect(ascGroups[1]!.batchId).toBe("batch-A");
    expect(ascGroups[1]!.images.map((i) => i.id)).toEqual(["b1-1", "b1-2"]);
    expect(ascGroups[2]!.batchId).toBe("batch-B");
    expect(ascGroups[2]!.images.map((i) => i.id)).toEqual(["b2-1", "b2-2"]);
    expect(ascGroups[3]!.images.map((i) => i.id)).toEqual(["leg-3"]);

    const descGroups = groupImagesIntoBatches(items, "desc");
    expect(descGroups[0]!.images[0]!.id).toBe("leg-3");
  });

  test("AspectRatioGlyph：按横构图、竖构图与 auto 自由画幅输出准确几何比例与虚线框", () => {
    const wideHtml = renderToStaticMarkup(<AspectRatioGlyph ratio="16:9" />);
    const tallHtml = renderToStaticMarkup(<AspectRatioGlyph ratio="9:16" />);
    const autoHtml = renderToStaticMarkup(<AspectRatioGlyph ratio="auto" />);

    expect(wideHtml).toContain("<rect");
    expect(wideHtml).not.toContain("stroke-dasharray");
    expect(autoHtml).toContain("stroke-dasharray");

    const parseWH = (svg: string) => {
      const w = Number(svg.match(/width="([0-9.]+)"/)?.[1] ?? 0);
      const h = Number(svg.match(/height="([0-9.]+)"/)?.[1] ?? 0);
      return { w, h };
    };
    const wide = parseWH(wideHtml);
    const tall = parseWH(tallHtml);
    expect(wide.w).toBeGreaterThan(wide.h);
    expect(tall.h).toBeGreaterThan(tall.w);
  });

  test("StudioEmptyHero、CreationBatchCard、PendingBatchCard 与 GalleryArtworkCard 保持自然宽高比、来源徽标与失败可重试闭环", () => {
    const heroHtml = renderToStaticMarkup(<StudioEmptyHero onPickTemplate={() => {}} />);
    expect(STUDIO_INSPIRATION_TEMPLATES.length).toBe(6);
    expect(heroHtml.match(/<button/g)?.length).toBe(6);

    const widescreenImg = makeSampleImage({
      id: "wide-1",
      width: 1792,
      height: 1024,
      aspectRatio: "16:9",
      background: "transparent",
      origin: { surface: "chat", conversationId: "conv-77", conversationTitle: "海报设计会话" },
    });
    const [batch] = groupImagesIntoBatches([widescreenImg], "asc");
    const batchHtml = renderToStaticMarkup(
      <CreationBatchCard
        batch={batch!}
        selectionMode={false}
        selectedIds={new Set()}
        onToggleSelect={() => {}}
        onBeginSelection={() => {}}
        onPreview={() => {}}
        onUseAsReference={() => {}}
        onReuseParams={() => {}}
        onRerunBatch={() => {}}
        onDeleteSingle={() => {}}
        onDeleteBatch={() => {}}
      />,
    );
    expect(batchHtml).toContain("aspect-ratio:1792 / 1024");
    expect(batchHtml).not.toContain("aspect-square");
    expect(batchHtml).toContain("linear-gradient(45deg");

    const failedPending: PendingImageBatch = {
      batchId: "p-fail",
      prompt: "Cyberpunk alley",
      modelUuid: "m-1",
      modelLabel: "Seedream 4.5",
      providerName: "Volcengine",
      count: 2,
      params: { aspectRatio: "21:9" },
      referenceImages: [],
      startedAtIso: new Date().toISOString(),
      status: "failed",
      error: "Upstream 429 rate limit exceeded",
      controller: new AbortController(),
    };
    const failedHtml = renderToStaticMarkup(
      <PendingBatchCard
        batch={failedPending}
        onCancel={() => {}}
        onRetry={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(failedHtml).toContain("Upstream 429 rate limit exceeded");

    const galleryHtml = renderToStaticMarkup(
      <GalleryArtworkCard
        artwork={widescreenImg}
        selectionMode={true}
        selected={true}
        onToggleSelect={() => {}}
        onBeginSelection={() => {}}
        onPreview={() => {}}
        onLoadIntoStudio={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(galleryHtml).toContain("aspect-ratio:1792 / 1024");
    expect(galleryHtml).toContain("A sunlit Nordic fjord cabin");
    // 多选态高对比度勾选圆章(品牌主色底 + 高对比前景色对勾,杜绝浅色模式白底白勾隐形)
    expect(galleryHtml).toContain("bg-[var(--ds-brand-primary)]");
    expect(galleryHtml).toContain("text-[var(--ds-brand-primary-text)]");
    expect(galleryHtml).toContain("lucide-check");

    // 来自对话的只读投影卡片：常规态隐藏删除按钮；多选态仍常驻展示「对话生成 · 只读」角标供区分不可删原因
    const readonlyChatImg = makeSampleImage({
      id: "chatproj:conv-9:m-1:cimg_1",
      prompt: "Projected chat artwork",
      readonly: true,
      origin: { surface: "chat", conversationId: "conv-9", conversationTitle: "测试对话" },
    });
    const readonlyCardHtml = renderToStaticMarkup(
      <GalleryArtworkCard
        artwork={readonlyChatImg}
        selectionMode={false}
        selected={false}
        onToggleSelect={() => {}}
        onBeginSelection={() => {}}
        onPreview={() => {}}
        onLoadIntoStudio={() => {}}
        onOpenSourceChat={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(readonlyCardHtml).toContain("对话生成");
    expect(readonlyCardHtml).toContain("在画室中精修");
    expect(readonlyCardHtml).toContain("lucide-external-link");
    expect(readonlyCardHtml).not.toContain("lucide-trash-2");
    expect(readonlyCardHtml).not.toContain("lucide-message-square-plus");

    const readonlySelectedHtml = renderToStaticMarkup(
      <GalleryArtworkCard
        artwork={readonlyChatImg}
        selectionMode={true}
        selected={true}
        onToggleSelect={() => {}}
        onBeginSelection={() => {}}
        onPreview={() => {}}
        onLoadIntoStudio={() => {}}
        onOpenSourceChat={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(readonlySelectedHtml).toContain("对话生成 · 只读");
  });

  test("谷歌风格流体水波纹等待动画：主画板等待框与胶片缩略等待块支持无头 SSR 渲染、比例锁定与一键中止", () => {
    const waitingHtml = renderToStaticMarkup(
      <WaterRippleWaitingFrame
        aspectRatioNum={16 / 9}
        aspectRatioLabel="16:9"
        modelLabel="Gemini 3 Pro Image"
        providerName="Google"
        prompt="Bioluminescent coral reef under moonlight"
        count={2}
        startedAtIso={new Date().toISOString()}
        onCancel={() => {}}
      />,
    );
    expect(waitingHtml).toContain('data-testid="water-ripple-waiting-frame"');
    expect(waitingHtml).toContain('data-testid="google-water-ripple-canvas"');
    expect(waitingHtml).toContain("rk-water-ring");
    expect(waitingHtml).toContain("Bioluminescent coral reef under moonlight");
    expect(waitingHtml).toContain("2×");

    const miniHtml = renderToStaticMarkup(<WaterRippleMiniThumb />);
    expect(miniHtml).toContain('data-testid="water-ripple-mini-thumb"');
    expect(miniHtml).toContain("rk-water-ring");
  });

  test("StudioInspector、StudioArtboard 与 StudioFilmstrip：场景默认徽标、Seed 锁定、直操局部重绘与原图滑动对比联动", () => {
    const gptCap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.openai.com/v1" },
      { modelId: "gpt-image-1.5" },
    );
    const gptModel: ImageModelOption = {
      id: "uuid-gpt",
      modelId: "gpt-image-1.5",
      displayName: "GPT Image 1.5",
      type: "IMAGE",
      providerId: "p-openai",
      providerName: "OpenAI",
      capability: gptCap,
    };

    const parentArt = makeSampleImage({
      id: "art-parent",
      fileId: 201,
      url: "/api/files/201/content",
      prompt: "Original cabin",
    });
    const editedArt = makeSampleImage({
      id: "art-edited",
      fileId: 202,
      url: "/api/files/202/content",
      type: "image_edit",
      parentImageId: "art-parent",
      sourceFileIds: [201],
      seed: 8848,
      prompt: "Add northern lights in the sky",
    });

    expect(resolveArtworkSourceUrl(editedArt, [editedArt, parentArt])).toBe(
      "/api/files/201/content",
    );

    const fluxSeedCap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
      { modelId: "black-forest-labs/FLUX.1-Kontext-pro" },
    );
    expect(fluxSeedCap.canSeed).toBe(true);
    const fluxSeedModel: ImageModelOption = {
      id: "uuid-flux-kontext",
      modelId: "black-forest-labs/FLUX.1-Kontext-pro",
      displayName: "FLUX.1 Kontext Pro",
      type: "IMAGE",
      providerId: "p-sf",
      providerName: "SiliconFlow",
      capability: fluxSeedCap,
    };

    const inspectorHtml = renderToStaticMarkup(
      <TooltipProvider>
        <StudioInspector
          models={[fluxSeedModel, gptModel]}
          selectedModel={fluxSeedModel}
          modelResolutionBadge="override"
          onSelectModel={() => {}}
          onSaveAsSceneDefault={() => {}}
          capability={fluxSeedCap}
          params={{ aspectRatio: "16:9", seed: 8848 }}
          count={2}
          seedLocked={true}
          onToggleSeedLock={() => {}}
          onPatchParams={() => {}}
          onChangeCount={() => {}}
          onResetParams={() => {}}
          referenceImages={[
            { id: 201, url: "/api/files/201/content", fileName: "base.png", mime: "image/png" },
          ]}
          maskAsset={null}
          uploadingReferences={false}
          recentArtworks={[editedArt, parentArt]}
          onUploadFiles={async () => {}}
          onAddRecentArtworkAsReference={() => {}}
          onImportReferenceUrl={async () => {}}
          onRemoveReference={() => {}}
          onClearReferences={() => {}}
          onClearMask={() => {}}
        />
      </TooltipProvider>,
    );
    expect(inspectorHtml).toContain('data-testid="studio-inspector"');
    expect(inspectorHtml).toContain("设为默认生图模型");
    expect(inspectorHtml).toContain("8848");

    const artboardEditedHtml = renderToStaticMarkup(
      <StudioArtboard
        activeArtwork={editedArt}
        allArtworks={[editedArt, parentArt]}
        activePendingBatch={null}
        primaryReference={null}
        maskAsset={null}
        capability={gptCap}
        targetAspectRatio="16:9"
        newlyRevealedIds={new Set(["art-edited"])}
        onCancelPending={() => {}}
        onRetryPending={() => {}}
        onDismissPending={() => {}}
        onUseArtworkAsBase={() => {}}
        onEnsureAssetAsPrimaryBase={() => {}}
        onApplyMaskAsset={() => {}}
        onReuseParams={() => {}}
        onLockArtworkSeed={() => {}}
        onOpenSourceChat={() => {}}
        onDeleteArtwork={() => {}}
        onPickUploadFiles={() => {}}
        onSwitchToLibrary={() => {}}
      />,
    );
    expect(artboardEditedHtml).toContain('data-testid="studio-artboard"');
    expect(artboardEditedHtml).toContain("rk-artwork-emerge");
    // 支持遮罩的模型直接露出画板直操重绘钮，有父图血缘的作品露出前后滑动对比钮
    expect(artboardEditedHtml).toContain("lucide-paintbrush");
    expect(artboardEditedHtml).toContain("lucide-columns-2");

    const filmstripHtml = renderToStaticMarkup(
      <StudioFilmstrip
        artworks={[editedArt, parentArt]}
        pendingBatches={[]}
        selectedArtworkId="art-edited"
        selectedPendingBatchId={null}
        isBlankCanvas={false}
        onNewBlankCanvas={() => {}}
        onSelectArtwork={() => {}}
        onSelectPendingBatch={() => {}}
        onDeleteArtwork={() => {}}
      />,
    );
    expect(filmstripHtml).toContain('data-testid="studio-filmstrip"');

    // 空白新画板就绪态：未输入提示词时提供 3 组克制一键起稿灵感卡
    const blankArtboardHtml = renderToStaticMarkup(
      <StudioArtboard
        activeArtwork={null}
        allArtworks={[]}
        libraryTotalCount={5}
        activePendingBatch={null}
        primaryReference={null}
        maskAsset={null}
        capability={gptCap}
        targetAspectRatio="16:9"
        newlyRevealedIds={new Set()}
        showInspirations={true}
        onApplyInspiration={() => {}}
        onCancelPending={() => {}}
        onRetryPending={() => {}}
        onDismissPending={() => {}}
        onUseArtworkAsBase={() => {}}
        onEnsureAssetAsPrimaryBase={() => {}}
        onApplyMaskAsset={() => {}}
        onReuseParams={() => {}}
        onLockArtworkSeed={() => {}}
        onDeleteArtwork={() => {}}
        onPickUploadFiles={() => {}}
        onSwitchToLibrary={() => {}}
      />,
    );
    expect(blankArtboardHtml).toContain("电影感自然光影");
    expect(blankArtboardHtml).toContain("浏览作品库 (5)");
  });

  test("先行后列瀑布流分栏与原路返回会话路由记忆契约：最新作品从左向右严格按序排列，返回对话精准归位原会话", () => {
    expect(resolveMasonryColumnCount(480)).toBe(1);
    expect(resolveMasonryColumnCount(760)).toBe(2);
    expect(resolveMasonryColumnCount(1024)).toBe(3);
    expect(resolveMasonryColumnCount(1280)).toBe(4);
    expect(resolveMasonryColumnCount(1600)).toBe(5);

    const cols = distributeIntoColumns(["#1", "#2", "#3", "#4", "#5", "#6"], 4);
    expect(cols).toEqual([["#1", "#5"], ["#2", "#6"], ["#3"], ["#4"]]);

    useImageStudioStore.getState().rememberChatPath("/c/conv-target-42");
    expect(useImageStudioStore.getState().lastChatPath).toBe("/c/conv-target-42");
    // 在 /images 或 /settings 内重复调用不得覆盖进入前的真实会话路由
    useImageStudioStore.getState().rememberChatPath("/images?refine=1");
    useImageStudioStore.getState().rememberChatPath("/settings?section=models");
    expect(useImageStudioStore.getState().lastChatPath).toBe("/c/conv-target-42");
  });

  test("ScrollArea 滚轮滑动契约与历史提示词回看入口：Root 必带 overflow-hidden 且 Viewport 继承 max-h，历史提示词按钮在有作品时自动挂载", () => {
    const appRoot = join(import.meta.dir, "..");
    const scrollAreaSrc = readFileSync(join(appRoot, "components", "ui", "scroll-area.tsx"), "utf8");
    const appCss = readFileSync(join(appRoot, "app.css"), "utf8");
    const imagesRouteSrc = readFileSync(join(appRoot, "routes", "images.tsx"), "utf8");

    expect(scrollAreaSrc).toContain("overflow-hidden");
    expect(scrollAreaSrc).toContain("max-h-[inherit]");
    expect(appCss).toContain('[data-studio-scroll] > [data-slot="scroll-area-viewport"] > div');
    expect(imagesRouteSrc).toContain("data-studio-scroll");

    const cap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.openai.com/v1" },
      { modelId: "gpt-image-1.5" },
    );
    const model: ImageModelOption = {
      id: "uuid-gpt",
      modelId: "gpt-image-1.5",
      displayName: "GPT Image 1.5",
      type: "IMAGE",
      providerId: "p-openai",
      providerName: "OpenAI",
      capability: cap,
    };
    const historyArtwork = makeSampleImage({
      id: "hist-1",
      prompt: "Historical prompt from earlier session",
    });

    const composerWithHistoryHtml = renderToStaticMarkup(
      <TooltipProvider>
        <StudioComposer
          prompt=""
          onPromptChange={() => {}}
          models={[model]}
          selectedModel={model}
          onSelectModel={() => {}}
          capability={cap}
          params={{ aspectRatio: "1:1" }}
          count={1}
          onPatchParams={() => {}}
          onChangeCount={() => {}}
          onResetParams={() => {}}
          referenceImages={[]}
          maskAsset={null}
          uploadingReferences={false}
          recentArtworks={[historyArtwork]}
          onUploadFiles={async () => {}}
          onAddRecentArtworkAsReference={() => {}}
          onImportReferenceUrl={async () => {}}
          onRemoveReference={() => {}}
          onClearReferences={() => {}}
          onClearMask={() => {}}
          onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    expect(composerWithHistoryHtml).toContain("lucide-history");
  });

  test("StudioComposer：按模型能力动态暴露纯文生图模型参考图阻断提示与专用改图模型参考图必填守卫", () => {
    const gptCap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.openai.com/v1" },
      { modelId: "gpt-image-1.5" },
    );
    const dalle3Cap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.openai.com/v1" },
      { modelId: "dall-e-3" },
    );

    const gptModel: ImageModelOption = {
      id: "uuid-gpt",
      modelId: "gpt-image-1.5",
      displayName: "GPT Image 1.5",
      type: "IMAGE",
      providerId: "p-openai",
      providerName: "OpenAI",
      capability: gptCap,
    };
    const dalle3Model: ImageModelOption = {
      id: "uuid-dalle3",
      modelId: "dall-e-3",
      displayName: "DALL·E 3",
      type: "IMAGE",
      providerId: "p-openai",
      providerName: "OpenAI",
      capability: dalle3Cap,
    };
    const refAsset = {
      id: 42,
      url: "/api/files/42/content",
      fileName: "ref.png",
      mime: "image/png",
    };

    const editableHtml = renderToStaticMarkup(
      <TooltipProvider>
        <StudioComposer
          prompt="Replace the sky with aurora"
          onPromptChange={() => {}}
          models={[gptModel, dalle3Model]}
          selectedModel={gptModel}
          onSelectModel={() => {}}
          capability={gptCap}
          params={{ aspectRatio: "1:1" }}
          count={1}
          onPatchParams={() => {}}
          onChangeCount={() => {}}
          onResetParams={() => {}}
          referenceImages={[refAsset]}
          maskAsset={null}
          uploadingReferences={false}
          recentArtworks={[]}
          inspectorVisible={false}
          onUploadFiles={async () => {}}
          onAddRecentArtworkAsReference={() => {}}
          onImportReferenceUrl={async () => {}}
          onRemoveReference={() => {}}
          onClearReferences={() => {}}
          onClearMask={() => {}}
          onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    expect(editableHtml).toContain('alt="ref.png"');
    expect(editableHtml).not.toContain("--ds-warning-bg");

    const blockedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <StudioComposer
          prompt="Edit with DALL-E 3"
          onPromptChange={() => {}}
          models={[gptModel, dalle3Model]}
          selectedModel={dalle3Model}
          onSelectModel={() => {}}
          capability={dalle3Cap}
          params={{ aspectRatio: "1:1" }}
          count={1}
          onPatchParams={() => {}}
          onChangeCount={() => {}}
          onResetParams={() => {}}
          referenceImages={[refAsset]}
          maskAsset={null}
          uploadingReferences={false}
          recentArtworks={[]}
          inspectorVisible={false}
          onUploadFiles={async () => {}}
          onAddRecentArtworkAsReference={() => {}}
          onImportReferenceUrl={async () => {}}
          onRemoveReference={() => {}}
          onClearReferences={() => {}}
          onClearMask={() => {}}
          onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    expect(blockedHtml).toContain("--ds-warning-bg");

    const qwenEditCap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
      { modelId: "Qwen/Qwen-Image-Edit" },
    );
    expect(qwenEditCap.requiresReferenceImages).toBe(true);
    const qwenEditModel: ImageModelOption = {
      id: "uuid-qwen-edit",
      modelId: "Qwen/Qwen-Image-Edit",
      displayName: "Qwen Image Edit",
      type: "IMAGE",
      providerId: "p-sf",
      providerName: "SiliconFlow",
      capability: qwenEditCap,
    };
    const editRequiredHtml = renderToStaticMarkup(
      <TooltipProvider>
        <StudioComposer
          prompt="Change jacket color"
          onPromptChange={() => {}}
          models={[qwenEditModel]}
          selectedModel={qwenEditModel}
          onSelectModel={() => {}}
          capability={qwenEditCap}
          params={{ aspectRatio: "auto" }}
          count={1}
          onPatchParams={() => {}}
          onChangeCount={() => {}}
          onResetParams={() => {}}
          referenceImages={[]}
          maskAsset={null}
          uploadingReferences={false}
          recentArtworks={[]}
          inspectorVisible={false}
          onUploadFiles={async () => {}}
          onAddRecentArtworkAsReference={() => {}}
          onImportReferenceUrl={async () => {}}
          onRemoveReference={() => {}}
          onClearReferences={() => {}}
          onClearMask={() => {}}
          onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    expect(editRequiredHtml).toContain("disabled");
  });

  test("useImageStudioStore 单归属双域隔离契约：studioImages 与只读 chatImages 分离、Seed 锁定保护与无 Router 静态渲染兼容", () => {
    const cap = resolveImageModelCapability(
      { type: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
      { modelId: "black-forest-labs/FLUX.1-Kontext-pro" },
    );
    const sample = makeSampleImage({
      id: "art-bridge",
      fileId: 333,
      url: "/api/files/333/content",
      prompt: "Studio crystal lighthouse",
      aspectRatio: "16:9",
      seed: 2048,
    });
    const chatProjected = makeSampleImage({
      id: "chatproj:c1:m1:cimg_1",
      fileId: 444,
      url: "/api/files/444/content",
      prompt: "Chat projected sketch",
      readonly: true,
      origin: { surface: "chat", conversationId: "c1" },
    });

    useImageStudioStore.getState().setStudioImages([]);
    useImageStudioStore.getState().setChatImages([chatProjected]);
    // 只有只读对话投影、无画室作品时，画板工作台不会把只读对话图误选上主画板
    expect(useImageStudioStore.getState().selectedArtworkId).toBeNull();
    expect(useImageStudioStore.getState().chatImages).toHaveLength(1);

    useImageStudioStore.getState().setStudioImages([sample]);
    expect(useImageStudioStore.getState().selectedArtworkId).toBe("art-bridge");

    useImageStudioStore.getState().setSeedLocked(true);
    useImageStudioStore.getState().setParams({ aspectRatio: "1:1", seed: 9999 });
    useImageStudioStore.getState().loadArtworkIntoStudio(sample, cap, true);

    const afterLoad = useImageStudioStore.getState();
    expect(afterLoad.primaryMode).toBe("studio");
    expect(afterLoad.selectedArtworkId).toBe("art-bridge");
    expect(afterLoad.prompt).toBe("Studio crystal lighthouse");
    expect(afterLoad.referenceImages[0]?.id).toBe(333);
    // 已锁定 Seed 时载入其他作品不得冲掉当前锁定的种子值
    expect(afterLoad.params.seed).toBe(9999);

    // ImagePart 在脱离 React Router 的静态渲染环境下（如单元测试/离线导出）不得因 useNavigate 抛错，
    // 且即使传入历史遗留的 ocrStatus(pending/done/failed)，用户气泡图片下方也绝不再渲染任何 OCR 小字
    const standaloneImagePartHtml = renderToStaticMarkup(
      <ImagePart
        url="/api/files/333/content"
        metadata={{ ocrStatus: "failed", ocrError: "legacy error" }}
      />,
    );
    expect(standaloneImagePartHtml).toContain("/api/files/333/content");
    expect(standaloneImagePartHtml).not.toContain("OCR");

    // 模型气泡后方的 OcrFallbackCard（做法 A）：有可用视觉文本模型时提供下拉选择 + 一键设为 OCR 并重新回答（自动过滤纯 IMAGE 专用生图模型）
    const unconfiguredWithVisionHtml = renderToStaticMarkup(
      <OcrFallbackCard
        annotations={[{ type: "ocr_fallback_error", reason: "unconfigured" }]}
        onRetry={() => {}}
        settingsOverride={{
          providers: [
            {
              id: "p-mix",
              name: "OpenAI",
              type: "openai",
              enabled: true,
              models: [
                {
                  id: "m-dalle",
                  modelId: "dall-e-3",
                  displayName: "DALL-E 3",
                  type: "IMAGE",
                  inputModalities: ["TEXT", "IMAGE"],
                  outputModalities: ["IMAGE"],
                },
                {
                  id: "m-gpt4o",
                  modelId: "gpt-4o",
                  displayName: "GPT-4o Vision",
                  type: "CHAT",
                  inputModalities: ["TEXT", "IMAGE"],
                  outputModalities: ["TEXT"],
                },
              ],
            },
          ],
        } as any}
      />,
    );
    expect(
      isVisionCapableTextModel({
        id: "m-dalle",
        modelId: "dall-e-3",
        displayName: "DALL-E 3",
        type: "IMAGE",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["IMAGE"],
      }),
    ).toBe(false);
    expect(
      isVisionCapableTextModel({
        id: "m-gpt4o",
        modelId: "gpt-4o",
        displayName: "GPT-4o Vision",
        type: "CHAT",
        inputModalities: ["TEXT", "IMAGE"],
        outputModalities: ["TEXT"],
      }),
    ).toBe(true);
    expect(unconfiguredWithVisionHtml).toContain('data-testid="assistant-ocr-unconfigured-card"');
    expect(unconfiguredWithVisionHtml).toContain("GPT-4o Vision");
    expect(unconfiguredWithVisionHtml).not.toContain("DALL-E 3");
    expect(unconfiguredWithVisionHtml).toContain("设为 OCR 模型并重新回答");
    expect(unconfiguredWithVisionHtml).toContain("前往场景模型设置");

    const failedOcrCardHtml = renderToStaticMarkup(
      <OcrFallbackCard
        annotations={[
          { type: "ocr_fallback_error", reason: "failed", message: "Upstream 429 quota exceeded" },
        ]}
        onRetry={() => {}}
        settingsOverride={{ providers: [] } as any}
      />,
    );
    expect(failedOcrCardHtml).toContain('data-testid="assistant-ocr-failed-card"');
    expect(failedOcrCardHtml).toContain("Upstream 429 quota exceeded");
  });

  test("跨路由同源架构与反腐败门禁：主对话页与图像工作台共用壁纸底衬与主题菜单，且彻底清退旧四象限分类与二级涂抹弹窗", () => {
    const appDir = join(import.meta.dir, "..");
    const conversationsSrc = readFileSync(join(appDir, "routes", "conversations.tsx"), "utf8");
    const imagesSrc = readFileSync(join(appDir, "routes", "images.tsx"), "utf8");
    const sidebarSrc = readFileSync(
      join(appDir, "components", "conversation-sidebar.tsx"),
      "utf8",
    );

    expect(conversationsSrc).toContain("AppShellWallpaperUnderlay");
    expect(conversationsSrc).toContain("WallpaperPaneStageUnderlay");
    expect(imagesSrc).toContain("AppShellWallpaperUnderlay");
    expect(imagesSrc).toContain("WallpaperPaneStageUnderlay");
    expect(imagesSrc).not.toContain("StudioWallpaperPaneUnderlay");

    // 反腐败与设计系统统一门禁：旧伪聊天会话分类、弹窗涂抹组件与 font-mono 等宽字体混排不得回潮，且复用原生 SegmentedTabs / SearchInput
    expect(imagesSrc).not.toContain("legacy_archive");
    expect(imagesSrc).not.toContain("view_feed");
    expect(imagesSrc).not.toContain("MaskEditorDialog");
    expect(imagesSrc).not.toContain("onSendToChat");
    expect(imagesSrc).not.toContain("pendingChatHandoff");
    expect(conversationsSrc).not.toContain("useImageStudioStore");
    expect(conversationsSrc).not.toContain("pendingChatHandoff");
    expect(conversationsSrc).not.toContain("keepFileOnRemove");
    expect(imagesSrc).toContain("SegmentedTabs");
    expect(imagesSrc).toContain("SearchInput");
    expect(imagesSrc).toContain("deselect_all");
    expect(imagesSrc).toContain("onlyReadonlySelected");

    // 统一顶栏零位移与设置页同源切换动效门禁：全页仅存在唯一「返回对话」锚点、三栏锁定顶栏与 .rk-content-enter 原地零位移切换
    expect(imagesSrc.match(/common:image_page\.back_to_chat/g)?.length).toBe(1);
    expect(imagesSrc).toContain('data-testid="image-studio-header"');
    expect(imagesSrc).toContain("grid-cols-[1fr_auto_1fr]");
    expect(imagesSrc).toContain("rk-content-enter");
    expect(imagesSrc).toContain("animateModeSwitch");
    expect(imagesSrc).toContain("distributeIntoColumns");
    expect(imagesSrc).toContain("empty_filtered_gallery");
    expect(imagesSrc).toContain("reset_filters");

    const toolCardSrc = readFileSync(
      join(appDir, "components", "message", "parts", "generate-image-tool-card.tsx"),
      "utf8",
    );
    expect(toolCardSrc).toContain("?section=models&sub=scenes");
    expect(toolCardSrc).not.toContain("?section=models&sub=default-models");

    const studioFiles = [
      join(appDir, "routes", "images.tsx"),
      join(appDir, "components", "image-studio", "studio-inspector.tsx"),
      join(appDir, "components", "image-studio", "studio-artboard.tsx"),
      join(appDir, "components", "image-studio", "studio-composer.tsx"),
      join(appDir, "components", "image-studio", "studio-controls.tsx"),
      join(appDir, "components", "image-studio", "studio-filmstrip.tsx"),
      join(appDir, "components", "image-studio", "water-ripple-surface.tsx"),
      join(appDir, "components", "image-studio", "creation-cards.tsx"),
      join(appDir, "components", "image-studio", "artwork-lightbox.tsx"),
    ];
    for (const file of studioFiles) {
      const src = readFileSync(file, "utf8");
      expect(src).not.toMatch(/className=[^>\n]*\bfont-mono\b/);
    }

    expect(sidebarSrc).toContain("export function ThemePaletteMenu");
    expect(imagesSrc).toContain("ThemePaletteMenu");
    expect(sidebarSrc).toContain("hasRunningImageGeneration");
  });
});
