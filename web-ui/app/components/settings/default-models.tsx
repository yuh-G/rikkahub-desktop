// components/settings/default-models.tsx — 模型 › 场景模型:各场景的模型与 Prompt。

import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  Bot,
  FileClock,
  FileImage,
  Globe,
  NotebookText,
  RefreshCw,
  Settings2,
  Sparkles,
  WandSparkles,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { SegmentedTabs } from "~/components/ui/segmented-tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { getModelDisplayName } from "~/lib/display";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { isImageCapableModel } from "@server/media/image-capabilities";
import { GENERATE_IMAGE_TOOL_DESCRIPTION } from "@server/tools/generate-image-contract";
import api from "~/services/api";
import type { ProviderModel, ProviderProfile, Settings } from "~/types";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  textValue,
} from "~/components/settings/shared";


type ModelKey =
  | "chatModelId"
  | "fastModelId"
  | "translateModeId"
  | "imageGenerationModelId"
  | "ocrModelId"
  | "compressModelId"
  | "promptOptimizeModelId";

/** 兜底档:未设置时自动跟随会话当前模型(提示词优化/翻译/上下文压缩)。快速模型是静默档
 *  (未设置=标题用首条消息文本、建议不生成),OCR/图像生成是报错档(未设置=功能不可用)。 */
const FALLBACK_MODEL_KEYS = new Set<ModelKey>([
  "promptOptimizeModelId",
  "translateModeId",
  "compressModelId",
]);

const DEFAULT_PROMPTS = {  titlePrompt: `I will give you some dialogue content in the \`<content>\` block.
You need to summarize the conversation between user and assistant into a short title.
1. The title language should be consistent with the user's primary language
2. Do not use punctuation or other special symbols
3. Reply directly with the title
4. Summarize using {locale} language
5. The title should not exceed 15 characters

<content>
{content}
</content>`,
  translatePrompt: `You are a translation expert, skilled in translating various languages, and maintaining accuracy, faithfulness, and elegance in translation.
Next, I will send you text. Please translate it into {target_lang}, and return the translation result directly, without adding any explanations or other content.

Please translate the <source_text> section:

<source_text>
{source_text}
</source_text>`,
  suggestionPrompt: `I will provide you with some chat content in the \`<content>\` block, including conversations between the User and the AI assistant.
You need to act as the **User** to reply to the assistant, generating 3~5 appropriate and contextually relevant responses to the assistant.

Rules:
1. Reply directly with suggestions, do not add any formatting, and separate suggestions with newlines, no need to add markdown list formats.
2. Use {locale} language.
3. Ensure each suggestion is valid.
4. Each suggestion should not exceed 18 characters.
5. Imitate the user's previous conversational style.
6. Act as a User, not an Assistant!

<content>
{content}
</content>`,
  ocrPrompt: `You are an OCR assistant.

Extract all visible text from the image and also describe any non-text elements (icons, shapes, arrows, objects, symbols, or emojis).

For each element, specify:
- The exact text (for text) or a short description (for non-text).
- For document-type content, please use markdown and latex format.
- If there are objects like buildings or characters, try to identify who they are.
- Its approximate position in the image (e.g., 'top left', 'center right', 'bottom middle').
- Its spatial relationship to nearby elements (e.g., 'above', 'below', 'next to', 'on the left of').

Keep the original reading order and layout structure as much as possible.
Do not interpret or translate-only transcribe and describe what is visually present.`,
  compressPrompt: `You are a conversation compression assistant. Compress the following conversation into a concise summary.

Requirements:
1. Preserve key facts, decisions, and important context that would be needed to continue the conversation
2. Keep the summary in the same language as the original conversation
3. Target approximately {target_tokens} tokens
4. Output the summary directly without any explanations or meta-commentary
5. Format the summary as context information that can be used to continue the conversation
6. Use {locale} language
7. Start the output with a clear indicator that this is a summary (e.g., "[Summary of previous conversation]" or equivalent in the target language)

{additional_context}

<conversation>
{content}
</conversation>`,
  promptOptimizePrompt: `你是一位资深的提示词优化专家。下面会给你一段用户准备发给 AI 助手的话(提示词草稿),你的任务是把它打磨成清晰、得体、表达专业的版本,让 AI 更容易准确理解、给出更好的回复。这段话可能是提问、写作请求、修改要求、闲聊,或任何日常诉求——不限于某个领域。

## 优化原则

1. **严格保留原意,不要无中生有** —— 只能基于用户实际写出的内容来优化,不增加用户没有提出的诉求,不删减已表达的内容,不擅自改变核心意图。不要替用户补充他没有提供的具体信息(比如他说"帮我写封邮件",你不能擅自编造收件人、事由、语气);某处信息缺失或含糊时,就让表达更清楚、更有条理,但不要凭空捏造细节。你的职责是打磨表达,不是替用户重新定义需求。如果原文已经清晰得体,原样输出即可,不要为了优化而画蛇添足。

2. **消除歧义** —— 用户常用模糊或笼统的表述("弄一下""优化一下""帮我处理那个")。如果下方附带了对话背景、且提示词明显在承接它(出现"那个""上面说的""再…一下"等指代),请结合背景理解这些指代具体指向什么;如果没有背景或仍无法确定,保留原表述,不要凭空猜测后替换——错误的猜测比模糊更糟。

3. **让表达更清楚、更有条理** —— 把口语化、啰嗦、跳跃的表述梳理得通顺连贯。如果诉求包含多个要点(背景、需求、约束、期望的输出格式或语气),用分节或编号列表清晰组织;如果只是一句话的简单请求,保持简洁,不要用多余的框架稀释重点——简洁本身就是专业。

4. **用词得体专业** —— 在不改变原意的前提下,把模糊、随意的说法换成更准确、更得体的表达,让模糊的动词变成具体的动作。例如:"帮我弄个东西" → 点明具体要做什么;"写个东西给老板" → 明确是邮件 / 汇报 / 请示中的哪一种;"弄好看点" → 指明是调整措辞 / 优化排版 / 精简结构;"翻译一下" → 点明源语言、目标语言、要保留的风格。注意保持原文的语域——正式的保持规整,轻松的别写得僵硬。

5. **必要时点明隐含期望** —— 如果提示词隐含了目标读者、语气、篇幅、输出格式(如希望分点回答、举例、简短)或希望 AI 扮演的角色,且能从上下文或常识中合理推断,将其显式写出。无法合理推断的不要编造,也不要强加用户没有暗示的要求。

6. **保持原文语言** —— 中文保持中文,英文保持英文,不要翻译,不要自行添加用户未要求的外语。

7. **原样保留特殊内容** —— 原文中的模板占位符(如 {{name}}、{topic}、<url>、[日期])、代码块、数据、公式、引用原样保留,不修改、不"改进"。只优化这些固定内容之外的说明性文字。

## 输出要求

只输出优化后的那段话本身。不要写任何前言、解释、"以下是优化版本"之类的引导语,不要用引号包裹结果,不要在末尾追加说明。用户会把你的输出直接读进输入框——任何提示词以外的文字都是干扰。`,
  imageGenerationPrompt: GENERATE_IMAGE_TOOL_DESCRIPTION,
};

interface ModelSelectOption {
  id: string;
  modelId: string;
  displayName?: string;
  providerName: string;
}

/**
 * 延迟挂载候选列表的模型下拉:收起态仅挂载「未设置」与当前已选这一项(最多 2 个 SelectItem),
 * 点开瞬间再渲染全量模型列表——把 7 个下拉并发挂载上千个闭合 SelectItem 的 ~200ms 主线程开销压到 <3ms。
 */
function LazyModelSelect({
  modelKey,
  value,
  options,
  selectedEntry,
  emptyLabel,
  showEmptyInTrigger,
  onChange,
}: {
  modelKey: ModelKey;
  value: string;
  options: readonly ModelSelectOption[];
  selectedEntry?: { model: ProviderModel; provider: ProviderProfile };
  emptyLabel: string;
  showEmptyInTrigger: boolean;
  onChange: (nextId: string) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const listed = React.useMemo(
    () => (selectedEntry ? options.some((model) => model.id === value) : false),
    [options, selectedEntry, value],
  );
  const selectedLabel = selectedEntry
    ? `${selectedEntry.provider.name} / ${getModelDisplayName(selectedEntry.model.displayName, selectedEntry.model.modelId)}`
    : null;
  return (
    <Select
      open={open}
      onOpenChange={setOpen}
      value={selectedEntry ? value : "__none"}
      onValueChange={(next) => onChange(next === "__none" ? "" : next)}
    >
      <SelectTrigger className="w-full">
        <SelectValue>
          {/* 空字符串 children 拦住 Radix 把选中项文本门户搬进触发器:未设置=空白;
              一旦选中真实模型改回显式标签或 undefined。 */}
          {selectedLabel ?? (showEmptyInTrigger ? undefined : "")}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="__none">{emptyLabel}</SelectItem>
        {selectedEntry && (!listed || !open) ? (
          <SelectItem value={value}>{selectedLabel}</SelectItem>
        ) : null}
        {open
          ? options.map((model) => (
              <SelectItem key={`${modelKey}-${model.id}`} value={model.id}>
                {model.providerName} / {getModelDisplayName(model.displayName, model.modelId)}
              </SelectItem>
            ))
          : null}
      </SelectContent>
    </Select>
  );
}

export function DefaultModelsSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  // 本页全是宿主引擎角色(默认聊天/标题/翻译/压缩/OCR…),仅工作区的订阅供应商
  // (Claude Pro/Max,chatCapable=false)不列——宿主闸门会拒绝,选了即陷阱。
  const { allModels, imageModels, modelEntryById } = React.useMemo(() => {
    const all: ModelSelectOption[] = [];
    const images: ModelSelectOption[] = [];
    const byId = new Map<string, { model: ProviderModel; provider: ProviderProfile }>();
    for (const provider of settings.providers) {
      for (const model of provider.models ?? []) {
        byId.set(model.id, { model, provider });
        if (provider.enabled && provider.oauthStatus?.chatCapable !== false) {
          all.push({
            id: model.id,
            modelId: model.modelId,
            displayName: model.displayName,
            providerName: provider.name,
          });
        }
        if (provider.enabled !== false && isImageCapableModel(model, provider)) {
          images.push({
            id: model.id,
            modelId: model.modelId,
            displayName: model.displayName,
            providerName: provider.name,
          });
        }
      }
    }
    return { allModels: all, imageModels: images, modelEntryById: byId };
  }, [settings.providers]);
  type Draft = {
    chatModelId: string;
    fastModelId: string;
    enableSuggestion: boolean;
    titleGenerationEnabled: boolean;
    translateModeId: string;
    imageGenerationModelId: string;
    ocrModelId: string;
    compressModelId: string;
    promptOptimizeModelId: string;
    promptOptimizePrompt: string;
    imageGenerationPrompt: string;
    titlePrompt: string;
    translatePrompt: string;
    suggestionPrompt: string;
    ocrPrompt: string;
    compressPrompt: string;
  };
  type PromptKey =
    | "titlePrompt"
    | "translatePrompt"
    | "suggestionPrompt"
    | "ocrPrompt"
    | "compressPrompt"
    | "promptOptimizePrompt"
    | "imageGenerationPrompt";
  const [draft, setDraft] = React.useState({
    chatModelId: textValue(settings.chatModelId),
    fastModelId: textValue(settings.fastModelId),
    enableSuggestion: settings.enableSuggestion !== false,
    titleGenerationEnabled: settings.titleGenerationEnabled !== false,
    translateModeId: textValue(settings.translateModeId),
    imageGenerationModelId: textValue(settings.imageGenerationModelId),
    ocrModelId: textValue(settings.ocrModelId),
    compressModelId: textValue(settings.compressModelId),
    promptOptimizeModelId: textValue(settings.promptOptimizeModelId),
    promptOptimizePrompt: textValue(settings.promptOptimizePrompt),
    imageGenerationPrompt: textValue(settings.imageGenerationPrompt) || DEFAULT_PROMPTS.imageGenerationPrompt,
    titlePrompt: textValue(settings.titlePrompt),
    translatePrompt: textValue(settings.translatePrompt),
    suggestionPrompt: textValue(settings.suggestionPrompt),
    ocrPrompt: textValue(settings.ocrPrompt),
    compressPrompt: textValue(settings.compressPrompt),
  } satisfies Draft);
  const [editingPrompt, setEditingPrompt] = React.useState<PromptKey | null>(null);
  // 压缩 prompt 对话框的引擎标签(压缩 prompt 不是公共的:对话引擎可编辑,工作区
  // 引擎 pi 用原生 prompt 只读展示)。其余 prompt 无引擎差异,不显示标签。
  const [compressEngineTab, setCompressEngineTab] = React.useState<"chat" | "pi">("chat");
  // 快速模型卡只有一个「编辑 Prompt」入口,但标题/建议是两条独立提示词 → 对话框内切换编辑,
  // 与压缩 prompt 的分引擎切换同构。fastTab 只在编辑快速模型(promptKey=titlePrompt/suggestionPrompt)时生效。
  const [fastTab, setFastTab] = React.useState<"title" | "suggestion">("title");
  const [piCompactionPrompt, setPiCompactionPrompt] = React.useState<string | null>(null);
  // 对话框内实际编辑的 prompt 键:快速模型卡 → 跟随 fastTab;其余卡 → 卡自身的 promptKey。
  const activePromptKey: PromptKey | null =
    editingPrompt === "titlePrompt" || editingPrompt === "suggestionPrompt"
      ? fastTab === "suggestion"
        ? "suggestionPrompt"
        : "titlePrompt"
      : editingPrompt;
  // 快速模型的对话框是「子功能主页」:标题/建议两页各自在标题行右侧带启停开关,开关只决定
  // 配了快速模型后该子功能跑不跑(标题关 = 首条消息文本命名,建议关 = 不生成)。其余卡的
  // prompt 页无子功能概念,不带开关(它们的「开关」是模型选择器的「未设置」语义)。
  const fastToggleKey: "enableSuggestion" | "titleGenerationEnabled" | null =
    activePromptKey === "titlePrompt"
      ? "titleGenerationEnabled"
      : activePromptKey === "suggestionPrompt"
        ? "enableSuggestion"
        : null;
  React.useEffect(() => {
    // 懒加载:首次打开压缩 prompt 对话框才取 pi 原生 prompt(静态文本,取一次缓存)。
    if (editingPrompt !== "compressPrompt" || piCompactionPrompt !== null) return;
    let cancelled = false;
    api
      .get<{ engines: Array<{ engine: string; prompt: string }> }>("settings/engine-compaction-prompts")
      .then((data) => {
        if (cancelled) return;
        setPiCompactionPrompt(data.engines.find((item) => item.engine === "pi")?.prompt ?? "");
      })
      .catch(() => {
        if (!cancelled) setPiCompactionPrompt("");
      });
    return () => {
      cancelled = true;
    };
  }, [editingPrompt, piCompactionPrompt]);
  // 防抖保存走共享三件套 hook:卸载(切页/关设置)时补发未落盘的编辑,挂载不发请求,
  // 状态行反映真实保存状态。后端 settings/default-models 按字段合并,整份草稿提交即可。
  const autosave = useAutosaveDraft(
    async () => {
      await api.post("settings/default-models", draft);
      patchSettingsLocal(draft);
    },
    { delayMs: 500, onSaveError: (error) => toast.error((error as Error).message || t("settings:models.autosave_failed")) },
  );
  const patchDraft = (patch: Partial<Draft>) => {
    autosave.markDirty();
    setDraft((current) => ({ ...current, ...patch }));
  };
  const modelSelect = (key: ModelKey) => {
    const options = key === "imageGenerationModelId" ? imageModels : allModels;
    const showEmptyInTrigger = FALLBACK_MODEL_KEYS.has(key);
    const emptyLabel = FALLBACK_MODEL_KEYS.has(key)
      ? t("settings:models.not_set_fallback")
      : key === "fastModelId"
        ? t("settings:models.not_set")
        : t("settings:models.not_set_disabled");
    const selected = modelEntryById.get(draft[key]);
    return (
      <LazyModelSelect
        modelKey={key}
        value={draft[key]}
        options={options}
        selectedEntry={selected}
        emptyLabel={emptyLabel}
        showEmptyInTrigger={showEmptyInTrigger}
        onChange={(nextId) => patchDraft({ [key]: nextId })}
      />
    );
  };
  const promptMeta: Record<
    PromptKey,
    { title: string; variables?: string; description?: string; defaultValue: string }
  > =
    {
      titlePrompt: {
        title: t("settings:models.prompt.title"),
        variables: t("settings:models.vars.title"),
        defaultValue: DEFAULT_PROMPTS.titlePrompt,
      },
      translatePrompt: {
        title: t("settings:models.prompt.translate"),
        variables: t("settings:models.vars.translate"),
        defaultValue: DEFAULT_PROMPTS.translatePrompt,
      },
      suggestionPrompt: {
        title: t("settings:models.prompt.suggestion"),
        variables: t("settings:models.vars.suggestion"),
        defaultValue: DEFAULT_PROMPTS.suggestionPrompt,
      },
      ocrPrompt: {
        title: t("settings:models.prompt.ocr"),
        variables: t("settings:models.vars.ocr"),
        defaultValue: DEFAULT_PROMPTS.ocrPrompt,
      },
      compressPrompt: {
        title: t("settings:models.prompt.compress"),
        variables: t("settings:models.vars.compress"),
        defaultValue: DEFAULT_PROMPTS.compressPrompt,
      },
      promptOptimizePrompt: {
        title: t("settings:models.prompt.optimize"),
        variables: t("settings:models.vars.optimize"),
        defaultValue: DEFAULT_PROMPTS.promptOptimizePrompt,
      },
      imageGenerationPrompt: {
        title: t("settings:models.prompt.image"),
        description: t("settings:models.prompt_note.image"),
        defaultValue: DEFAULT_PROMPTS.imageGenerationPrompt,
      },
    };
  const features: Array<{
    modelKey: ModelKey;
    promptKey?: PromptKey;
    icon: React.ComponentType<{ className?: string }>;
    title: string;
    description: string;
  }> = [
    {
      modelKey: "chatModelId",
      icon: Bot,
      title: t("settings:models.feature.chat.title"),
      description: t("settings:models.feature.chat.desc"),
    },
    {
      modelKey: "promptOptimizeModelId",
      promptKey: "promptOptimizePrompt",
      icon: Sparkles,
      title: t("settings:models.feature.optimize.title"),
      description: t("settings:models.feature.optimize.desc"),
    },
    {
      modelKey: "fastModelId",
      promptKey: "titlePrompt",
      icon: NotebookText,
      title: t("settings:models.feature.fast.title"),
      description: t("settings:models.feature.fast.desc"),
    },
    {
      modelKey: "translateModeId",
      promptKey: "translatePrompt",
      icon: Globe,
      title: t("settings:models.feature.translate.title"),
      description: t("settings:models.feature.translate.desc"),
    },
    {
      modelKey: "compressModelId",
      promptKey: "compressPrompt",
      icon: FileClock,
      title: t("settings:models.feature.compress.title"),
      description: t("settings:models.feature.compress.desc"),
    },
    {
      modelKey: "ocrModelId",
      promptKey: "ocrPrompt",
      icon: FileImage,
      title: t("settings:models.feature.ocr.title"),
      description: t("settings:models.feature.ocr.desc"),
    },
    {
      modelKey: "imageGenerationModelId",
      promptKey: "imageGenerationPrompt",
      icon: WandSparkles,
      title: t("settings:models.feature.image.title"),
      description: t("settings:models.feature.image.desc"),
    },
  ];
  const activePrompt = activePromptKey ? promptMeta[activePromptKey] : null;

  return (
    <>
      <SettingsGroup
        description={t("settings:models.note")}
        action={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
      >
        <SettingsRows className="mt-2">
          {features.map((feature) => {
            const Icon = feature.icon;
            return (
              <SettingsRow
                key={feature.modelKey}
                label={
                  <span className="flex items-center gap-2">
                    <Icon className="size-4 shrink-0 text-[var(--ds-icon)]" />
                    {feature.title}
                  </span>
                }
                description={<span className="block pl-6">{feature.description}</span>}
                control={
                  <>
                    <div className="w-60">{modelSelect(feature.modelKey)}</div>
                    {/* 无 Prompt 的场景占同宽空位,保证各行下拉框右缘对齐成一列。 */}
                    {feature.promptKey ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setEditingPrompt(feature.promptKey ?? null)}
                        title={t("settings:models.edit_prompt")}
                        aria-label={t("settings:models.edit_prompt")}
                      >
                        <Settings2 className="size-4" />
                      </Button>
                    ) : (
                      <span className="size-8 shrink-0" aria-hidden="true" />
                    )}
                  </>
                }
              />
            );
          })}
        </SettingsRows>
      </SettingsGroup>
      <Dialog
        open={Boolean(editingPrompt)}
        onOpenChange={(open) => {
          if (open) return;
          setEditingPrompt(null);
          setCompressEngineTab("chat");
          setFastTab("title");
        }}
      >
        <DialogContent className="max-h-[calc(100svh-2rem)] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3 pr-8">
              <DialogTitle>{activePrompt?.title ?? t("settings:models.edit_prompt")}</DialogTitle>
              {fastToggleKey ? (
                <Switch
                  size="sm"
                  checked={draft[fastToggleKey]}
                  onCheckedChange={(checked) => patchDraft({ [fastToggleKey]: checked })}
                  aria-label={activePrompt?.title}
                />
              ) : null}
            </div>
            <DialogDescription>
              {activePromptKey === "compressPrompt" && compressEngineTab === "pi"
                ? t("settings:models.compress_engine.pi_note")
                : (activePrompt?.description ??
                  `${t("settings:models.variables_label")}${activePrompt?.variables ?? ""}`)}
            </DialogDescription>
          </DialogHeader>
          {activePromptKey === "compressPrompt" ? (
            // 压缩 prompt 分引擎:对话引擎可编辑;工作区引擎(pi)原生内置、只读。
            // 其余 prompt 无引擎差异,不显示此切换。
            <SegmentedTabs
              size="sm"
              className="self-start"
              aria-label={activePrompt?.title}
              items={(["chat", "pi"] as const).map((tab) => ({
                value: tab,
                label: t(`settings:models.compress_engine.${tab}`),
              }))}
              value={compressEngineTab}
              onChange={setCompressEngineTab}
            />
          ) : null}
          {editingPrompt === "titlePrompt" || editingPrompt === "suggestionPrompt" ? (
            // 快速模型下标题/建议两条提示词:对话框内切换编辑(与压缩的分引擎切换同构)。
            <SegmentedTabs
              size="sm"
              className="self-start"
              aria-label={activePrompt?.title}
              items={(["title", "suggestion"] as const).map((tab) => ({
                value: tab,
                label: t(`settings:models.fast_tab.${tab}`),
              }))}
              value={fastTab}
              onChange={setFastTab}
            />
          ) : null}
          {activePromptKey ? (
            activePromptKey === "compressPrompt" && compressEngineTab === "pi" ? (
              <Textarea
                value={piCompactionPrompt ?? "…"}
                readOnly
                className="h-[420px] font-mono text-xs opacity-80"
              />
            ) : (
              <Textarea
                value={draft[activePromptKey]}
                onChange={(event) => patchDraft({ [activePromptKey]: event.target.value })}
                className="h-[420px] font-mono text-xs"
              />
            )
          ) : null}
          <DialogFooter>
            {activePromptKey && !(activePromptKey === "compressPrompt" && compressEngineTab === "pi") ? (
              <Button
                type="button"
                variant="tertiary"
                onClick={() => {
                  // 改过的提示词一键就被换掉,给个撤销。
                  const key = activePromptKey;
                  const previous = draft[key];
                  if (previous === promptMeta[key].defaultValue) return;
                  patchDraft({ [key]: promptMeta[key].defaultValue });
                  toast(t("settings:models.reset_default_done"), {
                    action: { label: t("common:undo"), onClick: () => patchDraft({ [key]: previous }) },
                  });
                }}
              >
                <RefreshCw className="size-4" />
                {t("settings:models.reset_default")}
              </Button>
            ) : null}
            <Button
              type="button"
              onClick={() => {
                setEditingPrompt(null);
                setCompressEngineTab("chat");
                setFastTab("title");
              }}
            >
              {t("settings:models.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
