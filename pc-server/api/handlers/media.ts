// api/handlers/media.ts — 媒体路由（settings/asr-provider/*、settings/tts-provider/*、tts/*、asr/*、images/*）
// 纪律：纯搬迁自 server.ts routeApi()；TTS/ASR provider 契约冻结。

import type { AsrProvider, TtsProvider } from "../../foundation/types";
import type {
  ImageBackgroundOption,
  ImageOutputFormat,
  ImageQualityOption,
  ImageResolutionTier,
  ImageStyleOption,
} from "../../media/image-capabilities";
import { upsertOrderedById } from "../../foundation/list-insert";
import { state } from "../../persistence/json-store";
import { friendlyRequestError } from "../../foundation/net";
import { cancelAllSystemTts } from "../../tools/platform";
import {
  deleteImageSession,
  importReferenceImageFromUrl,
  upsertImageSession,
} from "../../media/image-gen";
import { ImageService } from "../../media/image-service";
import { projectConversationGeneratedImages } from "../../conversations/image-projection";
import { defaultAsrProvider, isPcKnownAsrType, normalizeAsrProviders, transcribeAudioWithAsrProvider } from "../../media/asr";
import { DEFAULT_SYSTEM_TTS_ID, defaultTtsProvider, generateSpeechWithTtsProvider, normalizeTtsProviders } from "../../media/tts";
import { TTS_PROVIDER_TYPES } from "../../media/tts-providers/registry";
import { RetryableHttpError } from "../../foundation/retry";
import { error, json, readJson } from "../request";
import { updateSettings } from "../../app-config";

export async function handleMediaRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  if (path === "settings/asr-provider/detail" && request.method === "POST") {
    const rawBody = await readJson<Partial<AsrProvider> & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    // 新增/create 时归一化会套用默认模板,故必须收敛到本端已知类型(前端下拉只给 3 家);
    // 编辑/save 时 body 携带完整对象,未知跨端类型(mimo/step)必须原样透传——
    // 在此重置成 openai_realtime 会把用户在设置页的一次保存变成「配置被没收」(backup C4)。
    const requested = String(body.type ?? "");
    const type = isPcKnownAsrType(requested) ? requested : requested || "openai_realtime";
    const base = isPcKnownAsrType(type) ? defaultAsrProvider(type) : ({} as Partial<AsrProvider>);
    const providerItem = normalizeAsrProviders([{ ...base, ...body, type, id: String(body.id ?? (base as AsrProvider).id ?? "") }])[0];
    const { items: asrProviders } = upsertOrderedById(state.settings.asrProviders, providerItem, {
      getId: (item) => item.id,
      getFamilyKey: (item) => String(item.type ?? "").trim().toLowerCase() || null,
      duplicateAfterId: insertAfterId,
    });
    updateSettings({
      ...state.settings,
      asrProviders,
      selectedASRProviderId: state.settings.selectedASRProviderId ?? providerItem.id,
    });
    return json({ status: "ok", provider: providerItem, asrProviders });
  }
  if (path === "settings/asr-provider/select" && request.method === "POST") {
    const body = await readJson<{ id: string }>(request);
    const providerId = String(body.id ?? "");
    if (!state.settings.asrProviders.some((provider) => provider.id === providerId)) return error("ASR provider not found", 404);
    updateSettings({ ...state.settings, selectedASRProviderId: providerId });
    return json({ status: "ok" });
  }
  const asrProviderDelete = path.match(/^settings\/asr-provider\/([^/]+)$/);
  if (asrProviderDelete && request.method === "DELETE") {
    const providerId = decodeURIComponent(asrProviderDelete[1]);
    const asrProviders = state.settings.asrProviders.filter((provider) => provider.id !== providerId);
    updateSettings({
      ...state.settings,
      asrProviders,
      selectedASRProviderId: state.settings.selectedASRProviderId === providerId ? asrProviders[0]?.id ?? null : state.settings.selectedASRProviderId,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/asr-provider/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.asrProviders.map((provider) => [provider.id, provider]));
    const reordered = (body.ids ?? []).map((providerId) => byId.get(providerId)).filter(Boolean) as AsrProvider[];
    for (const provider of state.settings.asrProviders) {
      if (!reordered.some((item) => item.id === provider.id)) reordered.push(provider);
    }
    updateSettings({ ...state.settings, asrProviders: reordered });
    return json({ status: "ok" });
  }

  if (path === "settings/tts-provider/detail" && request.method === "POST") {
    const rawBody = await readJson<Partial<TtsProvider> & { insertAfterId?: unknown }>(request);
    const insertAfterId = typeof rawBody.insertAfterId === "string" && rawBody.insertAfterId ? rawBody.insertAfterId : undefined;
    const { insertAfterId: _ignoreInsertAfter, ...body } = rawBody;
    // 同 ASR:新增/create 收敛到本端已知类型套默认模板;编辑/save 时未知跨端类型原样透传,
    // 不在此重置成 system(否则设置页一次保存即没收配置,backup C4)。
    const requested = String(body.type ?? "");
    const type = TTS_PROVIDER_TYPES.includes(requested as TtsProvider["type"]) ? requested : requested || "system";
    const base = TTS_PROVIDER_TYPES.includes(type as TtsProvider["type"]) ? defaultTtsProvider(type as TtsProvider["type"]) : ({} as Partial<TtsProvider>);
    const providerItem = normalizeTtsProviders([{ ...base, ...body, type, id: String(body.id ?? (base as TtsProvider).id ?? "") }])[0];
    const { items: ttsProviders } = upsertOrderedById(state.settings.ttsProviders, providerItem, {
      getId: (item) => item.id,
      getFamilyKey: (item) => String(item.type ?? "").trim().toLowerCase() || null,
      duplicateAfterId: insertAfterId,
      anchorIds: [DEFAULT_SYSTEM_TTS_ID],
    });
    updateSettings({
      ...state.settings,
      ttsProviders,
      selectedTTSProviderId: state.settings.selectedTTSProviderId ?? providerItem.id,
    });
    return json({ status: "ok", provider: providerItem, ttsProviders });
  }
  if (path === "settings/tts-provider/select" && request.method === "POST") {
    const body = await readJson<{ id: string }>(request);
    const providerId = String(body.id ?? "");
    if (!state.settings.ttsProviders.some((provider) => provider.id === providerId)) return error("TTS provider not found", 404);
    updateSettings({ ...state.settings, selectedTTSProviderId: providerId });
    return json({ status: "ok" });
  }
  const ttsProviderDelete = path.match(/^settings\/tts-provider\/([^/]+)$/);
  if (ttsProviderDelete && request.method === "DELETE") {
    const providerId = decodeURIComponent(ttsProviderDelete[1]);
    if (providerId === DEFAULT_SYSTEM_TTS_ID) return error("System TTS provider cannot be deleted", 400);
    const ttsProviders = state.settings.ttsProviders.filter((provider) => provider.id !== providerId);
    updateSettings({
      ...state.settings,
      ttsProviders,
      selectedTTSProviderId: state.settings.selectedTTSProviderId === providerId ? ttsProviders[0]?.id ?? null : state.settings.selectedTTSProviderId,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/tts-provider/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.ttsProviders.map((provider) => [provider.id, provider]));
    const reordered = (body.ids ?? []).map((providerId) => byId.get(providerId)).filter(Boolean) as TtsProvider[];
    for (const provider of state.settings.ttsProviders) {
      if (!reordered.some((item) => item.id === provider.id)) reordered.push(provider);
    }
    updateSettings({ ...state.settings, ttsProviders: reordered });
    return json({ status: "ok" });
  }

  // Cancel all currently-running system-TTS PowerShell processes. Called by the floating
  // play bar's stop button so the "你点了 ✕ 但 Windows TTS 还在念" gap closes within
  // ~100 ms. Online-TTS providers don't need cancellation server-side — they're already
  // synchronous request/response, and the client aborts its fetch directly.
  if (path === "tts/cancel" && request.method === "POST") {
    cancelAllSystemTts();
    return json({ status: "ok" });
  }
  if (path === "tts/speech" && request.method === "POST") {
    const body = await readJson<{ text?: string; providerId?: string; speed?: number }>(request);
    const text = String(body.text ?? "").trim();
    if (!text) return error("Text is required", 400);
    try {
      const result = await generateSpeechWithTtsProvider(text, body.providerId, body.speed);
      if (!result.audio) return error("TTS provider returned no audio", 502);
      return new Response(result.audio as BodyInit, {
        headers: {
          "Content-Type": result.mime,
          "Cache-Control": "no-store",
          "X-RikkaHub-TTS-Provider": result.provider.id,
        },
      });
    } catch (err) {
      // §4.3:透传真实状态码(408/429/5xx…),客户端据此区分可重试错;非 HTTP 错误回落 502。
      const status = err instanceof RetryableHttpError && err.statusCode >= 400 && err.statusCode <= 599
        ? err.statusCode
        : 502;
      return error(err instanceof Error ? err.message : String(err), status);
    }
  }

  if (path === "asr/transcribe" && request.method === "POST") {
    const form = await request.formData();
    const file = form.get("audio");
    if (!(file instanceof File)) return error("No audio file uploaded", 400);
    try {
      const text = await transcribeAudioWithAsrProvider(file);
      return json({ status: "ok", text });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }

  if (path === "images" && request.method === "GET") {
    const studioImages = state.generatedImages;
    const chatImages = projectConversationGeneratedImages();
    const images =
      chatImages.length === 0
        ? studioImages
        : [...studioImages, ...chatImages].sort((a, b) => b.createdAt - a.createdAt);
    return json({
      studioImages,
      chatImages,
      images,
      sessions: state.imageSessions ?? [],
    });
  }
  if (path === "images/sessions" && request.method === "POST") {
    const body = await readJson<{ id?: string; title?: string }>(request);
    const session = upsertImageSession({
      id: body.id,
      title: body.title,
    });
    return json({ status: "ok", session, sessions: state.imageSessions ?? [] });
  }
  const sessionDeleteMatch = path.match(/^images\/sessions\/([^/]+)$/);
  if (sessionDeleteMatch && request.method === "DELETE") {
    const sessionId = decodeURIComponent(sessionDeleteMatch[1]!);
    const outcome = deleteImageSession(sessionId, true);
    if (!outcome.deletedSession && outcome.deletedImages === 0) {
      return error("Session not found", 404);
    }
    return json({
      status: "deleted",
      deletedImages: outcome.deletedImages,
      sessions: state.imageSessions ?? [],
    });
  }
  if (path === "images/import-url" && request.method === "POST") {
    const body = await readJson<{ url?: string }>(request);
    const rawUrl = String(body.url ?? "").trim();
    if (!rawUrl) return error("图片链接不能为空", 400);
    try {
      const stored = await importReferenceImageFromUrl(rawUrl, request.signal);
      return json({
        file: {
          id: stored.id,
          url: `/api/files/${stored.id}/content`,
          fileName: stored.fileName,
          mime: stored.mime,
          size: stored.size,
        },
      });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
  }
  // Copy-on-Edit:任何来源的图片进画室一律物理复制为全新独立文件(ensure-asset 为旧客户端别名,同一实现)。
  if ((path === "images/clone-to-studio" || path === "images/ensure-asset") && request.method === "POST") {
    const body = await readJson<{ url?: string; fileId?: number }>(request);
    try {
      const stored = await ImageService.cloneAssetForStudio(
        {
          fileId: typeof body.fileId === "number" && Number.isFinite(body.fileId) ? body.fileId : undefined,
          url: typeof body.url === "string" ? body.url : undefined,
        },
        request.signal,
      );
      return json({
        file: {
          id: stored.id,
          url: `/api/files/${stored.id}/content`,
          fileName: stored.fileName,
          mime: stored.mime,
          size: stored.size,
        },
      });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
  }
  if (path === "images/optimize-prompt" && request.method === "POST") {
    const body = await readJson<{ prompt?: string; hasReferences?: boolean }>(request);
    const rawPrompt = String(body.prompt ?? "").trim();
    if (!rawPrompt) return error("提示词不能为空", 400);
    try {
      const optimized = await ImageService.optimizePrompt(rawPrompt, body.hasReferences === true, request.signal);
      return json({ status: "ok", prompt: optimized });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return error("Client cancelled", 499);
      }
      if (err instanceof Error && err.message.includes("未配置")) {
        return error(err.message, 400);
      }
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }
  if (path === "images/generate" && request.method === "POST") {
    const body = await readJson<{
      prompt: string;
      modelUuid?: string;
      fallbackChatModelUuid?: string;
      parentImageId?: string;
      sessionId?: string;
      sessionTitle?: string;
      batchId?: string;
      numberOfImages?: number;
      aspectRatio?: string;
      resolution?: ImageResolutionTier;
      quality?: ImageQualityOption;
      background?: ImageBackgroundOption;
      style?: ImageStyleOption;
      outputFormat?: ImageOutputFormat;
      negativePrompt?: string;
      seed?: number | null;
      referenceFileIds?: number[];
      maskFileId?: number | null;
    }>(request);
    if (!String(body.prompt ?? "").trim()) return error("Prompt is required", 400);
    try {
      const overrideModelUuid =
        typeof body.modelUuid === "string" && body.modelUuid.trim() ? body.modelUuid.trim() : undefined;
      const fallbackChatModelUuid =
        typeof body.fallbackChatModelUuid === "string" && body.fallbackChatModelUuid.trim()
          ? body.fallbackChatModelUuid.trim()
          : undefined;
      const images = await ImageService.generateStudio({
        prompt: String(body.prompt).trim(),
        overrideModelUuid,
        fallbackChatModelUuid,
        parentImageId:
          typeof body.parentImageId === "string" && body.parentImageId.trim()
            ? body.parentImageId.trim()
            : undefined,
        sessionId: typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined,
        sessionTitle: typeof body.sessionTitle === "string" && body.sessionTitle.trim() ? body.sessionTitle.trim() : undefined,
        batchId: typeof body.batchId === "string" && body.batchId.trim() ? body.batchId.trim() : undefined,
        numberOfImages: Number(body.numberOfImages ?? 1),
        aspectRatio: String(body.aspectRatio ?? "1:1"),
        resolution: body.resolution,
        quality: body.quality,
        background: body.background,
        style: body.style,
        outputFormat: body.outputFormat,
        negativePrompt: typeof body.negativePrompt === "string" ? body.negativePrompt : undefined,
        seed: typeof body.seed === "number" && Number.isFinite(body.seed) ? body.seed : null,
        referenceFileIds: Array.isArray(body.referenceFileIds) ? body.referenceFileIds.map(Number).filter(Number.isFinite) : [],
        maskFileId: typeof body.maskFileId === "number" && Number.isFinite(body.maskFileId) ? body.maskFileId : null,
        // 域10-2:客户端取消/断开即中止上游生成,不再空转到自然超时。
        signal: request.signal,
      });
      const resolvedModel = ImageService.resolveModel({
        overrideModelUuid,
        fallbackChatModelUuid,
      });
      return json({
        status: "ok",
        images,
        sessions: state.imageSessions ?? [],
        ...(resolvedModel ? { resolvedSource: resolvedModel.source } : {}),
      });
    } catch (err) {
      // 客户端主动取消(AbortError)/断开:不算失败,回 499 与压缩中止同款口径,前端静默忽略。
      if (err instanceof DOMException && err.name === "AbortError") {
        return error("Client cancelled", 499);
      }
      // 未配置生图模型或当前模型不支持参考图编辑:400 引导用户调整,非上游 502 故障。
      if (err instanceof Error && (err.message.includes("未配置图像生成模型") || err.message.includes("不支持参考图编辑") || err.message.includes("专用图像编辑模型"))) {
        return error(err.message, 400);
      }
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }
  // 批量删除(图片多选):只删除 state.generatedImages 中的画室可写作品(自动忽略 chatproj: 只读投影 ID)。
  if (path === "images/batch-delete" && request.method === "POST") {
    const body = await readJson<{ ids?: unknown }>(request);
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter((s) => s.trim().length > 0) : [];
    if (ids.length === 0) return error("ids required", 400);
    const writableIds = ids.filter((id) => !id.startsWith("chatproj:"));
    const deleted = writableIds.length > 0 ? ImageService.deleteByIds(writableIds) : 0;
    return json({ status: "deleted", deleted });
  }
  const generatedImageDelete = path.match(/^images\/([^/]+)$/);
  if (generatedImageDelete && request.method === "DELETE") {
    const imageId = decodeURIComponent(generatedImageDelete[1]);
    if (imageId.startsWith("chatproj:")) return error("Read-only conversation image cannot be deleted from studio", 403);
    const deleted = ImageService.deleteByIds([imageId]);
    if (deleted === 0) return error("Image not found", 404);
    return json({ status: "deleted" });
  }
  return null;
}
