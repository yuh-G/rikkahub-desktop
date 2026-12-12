import * as React from "react";

import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { ChevronDown, Earth, ExternalLink, LoaderCircle, Sparkles } from "lucide-react";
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
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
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

  return (
    <Popover {...popoverProps}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!canUse || loading}
          aria-label={t("search.title")}
          className={cn(
            "group/search h-8 rounded-full px-2 text-muted-foreground hover:text-foreground",
            checked && "text-primary hover:bg-primary/10",
            className,
          )}
        >
          <IconSwap
            activeKey={
              toggleSearchEnabledMutation.isPending || toggleBuiltInSearchMutation.isPending
                ? "loading"
                : builtInSearchEnabled
                  ? "builtin"
                  : searchEnabled && currentService
                    ? `svc-${currentService.id}`
                    : "earth"
            }
          >
            {toggleSearchEnabledMutation.isPending || toggleBuiltInSearchMutation.isPending ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : builtInSearchEnabled ? (
              <Sparkles className="size-4" />
            ) : searchEnabled && currentService ? (
              <AIIcon
                name={getServiceLabel(currentService, t)}
                size={16}
                className="bg-transparent"
                imageClassName="h-full w-full"
              />
            ) : (
              <Earth className="size-4" />
            )}
          </IconSwap>
          <span className="@max-2xl/composer:hidden">
            <ChevronDown className="size-3.5 transition-transform duration-(--ds-duration-fast) ease-(--ds-ease-soft) group-data-[state=open]/search:rotate-180 group-data-[state=open]/search:duration-(--ds-duration-base)" />
          </span>
        </Button>
      </PopoverTrigger>

      <PopoverContent align="start" className="w-[min(92vw,28rem)] gap-0 p-0">
        <PopoverHeader className="border-b px-6 py-4">
          <PopoverTitle>{t("search.title")}</PopoverTitle>
          <PopoverDescription>{t("search.description")}</PopoverDescription>
        </PopoverHeader>

        <div className="space-y-4 px-4 py-4">
          <PickerErrorAlert error={error} />

          {canUseBuiltInSearch ? (
            <div className="flex items-center gap-3 rounded-lg border px-3 py-3">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
                <Sparkles className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{t("search.builtin_title")}</div>
                <div className="text-muted-foreground text-xs">{t("search.builtin_desc")}</div>
              </div>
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

          {/* Mirror Android's SearchPicker.kt:166 — the web-search card and service list are
              ONLY rendered when the model's built-in search is OFF. The two paths are mutually
              exclusive at the UI level so users can't accidentally configure both at once
              (the backend already uses built-in search when present and falls back to the
              external service otherwise, but Android hides the redundant settings entirely). */}
          <Collapse open={!builtInSearchEnabled}>
            <div className="space-y-4">
              <div className="flex items-center gap-3 rounded-lg border px-3 py-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
                  <Earth className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">{t("search.web_title")}</div>
                  <div className="text-muted-foreground text-xs">
                    {searchEnabled ? t("search.status_enabled") : t("search.status_disabled")}
                  </div>
                </div>
                <Switch
                  checked={searchEnabled}
                  disabled={disabled || loading}
                  onCheckedChange={(nextChecked) => {
                    if (!canUse) return;
                    toggleSearchEnabledMutation.mutate({ enabled: nextChecked });
                  }}
                />
              </div>

              <ScrollArea className="max-h-[16rem] pr-3 [&>[data-slot=scroll-area-viewport]]:max-h-[inherit]">
                {settings?.searchServices?.length ? (
                  (() => {
                    const visibleServices = settings.searchServices
                      .map((service, originalIndex) => ({ service, originalIndex }))
                      .filter(({ service }) => isServiceUsable(service));
                    if (visibleServices.length === 0) {
                      return (
                        <div className="rounded-md border border-dashed px-3 py-8 text-center text-sm text-muted-foreground">
                          {t("search.empty_hint")}
                        </div>
                      );
                    }
                    return (
                      <div className={cn("grid grid-cols-1 gap-2 transition-opacity sm:grid-cols-2", !searchEnabled && "opacity-75")}>
                        {visibleServices.map(({ service, originalIndex }) => {
                          const selected = originalIndex === settings.searchServiceSelected;
                          const switching =
                            selectServiceMutation.isPending &&
                            selectServiceMutation.variables?.index === originalIndex;
                          const type = getServiceType(service);

                          return (
                            <button
                              key={service.id}
                              type="button"
                              className={cn(
                                "hover:bg-muted flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors active:opacity-70 active:duration-0",
                                selected && searchEnabled && "border-primary bg-primary/5",
                              )}
                              disabled={disabled || loading}
                              onClick={() => {
                                if (!canUse || !settings) return;
                                if (originalIndex === settings.searchServiceSelected && searchEnabled) return;
                                // 点选具体引擎时若总开关尚未打开,替用户一并开启(能替人做的就直接做)。
                                selectServiceMutation.mutate({ index: originalIndex, autoEnable: !searchEnabled });
                              }}
                            >
                              <AIIcon
                                name={getServiceLabel(service, t)}
                                size={20}
                                className="bg-transparent"
                                imageClassName="h-full w-full"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm font-medium">
                                  {getServiceLabel(service, t)}
                                </div>
                                <div className="text-muted-foreground truncate text-xs">
                                  {type ?? t("search.unknown")}
                                </div>
                              </div>
                              {switching ? (
                                <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()
                ) : (
                  <div className="rounded-md border border-dashed px-3 py-8 text-center text-sm text-muted-foreground">
                    {t("search.empty")}
                  </div>
                )}
              </ScrollArea>
            </div>
          </Collapse>
        </div>

        <div className="flex justify-end border-t px-3 py-2">
          <Button asChild variant="ghost" size="sm" className="h-7 px-2 text-xs">
            <SettingsLink
              search="?section=network&sub=search"
              onClick={() => popoverProps.onOpenChange(false)}
            >
              <ExternalLink className="size-3.5" />
              {t("search.manage")}
            </SettingsLink>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// memo:props 只有 disabled(布尔)+ className(常量字符串),输入框打字时不会变,
// 因此本组件能跳过重渲染,不随 ChatInput 的 value 变化一起重跑。
export const SearchPickerButton = React.memo(SearchPickerButtonImpl);
