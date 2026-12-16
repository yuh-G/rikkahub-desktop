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
import { StudioComposer } from "~/components/image-studio/studio-composer";
import { TooltipProvider } from "~/components/ui/tooltip";
import {
  groupImagesIntoBatches,
  STUDIO_INSPIRATION_TEMPLATES,
  type GeneratedImage,
  type ImageModelOption,
  type PendingImageBatch,
} from "~/components/image-studio/types";
import "~/i18n";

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

  test("StudioEmptyHero、CreationBatchCard、PendingBatchCard 与 GalleryArtworkCard 保持自然宽高比与失败可重试闭环", () => {
    const heroHtml = renderToStaticMarkup(<StudioEmptyHero onPickTemplate={() => {}} />);
    expect( STUDIO_INSPIRATION_TEMPLATES.length).toBe(6);
    expect(heroHtml.match(/<button/g)?.length).toBe(6);

    const widescreenImg = makeSampleImage({
      id: "wide-1",
      width: 1792,
      height: 1024,
      aspectRatio: "16:9",
      background: "transparent",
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
    // 必须采用真实图像宽高比而非僵硬的 aspect-square
    expect(batchHtml).toContain("aspect-ratio:1792 / 1024");
    expect(batchHtml).not.toContain("aspect-square");
    // 透明通道作品自动铺设棋盘格底衬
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
        onUseAsReference={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(galleryHtml).toContain("aspect-ratio:1792 / 1024");
    expect(galleryHtml).toContain("A sunlit Nordic fjord cabin");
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
          onOpenMaskEditor={() => {}}
          onClearMask={() => {}}
          onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    expect(composerWithHistoryHtml).toContain("lucide-history");
  });

  test("StudioComposer：按模型能力动态暴露局部涂抹重绘入口与纯文生图模型参考图阻断提示", () => {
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
        onUploadFiles={async () => {}}
        onAddRecentArtworkAsReference={() => {}}
        onImportReferenceUrl={async () => {}}
        onRemoveReference={() => {}}
        onClearReferences={() => {}}
        onOpenMaskEditor={() => {}}
        onClearMask={() => {}}
        onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    // GPT Image 支持局部遮罩重绘，应渲染涂抹重绘入口且不报阻断警告
    expect(editableHtml).toContain("1 / 16");
    expect(editableHtml).not.toContain("amber-500");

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
        onUploadFiles={async () => {}}
        onAddRecentArtworkAsReference={() => {}}
        onImportReferenceUrl={async () => {}}
        onRemoveReference={() => {}}
        onClearReferences={() => {}}
        onOpenMaskEditor={() => {}}
        onClearMask={() => {}}
        onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    // DALL·E 3 仅支持文生图，挂载参考图时必须清晰提示切换模型或一键清空参考图，并禁用提交按钮
    expect(blockedHtml).toContain("amber-500");

    // Qwen-Image-Edit 为专用改图模型(requiresReferenceImages=true)，0 张参考图时友好引导先添加参考图并锁住提交按钮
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
          onUploadFiles={async () => {}}
          onAddRecentArtworkAsReference={() => {}}
          onImportReferenceUrl={async () => {}}
          onRemoveReference={() => {}}
          onClearReferences={() => {}}
          onOpenMaskEditor={() => {}}
          onClearMask={() => {}}
          onSubmit={() => {}}
        />
      </TooltipProvider>,
    );
    expect(editRequiredHtml).toContain("disabled");
  });

  test("跨路由同源架构契约：主对话页与图像工作台共用壁纸空间底衬与主题配色菜单，无内联重复实现", () => {
    const appDir = join(import.meta.dir, "..");
    const conversationsSrc = readFileSync(join(appDir, "routes", "conversations.tsx"), "utf8");
    const imagesSrc = readFileSync(join(appDir, "routes", "images.tsx"), "utf8");
    const sidebarSrc = readFileSync(join(appDir, "components", "conversation-sidebar.tsx"), "utf8");

    expect(conversationsSrc).toContain("AppShellWallpaperUnderlay");
    expect(conversationsSrc).toContain("WallpaperPaneStageUnderlay");
    expect(imagesSrc).toContain("AppShellWallpaperUnderlay");
    expect(imagesSrc).toContain("WallpaperPaneStageUnderlay");
    expect(imagesSrc).not.toContain("StudioWallpaperPaneUnderlay");

    expect(sidebarSrc).toContain("export function ThemePaletteMenu");
    expect(imagesSrc).toContain("ThemePaletteMenu");
    expect(sidebarSrc).toContain("hasRunningImageGeneration");
  });
});
