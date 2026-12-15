import * as React from "react";
import { useQuery } from "@tanstack/react-query";

import api from "~/services/api";
import type {
  ModelReasoningSpecInfo,
  ModelSpecResponse,
  ProviderModel,
  ProviderProfile,
  ReasoningEffortLevel,
  ReasoningSelectionLevel,
} from "~/types/settings";

export const ALL_REASONING_SELECTION_LEVELS: readonly ReasoningSelectionLevel[] = [
  "off",
  "auto",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const ORDERED_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const EFFORT_RANK: Readonly<Record<ReasoningEffortLevel, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

export function normalizeReasoningSelectionLevel(
  level: string | null | undefined,
): ReasoningSelectionLevel | null {
  const normalized = String(level ?? "").trim().toLowerCase();
  return (ALL_REASONING_SELECTION_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningSelectionLevel)
    : null;
}

function isEffortLevel(level: ReasoningSelectionLevel): level is ReasoningEffortLevel {
  return (ORDERED_EFFORT_LEVELS as readonly string[]).includes(level);
}

/** 零延迟本地可选项推导:当模型带 reasoningOverride 时 0ms 直接命中;否则在 /api/model-spec 返回前提供零闪烁基线。 */
export function deriveLocalSelectableLevels(
  model: Pick<ProviderModel, "abilities" | "reasoningOverride"> | null | undefined,
): ReasoningSelectionLevel[] {
  if (!model || !(model.abilities ?? []).includes("REASONING")) return [];
  const override = model.reasoningOverride;
  if (!override) return [...ALL_REASONING_SELECTION_LEVELS];
  switch (override.mode) {
    case "none":
      return ["auto"];
    case "toggle":
      return ["off", "auto"];
    case "budget":
      return override.canDisable === false
        ? ["auto", ...ORDERED_EFFORT_LEVELS]
        : [...ALL_REASONING_SELECTION_LEVELS];
    case "effort": {
      const validEfforts = override.levels?.length
        ? ORDERED_EFFORT_LEVELS.filter((lvl) => override.levels!.includes(lvl))
        : [...ORDERED_EFFORT_LEVELS];
      const finalEfforts = validEfforts.length > 0 ? validEfforts : [...ORDERED_EFFORT_LEVELS];
      return [
        ...(override.canDisable === false ? [] : (["off"] as const)),
        "auto",
        ...finalEfforts,
      ];
    }
    default:
      return [...ALL_REASONING_SELECTION_LEVELS];
  }
}

/**
 * 非破坏性显示投影:将助手持久化的 `reasoningLevel` 投影到当前模型的合法 `selectableLevels` 上展示,
 * 与服务端 `encodeReasoningPayload` / `projectEffortLevel` 的线上实际发包挡位 100% 对齐,
 * 同时**绝不静默篡改**助手持久化的 `reasoningLevel`(临时切到窄挡位模型再切回旗舰模型时原挡位完好无损)。
 */
export function projectDisplayReasoningLevel(
  rawAssistantLevel: string | null | undefined,
  selectableLevels: readonly ReasoningSelectionLevel[],
  host = "",
): ReasoningSelectionLevel {
  const normalized = normalizeReasoningSelectionLevel(rawAssistantLevel) ?? "auto";
  if (selectableLevels.length === 0) return normalized;
  if (selectableLevels.includes(normalized)) return normalized;

  const availableEfforts = selectableLevels.filter(isEffortLevel);
  if (normalized === "off") {
    return availableEfforts[0] ?? (selectableLevels.includes("auto") ? "auto" : selectableLevels[0]!);
  }
  if (normalized === "auto") {
    return selectableLevels[0]!;
  }
  if (availableEfforts.length === 0) {
    return selectableLevels.includes("auto") ? "auto" : selectableLevels[0]!;
  }
  if (host === "api.deepseek.com" && normalized === "xhigh" && availableEfforts.includes("high")) {
    return "high";
  }
  const reqRank = EFFORT_RANK[normalized] ?? EFFORT_RANK.high;
  for (const level of availableEfforts) {
    if (EFFORT_RANK[level] >= reqRank) return level;
  }
  return availableEfforts[availableEfforts.length - 1]!;
}

export interface UseModelReasoningSpecResult {
  selectableLevels: ReasoningSelectionLevel[];
  host: string;
  spec: ModelReasoningSpecInfo | null;
}

const sharedModelSpecCache = new Map<string, Promise<ModelSpecResponse>>();
const SHARED_MODEL_SPEC_CACHE_LIMIT = 128;

export function clearSharedModelSpecCache(): void {
  sharedModelSpecCache.clear();
}

/**
 * 进程内共享的 /api/model-spec 单源查询缓存:
 * 让推理挡位滑杆(useModelReasoningSpec)与上下文水位环/消息底栏统计(useCurrentContextLimit)
 * 切换模型时共享同一个 in-flight / settled Promise,消除并行请求 /api/context-limit 的冗余往返。
 */
export function fetchModelSpecShared(
  modelKey: string,
  providerId?: string | null,
): Promise<ModelSpecResponse> {
  const pid = providerId?.trim() ?? "";
  const cacheKey = `${pid}\0${modelKey}`;
  const cached = sharedModelSpecCache.get(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({ modelId: modelKey });
  if (pid) params.set("providerId", pid);
  const promise = api.get<ModelSpecResponse>(`model-spec?${params.toString()}`).catch((err) => {
    sharedModelSpecCache.delete(cacheKey);
    throw err;
  });
  if (sharedModelSpecCache.size >= SHARED_MODEL_SPEC_CACHE_LIMIT) {
    const oldest = sharedModelSpecCache.keys().next().value;
    if (typeof oldest === "string") sharedModelSpecCache.delete(oldest);
  }
  sharedModelSpecCache.set(cacheKey, promise);
  return promise;
}

export function useModelReasoningSpec(
  model: ProviderModel | null | undefined,
  provider?: Pick<ProviderProfile, "id"> | null,
): UseModelReasoningSpecResult {
  const isReasoning = Boolean(model && (model.abilities ?? []).includes("REASONING"));
  const localFallback = React.useMemo(() => deriveLocalSelectableLevels(model), [model]);
  const overrideKey = React.useMemo(
    () => (model?.reasoningOverride ? JSON.stringify(model.reasoningOverride) : ""),
    [model?.reasoningOverride],
  );

  const query = useQuery({
    queryKey: [
      "model-spec",
      provider?.id ?? "",
      model?.id ?? "",
      model?.modelId ?? "",
      overrideKey,
    ],
    enabled: Boolean(isReasoning && model?.modelId),
    staleTime: 5 * 60_000,
    queryFn: async () => fetchModelSpecShared(model!.id || model!.modelId, provider?.id),
  });

  const spec = query.data?.reasoning ?? null;
  const selectableLevels = React.useMemo<ReasoningSelectionLevel[]>(() => {
    if (!isReasoning) return [];
    if (spec && spec.supported && spec.selectableLevels.length > 0) {
      return spec.selectableLevels;
    }
    if (spec && (!spec.supported || spec.dialect === "none")) {
      return ["auto"];
    }
    return localFallback;
  }, [isReasoning, localFallback, spec]);

  return {
    selectableLevels,
    host: spec?.host ?? "",
    spec,
  };
}
