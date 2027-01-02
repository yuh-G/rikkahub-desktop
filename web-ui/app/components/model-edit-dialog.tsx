import * as React from "react";
import { Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { SegmentedTabs } from "~/components/ui/segmented-tabs";
import { PasswordInput } from "~/components/settings/shared";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import api from "~/services/api";
import { getModelDisplayName } from "~/lib/display";
import { prettifyModelId } from "@server/model-providers/model-name-heuristic";
import { canonicalizeModelIdForMatch } from "@server/model-providers/model-spec/normalize";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { confirmDialog } from "~/stores/confirm-store";
import { ORDERED_EFFORT_LEVELS } from "~/hooks/use-model-reasoning-spec";
import type {
  BuiltInTool,
  BuiltInToolType,
  CustomBody,
  CustomHeader,
  ModelAbility,
  ModelModality,
  ModelReasoningControlMode,
  ModelReasoningOverride,
  ModelReasoningSpecInfo,
  ModelSpecResponse,
  ModelType,
  ProviderModel,
  ProviderOverwrite,
  ReasoningEffortLevel,
} from "~/types/settings";

// Mirrors Android's ModelType segmented selector (CHAT/IMAGE/EMBEDDING). Server-side audit
// (pc-server, api/handlers/settings.ts + model-providers) only routes "IMAGE" today — "EMBEDDING" is declared but unused.
// We surface it anyway because Android has it and the upstream JSON schema accepts it.
const TYPE_OPTIONS: { value: ModelType; labelKey: string }[] = [
  { value: "CHAT", labelKey: "model_edit.type_chat" },
  { value: "IMAGE", labelKey: "model_edit.type_image" },
  { value: "EMBEDDING", labelKey: "model_edit.type_embedding" },
];

// Android only has TEXT/IMAGE today; PC kept the wider list because some providers
// (Gemini, GPT-4o) advertise audio/video/document inputs. Server-side, only
// outputModalities="IMAGE" is acted on for OpenRouter; the rest is metadata-only —
// kept for forward-compat. See pc-server/model-providers/index.ts.
//
// APP 端 Modality 枚举目前仅含 TEXT/IMAGE;桌面端原生快照 (pc-backup.json v3) 100% 无损保留全量模态,
// 跨端兼容轨 (settings.json) 由后端 android-codec/provider-merge.ts 正向白名单裁剪为 TEXT/IMAGE。
// 编辑保存时对不在下方 UI 选项内的扩展模态(如 PDF/DOCUMENT)原样保留,不静默剥离。
const MODALITY_OPTIONS: { value: ModelModality; labelKey: string; disabled?: boolean }[] = [
  { value: "TEXT", labelKey: "model_edit.modality_text" },
  { value: "IMAGE", labelKey: "model_edit.modality_image" },
  { value: "AUDIO", labelKey: "model_edit.modality_audio", disabled: true },
  { value: "VIDEO", labelKey: "model_edit.modality_video", disabled: true },
  // DOCUMENT 永久移除:LLM 无"文档"模态
];

const ABILITY_OPTIONS: { value: ModelAbility; labelKey: string; hintKey: string }[] = [
  { value: "TOOL", labelKey: "model_edit.ability_tool", hintKey: "model_edit.ability_tool_hint" },
  { value: "REASONING", labelKey: "model_edit.ability_reasoning", hintKey: "model_edit.ability_reasoning_hint" },
];

export const CONTEXT_LENGTH_PRESETS = [128_000, 200_000, 256_000, 1_000_000] as const;
export type ContextLengthMode = "auto" | "128000" | "200000" | "256000" | "1000000" | "custom";

export function contextLengthModeFor(value: number | null | undefined): ContextLengthMode {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.round(value) <= 0) return "auto";
  const rounded = Math.round(value);
  if ((CONTEXT_LENGTH_PRESETS as readonly number[]).includes(rounded)) {
    return String(rounded) as ContextLengthMode;
  }
  return "custom";
}

export function parseCustomContextLength(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function formatContextTokensShort(value: number): string {
  const trim = (s: string) => s.replace(/\.?0+$/, "");
  if (value >= 1_000_000) return `${trim((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${trim((value / 1_000).toFixed(1))}K`;
  return String(value);
}

/** 手动新建模型时的即时本地能力预判(在 80ms /api/model-spec 权威目录响应到达前提供 0ms 瞬时预填,确保即输即存也生效)。 */
export function inferLocalManualModelCapabilities(modelId: string): {
  abilities: ModelAbility[];
  inputModalities: ModelModality[];
} {
  const trimmed = modelId.trim();
  if (!trimmed) return { abilities: [], inputModalities: ["TEXT"] };
  const canonical = canonicalizeModelIdForMatch(trimmed) || trimmed.toLowerCase();
  const abilities: ModelAbility[] = [];
  if (
    /(^|[/:_-])(gpt-[4-6]|o[134]|claude|gemini|deepseek|qwen|qwq|qvq|glm|kimi|moonshot|doubao|hunyuan|hy[3-9]|grok|llama|mistral|mixtral|command|sonar|perplexity|mimo|minimax|longcat|step|muse|ernie|mai-(?:code|\d)|k3)/i.test(
      canonical,
    )
  ) {
    abilities.push("TOOL");
  }
  const isExplicitNonReasoning =
    /gpt-5(?:\.\d+)?-chat|qwen3-coder|(?<!thinking-)instruct$/i.test(canonical) && !/thinking/i.test(canonical);
  if (
    !isExplicitNonReasoning &&
    (/(gpt-[56]|^o[134]|[/:_-]o[134]|reason|reasoning|thinking|deepseek-r1|deepseek-reasoner|deepseek-v4|deepseek.*v4|deepseek-v3[.-][12]|deepseek-flash|qwq|qvq|qwen3|glm-[45]|glm-z1|hunyuan-a13b|[/:_-]hy[3-9]|^hy[3-9]|mimo-v2|mimo-v3|minimax[-/_]?m[-._]?[234]|doubao-seed|longcat|step[-._]?3|muse|ernie-(?:5(?![0-9])|x1|light-dt)|claude-3[.-]7|claude-[45]|claude-(?:fable|mythos)|claude-(opus|sonnet|haiku)-(3[.-]7|[4-9]|\d{2,})|gemini-2[.-]5|gemini-[34]|grok-3-mini|grok-4|(?:kimi[-._/]?|^)k[-._]?(?:3|2[-._][567])(?![0-9])|kimi-for-coding)/i.test(
      canonical,
    ))
  ) {
    abilities.push("REASONING");
  }
  const hasVision =
    /(vision|visual|vl|omni|gpt-4o|gpt-4\.1|gpt-5|gpt-6|gemini|claude-[345]|claude-(?:fable|mythos)|claude-(opus|sonnet|haiku)-\d|qwen.*vl|qwen3[.-]?[78](?!.*max)|glm-4v|glm-5[.-]3[.-]?flash|deepseek.*(flash|v[-._]?4)|step[-._]?3|minimax[-._/]?m[-._]?3|longcat|mimo[-_./:]?v?2[-_./:]?5|mimo[-_./:]?v?2[-_./:]?omni|mimo[-_./:]?v?3|muse|ernie-5|grok-vision|llava|pixtral|(?:kimi[-._/]?|^)k[-._]?3(?![0-9]))/i.test(
      canonical,
    );
  return {
    abilities,
    inputModalities: hasVision ? ["TEXT", "IMAGE"] : ["TEXT"],
  };
}

export type ReasoningControlUiMode = "auto" | ModelReasoningControlMode;

export function reasoningControlModeFor(
  override: ModelReasoningOverride | null | undefined,
): ReasoningControlUiMode {
  if (!override) return "auto";
  if (
    override.mode === "effort" ||
    override.mode === "budget" ||
    override.mode === "toggle" ||
    override.mode === "none"
  ) {
    return override.mode;
  }
  return "auto";
}

export function toggleReasoningEffortInList(
  current: readonly ReasoningEffortLevel[],
  target: ReasoningEffortLevel,
  enabled: boolean,
): ReasoningEffortLevel[] {
  const set = new Set(current);
  if (enabled) set.add(target);
  else if (set.size > 1) set.delete(target); // 至少保留 1 个显式挡位,防止保存出空挡位集
  const ordered = ORDERED_EFFORT_LEVELS.filter((lvl) => set.has(lvl));
  return ordered.length > 0 ? ordered : [target];
}

export function buildReasoningOverrideForSave(
  uiMode: ReasoningControlUiMode,
  levels: readonly ReasoningEffortLevel[],
  canDisable: boolean,
): ModelReasoningOverride | undefined {
  if (uiMode === "auto") return undefined;
  if (uiMode === "none") return { mode: "none" };
  if (uiMode === "toggle") return { mode: "toggle", canDisable: true };
  if (uiMode === "budget") {
    return canDisable ? { mode: "budget" } : { mode: "budget", canDisable: false };
  }
  const ordered = ORDERED_EFFORT_LEVELS.filter((lvl) => levels.includes(lvl));
  const finalLevels: ReasoningEffortLevel[] =
    ordered.length > 0 ? ordered : [...ORDERED_EFFORT_LEVELS];
  return {
    mode: "effort",
    levels: finalLevels,
    canDisable,
  };
}

// Android's `BuiltInTools` declares `search | url_context | image_generation`, and `normalizeBuiltInToolList`
// keeps raw entries intact for Android backup round-trips. In the PC UI only `search` is surfaced:
// `url_context` has no provider mapping, and in-chat image generation is uniformly served by the cross-provider
// `generate_image` application tool rather than OpenAI Responses' legacy hosted `image_generation` entry.
const BUILTIN_TOOL_OPTIONS: { value: BuiltInToolType; labelKey: string; hintKey: string }[] = [
  { value: "search", labelKey: "model_edit.tool_search", hintKey: "model_edit.tool_search_hint" },
];

const TAB_BASIC = "basic";
const TAB_ADVANCED = "advanced";
const TAB_TOOLS = "tools";
type TabId = typeof TAB_BASIC | typeof TAB_ADVANCED | typeof TAB_TOOLS;

const TABS: { id: TabId; labelKey: string }[] = [
  { id: TAB_BASIC, labelKey: "model_edit.tab_basic" },
  { id: TAB_ADVANCED, labelKey: "model_edit.tab_advanced" },
  { id: TAB_TOOLS, labelKey: "model_edit.tab_tools" },
];

export interface ModelEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "add" | "edit";
  /** Parent provider UUID — enables instant auto-detected context window preview even for unsaved/new models. */
  providerId?: string;
  initialModel: ProviderModel;
  /**
   * Locks the modelId input. True for models that came from 获取模型列表 — editing the ID
   * would silently break upstream request routing because pc-server sends modelId verbatim
   * as the `model:` field in every request (pc-server/inference-engine/providers.ts). For manually-added
   * models the ID is editable; the user owns it.
   */
  modelIdLocked: boolean;
  onSave: (model: ProviderModel) => void;
  onDelete?: () => void;
}

function toArray<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : [];
}

function normalizeBuiltInToolList(tools: BuiltInTool[] | undefined): BuiltInTool[] {
  if (!Array.isArray(tools)) return [];
  // Android stores BuiltInTools as `{ type: "search" | "url_context" | "image_generation" }`.
  // Keep the raw shape; only normalize the `type` to lowercase to be lenient with old data.
  return tools.map((tool) => ({
    ...tool,
    type: typeof tool.type === "string" ? tool.type.toLowerCase() : tool.type,
  }));
}

function isToolActive(tools: BuiltInTool[], target: BuiltInToolType): boolean {
  return tools.some((tool) => tool.type === target);
}

function toggleToolInList(
  tools: BuiltInTool[],
  target: BuiltInToolType,
  enabled: boolean,
): BuiltInTool[] {
  const without = tools.filter((tool) => tool.type !== target);
  return enabled ? [...without, { type: target }] : without;
}

const KNOWN_UI_MODALITY_SET: ReadonlySet<string> = new Set(MODALITY_OPTIONS.map((opt) => opt.value));

function orderAndPreserveExtendedModalities(values: readonly ModelModality[]): ModelModality[] {
  const set = new Set(values);
  const knownOrdered = MODALITY_OPTIONS.map((opt) => opt.value).filter((value) => set.has(value));
  const extras = values.filter((v) => typeof v === "string" && !KNOWN_UI_MODALITY_SET.has(v));
  return [...knownOrdered, ...new Set(extras)];
}

function modalityToggle(
  values: ModelModality[],
  target: ModelModality,
  enabled: boolean,
): ModelModality[] {
  const next = enabled ? [...values, target] : values.filter((v) => v !== target);
  return orderAndPreserveExtendedModalities(next);
}

function abilityToggle(
  values: ModelAbility[],
  target: ModelAbility,
  enabled: boolean,
): ModelAbility[] {
  const set = new Set(values);
  if (enabled) set.add(target);
  else set.delete(target);
  return ABILITY_OPTIONS.map((opt) => opt.value).filter((value) => set.has(value));
}

export function ModelEditDialog({
  open,
  onOpenChange,
  mode,
  providerId,
  initialModel,
  modelIdLocked,
  onSave,
  onDelete,
}: ModelEditDialogProps) {
  const { t } = useTranslation("settings");
  const [draft, setDraft] = React.useState<ProviderModel>(initialModel);
  const bodyRowSeqRef = React.useRef(0);
  const nextBodyLocalKey = React.useCallback(() => `body-${++bodyRowSeqRef.current}`, []);
  const [bodyRows, setBodyRows] = React.useState<CustomBodyDraftRow[]>(() =>
    toCustomBodyDraftRows(initialModel.customBodies, () => `body-${++bodyRowSeqRef.current}`),
  );
  const [contextMode, setContextMode] = React.useState<ContextLengthMode>(() =>
    contextLengthModeFor(initialModel.contextLength),
  );
  const [customContextText, setCustomContextText] = React.useState<string>(() =>
    typeof initialModel.contextLength === "number" && initialModel.contextLength > 0
      ? String(Math.round(initialModel.contextLength))
      : "",
  );
  const [autoContextLimit, setAutoContextLimit] = React.useState<number | null | undefined>(undefined);
  const [autoReasoningSpec, setAutoReasoningSpec] = React.useState<ModelReasoningSpecInfo | null | undefined>(
    undefined,
  );
  const [reasoningMode, setReasoningMode] = React.useState<ReasoningControlUiMode>(() =>
    reasoningControlModeFor(initialModel.reasoningOverride),
  );
  const [reasoningEfforts, setReasoningEfforts] = React.useState<ReasoningEffortLevel[]>(() =>
    initialModel.reasoningOverride?.levels?.length
      ? ORDERED_EFFORT_LEVELS.filter((l) => initialModel.reasoningOverride!.levels!.includes(l))
      : [...ORDERED_EFFORT_LEVELS],
  );
  const [reasoningCanDisable, setReasoningCanDisable] = React.useState<boolean>(() =>
    initialModel.reasoningOverride?.canDisable ?? true,
  );
  const [tab, setTab] = React.useState<TabId>(TAB_BASIC);
  const [error, setError] = React.useState<string | null>(null);
  // displayName / 能力 / 输入模态是否被用户手动编辑过(add 模式的预填跟随开关):一旦用户手动触碰即停止自动覆盖。
  const [displayNameDirty, setDisplayNameDirty] = React.useState(false);
  const [abilitiesDirty, setAbilitiesDirty] = React.useState(false);
  const [inputModalitiesDirty, setInputModalitiesDirty] = React.useState(false);
  const abilitiesDirtyRef = React.useRef(false);
  const inputModalitiesDirtyRef = React.useRef(false);

  // Reset draft whenever the dialog opens with a new model — critical for the "click row → edit"
  // flow where the same dialog instance is reused across many different models.
  React.useEffect(() => {
    if (open) {
      setDraft({
        ...initialModel,
        inputModalities: toArray(initialModel.inputModalities),
        outputModalities: toArray(initialModel.outputModalities),
        abilities: toArray(initialModel.abilities),
        tools: normalizeBuiltInToolList(initialModel.tools),
        customHeaders: toArray<CustomHeader>(initialModel.customHeaders),
        customBodies: toArray<CustomBody>(initialModel.customBodies),
      });
      setBodyRows(toCustomBodyDraftRows(initialModel.customBodies, nextBodyLocalKey));
      setContextMode(contextLengthModeFor(initialModel.contextLength));
      setCustomContextText(
        typeof initialModel.contextLength === "number" && initialModel.contextLength > 0
          ? String(Math.round(initialModel.contextLength))
          : "",
      );
      setAutoContextLimit(undefined);
      setAutoReasoningSpec(undefined);
      setReasoningMode(reasoningControlModeFor(initialModel.reasoningOverride));
      setReasoningEfforts(
        initialModel.reasoningOverride?.levels?.length
          ? ORDERED_EFFORT_LEVELS.filter((l) => initialModel.reasoningOverride!.levels!.includes(l))
          : [...ORDERED_EFFORT_LEVELS],
      );
      setReasoningCanDisable(initialModel.reasoningOverride?.canDisable ?? true);
      setDisplayNameDirty((initialModel.displayName ?? "").trim().length > 0);
      const initAbilitiesDirty = mode !== "add" || toArray(initialModel.abilities).length > 0;
      const initInputDirty =
        mode !== "add" || toArray(initialModel.inputModalities).some((m) => m !== "TEXT");
      setAbilitiesDirty(initAbilitiesDirty);
      setInputModalitiesDirty(initInputDirty);
      abilitiesDirtyRef.current = initAbilitiesDirty;
      inputModalitiesDirtyRef.current = initInputDirty;
      setTab(TAB_BASIC);
      setError(null);
    }
  }, [open, initialModel, nextBodyLocalKey]);

  const isChat = draft.type === "CHAT" || !draft.type;
  const hasReasoningAbility = toArray(draft.abilities).includes("REASONING");
  const trimmedModelId = (draft.modelId ?? "").trim();

  // Query auto-detected context window & reasoning dialect (single /api/model-spec round-trip, 0ms when cache is warm).
  React.useEffect(() => {
    if (!open || !isChat || !trimmedModelId) {
      setAutoContextLimit(null);
      setAutoReasoningSpec(null);
      return;
    }
    let cancelled = false;
    const delayMs = mode === "add" ? 80 : 0;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({
        modelId: trimmedModelId,
        assumeReasoning: "1",
      });
      if (providerId) params.set("providerId", providerId);
      api
        .get<ModelSpecResponse>(`model-spec?${params.toString()}`)
        .then((res) => {
          if (cancelled) return;
          const detected = res.autoContextLimit !== undefined ? res.autoContextLimit : res.contextLimit;
          setAutoContextLimit(typeof detected === "number" && detected > 0 ? detected : null);
          setAutoReasoningSpec(res.reasoning ?? null);
          if (mode === "add") {
            setDraft((current) => {
              if ((current.modelId ?? "").trim() !== trimmedModelId) return current;
              const next = { ...current };
              if (!abilitiesDirtyRef.current && Array.isArray(res.inferredAbilities)) {
                next.abilities = ABILITY_OPTIONS.map((opt) => opt.value).filter((v) =>
                  res.inferredAbilities!.includes(v),
                );
              }
              if (!inputModalitiesDirtyRef.current && Array.isArray(res.inferredInputModalities)) {
                next.inputModalities = MODALITY_OPTIONS.map((opt) => opt.value).filter((v) =>
                  res.inferredInputModalities!.includes(v),
                );
              }
              return next;
            });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setAutoContextLimit(null);
            setAutoReasoningSpec(null);
          }
        });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, isChat, mode, providerId, trimmedModelId]);

  const update = <K extends keyof ProviderModel>(key: K, value: ProviderModel[K]) => {
    if (key === "displayName") setDisplayNameDirty(true);
    // add 模式的预填跟随:用户没动过名字框/能力开关时,modelId 每次输入都把规整名与识别能力即时同步;
    // 用户一旦手动改动某项,该项跟随即永久关闭,绝不覆盖用户手动决定。
    if (key === "modelId" && mode === "add") {
      const rawModelId = String(value ?? "");
      const suggested = prettifyModelId(rawModelId);
      const localInferred = inferLocalManualModelCapabilities(rawModelId);
      setDraft((current) => ({
        ...current,
        modelId: rawModelId,
        ...(!displayNameDirty ? { displayName: suggested } : {}),
        ...(!abilitiesDirty ? { abilities: localInferred.abilities } : {}),
        ...(!inputModalitiesDirty ? { inputModalities: localInferred.inputModalities } : {}),
      }));
      return;
    }
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const handleSave = () => {
    const modelId = (draft.modelId ?? "").trim();
    const displayName = (draft.displayName ?? "").trim();

    if (mode === "add" && !modelId) {
      setError(t("model_edit.error_model_id_required"));
      setTab(TAB_BASIC);
      return;
    }
    if (!displayName) {
      setError(t("model_edit.error_display_name_required"));
      setTab(TAB_BASIC);
      return;
    }
    // Validate customHeaders/customBodies have non-empty keys — otherwise the merge code
    // (pc-server/model-providers/index.ts) would push `headers[""] = …` which is a footgun.
    const headers = toArray<CustomHeader>(draft.customHeaders);
    if (headers.some((header) => !(header.name ?? "").trim())) {
      setError(t("model_edit.error_header_name_missing"));
      setTab(TAB_ADVANCED);
      return;
    }
    if (bodyRows.some((body) => !(body.key ?? "").trim())) {
      setError(t("model_edit.error_body_key_missing"));
      setTab(TAB_ADVANCED);
      return;
    }

    let nextContextLength: number | undefined;
    if (isChat) {
      if (contextMode === "auto") {
        nextContextLength = undefined;
      } else if (contextMode === "custom") {
        const parsed = parseCustomContextLength(customContextText);
        if (parsed == null) {
          setError(t("model_edit.error_context_length_invalid"));
          setTab(TAB_BASIC);
          return;
        }
        nextContextLength = parsed;
      } else {
        nextContextLength = Number(contextMode);
      }
    }

    const nextReasoningOverride =
      isChat && hasReasoningAbility
        ? buildReasoningOverrideForSave(reasoningMode, reasoningEfforts, reasoningCanDisable)
        : undefined;

    const nextDisabledAbilities = ABILITY_OPTIONS.map((opt) => opt.value).filter((v) =>
      toArray(draft.disabledAbilities).includes(v),
    );
    const nextDisabledInputModalities = orderAndPreserveExtendedModalities(
      toArray(draft.disabledInputModalities),
    );
    const nextDisabledOutputModalities = orderAndPreserveExtendedModalities(
      toArray(draft.disabledOutputModalities),
    );

    const {
      contextLength: _prevCtx,
      reasoningOverride: _prevReasoningOverride,
      disabledAbilities: _prevDisabledAbilities,
      disabledInputModalities: _prevDisabledIn,
      disabledOutputModalities: _prevDisabledOut,
      ...draftRest
    } = draft;
    onSave({
      ...draftRest,
      ...(nextContextLength != null ? { contextLength: nextContextLength } : {}),
      ...(nextReasoningOverride != null ? { reasoningOverride: nextReasoningOverride } : {}),
      ...(nextDisabledAbilities.length > 0 ? { disabledAbilities: nextDisabledAbilities } : {}),
      ...(nextDisabledInputModalities.length > 0 ? { disabledInputModalities: nextDisabledInputModalities } : {}),
      ...(nextDisabledOutputModalities.length > 0 ? { disabledOutputModalities: nextDisabledOutputModalities } : {}),
      modelId,
      displayName,
      inputModalities: toArray(draft.inputModalities),
      outputModalities: toArray(draft.outputModalities),
      abilities: toArray(draft.abilities),
      tools: normalizeBuiltInToolList(draft.tools),
      customHeaders: headers.map((header) => ({
        name: (header.name ?? "").trim(),
        value: header.value ?? "",
      })),
      customBodies: serializeCustomBodyDraftRows(bodyRows),
    });
    onOpenChange(false);
  };

  const handleContextModeChange = (nextMode: ContextLengthMode) => {
    setContextMode(nextMode);
    setError(null);
    if (nextMode === "auto") {
      setCustomContextText("");
      return;
    }
    if (nextMode === "custom") {
      if (!customContextText.trim()) {
        const seed =
          typeof draft.contextLength === "number" && draft.contextLength > 0
            ? Math.round(draft.contextLength)
            : typeof autoContextLimit === "number" && autoContextLimit > 0
              ? autoContextLimit
              : null;
        if (seed != null) setCustomContextText(String(seed));
      }
      return;
    }
    setCustomContextText(nextMode);
  };

  const handleReasoningModeChange = (nextMode: ReasoningControlUiMode) => {
    if (nextMode === "effort" && reasoningMode === "auto") {
      if (autoReasoningSpec?.autoEffortLevels?.length) {
        setReasoningEfforts(
          ORDERED_EFFORT_LEVELS.filter((lvl) => autoReasoningSpec.autoEffortLevels.includes(lvl)),
        );
      }
      if (typeof autoReasoningSpec?.autoCanDisable === "boolean") {
        setReasoningCanDisable(autoReasoningSpec.autoCanDisable);
      }
    } else if (nextMode === "budget" && reasoningMode === "auto") {
      if (typeof autoReasoningSpec?.autoCanDisable === "boolean") {
        setReasoningCanDisable(autoReasoningSpec.autoCanDisable);
      }
    }
    setReasoningMode(nextMode);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{mode === "add" ? t("model_edit.title_add") : t("model_edit.title_edit")}</DialogTitle>
          <DialogDescription>
            {mode === "add"
              ? t("model_edit.desc_add")
              : modelIdLocked
                ? t("model_edit.desc_locked")
                : t("model_edit.desc_manual")}
          </DialogDescription>
        </DialogHeader>

        {/* Tab bar */}
        <div className="pb-1">
          <SegmentedTabs
            items={TABS.map((item) => ({ value: item.id, label: t(item.labelKey) }))}
            value={tab}
            onChange={setTab}
          />
        </div>

        <ScrollArea className="max-h-[60vh]">
          <div key={tab} className="rk-content-enter pr-3">
            {tab === TAB_BASIC && (
              <BasicTab
                draft={draft}
                modelIdLocked={modelIdLocked}
                isChat={isChat}
                contextMode={contextMode}
                customContextText={customContextText}
                autoContextLimit={autoContextLimit}
                onContextModeChange={handleContextModeChange}
                onCustomContextTextChange={(value) => {
                  setCustomContextText(value);
                  setError(null);
                }}
                onUpdate={update}
                onSetModalities={(direction, modality, enabled) => {
                  if (direction === "input") {
                    setInputModalitiesDirty(true);
                    inputModalitiesDirtyRef.current = true;
                  }
                  const key = direction === "input" ? "inputModalities" : "outputModalities";
                  const disabledKey =
                    direction === "input" ? "disabledInputModalities" : "disabledOutputModalities";
                  setDraft((current) => {
                    const nextModalities = modalityToggle(toArray(current[key]), modality, enabled);
                    const prevDisabled = toArray(current[disabledKey]);
                    const nextDisabled = enabled
                      ? prevDisabled.filter((item) => item !== modality)
                      : MODALITY_OPTIONS.map((opt) => opt.value).filter(
                          (val) => prevDisabled.includes(val) || val === modality,
                        );
                    return {
                      ...current,
                      [key]: nextModalities,
                      [disabledKey]: nextDisabled,
                    };
                  });
                }}
                onSetAbility={(ability, enabled) => {
                  setAbilitiesDirty(true);
                  abilitiesDirtyRef.current = true;
                  setDraft((current) => {
                    const nextAbilities = abilityToggle(toArray(current.abilities), ability, enabled);
                    const prevDisabled = toArray(current.disabledAbilities);
                    const nextDisabled = enabled
                      ? prevDisabled.filter((item) => item !== ability)
                      : ABILITY_OPTIONS.map((opt) => opt.value).filter(
                          (val) => prevDisabled.includes(val) || val === ability,
                        );
                    return {
                      ...current,
                      abilities: nextAbilities,
                      disabledAbilities: nextDisabled,
                    };
                  });
                }}
              />
            )}
            {tab === TAB_ADVANCED && (
              <AdvancedTab
                isChat={isChat}
                hasReasoningAbility={hasReasoningAbility}
                reasoningMode={reasoningMode}
                reasoningEfforts={reasoningEfforts}
                reasoningCanDisable={reasoningCanDisable}
                autoReasoningSpec={autoReasoningSpec}
                onReasoningModeChange={handleReasoningModeChange}
                onReasoningEffortToggle={(target, enabled) =>
                  setReasoningEfforts((curr) => toggleReasoningEffortInList(curr, target, enabled))
                }
                onReasoningCanDisableChange={setReasoningCanDisable}
                headers={toArray<CustomHeader>(draft.customHeaders)}
                bodyRows={bodyRows}
                providerOverwrite={draft.providerOverwrite ?? null}
                onHeadersChange={(headers) => update("customHeaders", headers)}
                onBodyRowsChange={setBodyRows}
                onAddBodyRow={() =>
                  setBodyRows((current) => [
                    ...current,
                    { localKey: nextBodyLocalKey(), key: "", rawValue: "" },
                  ])
                }
                onProviderOverwriteChange={(overwrite) => update("providerOverwrite", overwrite)}
              />
            )}
            {tab === TAB_TOOLS && (
              <ToolsTab
                tools={normalizeBuiltInToolList(draft.tools)}
                isChat={isChat}
                onToolToggle={(target, enabled) => {
                  update(
                    "tools",
                    toggleToolInList(normalizeBuiltInToolList(draft.tools), target, enabled),
                  );
                }}
              />
            )}
          </div>
        </ScrollArea>

        {error ? (
          <div className="rikkahub-animate-fade-in rounded-[var(--ds-radius-md)] bg-[var(--ds-danger-bg)] px-3 py-2 text-xs text-[var(--ds-danger)]">
            {error}
          </div>
        ) : null}

        <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
          {mode === "edit" && onDelete ? (
            <Button
              type="button"
              variant="danger"
              onClick={async () => {
                if (await confirmDialog({ title: t("model_edit.delete_confirm", { name: getModelDisplayName(draft.displayName, draft.modelId) }), danger: true, action: "delete" })) {
                  onDelete();
                  onOpenChange(false);
                }
              }}
            >
              <Trash2 className="size-4" />
              {t("model_edit.delete")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              {t("model_edit.cancel")}
            </Button>
            <Button type="button" onClick={handleSave}>
              {t("model_edit.save")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface BasicTabProps {
  draft: ProviderModel;
  modelIdLocked: boolean;
  isChat: boolean;
  contextMode: ContextLengthMode;
  customContextText: string;
  autoContextLimit: number | null | undefined;
  onContextModeChange: (mode: ContextLengthMode) => void;
  onCustomContextTextChange: (value: string) => void;
  onUpdate: <K extends keyof ProviderModel>(key: K, value: ProviderModel[K]) => void;
  onSetModalities: (
    direction: "input" | "output",
    modality: ModelModality,
    enabled: boolean,
  ) => void;
  onSetAbility: (ability: ModelAbility, enabled: boolean) => void;
}

function BasicTab({
  draft,
  modelIdLocked,
  isChat,
  contextMode,
  customContextText,
  autoContextLimit,
  onContextModeChange,
  onCustomContextTextChange,
  onUpdate,
  onSetModalities,
  onSetAbility,
}: BasicTabProps) {
  const { t } = useTranslation("settings");
  const inputModalities = toArray(draft.inputModalities);
  const outputModalities = toArray(draft.outputModalities);
  const abilities = toArray(draft.abilities);

  const contextHint =
    contextMode !== "auto"
      ? t("model_edit.context_length_hint_manual")
      : typeof autoContextLimit === "number" && autoContextLimit > 0
        ? t("model_edit.context_length_hint_auto_detected", {
            short: formatContextTokensShort(autoContextLimit),
            exact: new Intl.NumberFormat().format(autoContextLimit),
          })
        : autoContextLimit === null
          ? t("model_edit.context_length_hint_auto_unknown")
          : t("model_edit.context_length_hint_auto_loading");

  const contextOptions: { value: ContextLengthMode; label: string }[] = [
    { value: "auto", label: t("model_edit.context_length_auto") },
    { value: "128000", label: "128K" },
    { value: "200000", label: "200K" },
    { value: "256000", label: "256K" },
    { value: "1000000", label: "1M" },
    { value: "custom", label: t("model_edit.context_length_custom") },
  ];

  return (
    <div className="space-y-4 py-3">
      <Field
        label={t("model_edit.model_id")}
        hint={
          modelIdLocked
            ? t("model_edit.model_id_hint_locked")
            : t("model_edit.model_id_hint")
        }
      >
        <Input
          value={draft.modelId ?? ""}
          disabled={modelIdLocked}
          onChange={(event) => onUpdate("modelId", event.target.value.trim())}
          placeholder={t("model_edit.model_id_placeholder")}
        />
      </Field>

      <Field label={t("model_edit.display_name")} hint={t("model_edit.display_name_hint")}>
        <Input
          value={draft.displayName ?? ""}
          onChange={(event) => onUpdate("displayName", event.target.value)}
          placeholder={t("model_edit.display_name_placeholder")}
        />
      </Field>

      <Field
        label={t("model_edit.model_type")}
        hint={t("model_edit.model_type_hint")}
      >
        <SegmentedRow
          options={TYPE_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
          value={[draft.type ?? "CHAT"]}
          onToggle={(value, _enabled) => onUpdate("type", value)}
          singleSelect
        />
      </Field>

      {isChat ? (
        <>
          <Field label={t("model_edit.input_modalities")} hint={t("model_edit.input_modalities_hint")}>
            <SegmentedRow
              options={MODALITY_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey), disabled: option.disabled }))}
              value={inputModalities}
              onToggle={(value, enabled) => onSetModalities("input", value, enabled)}
            />
          </Field>

          <Field
            label={t("model_edit.output_modalities")}
            hint={t("model_edit.output_modalities_hint")}
          >
            <SegmentedRow
              options={MODALITY_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey), disabled: option.disabled }))}
              value={outputModalities}
              onToggle={(value, enabled) => onSetModalities("output", value, enabled)}
            />
          </Field>

          <Field label={t("model_edit.abilities")}>
            <div className="space-y-2">
              {ABILITY_OPTIONS.map((option) => (
                <div
                  key={option.value}
                  className="flex items-start justify-between gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-[var(--ds-text-primary)]">{t(option.labelKey)}</div>
                    <div className="text-xs text-[var(--ds-text-secondary)]">{t(option.hintKey)}</div>
                  </div>
                  <Switch
                    checked={abilities.includes(option.value)}
                    onCheckedChange={(checked) => onSetAbility(option.value, checked === true)}
                  />
                </div>
              ))}
            </div>
          </Field>

          <Field label={t("model_edit.context_length")} hint={contextHint}>
            <div className="space-y-2">
              <SegmentedRow
                options={contextOptions}
                value={[contextMode]}
                onToggle={(value) => onContextModeChange(value)}
                singleSelect
              />
              <Collapse open={contextMode === "custom"}>
                <div className="relative max-w-xs pt-1">
                  <Input
                    inputMode="numeric"
                    value={customContextText}
                    onChange={(event) =>
                      onCustomContextTextChange(event.target.value.replace(/\D+/g, ""))
                    }
                    placeholder={t("model_edit.context_length_placeholder")}
                    className="pr-16 font-mono text-xs"
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                    tokens
                  </span>
                </div>
              </Collapse>
            </div>
          </Field>
        </>
      ) : (
        <div className="rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-divider)] p-3 text-xs text-[var(--ds-text-secondary)]">
          {draft.type === "IMAGE"
            ? t("model_edit.not_chat_image")
            : t("model_edit.not_chat_embedding")}
        </div>
      )}
    </div>
  );
}

interface AdvancedTabProps {
  isChat: boolean;
  hasReasoningAbility: boolean;
  reasoningMode: ReasoningControlUiMode;
  reasoningEfforts: ReasoningEffortLevel[];
  reasoningCanDisable: boolean;
  autoReasoningSpec: ModelReasoningSpecInfo | null | undefined;
  onReasoningModeChange: (mode: ReasoningControlUiMode) => void;
  onReasoningEffortToggle: (target: ReasoningEffortLevel, enabled: boolean) => void;
  onReasoningCanDisableChange: (canDisable: boolean) => void;
  headers: CustomHeader[];
  bodyRows: CustomBodyDraftRow[];
  providerOverwrite: ProviderOverwrite | null | undefined;
  onHeadersChange: (headers: CustomHeader[]) => void;
  onBodyRowsChange: (rows: CustomBodyDraftRow[]) => void;
  onAddBodyRow: () => void;
  onProviderOverwriteChange: (overwrite: ProviderOverwrite | null) => void;
}

function AdvancedTab({
  isChat,
  hasReasoningAbility,
  reasoningMode,
  reasoningEfforts,
  reasoningCanDisable,
  autoReasoningSpec,
  onReasoningModeChange,
  onReasoningEffortToggle,
  onReasoningCanDisableChange,
  headers,
  bodyRows,
  providerOverwrite,
  onHeadersChange,
  onBodyRowsChange,
  onAddBodyRow,
  onProviderOverwriteChange,
}: AdvancedTabProps) {
  const { t } = useTranslation(["settings", "input"]);
  const updateHeader = (index: number, patch: Partial<CustomHeader>) => {
    onHeadersChange(headers.map((header, i) => (i === index ? { ...header, ...patch } : header)));
  };
  const removeHeader = (index: number) => {
    onHeadersChange(headers.filter((_, i) => i !== index));
  };
  const addHeader = () => {
    onHeadersChange([...headers, { name: "", value: "" }]);
  };

  const updateBodyRow = (localKey: string, patch: Partial<Pick<CustomBodyDraftRow, "key" | "rawValue">>) => {
    onBodyRowsChange(bodyRows.map((row) => (row.localKey === localKey ? { ...row, ...patch } : row)));
  };
  const removeBodyRow = (localKey: string) => {
    onBodyRowsChange(bodyRows.filter((row) => row.localKey !== localKey));
  };

  const reasoningControlOptions: { value: ReasoningControlUiMode; label: string }[] = [
    { value: "auto", label: t("settings:model_edit.reasoning_control_auto") },
    { value: "effort", label: t("settings:model_edit.reasoning_control_effort") },
    { value: "budget", label: t("settings:model_edit.reasoning_control_budget") },
    { value: "toggle", label: t("settings:model_edit.reasoning_control_toggle") },
    { value: "none", label: t("settings:model_edit.reasoning_control_none") },
  ];

  const effortLevelOptions: { value: ReasoningEffortLevel; label: string }[] = ORDERED_EFFORT_LEVELS.map(
    (lvl) => ({
      value: lvl,
      label: t(`input:reasoning.presets.${lvl}.label`),
    }),
  );

  const autoReasoningHint = React.useMemo(() => {
    if (reasoningMode !== "auto") {
      return t("settings:model_edit.reasoning_control_hint_manual");
    }
    if (autoReasoningSpec === undefined) {
      return t("settings:model_edit.reasoning_control_hint_loading");
    }
    if (!autoReasoningSpec) {
      return t("settings:model_edit.reasoning_control_hint_fallback");
    }
    const mode = autoReasoningSpec.autoMode;
    if (mode === "effort") {
      const levelsText = (autoReasoningSpec.autoEffortLevels.length
        ? autoReasoningSpec.autoEffortLevels
        : ORDERED_EFFORT_LEVELS
      )
        .map((lvl) => t(`input:reasoning.presets.${lvl}.label`))
        .join(" / ");
      return t("settings:model_edit.reasoning_control_hint_auto_effort", { levels: levelsText });
    }
    if (mode === "budget") {
      return t("settings:model_edit.reasoning_control_hint_auto_budget");
    }
    if (mode === "toggle") {
      return t("settings:model_edit.reasoning_control_hint_auto_toggle");
    }
    return t("settings:model_edit.reasoning_control_hint_auto_none");
  }, [autoReasoningSpec, reasoningMode, t]);

  return (
    <div className="space-y-5 py-3">
      {isChat && hasReasoningAbility ? (
        <Field label={t("settings:model_edit.reasoning_control")} hint={autoReasoningHint}>
          <div className="space-y-2.5">
            <SegmentedRow
              options={reasoningControlOptions}
              value={[reasoningMode]}
              onToggle={(val) => onReasoningModeChange(val)}
              singleSelect
            />
            <Collapse open={reasoningMode === "effort"}>
              <div className="space-y-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[var(--ds-text-primary)]">
                    {t("settings:model_edit.reasoning_effort_levels")}
                  </div>
                  <SegmentedRow
                    options={effortLevelOptions}
                    value={reasoningEfforts}
                    onToggle={(lvl, enabled) => onReasoningEffortToggle(lvl, enabled)}
                  />
                </div>
                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="text-xs text-[var(--ds-text-secondary)]">
                    {t("settings:model_edit.reasoning_can_disable")}
                  </div>
                  <Switch
                    checked={reasoningCanDisable}
                    onCheckedChange={(checked) => onReasoningCanDisableChange(checked === true)}
                  />
                </div>
              </div>
            </Collapse>
            <Collapse open={reasoningMode === "budget"}>
              <div className="flex items-center justify-between gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2.5">
                <div className="text-xs text-[var(--ds-text-secondary)]">
                  {t("settings:model_edit.reasoning_can_disable")}
                </div>
                <Switch
                  checked={reasoningCanDisable}
                  onCheckedChange={(checked) => onReasoningCanDisableChange(checked === true)}
                />
              </div>
            </Collapse>
          </div>
        </Field>
      ) : null}

      <ProviderOverwriteSection
        overwrite={providerOverwrite ?? null}
        onChange={onProviderOverwriteChange}
      />
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium">{t("model_edit.custom_headers")}</div>
            <div className="text-xs text-muted-foreground">
              {t("model_edit.custom_headers_hint")}
            </div>
          </div>
          <Button type="button" variant="tertiary" size="compact" onClick={addHeader}>
            <Plus className="size-3.5" />
            {t("model_edit.add")}
          </Button>
        </div>
        {headers.length === 0 ? (
          <div className="rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-divider)] p-3 text-center text-xs text-[var(--ds-text-secondary)]">
            {t("model_edit.no_custom_headers")}
          </div>
        ) : (
          <div className="space-y-2">
            {headers.map((header, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  placeholder={t("model_edit.header_name_placeholder")}
                  className="flex-1"
                  value={header.name}
                  onChange={(event) => updateHeader(index, { name: event.target.value })}
                />
                <Input
                  placeholder={t("model_edit.header_value_placeholder")}
                  className="flex-[2]"
                  value={header.value}
                  onChange={(event) => updateHeader(index, { value: event.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => removeHeader(index)}
                  aria-label={t("model_edit.remove")}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium">{t("model_edit.custom_bodies")}</div>
            <div className="text-xs text-muted-foreground">
              {t("model_edit.custom_bodies_hint")}
            </div>
          </div>
          <Button type="button" variant="tertiary" size="compact" onClick={onAddBodyRow}>
            <Plus className="size-3.5" />
            {t("model_edit.add")}
          </Button>
        </div>
        {bodyRows.length === 0 ? (
          <div className="rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-divider)] p-3 text-center text-xs text-[var(--ds-text-secondary)]">
            {t("model_edit.no_custom_bodies")}
          </div>
        ) : (
          <div className="space-y-2">
            {bodyRows.map((row) => (
              <CustomBodyRow
                key={row.localKey}
                row={row}
                onChange={(patch) => updateBodyRow(row.localKey, patch)}
                onRemove={() => removeBodyRow(row.localKey)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

const PROVIDER_OVERWRITE_TYPES: { value: ProviderOverwrite["type"]; labelKey: string }[] = [
  { value: "openai", labelKey: "model_edit.overwrite_type_openai" },
  { value: "claude", labelKey: "model_edit.overwrite_type_claude" },
  { value: "google", labelKey: "model_edit.overwrite_type_google" },
];

const DEFAULT_BASE_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  claude: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

/**
 * UI for editing `Model.providerOverwrite`. Two-state widget:
 *   - When `overwrite` is null → show a "配置供应商覆盖" button to start using one.
 *   - When `overwrite` is set → show inline editable fields (type, name, baseUrl, apiKey)
 *     and a "清除覆盖" button to remove it.
 *
 * Mirrors Android's `ProviderOverrideSettings` composable
 * (SettingProviderDetailPage.kt:1423-1565). The override merge happens server-side in
 * `findModel()` (pc-server/server.ts) — when this object is non-null on a model, the
 * model's outbound request uses these credentials instead of the parent provider's.
 */
function ProviderOverwriteSection({
  overwrite,
  onChange,
}: {
  overwrite: ProviderOverwrite | null;
  onChange: (next: ProviderOverwrite | null) => void;
}) {
  const { t } = useTranslation("settings");
  const enable = () => {
    onChange({
      type: "openai",
      name: t("model_edit.provider_overwrite"),
      baseUrl: DEFAULT_BASE_URLS.openai,
      apiKey: "",
    });
  };
  const update = (patch: Partial<ProviderOverwrite>) => {
    if (!overwrite) return;
    onChange({ ...overwrite, ...patch });
  };
  const clear = () => onChange(null);

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-medium">{t("model_edit.provider_overwrite")}</div>
          <div className="text-xs text-muted-foreground">
            {t("model_edit.provider_overwrite_hint")}
          </div>
        </div>
        {overwrite ? (
          <Button type="button" variant="danger" size="compact" onClick={clear}>
            <Trash2 className="size-3.5" />
            {t("model_edit.clear_overwrite")}
          </Button>
        ) : (
          <Button type="button" variant="tertiary" size="compact" onClick={enable}>
            <Plus className="size-3.5" />
            {t("model_edit.configure_overwrite")}
          </Button>
        )}
      </div>
      {overwrite ? (
        <div className="space-y-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <div className="text-xs font-medium">{t("model_edit.protocol_type")}</div>
              <Select
                value={overwrite.type}
                onValueChange={(value) => {
                  // Switching type also resets baseUrl to that protocol's default — saves
                  // the user from having to hand-clear an OpenAI URL when switching to Claude.
                  const defaultUrl = DEFAULT_BASE_URLS[value] ?? overwrite.baseUrl;
                  update({
                    type: value,
                    baseUrl:
                      overwrite.baseUrl === DEFAULT_BASE_URLS[overwrite.type]
                        ? defaultUrl
                        : overwrite.baseUrl,
                  });
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDER_OVERWRITE_TYPES.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <div className="text-xs font-medium">{t("model_edit.display_name")}</div>
              <Input
                value={overwrite.name}
                onChange={(event) => update({ name: event.target.value })}
                placeholder={t("model_edit.provider_overwrite")}
              />
            </div>
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium">Base URL</div>
            <Input
              value={overwrite.baseUrl}
              onChange={(event) => update({ baseUrl: event.target.value })}
              placeholder={t("model_edit.base_url_placeholder")}
            />
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium">API Key</div>
            <PasswordInput
              value={overwrite.apiKey}
              onChange={(value) => update({ apiKey: value })}
              placeholder="sk-..."
            />
          </div>
        </div>
      ) : null}
    </section>
  );
}

export interface CustomBodyDraftRow {
  localKey: string;
  key: string;
  rawValue: string;
}

export function stringifyBodyValue(value: unknown): string {
  // undefined 与空串直接显示为空框（不强塞成 `""` 两个关不掉的引号）；
  // 显式 JSON null 回显为 "null"，避免再次保存时被悄悄改写为空串。
  // 非空字符串回显成带引号 JSON（如 `"max"`），与占位符 `"hello"` 及 JSON 语法提示自洽；
  // 对象/数组按 2 空格缩进回显，便于在多行 Textarea 中阅读和编辑。
  if (value === undefined || value === "") return "";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return typeof value === "object" ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function parseCustomBodyRawValue(raw: string): { value: unknown; invalidJson: boolean } {
  const trimmed = raw.trim();
  if (trimmed === "") return { value: "", invalidJson: false };
  try {
    return { value: JSON.parse(trimmed), invalidJson: false };
  } catch {
    return { value: raw, invalidJson: true };
  }
}

export function toCustomBodyDraftRows(
  bodies: CustomBody[] | undefined,
  nextKey: () => string,
): CustomBodyDraftRow[] {
  return toArray<CustomBody>(bodies).map((body) => ({
    localKey: nextKey(),
    key: body.key ?? "",
    rawValue: stringifyBodyValue(body.value),
  }));
}

export function serializeCustomBodyDraftRows(rows: readonly CustomBodyDraftRow[]): CustomBody[] {
  return rows.map((row) => ({
    key: (row.key ?? "").trim(),
    value: parseCustomBodyRawValue(row.rawValue).value,
  }));
}

function CustomBodyRow({
  row,
  onChange,
  onRemove,
}: {
  row: CustomBodyDraftRow;
  onChange: (patch: Partial<Pick<CustomBodyDraftRow, "key" | "rawValue">>) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation("settings");
  // 编辑态直接单向受控于 row.rawValue，彻底避免「输入/删除非法中间态 → 回写字符串 →
  // useEffect 二次 JSON.stringify 转义冒出更多反斜杠与引号」的反身回环。
  const { invalidJson } = parseCustomBodyRawValue(row.rawValue);

  return (
    <div className="space-y-1.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-2.5">
      <div className="flex items-start gap-2">
        <Input
          placeholder={t("model_edit.body_key_placeholder")}
          className="flex-1"
          value={row.key}
          onChange={(event) => onChange({ key: event.target.value })}
        />
        <Button type="button" variant="ghost" size="icon" onClick={onRemove} aria-label={t("model_edit.remove")}>
          <Trash2 className="size-4" />
        </Button>
      </div>
      <Textarea
        autoSize
        placeholder={t("model_edit.body_value_placeholder")}
        className="max-h-64 font-mono text-xs"
        rows={2}
        value={row.rawValue}
        onChange={(event) => onChange({ rawValue: event.target.value })}
      />
      {invalidJson ? (
        <div className="text-xs text-warning">{t("model_edit.json_parse_error")}</div>
      ) : null}
    </div>
  );
}

interface ToolsTabProps {
  tools: BuiltInTool[];
  isChat: boolean;
  onToolToggle: (target: BuiltInToolType, enabled: boolean) => void;
}

function ToolsTab({ tools, isChat, onToolToggle }: ToolsTabProps) {
  const { t } = useTranslation("settings");
  if (!isChat) {
    return (
      <div className="my-3 rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-divider)] p-3 text-xs text-[var(--ds-text-secondary)]">
        {t("model_edit.tools_chat_only")}
      </div>
    );
  }
  return (
    <div className="space-y-2 py-3">
      {BUILTIN_TOOL_OPTIONS.map((option) => (
        <div
          key={option.value}
          className="flex items-start justify-between gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2.5"
        >
          <div className="min-w-0">
            <div className="text-sm font-medium text-[var(--ds-text-primary)]">{t(option.labelKey)}</div>
            <div className="text-xs text-[var(--ds-text-secondary)]">{t(option.hintKey)}</div>
          </div>
          <Switch
            checked={isToolActive(tools, option.value)}
            onCheckedChange={(checked) => onToolToggle(option.value, checked === true)}
          />
        </div>
      ))}
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="text-sm font-medium">{label}</div>
      {hint ? <div className="text-xs text-muted-foreground">{hint}</div> : null}
      <div>{children}</div>
    </div>
  );
}

interface SegmentedRowProps<T extends string> {
  options: { value: T; label: string; disabled?: boolean }[];
  value: T[];
  onToggle: (value: T, enabled: boolean) => void;
  singleSelect?: boolean;
}

function SegmentedRow<T extends string>({
  options,
  value,
  onToggle,
  singleSelect,
}: SegmentedRowProps<T>) {
  return (
    <div className="inline-flex flex-wrap gap-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-0.5">
      {options.map((option) => {
        const active = value.includes(option.value);
        const disabled = option.disabled === true;
        return (
          <button
            key={option.value}
            type="button"
            disabled={disabled}
            onClick={() => {
              if (disabled) return;
              if (singleSelect) onToggle(option.value, true);
              else onToggle(option.value, !active);
            }}
            className={cn(
              "rounded-[calc(var(--ds-radius-md)-2px)] px-3 py-1 text-xs font-medium transition-colors",
              disabled
                ? "cursor-not-allowed text-[var(--ds-text-tertiary)]/45"
                : active
                  ? "bg-[var(--ds-surface-elevated)] text-[var(--ds-text-primary)] shadow-[var(--ds-elevation-100)]"
                  : "text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
