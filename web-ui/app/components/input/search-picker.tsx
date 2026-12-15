import * as React from "react";

import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { Check, ChevronDown, Earth, ExternalLink, LoaderCircle, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import { useCurrentModel } from "~/hooks/use-current-model";
import { usePickerPopover } from "~/hooks/use-picker-popover";
import { extractErrorMessage } from "~/lib/error";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import type { BuiltInTool, ProviderModel, SearchServiceOption } from "~/types";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { IconSwap } from "~/components/ui/motion";
import { SettingsLink } from "~/components/settings/settings-link";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Switch } from "~/components/ui/switch";

import { PickerErrorAlert } from "./picker-error-alert";

const SEARCH_TOOL_NAME = "search";

// 顺序同 settings 的 SEARCH_SERVICE_TYPE_LABELS / APP SearchServiceOptions.TYPES。
const SEARCH_SERVICE_LABELS: Record<string, string> = {
  bing_local: "Bing",
  rikkahub: "RikkaHub",
  zhipu: "智谱",
  doubao: "豆包",
  tavily: "Tavily",
  exa: "Exa",
  searxng: "SearXNG",
  linkup: "LinkUp",
  brave: "Brave",
  metaso: "秘塔",
  ollama: "Ollama",
  perplexity: "Perplexity",
  firecrawl: "Firecrawl",
  jina: "Jina",
  bocha: "博查",
  grok: "Grok",
  tinyfish: "Tinyfish",
  serper: "Serper",
  deepseek: "DeepSeek",
  custom_js: "Custom JS",
};

export interface SearchPickerButtonProps {
  disabled?: boolean;
  className?: string;
}

function getToolType(tool: BuiltInTool | string | null | undefined): string | null {
  if (!tool) {
    return null;
  }

  if (typeof tool === "string") {
    return tool.trim().toLowerCase();
  }

  const value = tool.type;
  if (typeof value === "string") {
    return value.trim().toLowerCase();
  }

  return null;
}

function hasBuiltInSearch(tools: ProviderModel["tools"] | undefined): boolean {
  if (!tools || tools.length === 0) {
    return false;
  }

  return tools.some((tool) => getToolType(tool) === SEARCH_TOOL_NAME);
}

// Mirror Android's SearchPicker.kt:161 exactly — the built-in search toggle ONLY shows up for
// Gemini-family models or models whose id contains "gpt-". Android's predicate is:
//
//   if (ModelRegistry.GEMINI_SERIES.match(model.modelId) || model.modelId.contains("gpt-"))
//
// Earlier PC code aggressively included sonar/perplexity/grok/glm-4.5/etc. via a regex — that
// was invented, not ported, and ended up showing a dead toggle (the backend's hasBuiltInTool
// path is only consumed by Google's native search grounding + OpenAI's Responses API, so
// nothing else routes the option). Sticking to Android's predicate keeps the UI honest.
function isKnownBuiltInSearchModel(model: ProviderModel | null): boolean {
  if (!model) return false;
  const id = model.modelId.toLowerCase();
  if (id.includes("gpt-")) return true;
  // Gemini family detection mirrors ModelRegistry.GEMINI_SERIES (token-based: "gemini" in id).
  if (
    id === "gemini" ||
    id.startsWith("gemini-") ||
    id.includes("gemini-") ||
    id.includes("gemini_")
  )
    return true;
  return false;
}

function getServiceType(service: SearchServiceOption): string | null {
  if (typeof service.type !== "string") {
    return null;
  }

  const value = service.type.trim().toLowerCase();
  return value.length > 0 ? value : null;
}

// A service shows up in the chat picker only when it's a preset (Bing/RikkaHub) or the user
// has run "测试" successfully on it. Mirrors Android, where unverified API keys never reach
// the chat. The `testPassed` flag is set/cleared by the backend in settings.tsx.
const ALWAYS_AVAILABLE_TYPES = new Set(["bing_local", "rikkahub"]);
function isServiceUsable(service: SearchServiceOption): boolean {
  const type = getServiceType(service);
  if (type && ALWAYS_AVAILABLE_TYPES.has(type)) return true;
  return (service as Record<string, unknown>).testPassed === true;
}

function getServiceLabel(service: SearchServiceOption, t: TFunction): string {
  const type = getServiceType(service);
  if (!type) {
    return t("search.default_service_label");
  }

  return SEARCH_SERVICE_LABELS[type] ?? type;
}

export function SearchPickerButtonImpl({ disabled = false, className }: SearchPickerButtonProps) {
  const { t } = useTranslation("input");
  const { settings, currentAssistant } = useCurrentAssistant();
  const { currentModel } = useCurrentModel();

  const canUse = Boolean(settings && currentAssistant && !disabled);
  const { error, setError, popoverProps } = usePickerPopover(canUse);

  const builtInSearchEnabled = hasBuiltInSearch(currentModel?.tools);
  const canUseBuiltInSearch = builtInSearchEnabled || isKnownBuiltInSearchModel(currentModel);
  const searchEnabled = settings?.enableWebSearch ?? false;
  const rawSelectedService = settings?.searchServices?.[settings.searchServiceSelected] ?? null;
  // Only use the selected service for the trigger button's logo when it's actually usable —
  // i.e. it's a preset (Bing/RikkaHub) or it has passed connection test. Otherwise rendering
  // the unverified provider's logo on the button is misleading: that service won't be used
  // during chat (isServiceUsable filters it out of the chat picker too). Fallback to the
  // generic Earth icon. Mirrors the chat picker's own usable-only filter.
  const currentService =
    rawSelectedService && isServiceUsable(rawSelectedService) ? rawSelectedService : null;
  const checked = searchEnabled || builtInSearchEnabled;

  React.useEffect(() => {
    if (!canUse) {
      popoverProps.onOpenChange(false);
    }
  }, [canUse]);

  const toggleSearchEnabledMutation = useMutation({
    mutationFn: ({ enabled }: { enabled: boolean }) =>
      api.post<{ status: string }>("settings/search/enabled", { enabled }),
    onError: (toggleError) => {
      setError(extractErrorMessage(toggleError, t("search.update_search_failed")));
    },
    onSuccess: async () => {
      await refreshSettingsStore();
      setError(null);
    },
  });

  const selectServiceMutation = useMutation({
    mutationFn: async ({ index, autoEnable }: { index: number; autoEnable?: boolean }) => {
      await api.post<{ status: string }>("settings/search/service", { index });
      if (autoEnable) {
        await api.post<{ status: string }>("settings/search/enabled", { enabled: true });
      }
    },
    onError: (serviceError) => {
      setError(extractErrorMessage(serviceError, t("search.switch_service_failed")));
    },
    onSuccess: async () => {
      await refreshSettingsStore();
      setError(null);
    },
  });

  const toggleBuiltInSearchMutation = useMutation({
    mutationFn: ({ modelId, enabled }: { modelId: string; enabled: boolean }) =>
      api.post<{ status: string }>("settings/model/built-in-tool", {
        modelId,
        tool: SEARCH_TOOL_NAME,
        enabled,
      }),
    onError: (toolError) => {
      setError(extractErrorMessage(toolError, t("search.update_builtin_failed")));
    },
    onSuccess: async () => {
      await refreshSettingsStore();
      setError(null);
    },
  });

  const loading =
    toggleSearchEnabledMutation.isPending ||
    toggleBuiltInSearchMutation.isPending ||
    selectServiceMutation.isPending;

  const usableServices = React.useMemo(
    () =>
      (settings?.searchServices ?? [])
        .map((service, originalIndex) => ({ service, originalIndex }))
        .filter(({ service }) => isServiceUsable(service)),
    [settings?.searchServices],
  );

  return (
    <Popover {...popoverProps}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={checked ? "compact" : "icon-sm"}
          disabled={!canUse || loading}
          aria-label={
            checked && currentService && !builtInSearchEnabled
              ? `${t("search.title")} · ${getServiceLabel(currentService, t)}`
              : t("search.title")
          }
          className={cn(
            "group/search rounded-full",
            checked
              ? "h-7 gap-1 bg-[var(--ds-toggle-pill-bg)] pl-1 pr-1.5 text-[var(--ds-text-primary)] shadow-[inset_0_0_0_1px_var(--ds-toggle-pill-ring)] hover:bg-[var(--ds-toggle-pill-bg-hover)] hover:text-[var(--ds-text-primary)]"
              : "toolbar-btn size-8 gap-0 px-0 text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
            className,
          )}
        >
          <IconSwap
            activeKey={
              toggleSearchEnabledMutation.isPending || toggleBuiltInSearchMutation.isPending
                ? checked
                  ? "loading-on"
                  : "loading-off"
                : builtInSearchEnabled
                  ? "builtin"
                  : searchEnabled && currentService
                    ? `svc-${currentService.id}`
                    : searchEnabled
                      ? "earth-on"
                      : "earth-off"
            }
          >
            {toggleSearchEnabledMutation.isPending || toggleBuiltInSearchMutation.isPending ? (
              checked ? (
                <span className="inline-flex size-5 items-center justify-center">
                  <LoaderCircle className="size-3.5 animate-spin text-[var(--ds-brand-primary)]" />
                </span>
              ) : (
                <LoaderCircle className="size-4 animate-spin" />
              )
            ) : builtInSearchEnabled ? (
              <span className="inline-flex size-5 items-center justify-center">
                <Sparkles className="size-3.5 text-[var(--ds-brand-primary)]" strokeWidth={1.75} />
              </span>
            ) : searchEnabled && currentService ? (
              <AIIcon
                name={getServiceLabel(currentService, t)}
                role="search"
                size={20}
                className="bg-transparent"
                imageClassName="h-[80%] w-[80%]"
              />
            ) : searchEnabled ? (
              <span className="inline-flex size-5 items-center justify-center">
                <Earth className="size-3.5 text-[var(--ds-brand-primary)]" strokeWidth={1.75} />
              </span>
            ) : (
              <Earth className="size-4" strokeWidth={1.75} />
            )}
          </IconSwap>
          {checked ? (
            <span className="inline-flex shrink-0 items-center">
              <ChevronDown className="size-3 opacity-65 transition-transform duration-(--ds-duration-fast) ease-(--ds-ease-soft) group-data-[state=open]/search:rotate-180 group-data-[state=open]/search:duration-(--ds-duration-base)" />
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>

      <PopoverContent side="top" align="start" sideOffset={8} className="w-[264px] p-1.5">
        <div className="flex flex-col gap-0.5">
          {error ? (
            <div className="px-1 pb-1">
              <PickerErrorAlert error={error} />
            </div>
          ) : null}

          {canUseBuiltInSearch ? (
            <div className="flex min-h-[34px] items-center gap-2.5 rounded-[var(--ds-radius-md)] px-2.5 py-1.5">
              <Sparkles className="size-4 shrink-0 text-[var(--ds-icon)]" />
              <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium text-[var(--ds-text-primary)]">
                {t("search.builtin_title")}
              </span>
              <Switch
                checked={builtInSearchEnabled}
                disabled={disabled || loading}
                onCheckedChange={(nextChecked) => {
                  if (!canUse || !currentModel) return;
                  toggleBuiltInSearchMutation.mutate({
                    modelId: currentModel.id,
                    enabled: nextChecked,
                  });
                }}
              />
            </div>
          ) : null}

          {/* Mirror Android's SearchPicker.kt:166 — the web-search row and service list are
              ONLY rendered when the model's built-in search is OFF. */}
          <Collapse open={!builtInSearchEnabled}>
            <div className="flex flex-col gap-0.5">
              <div className="flex min-h-[34px] items-center gap-2.5 rounded-[var(--ds-radius-md)] px-2.5 py-1.5">
                <Earth className="size-4 shrink-0 text-[var(--ds-icon)]" />
                <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium text-[var(--ds-text-primary)]">
                  {t("search.web_title")}
                </span>
                <Switch
                  checked={searchEnabled}
                  disabled={disabled || loading}
                  onCheckedChange={(nextChecked) => {
                    if (!canUse) return;
                    toggleSearchEnabledMutation.mutate({ enabled: nextChecked });
                  }}
                />
              </div>

              <div className="ds-menu-divider" />

              <ScrollArea className="max-h-[224px] [&>[data-slot=scroll-area-viewport]]:max-h-[inherit]">
                {usableServices.length > 0 ? (
                  <div className={cn("flex flex-col gap-0.5 transition-opacity", !searchEnabled && "opacity-75")}>
                    {usableServices.map(({ service, originalIndex }) => {
                      const selected = originalIndex === settings?.searchServiceSelected;
                      const active = Boolean(selected && searchEnabled);
                      const switching =
                        selectServiceMutation.isPending &&
                        selectServiceMutation.variables?.index === originalIndex;
                      const serviceLabel = getServiceLabel(service, t);

                      return (
                        <button
                          key={service.id}
                          type="button"
                          data-active={active || undefined}
                          className="ds-menu-item"
                          disabled={disabled || loading}
                          onClick={() => {
                            if (!canUse || !settings) return;
                            if (originalIndex === settings.searchServiceSelected && searchEnabled) return;
                            // 点选具体引擎时若总开关尚未打开,替用户一并开启(能替人做的就直接做)。
                            selectServiceMutation.mutate({ index: originalIndex, autoEnable: !searchEnabled });
                          }}
                        >
                          <AIIcon
                            name={serviceLabel}
                            role="search"
                            size={18}
                            className="shrink-0 bg-transparent"
                            imageClassName="h-[88%] w-[88%]"
                          />
                          <span className="min-w-0 flex-1 truncate">{serviceLabel}</span>
                          {switching ? (
                            <LoaderCircle className="size-3.5 shrink-0 animate-spin text-[var(--ds-icon)]" />
                          ) : active ? (
                            <Check className="size-4 shrink-0 !text-current" />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="px-2.5 py-3 text-xs leading-relaxed text-[var(--ds-text-tertiary)]">
                    {settings?.searchServices?.length ? t("search.empty_hint") : t("search.empty")}
                  </div>
                )}
              </ScrollArea>
            </div>
          </Collapse>

          <div className="ds-menu-divider" />

          <SettingsLink
            search="?section=network&sub=search"
            onClick={() => popoverProps.onOpenChange(false)}
            className="ds-menu-item text-[var(--ds-text-secondary)]"
          >
            <ExternalLink className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">{t("search.manage")}</span>
          </SettingsLink>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// memo:props 只有 disabled(布尔)+ className(常量字符串),输入框打字时不会变,
// 因此本组件能跳过重渲染,不随 ChatInput 的 value 变化一起重跑。
export const SearchPickerButton = React.memo(SearchPickerButtonImpl);
