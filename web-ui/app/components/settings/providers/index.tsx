// components/settings/providers/index.tsx — 模型 › 供应商页:左列表,右配置(连接 → 模型 → 测试 → 高级[默认收起])。
// 详情各节拆在同目录:login-panel(订阅登录)、model-list(模型)、test-panel(测试)、common(纯函数)。
// 本文件持有草稿与自动保存,子节只经 patchDraft 改草稿。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, Database, ExternalLink, Loader2 } from "lucide-react";
import { scrollBehavior } from "~/lib/utils";
import { toast } from "sonner";
import { AIIcon } from "~/components/ui/ai-icon";
import { claudePromptCachingDefault, claudePromptCachingEnabled } from "@server/model-providers/prompt-cache-defaults";
import { presetIdOfProvider, type ProviderCatalogEntry } from "@server/model-providers/catalog";
import {
  hasCustomUserBalanceOption,
  hostOfBaseUrl,
  resolveUsageCapability,
  type UsageMode,
} from "~/services/usage-api";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { StatusBadge } from "~/components/ui/status-badge";
import { Switch } from "~/components/ui/switch";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { isBalanceResultPathValid } from "~/lib/json-expression";
import { copyItemName } from "~/lib/copy-name";
import { createId } from "~/lib/id";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { openExternal } from "~/lib/external-link";
import { DEFAULT_BASE_URLS, type ProviderKind } from "~/lib/provider-base-urls";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { getSettingsParam } from "~/stores/settings-dialog-store";
import type { ModelModality, ProviderModel, ProviderProfile, Settings } from "~/types";
import {
  clone,
  copyRowAction,
  deleteRowAction,
  moveItem,
  PasswordInput,
  SettingsAdvancedSection,
  SettingsDetailFooter,
  SettingsDetailHeader,
  SettingsField,
  SettingsGroup,
  SettingsKeyValueList,
  SettingsRows,
  SettingsListAddButton,
  SettingsListRow,
  SettingsSplit,
  SettingsStack,
  SettingsSwitchRow,
  textValue,
  useListReveal,
} from "~/components/settings/shared";
import {
  applyAutoModelType,
  balanceOptionOf,
  cacheWarmingRowOf,
  createProvider,
  defaultPathForKind,
  endpointPreview,
  hasCustomEndpointPath,
  isReadyForAutoQuota,
  KIND_LABEL_KEYS,
  modelListEndpointPreview,
  normalizeKindPatch,
  OPENAI_FORMATS,
  PROVIDER_KINDS,
  providerFormatLabelKey,
  providerGetKeyUrl,
  providerKind,
  usageOptionOf,
} from "~/components/settings/providers/common";
import { ProviderCatalogView } from "~/components/settings/providers/catalog-view";
import { ProviderLoginPanel } from "~/components/settings/providers/login-panel";
import { ProviderModelList } from "~/components/settings/providers/model-list";
import { ProviderQuotaBar, useProviderAutoQuota } from "~/components/settings/providers/quota-bar";
import { ProviderTestPanel } from "~/components/settings/providers/test-panel";

export function ProvidersSection({
  settings,
  onSettings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  const apiKeyInputId = React.useId();
  // ?providerId= deep-link is only honored on first mount, so subsequent settings updates
  // (autosave, SSE) don't snap the selection back to the URL value or the default first provider.
  const initialProviderId = React.useMemo(() => {
    const providerId = getSettingsParam("providerId");
    if (providerId && settings.providers.some((provider) => provider.id === providerId))
      return providerId;
    return settings.providers[0]?.id ?? "";
    // Intentionally empty deps: capture only the initial value. We don't want to re-derive on
    // every settings update because that pulls selectedId back to the default.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 深链高亮的模型只属于深链指向的那个供应商;切到别的供应商不再高亮同名模型。
  const deepLink = React.useMemo(
    () => ({ providerId: getSettingsParam("providerId"), modelId: getSettingsParam("modelId") ?? "" }),
    [],
  );
  const [selectedId, setSelectedId] = React.useState(initialProviderId);
  const [view, setView] = React.useState<"list" | "catalog">("list");
  const [addingProvider, setAddingProvider] = React.useState(false);
  const { flashId, reveal, clearFlash } = useListReveal();
  const selected =
    settings.providers.find((provider) => provider.id === selectedId) ?? settings.providers[0];
  const [draft, setDraft] = React.useState<ProviderProfile | null>(() =>
    selected ? clone(selected) : null,
  );
  const [fetchingModels, setFetchingModels] = React.useState(false);
  const [fetchedModels, setFetchedModels] = React.useState<ProviderModel[]>([]);
  const notifyQuotaSavedRef = React.useRef<((saved: ProviderProfile) => void) | null>(null);
  // R8-2:防抖自动保存统一走共享三件套 hook(保存窗口内键击不丢,语义见 hook 文件头)。
  const autosave = useAutosaveDraft(
    async () => {
      if (!draft) return;
      const savedDraft = draft;
      await api.post("settings/provider", savedDraft);
      patchSettingsLocal((current) => ({
        providers: current.providers.map((provider) => (provider.id === savedDraft.id ? savedDraft : provider)),
      }));
      notifyQuotaSavedRef.current?.(savedDraft);
    },
    { onSaveError: (error) => toast.error((error as Error).message || t("settings:providers.autosave_failed")) },
  );
  const lastSelectedRef = React.useRef(selectedId);

  // 「高级设置」展开态:切换供应商不收起,离开本页(重挂载)复位为收起。
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  // providersRef lets this realignment effect read the freshest providers list without
  // depending on settings.providers — otherwise every autosave → onSettings round-trip
  // re-fires the effect and overwrites mid-flight keystrokes. Same class of bug as
  // McpServerEditor; see there for the full rationale.
  const providersRef = React.useRef(settings.providers);
  providersRef.current = settings.providers;
  React.useEffect(() => {
    const selectedChanged = lastSelectedRef.current !== selectedId;
    if (!selectedChanged) return;
    lastSelectedRef.current = selectedId;
    const next =
      providersRef.current.find((provider) => provider.id === selectedId) ?? providersRef.current[0];
    setDraft(next ? clone(next) : null);
    autosave.reset();
    setFetchedModels([]);
  }, [selectedId]);

  // 登录/登出是服务端写路径(commitLogin 置 enabled=true 并铺入捆绑模型,logoutProvider 置
  // enabled=false 剥 oauth),而 draft 刻意不随 SSE 刷新(防键击被覆盖)。只在登录态翻转
  // 这一离散时刻把 draft 重新对齐服务端真值,否则模型列表/启用开关要等重新选中才更新,
  // 且后续自动保存会把过期的 enabled 回写。
  const signedIn = selected?.oauthStatus?.signedIn === true;
  const lastSignedInRef = React.useRef(signedIn);
  React.useEffect(() => {
    if (lastSignedInRef.current === signedIn) return;
    lastSignedInRef.current = signedIn;
    if (!selected) return;
    setDraft(clone(selected));
    // discard 而非 reset:reset 会把防抖窗口内的脏编辑「补发」出去,而此处的补发拿到的
    // 仍是上一次渲染的 save 闭包(setDraft 尚未重渲染),POST 的是登录前的旧 draft——
    // 服务端护栏只保护 oauth/authMode,models/enabled 会被旧值覆盖(刚登录铺好的捆绑
    // 模型丢失、enabled 可能被写回 false)。登录态翻转即以服务端真值为准,旧编辑必须丢弃。
    void autosave.discard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, selected?.id]);

  // 测试/手动刷新额度前的"确保服务端拿到当前草稿"。force:与原实现一致,无条件落一次。
  const save = React.useCallback(() => autosave.saveNow({ force: true }), [autosave]);

  // 连接卡内联额度条自动触发状态机（所有 hook 位于条件早退之前，严守 React Hook 顺序）。
  const quota = useProviderAutoQuota({
    draft,
    signedIn,
    onBeforeManualRefresh: save,
  });
  notifyQuotaSavedRef.current = quota.notifySaved;

  if (!draft) return null;
  const balanceOption = balanceOptionOf(draft);
  const usageOption = usageOptionOf(draft);
  const usageCapability = resolveUsageCapability(draft);

  const patchUsageCredentials = (patch: Record<string, string>) => {
    const merged: Record<string, string> = { ...usageOption.credentials, ...patch };
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) {
      if (String(v ?? "").trim() !== "") cleaned[k] = v;
    }
    const mode = usageOption.mode;
    patchDraft({
      usageOption: {
        ...(mode && mode !== "auto" ? { mode } : {}),
        ...(Object.keys(cleaned).length > 0 ? { credentials: cleaned } : {}),
      },
    });
  };

  const patchUsageMode = (nextMode: UsageMode) => {
    const cleanedCreds: Record<string, string> = {};
    for (const [k, v] of Object.entries(usageOption.credentials)) {
      if (String(v ?? "").trim() !== "") cleanedCreds[k] = v;
    }
    const nextPatch: Partial<ProviderProfile> = {
      usageOption: {
        ...(nextMode !== "auto" ? { mode: nextMode } : hasCustomUserBalanceOption(draft) ? { mode: "auto" } : {}),
        ...(Object.keys(cleanedCreds).length > 0 ? { credentials: cleanedCreds } : {}),
      },
    };
    if (nextMode === "custom") {
      const curBal = balanceOptionOf(draft);
      nextPatch.balanceOption = {
        ...curBal,
        enabled: true,
        apiPath: textValue(curBal.apiPath) || "/credits",
        resultPath: textValue(curBal.resultPath) || "data.total_credits",
      };
    } else if (nextMode === "auto" && hasCustomUserBalanceOption(draft)) {
      nextPatch.balanceOption = { ...balanceOptionOf(draft), enabled: false };
    }
    patchDraft(nextPatch);
  };
  const kind = providerKind(draft) as ProviderKind;
  const providerHeaders = (Array.isArray(draft.customHeaders) ? draft.customHeaders : []).map((header) => ({
    key: textValue(header?.name),
    value: textValue(header?.value),
  }));

  const patchDraft = (patch: Partial<ProviderProfile>) => {
    autosave.markDirty();
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };
  const fetchModels = async () => {
    // 订阅供应商:凭据在服务端 oauth 里,前端 apiKey 恒空——闸门看 oauthStatus 而非 apiKey。
    if (draft.authMode !== "oauth" && !textValue(draft.apiKey).trim()) {
      toast.error(t("settings:providers.key_required_fetch"));
      return;
    }
    setFetchingModels(true);
    try {
      await save();
      const result = await api.post<{ endpoint: string; models: ProviderModel[] }>(
        "settings/provider/models",
        { providerId: draft.id },
      );
      setFetchedModels(result.models);
      if ((draft.models ?? []).length > 0 && result.models.length > 0) {
        const fetchedById = new Map(result.models.map((m) => [m.modelId, m]));
        let upgraded = false;
        const nextDraftModels = (draft.models ?? []).map((existing) => {
          const fresh = fetchedById.get(existing.modelId);
          if (!fresh || (existing.type && existing.type !== "CHAT")) return existing;
          const disabledSet = new Set(existing.disabledAbilities ?? []);
          const curAbilities = Array.isArray(existing.abilities) ? existing.abilities : [];
          const mergedAbilities = Array.from(
            new Set([
              ...curAbilities,
              ...(fresh.abilities ?? []).filter((a) => !disabledSet.has(a)),
            ]),
          );
          const disabledInSet = new Set(existing.disabledInputModalities ?? []);
          const curInputs: ModelModality[] = Array.isArray(existing.inputModalities)
            ? existing.inputModalities
            : ["TEXT"];
          const mergedInputs: ModelModality[] = Array.from(
            new Set([
              ...curInputs,
              ...(fresh.inputModalities ?? []).filter((m) => !disabledInSet.has(m)),
            ]),
          );
          const nextOverwrite = existing.providerOverwrite ?? fresh.providerOverwrite;
          const abilitiesChanged = mergedAbilities.length !== curAbilities.length;
          const inputsChanged = mergedInputs.length !== curInputs.length;
          const overwriteChanged = existing.providerOverwrite === undefined && fresh.providerOverwrite !== undefined;
          if (!abilitiesChanged && !inputsChanged && !overwriteChanged) return existing;
          upgraded = true;
          return {
            ...existing,
            abilities: mergedAbilities,
            inputModalities: mergedInputs,
            ...(nextOverwrite !== undefined ? { providerOverwrite: nextOverwrite } : {}),
          };
        });
        if (upgraded) {
          patchDraft({ models: nextDraftModels });
        }
      }
      quota.notifyActivity();
      toast.success(t("settings:providers.fetched_models", { count: result.models.length }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:providers.fetch_failed"));
    } finally {
      setFetchingModels(false);
    }
  };
  const handleToggleEnabled = async (enabled: boolean) => {
    // 关闭：直接关
    if (!enabled) {
      patchDraft({ enabled: false });
      return;
    }
    // 已有已启用模型（历史 / 用户此前已勾选）：直接启用，不自动拉取
    if ((draft.models ?? []).length > 0) {
      patchDraft({ enabled: true });
      return;
    }
    // 空列表：先持久化当前配置（让服务端拿到最新 baseUrl / apiKey），再拉取上游模型
    // 订阅供应商:凭据在服务端 oauth 里,前端 apiKey 恒空——闸门看 oauthStatus 而非 apiKey。
    if (draft.authMode !== "oauth" && !textValue(draft.apiKey).trim()) {
      toast.error(t("settings:providers.key_required_enable"));
      // 直接把人带到要填的那一格,不让用户自己找。
      const keyInput = document.getElementById(apiKeyInputId);
      keyInput?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
      keyInput?.focus({ preventScroll: true });
      return;
    }
    setFetchingModels(true);
    try {
      await save();
      const result = await api.post<{ endpoint: string; models: ProviderModel[] }>(
        "settings/provider/models",
        { providerId: draft.id },
      );
      if (!result.models.length) {
        toast.error(t("settings:providers.no_models_enable"));
        return;
      }
      // 与单个勾选时一致地分类 CHAT / IMAGE / EMBEDDING
      const models = result.models.map(applyAutoModelType);
      setFetchedModels(result.models);
      patchDraft({ enabled: true, models });
      quota.notifyActivity();
      toast.success(t("settings:providers.enabled_models", { count: models.length }));
    } catch (error) {
      // 不 patch enabled —— 保持关闭
      toast.error(error instanceof Error ? error.message : t("settings:providers.enable_fetch_failed"));
    } finally {
      setFetchingModels(false);
    }
  };
  const addCustomProvider = async () => {
    setAddingProvider(true);
    try {
      const next = createProvider();
      const baseName = t("settings:providers.custom_name");
      const existingNames = new Set(settings.providers.map((provider) => provider.name));
      next.name = existingNames.has(baseName)
        ? copyItemName(baseName, existingNames, { canonicalBase: baseName })
        : baseName;
      next.shortDescription = t("settings:providers.custom_desc");
      const result = await api.post<{ provider?: ProviderProfile; providers?: ProviderProfile[] }>("settings/provider", next);
      if (result.providers) patchSettingsLocal({ providers: result.providers });
      const createdId = result.provider?.id ?? next.id;
      setView("list");
      setSelectedId(createdId);
      reveal(createdId);
      toast.success(t("settings:providers.added"));
    } catch (error) {
      toast.error((error as Error).message || t("settings:providers.autosave_failed"));
    } finally {
      setAddingProvider(false);
    }
  };
  const addCatalogProvider = async (entry: ProviderCatalogEntry) => {
    setAddingProvider(true);
    try {
      const hasSameFamily = settings.providers.some(
        (provider) => presetIdOfProvider(provider) === entry.id,
      );
      const existingNames = new Set(settings.providers.map((provider) => provider.name));
      const nextId = hasSameFamily ? createId() : entry.id;
      const nextName = hasSameFamily
        ? copyItemName(entry.name, existingNames, { canonicalBase: entry.name })
        : existingNames.has(entry.name)
          ? copyItemName(entry.name, existingNames, { canonicalBase: entry.name })
          : entry.name;
      const next: ProviderProfile = {
        ...createProvider(),
        id: nextId,
        presetId: entry.id,
        type: entry.type,
        name: nextName,
        baseUrl: entry.baseUrl,
        enabled: entry.enabledByDefault === true,
        builtIn: true,
        shortDescription: entry.shortDescription,
        description: entry.description ?? "",
        ...(entry.authMode ? { authMode: entry.authMode } : {}),
        ...(entry.oauthFlow ? { oauthFlow: entry.oauthFlow } : {}),
        ...(entry.useResponseApi ? { useResponseApi: true } : {}),
        ...(entry.balanceOption ? { balanceOption: { ...entry.balanceOption } } : {}),
        models: (entry.presetModelIds ?? []).map((modelId) => ({
          id: createId(),
          modelId,
          displayName: modelId,
          type: "CHAT" as const,
          inputModalities: ["TEXT" as const],
          outputModalities: ["TEXT" as const],
          abilities: [],
          tools: [],
        })),
      };
      const result = await api.post<{ provider?: ProviderProfile; providers?: ProviderProfile[] }>("settings/provider", next);
      if (result.providers) patchSettingsLocal({ providers: result.providers });
      const createdId = result.provider?.id ?? next.id;
      setView("list");
      setSelectedId(createdId);
      reveal(createdId);
      toast.success(t("settings:providers.added"));
    } catch (error) {
      toast.error((error as Error).message || t("settings:providers.autosave_failed"));
    } finally {
      setAddingProvider(false);
    }
  };
  // 复制供应商：紧跟在被复制项下一行（insertAfterId）。OAuth 订阅行复制为未登录的同 flow
  // 订阅副本（不克隆原账号凭据与模型），支持多账号切换；普通 API Key 行克隆配置但重置启用与测试态。
  const copyProviderById = async (targetId: string) => {
    const target = settings.providers.find((provider) => provider.id === targetId);
    if (!target) return;
    const isSub = target.authMode === "oauth";
    const presetId = presetIdOfProvider(target) ?? undefined;
    const oauthFlow = target.oauthFlow ?? target.oauthStatus?.flow;
    const { oauthStatus: _view, ...rest } = target;
    const next: ProviderProfile = {
      ...clone(rest),
      id: createId(),
      name: copyItemName(target.name, new Set(settings.providers.map((provider) => provider.name))),
      ...(presetId ? { presetId } : {}),
      ...(isSub ? { authMode: "oauth", ...(oauthFlow ? { oauthFlow } : {}), models: [] } : {}),
      enabled: false,
      testPassed: false,
      testPassedAt: 0,
    };
    try {
      const result = await api.post<{ provider?: ProviderProfile; providers?: ProviderProfile[] }>(
        "settings/provider",
        { ...next, insertAfterId: targetId },
      );
      if (result.providers) patchSettingsLocal({ providers: result.providers });
      const createdId = result.provider?.id ?? next.id;
      setSelectedId(createdId);
      reveal(createdId);
      toast.success(t("settings:providers.copied", { name: next.name }));
    } catch (error) {
      toast.error((error as Error).message || t("settings:providers.copy_failed"));
    }
  };

  const moveProvider = async (from: number, to: number) => {
    const nextProviders = moveItem(settings.providers, from, to);
    patchSettingsLocal({ providers: nextProviders });
    await api.post("settings/provider/reorder", {
      ids: nextProviders.map((provider) => provider.id),
    });
  };

  const isOauth = draft.authMode === "oauth";
  const claudeCaching = claudePromptCachingEnabled(draft);
  const warming = cacheWarmingRowOf(draft);
  // 收起时高级区里有非默认配置就亮小圆点,免得默认折叠把用户自己的配置藏起来。
  // 「Claude 提示缓存」「缓存预热」按端点取默认,官方端点开着不算非默认；
  // 额度项在「自动识别」默认态且未填附加凭据时不亮红点（解决预置余额播种误亮小圆点的问题）。
  const hasNonDefaultQuotaConfig =
    usageCapability.usageMode !== "auto" ||
    Object.values(usageOption.credentials).some((value) => String(value ?? "").trim() !== "") ||
    textValue(draft.balanceApiKey).trim() !== "";
  const advancedAttention =
    providerHeaders.some((header) => header.key.trim() !== "") ||
    (!isOauth &&
      kind === "openai" &&
      (hasCustomEndpointPath(draft) || draft.includeHistoryReasoning === false || draft.promptCacheKey === true)) ||
    (!isOauth && kind === "claude" && claudeCaching !== claudePromptCachingDefault(draft)) ||
    warming.nonDefault ||
    (!isOauth && kind === "google" && draft.useInteractionsApi === true) ||
    hasNonDefaultQuotaConfig;
  const showNewApiCredentials =
    usageCapability.usageMode === "auto" &&
    (hostOfBaseUrl(textValue(draft.baseUrl)) === "naapi.cc" ||
      quota.snapshot?.reading?.detectedProtocol === "newapi" ||
      quota.snapshot?.failure?.code === "unlimited_token" ||
      Boolean(usageOption.credentials.newapi_access_token || usageOption.credentials.newapi_user_id));
  const getKeyUrl = providerGetKeyUrl(textValue(draft.baseUrl));
  const resultPathValid = isBalanceResultPathValid(textValue(balanceOption.resultPath));

  const changeKind = (value: ProviderKind, useResponseApi?: boolean) => {
    // 类型切换也是编辑,必须置脏,否则永不自动保存(复审 F3 补获)
    autosave.markDirty();
    const next: ProviderProfile = {
      ...normalizeKindPatch(draft, value),
      ...(useResponseApi !== undefined ? { useResponseApi } : {}),
    };
    // 按登记表/协议默认换算过地址时告知用户去向;自定义地址不动则不打扰。端点尾缀在折叠区里,
    // 被静默归位时一并说明。
    const baseChanged = next.baseUrl !== textValue(draft.baseUrl) && textValue(draft.baseUrl) !== "";
    const pathReset = hasCustomEndpointPath(draft);
    if (baseChanged || pathReset) {
      toast(
        [
          baseChanged ? t("settings:providers.base_url_switched", { url: next.baseUrl }) : null,
          pathReset ? t("settings:providers.path_reset_on_kind") : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
    setDraft(next);
  };

  // 已是 OpenAI 格式时只换协议(地址、尾缀都不动);从别的格式进来走完整的格式切换。
  const selectOpenAiFormat = (useResponseApi: boolean) => {
    if (kind !== "openai") {
      changeKind("openai", useResponseApi);
      return;
    }
    if ((draft.useResponseApi === true) !== useResponseApi) patchDraft({ useResponseApi });
  };

  const kindItems = PROVIDER_KINDS.map((value) =>
    value === "openai"
      ? {
          value,
          label: t(KIND_LABEL_KEYS[value]),
          wrap: (button: React.ReactElement) => (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-(--radix-dropdown-menu-trigger-width)">
                {OPENAI_FORMATS.map((format) => {
                  const active = kind === "openai" && (draft.useResponseApi === true) === format.responseApi;
                  return (
                    <DropdownMenuItem
                      key={String(format.responseApi)}
                      data-active={active || undefined}
                      onSelect={() => selectOpenAiFormat(format.responseApi)}
                    >
                      <span className="flex w-[18px] shrink-0 items-center justify-center">
                        {active ? <Check className="size-4 !text-current" /> : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{t(format.labelKey)}</span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ),
        }
      : { value, label: t(KIND_LABEL_KEYS[value]) },
  );

  // 删除收口到列表行(右键/悬停「⋯」):按目标行 id 删,不再依赖右侧草稿。至少保留一个供应商。
  const deleteProviderById = async (targetId: string) => {
    if (settings.providers.length <= 1) return;
    const target = settings.providers.find((item) => item.id === targetId);
    if (!target) return;
    if (!(await confirmDialog({ title: t("settings:providers.delete_confirm", { name: target.name }), danger: true, action: "delete" }))) return;
    // 防复活:仅当删的是正在编辑的那条才 discard(丢脏编辑+等在飞保存,DELETE 不与迟到 POST 乱序)。
    const removingActive = draft.id === targetId;
    if (removingActive) await autosave.discard();
    await api.delete(`settings/provider/${encodeURIComponent(targetId)}`);
    let nextId = "";
    patchSettingsLocal((current) => {
      const providers = current.providers.filter((item) => item.id !== targetId);
      nextId = providers[0]?.id ?? "";
      return { providers };
    });
    // 删的是当前编辑行:选中下一个;删的是别的行:选中保持不动。
    if (removingActive) setSelectedId(nextId);
    toast.success(t("settings:providers.deleted"));
  };

  if (view === "catalog") {
    return (
      <div className="@container h-full min-h-0">
        <ProviderCatalogView
          busy={addingProvider}
          onBack={() => setView("list")}
          onPickCustom={() => void addCustomProvider()}
          onPickCatalog={(entry) => void addCatalogProvider(entry)}
        />
      </div>
    );
  }

  return (
    <SettingsSplit
      scroll
      detailKey={draft.id}
      list={
        <div className="space-y-1">
          <SettingsListAddButton label={t("settings:providers.add")} onClick={() => setView("catalog")} />
          {settings.providers.map((provider, index) => (
            <SettingsListRow
              key={provider.id}
              id={provider.id}
              index={index}
              active={provider.id === draft.id}
              flash={flashId === provider.id}
              onFlashEnd={() => clearFlash(provider.id)}
              onSelect={() => setSelectedId(provider.id)}
              onMove={moveProvider}
              actions={[
                copyRowAction(() => copyProviderById(provider.id)),
                // 至少保留一个供应商:只剩一个时不给删除(菜单项在、点了却没有反应)。
                ...(settings.providers.length > 1
                  ? [deleteRowAction(() => deleteProviderById(provider.id))]
                  : []),
              ]}
              badge={
                provider.authMode === "oauth" ? (
                  <StatusBadge tone="brand">{t("settings:providers.oauth.badge")}</StatusBadge>
                ) : null
              }
            >
              <span className="grid min-w-0 grid-cols-[24px_10px_minmax(0,1fr)] items-center gap-2 text-left">
                <AIIcon name={provider.name} role="provider" size={22} className="justify-self-start" />
                <span
                  className={`size-2 rounded-full ${provider.enabled ? "bg-success" : "bg-muted-foreground/40"}`}
                  title={provider.enabled ? t("settings:data.enabled") : t("settings:data.disabled")}
                />
                <span className="min-w-0 flex-1 truncate">{provider.name}</span>
              </span>
            </SettingsListRow>
          ))}
        </div>
      }
    >
      <div className="@container">
        <SettingsStack>
          <SettingsDetailHeader
            leading={<AIIcon name={draft.name} role="provider" size={32} />}
            title={draft.name}
            titlePlaceholder={t(providerFormatLabelKey(kind, draft))}
            titleLabel={t("settings:providers.name")}
            onTitleCommit={(name) => patchDraft({ name })}
            description={textValue(draft.shortDescription) || t(providerFormatLabelKey(kind, draft))}
            action={
              <label className="flex items-center gap-2 text-sm text-[var(--ds-text-secondary)]">
                {t("settings:providers.enabled_label")}
                <Switch
                  checked={draft.enabled}
                  disabled={fetchingModels}
                  onCheckedChange={(enabled) => void handleToggleEnabled(enabled)}
                />
              </label>
            }
          />

          <SettingsGroup title={t("settings:providers.connection_title")} fields>
            {!isOauth ? (
              <>
                <SettingsField label={t("settings:providers.type")}>
                  <SegmentedControl
                    stretch
                    aria-label={t("settings:providers.type")}
                    items={kindItems}
                    value={kind}
                    onChange={changeKind}
                  />
                </SettingsField>
                <SettingsField
                  label="Base URL"
                  hint={
                    <span className="block space-y-0.5 break-all">
                      <span className="block">{t("settings:providers.chat_url", { url: endpointPreview(draft) })}</span>
                      <span className="block">
                        {t("settings:providers.models_url", { url: modelListEndpointPreview(draft) })}
                      </span>
                    </span>
                  }
                >
                  <Input
                    value={textValue(draft.baseUrl)}
                    onChange={(event) => patchDraft({ baseUrl: event.target.value })}
                    placeholder={DEFAULT_BASE_URLS[kind]}
                  />
                </SettingsField>
              </>
            ) : null}
            {isOauth ? (
              // 登录态读 SSE 真值(selected)而非 draft:draft 只在切换供应商/登录态翻转时重对齐,
              // 用 draft 会让卡片在登出/登录后仍停留在旧状态。
              // key 绑 provider.id:切换供应商时强制重挂载,清掉上次残留的 manualCode/textInput/
              // 已打开授权 URL 等瞬态——否则 A 供应商输入的授权码会带进 B 的登录框。
              <ProviderLoginPanel key={(selected ?? draft).id} provider={selected ?? draft} />
            ) : (
              <SettingsField
                label="API Key"
                trailing={
                  getKeyUrl ? (
                    <button
                      type="button"
                      onClick={() => void openExternal(getKeyUrl)}
                      className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                      title={t("settings:providers.get_key_title")}
                    >
                      <ExternalLink className="size-3" />
                      {t("settings:providers.get_key")}
                    </button>
                  ) : undefined
                }
              >
                <PasswordInput id={apiKeyInputId} value={textValue(draft.apiKey)} onChange={(apiKey) => patchDraft({ apiKey })} />
              </SettingsField>
            )}
            <ProviderQuotaBar
              snapshot={quota.snapshot}
              capability={usageCapability}
              ready={isReadyForAutoQuota(draft, usageCapability)}
              refreshing={quota.refreshing}
              manualError={quota.manualError}
              onRefresh={() => void quota.refreshManual()}
            />
          </SettingsGroup>


          <ProviderModelList
            key={`models:${draft.id}`}
            draft={draft}
            fetchedModels={fetchedModels}
            fetching={fetchingModels}
            onFetch={() => void fetchModels()}
            patchDraft={patchDraft}
            focusModelId={draft.id === deepLink.providerId ? deepLink.modelId : ""}
          />

          <ProviderTestPanel
            key={`test:${draft.id}`}
            draft={draft}
            fetchedModels={fetchedModels}
            onBeforeTest={save}
            onSettings={onSettings}
            onTestComplete={quota.notifyActivity}
          />


          <SettingsAdvancedSection open={advancedOpen} onOpenChange={setAdvancedOpen} attention={advancedAttention}>
            <SettingsRows>
              {!isOauth && kind === "openai" ? (
                // 尾缀随所选协议绑定字段(对齐安卓 ProviderConfigure):Chat Completions→
                // chatCompletionsPath,Responses API→responsesPath。
                <div className="py-3">
                  <SettingsField
                    label={
                      draft.useResponseApi === true
                        ? t("settings:providers.responses_path_label")
                        : t("settings:providers.chat_completions_path_label")
                    }
                  >
                    <Input
                      value={
                        draft.useResponseApi === true
                          ? textValue(draft.responsesPath) || "/responses"
                          : textValue(draft.chatCompletionsPath) || defaultPathForKind(kind)
                      }
                      onChange={(event) =>
                        patchDraft(
                          draft.useResponseApi === true
                            ? { responsesPath: event.target.value }
                            : { chatCompletionsPath: event.target.value },
                        )
                      }
                    />
                  </SettingsField>
                </div>
              ) : null}
              {!isOauth && kind === "openai" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.history_reasoning_title")}
                  description={t("settings:providers.history_reasoning_desc")}
                  checked={draft.includeHistoryReasoning !== false}
                  onCheckedChange={(includeHistoryReasoning) => patchDraft({ includeHistoryReasoning })}
                />
              ) : null}
              {!isOauth && kind === "openai" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.prompt_cache_key_title")}
                  description={t("settings:providers.prompt_cache_key_desc")}
                  checked={draft.promptCacheKey === true}
                  onCheckedChange={(promptCacheKey) => patchDraft({ promptCacheKey })}
                />
              ) : null}
              {!isOauth && kind === "google" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.interactions_title")}
                  description={t("settings:providers.interactions_desc")}
                  checked={draft.useInteractionsApi === true}
                  onCheckedChange={(useInteractionsApi) => patchDraft({ useInteractionsApi })}
                />
              ) : null}
              {!isOauth && kind === "claude" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.prompt_cache_title")}
                  description={t("settings:providers.prompt_cache_desc")}
                  checked={claudeCaching}
                  onCheckedChange={(promptCaching) => patchDraft({ promptCaching })}
                >
                  {claudeCaching ? (
                    <SettingsField label={t("settings:providers.cache_ttl")}>
                      <Select
                        value={textValue(draft.promptCacheTtl) || "5m"}
                        onValueChange={(promptCacheTtl) => patchDraft({ promptCacheTtl: promptCacheTtl as "5m" | "1h" })}
                      >
                        <SelectTrigger className="w-full max-w-60" aria-label={t("settings:providers.cache_ttl")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="5m">{t("settings:providers.cache_5m")}</SelectItem>
                          <SelectItem value="1h">{t("settings:providers.cache_1h")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </SettingsField>
                  ) : null}
                </SettingsSwitchRow>
              ) : null}
              {warming.visible ? (
                <SettingsSwitchRow
                  label={t("settings:providers.prompt_cache_warming_title")}
                  description={t(warming.descriptionKey)}
                  checked={warming.checked}
                  onCheckedChange={(promptCacheWarming) => patchDraft({ promptCacheWarming })}
                />
              ) : null}
              {usageCapability.advancedProfile === "volcengine" ? (
                <div className="space-y-2.5 py-3">
                  <div>
                    <div className="text-sm font-medium">{t("settings:providers.quota_volcengine_title")}</div>
                    <p className="mt-0.5 text-xs text-[var(--ds-text-secondary)]">
                      {t("settings:providers.quota_volcengine_desc")}
                    </p>
                  </div>
                  <div className="grid gap-3 @xl:grid-cols-2">
                    <SettingsField label={t("settings:providers.usage_field.volcengine_access_key_id")}>
                      <Input
                        value={usageOption.credentials.volcengine_access_key_id ?? ""}
                        onChange={(event) => patchUsageCredentials({ volcengine_access_key_id: event.target.value })}
                      />
                    </SettingsField>
                    <SettingsField label={t("settings:providers.usage_field.volcengine_secret_access_key")}>
                      <PasswordInput
                        value={usageOption.credentials.volcengine_secret_access_key ?? ""}
                        onChange={(value) => patchUsageCredentials({ volcengine_secret_access_key: value })}
                      />
                    </SettingsField>
                  </div>
                </div>
              ) : null}
              {usageCapability.advancedProfile === "zhipu" ? (
                <div className="space-y-2.5 py-3">
                  <div>
                    <div className="text-sm font-medium">{t("settings:providers.quota_zhipu_team_title")}</div>
                    <p className="mt-0.5 text-xs text-[var(--ds-text-secondary)]">
                      {t("settings:providers.quota_zhipu_team_desc")}
                    </p>
                  </div>
                  <div className="grid gap-3 @xl:grid-cols-2">
                    <SettingsField label={t("settings:providers.usage_field.zhipu_organization_id")}>
                      <Input
                        value={usageOption.credentials.zhipu_organization_id ?? ""}
                        onChange={(event) => patchUsageCredentials({ zhipu_organization_id: event.target.value })}
                      />
                    </SettingsField>
                    <SettingsField label={t("settings:providers.usage_field.zhipu_project_id")}>
                      <Input
                        value={usageOption.credentials.zhipu_project_id ?? ""}
                        onChange={(event) => patchUsageCredentials({ zhipu_project_id: event.target.value })}
                      />
                    </SettingsField>
                  </div>
                </div>
              ) : null}
              {usageCapability.advancedProfile === "openrouter" ? (
                <div className="py-3">
                  <SettingsField
                    label={t("settings:providers.balance_api_key")}
                    hint={t("settings:providers.quota_openrouter_key_desc")}
                  >
                    <PasswordInput
                      value={textValue(draft.balanceApiKey)}
                      onChange={(balanceApiKey) => patchDraft({ balanceApiKey })}
                      placeholder={t("settings:providers.balance_api_key_placeholder")}
                    />
                  </SettingsField>
                </div>
              ) : null}
              {usageCapability.advancedProfile === "configurable" ? (
                <div className="space-y-3 py-3">
                  <SettingsField
                    label={t("settings:providers.quota_title")}
                    hint={t("settings:providers.quota_desc")}
                  >
                    <SegmentedControl
                      aria-label={t("settings:providers.quota_title")}
                      value={usageCapability.usageMode}
                      onChange={(mode) => patchUsageMode(mode as UsageMode)}
                      items={[
                        { value: "auto", label: t("settings:providers.quota_mode_auto") },
                        { value: "custom", label: t("settings:providers.quota_mode_custom") },
                        { value: "off", label: t("settings:providers.quota_mode_off") },
                      ]}
                    />
                  </SettingsField>
                  {showNewApiCredentials ? (
                    <div className="space-y-2">
                      <p className="text-xs text-[var(--ds-text-secondary)]">
                        {t("settings:providers.quota_newapi_creds_hint")}
                      </p>
                      <div className="grid gap-3 @xl:grid-cols-2">
                        <SettingsField label={t("settings:providers.usage_field.newapi_access_token")}>
                          <PasswordInput
                            value={usageOption.credentials.newapi_access_token ?? ""}
                            onChange={(value) => patchUsageCredentials({ newapi_access_token: value })}
                          />
                        </SettingsField>
                        <SettingsField label={t("settings:providers.usage_field.newapi_user_id")}>
                          <Input
                            value={usageOption.credentials.newapi_user_id ?? ""}
                            onChange={(event) => patchUsageCredentials({ newapi_user_id: event.target.value })}
                          />
                        </SettingsField>
                      </div>
                    </div>
                  ) : null}
                  {usageCapability.usageMode === "custom" ? (
                    <div className="space-y-3">
                      <div className="grid gap-3 @xl:grid-cols-2">
                        <SettingsField label={t("settings:providers.balance_api_path")}>
                          <Input
                            value={textValue(balanceOption.apiPath) || "/credits"}
                            onChange={(event) =>
                              patchDraft({
                                balanceOption: { ...balanceOptionOf(draft), enabled: true, apiPath: event.target.value },
                              })
                            }
                          />
                        </SettingsField>
                        <SettingsField
                          label={t("settings:providers.balance_result_path")}
                          hint={
                            resultPathValid ? undefined : (
                              <span className="text-destructive">
                                {t("settings:providers.balance_result_path_invalid")}
                              </span>
                            )
                          }
                        >
                          <Input
                            value={textValue(balanceOption.resultPath)}
                            onChange={(event) =>
                              patchDraft({
                                balanceOption: { ...balanceOptionOf(draft), enabled: true, resultPath: event.target.value },
                              })
                            }
                            aria-invalid={!resultPathValid}
                          />
                        </SettingsField>
                        <SettingsField
                          label={t("settings:providers.balance_api_key")}
                          hint={t("settings:providers.balance_api_key_hint")}
                        >
                          <PasswordInput
                            value={textValue(draft.balanceApiKey)}
                            onChange={(balanceApiKey) => patchDraft({ balanceApiKey })}
                            placeholder={t("settings:providers.balance_api_key_placeholder")}
                          />
                        </SettingsField>
                      </div>
                      <Button
                        type="button"
                        variant="tertiary"
                        size="compact"
                        onClick={() => void quota.refreshManual()}
                        disabled={quota.refreshing || !resultPathValid}
                      >
                        {quota.refreshing ? <Loader2 className="animate-spin" /> : <Database />}
                        {t("settings:providers.query")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {/* 供应商级自定义请求头(对齐 APP #1952):全类型通用,三层链最底层。 */}
              <div className="py-3">
                <SettingsKeyValueList
                  label={t("settings:providers.custom_headers_title")}
                  description={t("settings:providers.custom_headers_desc")}
                  items={providerHeaders}
                  onChange={(next) => patchDraft({ customHeaders: next.map((item) => ({ name: item.key, value: item.value })) })}
                  keyPlaceholder={t("settings:common.header_name")}
                  valuePlaceholder={t("settings:common.header_value")}
                  emptyText={t("settings:common.no_headers")}
                  removeLabel={t("settings:common.delete_header")}
                  keySuggestions
                />
              </div>
            </SettingsRows>
          </SettingsAdvancedSection>

          <SettingsDetailFooter
            status={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
          />
        </SettingsStack>
      </div>
    </SettingsSplit>
  );
}
