import * as React from "react";

import { Check, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Heart, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import { useIsDesktop } from "~/hooks/use-mobile";
import { ReasoningSubmenu, useCurrentReasoningLabel } from "~/components/input/reasoning-picker";
import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import type { ComposerPickerRequest } from "~/lib/client-commands";
import { getModelDisplayName } from "~/lib/display";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import type { ProviderModel } from "~/types";
import { SettingsLink } from "~/components/settings/settings-link";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";

// 模型选择(前端重构R2,复刻参考项目 ModelSelector):推翻 A2 的大弹层(供应商 chips+
// 模型卡列表+滑杆,会被推理区撑出窗口),改为紧凑级联菜单——供应商为父项、模型列表
// 是子菜单,末尾分割线+思考强度子菜单。Radix DropdownMenuSub 原生做碰撞翻转与
// 高度收敛,弹层溢出 bug 就此消除。收藏组置顶(参考项目无此功能,保留我们的)。

export interface ModelListProps {
  disabled?: boolean;
  className?: string;
  onChanged?: (model: ProviderModel) => void;
  /** /model、/thinking 指令打开菜单的请求(thinking 顺带展开思考强度子菜单)。 */
  openRequest?: ComposerPickerRequest | null;
}

interface ModelSection {
  providerId: string;
  providerName: string;
  models: ProviderModel[];
}

/** ds-menu-item 的左侧勾选槽(参考项目 DsMenuItem 的 active 形态,18px 定宽)。 */
function CheckSlot({ active }: { active: boolean }) {
  return (
    <span className="flex w-[18px] shrink-0 items-center justify-center">
      {active ? <Check className="size-4 !text-current" /> : null}
    </span>
  );
}

function ModelMenuItem({
  model,
  selected,
  updating,
  favorite,
  disabled,
  onSelect,
  onToggleFavorite,
  favoriteLabel,
}: {
  model: ProviderModel;
  selected: boolean;
  updating: boolean;
  favorite: boolean;
  disabled: boolean;
  onSelect: (model: ProviderModel) => void | Promise<void>;
  onToggleFavorite: (model: ProviderModel) => void | Promise<void>;
  favoriteLabel: string;
}) {
  return (
    <DropdownMenuItem
      data-active={selected || undefined}
      disabled={disabled}
      className="group/model"
      onSelect={() => void onSelect(model)}
    >
      <CheckSlot active={selected} />
      <AIIcon name={model.modelId} size={16} className="bg-transparent" imageClassName="h-full w-full" />
      <span className="min-w-0 flex-1 truncate">
        {getModelDisplayName(model.displayName, model.modelId)}
      </span>
      {updating ? (
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
      ) : (
        <span
          role="button"
          aria-pressed={favorite}
          aria-label={favoriteLabel}
          className={cn(
            "ml-auto flex size-5 shrink-0 items-center justify-center rounded-full transition-opacity active:opacity-70 active:duration-0",
            favorite
              ? "!text-[var(--ds-brand-primary)]"
              : "opacity-0 group-hover/model:opacity-60 group-data-[highlighted]/model:opacity-60 hover:!opacity-100 [@media(hover:none)]:opacity-60",
          )}
          onPointerDown={(event) => {
            // 阻断 Radix 的 item 选中,收藏切换不关闭菜单、不切模型。
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void onToggleFavorite(model);
          }}
        >
          <Heart className={cn("size-3.5", favorite && "fill-current")} />
        </span>
      )}
    </DropdownMenuItem>
  );
}

export function ModelListImpl({ disabled = false, className, onChanged, openRequest }: ModelListProps) {
  const { t } = useTranslation("input");
  const { settings, currentAssistant } = useCurrentAssistant();
  // 模型胶囊尾缀展示当前思考强度(参考项目形态);菜单末尾是思考强度子菜单。
  const reasoningLabel = useCurrentReasoningLabel();

  const isDesktop = useIsDesktop();
  const [updatingModelId, setUpdatingModelId] = React.useState<string | null>(null);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [reasoningOpen, setReasoningOpen] = React.useState(false);
  // 窄视口(<768px,竖屏网页/移动端/窄分屏窗口)下水平并排二级子菜单宽度总和(>468px)必溢出屏幕边界(Issue #67),
  // 自动切换为单面板内原位钻取(drilledSectionKey: "__favorites__" | providerId)。
  const [drilledSectionKey, setDrilledSectionKey] = React.useState<string | null>(null);
  // 只认新来的请求:挂载时已有的请求视为处理过,重挂载不会把菜单再弹一次。
  const handledRequest = React.useRef(openRequest?.seq ?? 0);
  React.useEffect(() => {
    if (!openRequest || openRequest.seq === handledRequest.current) return;
    handledRequest.current = openRequest.seq;
    if (openRequest.picker !== "model" && openRequest.picker !== "thinking") return;
    if (disabled || !currentAssistant) return;
    setMenuOpen(true);
    setReasoningOpen(openRequest.picker === "thinking");
  }, [currentAssistant, disabled, openRequest]);
  const handleMenuOpenChange = React.useCallback((open: boolean) => {
    setMenuOpen(open);
    if (!open) {
      setReasoningOpen(false);
      setDrilledSectionKey(null);
    }
  }, []);

  const currentModelId = currentAssistant?.chatModelId ?? settings?.chatModelId ?? null;
  // Claude 订阅(Pro/Max,chatCapable=false)仅工作区可选:聊天列的选择器隐藏该供应商
  // (宿主引擎的 resolve 闸门同样拒绝),工作区列走 pi 引擎不经宿主闸门,照常展示。
  const paneContainer = usePaneContainer();
  const isWorkspacePane = paneContainer !== CHAT_CONTAINER;
  const favoriteModelIds = React.useMemo(
    () => settings?.favoriteModels ?? [],
    [settings?.favoriteModels],
  );
  const favoriteModelIdSet = React.useMemo(() => new Set(favoriteModelIds), [favoriteModelIds]);

  const allModels = React.useMemo(() => {
    if (!settings) return [];
    return settings.providers
      .filter(
        (provider) =>
          provider.enabled &&
          (isWorkspacePane || provider.oauthStatus?.chatCapable !== false),
      )
      .flatMap((provider) => provider.models)
      .filter((model) => model.type === "CHAT");
  }, [settings, isWorkspacePane]);

  const sections = React.useMemo<ModelSection[]>(() => {
    if (!settings) return [];
    return settings.providers
      .filter(
        (provider) =>
          provider.enabled &&
          (isWorkspacePane || provider.oauthStatus?.chatCapable !== false),
      )
      .map((provider) => ({
        providerId: provider.id,
        providerName: provider.name,
        models: provider.models.filter((model) => model.type === "CHAT"),
      }))
      .filter((section) => section.models.length > 0);
  }, [settings, isWorkspacePane]);

  const favoriteModels = React.useMemo(
    () =>
      favoriteModelIds
        .map((id) => allModels.find((model) => model.id === id))
        .filter((model): model is ProviderModel => model !== undefined),
    [favoriteModelIds, allModels],
  );

  const currentModel = React.useMemo(
    () => allModels.find((model) => model.id === currentModelId) ?? null,
    [allModels, currentModelId],
  );
  const currentProviderId = React.useMemo(
    () =>
      sections.find((section) => section.models.some((model) => model.id === currentModelId))
        ?.providerId ?? null,
    [sections, currentModelId],
  );

  const currentModelLabel = currentModel
    ? getModelDisplayName(currentModel.displayName, currentModel.modelId)
    : t("model_list.select_model");

  const handleSelectModel = React.useCallback(
    async (model: ProviderModel) => {
      if (disabled || !currentAssistant || model.id === currentModelId) return;

      setUpdatingModelId(model.id);
      try {
        await api.post<{ status: string }>("settings/assistant/model", {
          assistantId: currentAssistant.id,
          modelId: model.id,
        });
        await refreshSettingsStore();
        onChanged?.(model);
      } catch (changeError) {
        toast.error(
          changeError instanceof Error ? changeError.message : t("model_list.switch_model_failed"),
        );
      } finally {
        setUpdatingModelId(null);
      }
    },
    [currentAssistant, currentModelId, disabled, onChanged, t],
  );

  const handleToggleFavorite = React.useCallback(
    async (model: ProviderModel) => {
      if (disabled || !settings) return;

      const isFavorite = favoriteModelIds.includes(model.id);
      const newFavoriteModels = isFavorite
        ? favoriteModelIds.filter((id) => id !== model.id)
        : [...favoriteModelIds, model.id];

      try {
        await api.post<{ status: string }>("settings/favorite-models", {
          modelIds: newFavoriteModels,
        });
        await refreshSettingsStore();
      } catch (changeError) {
        toast.error(
          changeError instanceof Error
            ? changeError.message
            : t("model_list.update_favorites_failed"),
        );
      }
    },
    [disabled, favoriteModelIds, settings, t],
  );

  const renderModelItems = (models: ProviderModel[]) =>
    models.map((model) => {
      const favorite = favoriteModelIdSet.has(model.id);
      return (
        <ModelMenuItem
          key={model.id}
          model={model}
          selected={model.id === currentModelId}
          updating={model.id === updatingModelId}
          favorite={favorite}
          favoriteLabel={favorite ? t("model_list.favorite_remove") : t("model_list.favorite_add")}
          disabled={disabled || updatingModelId !== null}
          onSelect={handleSelectModel}
          onToggleFavorite={handleToggleFavorite}
        />
      );
    });

  const drilledGroup = React.useMemo(() => {
    if (isDesktop || !drilledSectionKey) return null;
    if (drilledSectionKey === "__favorites__") {
      return favoriteModels.length > 0
        ? { title: t("model_list.favorites"), models: favoriteModels }
        : null;
    }
    const found = sections.find((section) => section.providerId === drilledSectionKey);
    return found ? { title: found.providerName, models: found.models } : null;
  }, [drilledSectionKey, favoriteModels, isDesktop, sections, t]);

  const triggerTooltip = reasoningLabel
    ? `${currentModelLabel} · ${reasoningLabel}`
    : currentModelLabel;

  return (
    <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={triggerTooltip}
          className={cn(
            // 容器查询而非视口断点:按输入卡实际宽度分级让位——视口断点在分栏下永远判"宽",
            // 标签撑爆工具条造成元素重叠(issue:分栏排版挤在一起)。
            // 分级:<42rem(典型分栏窗格)收起推理档与箭头、模型名限宽;<24rem(极窄)只留图标。
            // 模型名是工具条里最该保住的信息,故它最后一个才让位。
            "ds-icon-inherit h-8 max-w-64 shrink justify-start gap-1.5 rounded-full px-2.5 text-compact font-medium text-[var(--ds-icon)] hover:text-foreground @max-2xl/composer:max-w-32 @max-sm/composer:max-w-none @max-sm/composer:gap-0 @max-sm/composer:px-0",
            className,
          )}
          disabled={disabled || !currentAssistant}
        >
          <AIIcon
            name={currentModel?.modelId ?? "auto"}
            size={16}
            className="bg-transparent"
            imageClassName="h-full w-full"
          />
          <span className="min-w-0 flex-1 truncate text-left @max-sm/composer:hidden">
            {currentModelLabel}
          </span>
          {reasoningLabel ? (
            <span className="shrink-0 font-normal text-[var(--ds-text-tertiary)] @max-2xl/composer:hidden">
              {reasoningLabel}
            </span>
          ) : null}
          <ChevronDown
            className={cn(
              "size-3 shrink-0 transition-transform ease-(--ds-ease-soft) @max-2xl/composer:hidden",
              menuOpen ? "rotate-180 duration-(--ds-duration-base)" : "duration-(--ds-duration-fast)",
            )}
          />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={8}
        className={cn(
          "min-w-[224px]",
          !isDesktop && "w-[min(calc(100vw-1rem),300px)]",
        )}
      >
        {sections.length === 0 ? (
          <div className="space-y-2 px-[10px] py-2">
            <div className="text-compact text-[var(--ds-text-tertiary)]">{t("model_list.empty")}</div>
            <DropdownMenuItem asChild>
              <SettingsLink
                search="?section=models&sub=providers"
                onClick={() => handleMenuOpenChange(false)}
              >
                <ExternalLink className="size-3.5" />
                <span>{t("model_list.configure_models")}</span>
              </SettingsLink>
            </DropdownMenuItem>
          </div>
        ) : sections.length === 1 && favoriteModels.length === 0 ? (
          // 仅有一个供应商且无收藏时直接展开模型列表,省去一层无意义的二级菜单。
          renderModelItems(sections[0]!.models)
        ) : !isDesktop ? (
          drilledGroup ? (
            <>
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  setDrilledSectionKey(null);
                }}
                className="font-medium text-[var(--ds-text-secondary)]"
              >
                <ChevronLeft className="size-4" />
                <span className="min-w-0 flex-1 truncate">{drilledGroup.title}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {renderModelItems(drilledGroup.models)}
            </>
          ) : (
            <>
              {favoriteModels.length > 0 ? (
                <DropdownMenuItem
                  onSelect={(event) => {
                    event.preventDefault();
                    setDrilledSectionKey("__favorites__");
                  }}
                >
                  <Heart className="size-4" />
                  <span className="min-w-0 flex-1 truncate">{t("model_list.favorites")}</span>
                  <ChevronRight className="ml-auto size-3.5 shrink-0 opacity-60" />
                </DropdownMenuItem>
              ) : null}
              {sections.map((section) => (
                <DropdownMenuItem
                  key={section.providerId}
                  data-active={section.providerId === currentProviderId || undefined}
                  onSelect={(event) => {
                    event.preventDefault();
                    setDrilledSectionKey(section.providerId);
                  }}
                >
                  <CheckSlot active={section.providerId === currentProviderId} />
                  <span className="min-w-0 flex-1 truncate">{section.providerName}</span>
                  <ChevronRight className="ml-auto size-3.5 shrink-0 opacity-60" />
                </DropdownMenuItem>
              ))}
            </>
          )
        ) : (
          <>
            {favoriteModels.length > 0 ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Heart className="size-4" />
                  <span className="flex-1">{t("model_list.favorites")}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[240px] max-w-[min(420px,var(--radix-dropdown-menu-content-available-width,calc(100vw-1rem)))]">
                  {renderModelItems(favoriteModels)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : null}
            {sections.map((section) => (
              <DropdownMenuSub key={section.providerId}>
                <DropdownMenuSubTrigger data-active={section.providerId === currentProviderId || undefined}>
                  <CheckSlot active={section.providerId === currentProviderId} />
                  <span className="min-w-0 flex-1 truncate">{section.providerName}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[240px] max-w-[min(420px,var(--radix-dropdown-menu-content-available-width,calc(100vw-1rem)))]">
                  {renderModelItems(section.models)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ))}
          </>
        )}
        {(!drilledGroup || isDesktop) && (
          <ReasoningSubmenu disabled={disabled} open={reasoningOpen} onOpenChange={setReasoningOpen} />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// memo:disabled/className/onChanged 在打字时不变,跳过重渲染。
export const ModelList = React.memo(ModelListImpl);
