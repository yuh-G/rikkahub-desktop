// model-providers/model-spec/index.ts — 通用模型事实引擎统一对外入口。

export {
  ORDERED_REASONING_EFFORT_LEVELS,
  canonicalizeModelIdForMatch,
  foldVersionDots,
  hostOfProvider,
  hostOfUrl,
  normalizeModelLookupCandidates,
  normalizeModelReasoningOverride,
  stripBedrockWrapper,
  stripPathPrefix,
  stripTrailingDate,
  stripVariantSuffix,
  type NormalizedModelCandidates,
} from "./normalize";

export {
  CLOUD_HOST_CATALOG_KEYS,
  FIRST_PARTY_CATALOG_KEYS,
  NATIVE_MAKER_CATALOG_KEYS,
  NATIVE_MAKER_KEY_SET,
  clearRuntimeModelMetadata,
  extractBundledReasoningOptions,
  getActiveModelsCatalog,
  getRuntimeModelMetadata,
  getRuntimeModelMetadataVersion,
  lookupBundledModelEntry,
  lookupCatalogEntry,
  lookupCatalogHitsByTier,
  lookupNativeMakerCatalogEntry,
  registerRuntimeModelMetadata,
  resolveCatalogKeyTiers,
  resolveCatalogKeys,
  resolveCatalogSearchChain,
  setActiveModelsCatalog,
  type BundledModelEntry,
  type CatalogModelEntry,
  type CatalogReasoningOption,
  type IndexedCatalogHit,
  type LiveRuntimeModelMetadata,
  type ModelCatalog,
} from "./catalog-index";

export {
  applyReasoningToBody,
  applySamplingToBody,
  budgetTokensForSpec,
  encodeReasoningPayload,
  inferTransportForProvider,
  isBudgetWireDialect,
  isClaudeAdaptiveModel,
  isClaudeModelFamily,
  isSamplingAllowedForSpec,
  projectEffortLevel,
  selectReasoningWireDialect,
  supportsOpenAiResponsesReasoningSummary,
  type FineGrainedModality,
  type ModelSpecSource,
  type ReasoningEncodingResult,
  type ReasoningReplayPolicy,
  type ReasoningTransportKind,
  type ReasoningWireDialect,
  type ResolvedModelSpec,
  type ResolvedReasoningSpec,
  type SamplingPolicy,
} from "./wire-dialects";

export { resolveModelSpec, type ModelSpecProviderInput } from "./resolver";

export {
  stripRejectedReasoningParamsFromBody,
  withReasoningParamFallback,
  type FetchLike,
} from "./fallback-fetch";

