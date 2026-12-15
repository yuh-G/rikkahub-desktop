// components/settings/providers/catalog-view.tsx — 添加供应商 / 订阅页（页内子视图，三列无框行式 + 组间细分隔线）。
// 分层数据源单源自 @server/model-providers/catalog（零影子列表）：
//   第 1 层：自定义配置
//   第 2 层：账号订阅（OAuth，6 项）
//   第 3 层：更多预置供应商（10 项）
//   第 4 层：云厂商（6 项）

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Plus, SlidersHorizontal } from "lucide-react";
import { PROVIDER_CATALOG, type ProviderCatalogEntry } from "@server/model-providers/catalog";
import { AIIcon } from "~/components/ui/ai-icon";
import { SearchInput } from "~/components/ui/search-input";
import { StatusBadge } from "~/components/ui/status-badge";
import { SettingsEmpty, SettingsGroup, SettingsStack, SettingsSubViewBackButton } from "~/components/settings/shared";
import { cn } from "~/lib/utils";

function matchesQuery(entry: ProviderCatalogEntry, query: string): boolean {
  if (!query) return true;
  const haystacks = [
    entry.name,
    entry.baseUrl,
    entry.shortDescription,
    ...(entry.keywords ?? []),
  ];
  return haystacks.some((text) => text.toLowerCase().includes(query));
}

function CatalogItem({
  icon,
  title,
  badge,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  title: string;
  badge?: React.ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group flex w-full min-w-0 items-center gap-2.5 rounded-[var(--ds-radius-md)] bg-transparent px-2.5 py-2 text-left outline-none transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-swift)",
        "hover:bg-[var(--ds-on-surface)] active:bg-[var(--ds-on-surface-active)] focus-visible:ring-2 focus-visible:ring-ring/50",
        disabled && "pointer-events-none opacity-60",
      )}
    >
      <span className="flex size-7 shrink-0 items-center justify-center">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate text-sm font-medium text-[var(--ds-text-primary)]">{title}</span>
        {badge}
      </span>
      <Plus className="size-3.5 shrink-0 text-[var(--ds-text-tertiary)] opacity-0 transition-opacity duration-(--ds-duration-fast) group-hover:opacity-100 group-focus-visible:opacity-100" />
    </button>
  );
}

export function ProviderCatalogView({
  busy,
  onBack,
  onPickCustom,
  onPickCatalog,
}: {
  busy: boolean;
  onBack: () => void;
  onPickCustom: () => void;
  onPickCatalog: (entry: ProviderCatalogEntry) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = React.useState("");
  const [scrolled, setScrolled] = React.useState(false);
  const needle = query.trim().toLowerCase();

  // Esc 在搜索非空时先清空搜索，搜索已空时返回供应商列表（不关整个设置模态）。
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (query) setQuery("");
      else onBack();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [query, onBack]);

  const showCustom =
    !needle ||
    [
      t("settings:providers.catalog.custom_title"),
      "custom",
      "openai",
      "claude",
      "anthropic",
      "google",
      "api",
    ].some((text) => text.toLowerCase().includes(needle));

  const oauthEntries = React.useMemo(
    () => PROVIDER_CATALOG.filter((entry) => entry.tier === "oauth" && matchesQuery(entry, needle)),
    [needle],
  );
  const officialEntries = React.useMemo(
    () => PROVIDER_CATALOG.filter((entry) => entry.tier === "official" && matchesQuery(entry, needle)),
    [needle],
  );
  const cloudEntries = React.useMemo(
    () => PROVIDER_CATALOG.filter((entry) => entry.tier === "cloud" && matchesQuery(entry, needle)),
    [needle],
  );

  const hasAny = showCustom || oauthEntries.length > 0 || officialEntries.length > 0 || cloudEntries.length > 0;

  return (
    <div className="rk-content-enter flex h-full min-h-0 flex-col">
      <div
        className={cn(
          "shrink-0 border-b pb-2 transition-colors duration-(--ds-duration-fast)",
          scrolled ? "border-[var(--ds-divider)]" : "border-transparent",
        )}
      >
        <div className="flex items-center justify-between gap-3">
          <SettingsSubViewBackButton label={t("settings:subnav.models.providers")} onClick={onBack} />
          <SearchInput
            className="w-64 max-w-full"
            value={query}
            onValueChange={setQuery}
            placeholder={t("settings:providers.catalog.search_placeholder")}
            aria-label={t("settings:providers.catalog.search_placeholder")}
            clearLabel={t("settings:providers.clear_search")}
          />
        </div>
      </div>

      <div
        className="-mx-2.5 min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pt-2.5 pb-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
      >
        {!hasAny ? (
          <SettingsEmpty size="md">{t("settings:providers.catalog.no_match")}</SettingsEmpty>
        ) : (
          <SettingsStack className="space-y-3.5">
            {showCustom ? (
              <SettingsGroup title={t("settings:providers.catalog.tier_custom")}>
                <div className="-mx-2.5 mt-0.5 grid gap-x-1.5 gap-y-0.5 @md:grid-cols-2 @2xl:grid-cols-3">
                  <CatalogItem
                    icon={<SlidersHorizontal className="size-5 text-[var(--ds-icon)]" />}
                    title={t("settings:providers.catalog.custom_title")}
                    disabled={busy}
                    onClick={onPickCustom}
                  />
                </div>
              </SettingsGroup>
            ) : null}

            {oauthEntries.length > 0 ? (
              <SettingsGroup
                title={t("settings:providers.catalog.tier_oauth")}
                className={showCustom ? "border-t border-[var(--ds-divider)] pt-3" : undefined}
              >
                <div className="-mx-2.5 mt-0.5 grid gap-x-1.5 gap-y-0.5 @md:grid-cols-2 @2xl:grid-cols-3">
                  {oauthEntries.map((entry) => (
                    <CatalogItem
                      key={entry.id}
                      icon={<AIIcon name={entry.name} role="provider" size={26} className="rounded-md bg-transparent" imageClassName="h-full w-full" />}
                      title={entry.name}
                      badge={
                        entry.workspaceOnly ? (
                          <StatusBadge tone="warning">{t("settings:providers.catalog.badge_workspace_only")}</StatusBadge>
                        ) : entry.legacy ? (
                          <StatusBadge tone="neutral">{t("settings:providers.catalog.badge_legacy")}</StatusBadge>
                        ) : null
                      }
                      disabled={busy}
                      onClick={() => onPickCatalog(entry)}
                    />
                  ))}
                </div>
              </SettingsGroup>
            ) : null}

            {officialEntries.length > 0 ? (
              <SettingsGroup
                title={t("settings:providers.catalog.tier_official")}
                className={showCustom || oauthEntries.length > 0 ? "border-t border-[var(--ds-divider)] pt-3" : undefined}
              >
                <div className="-mx-2.5 mt-0.5 grid gap-x-1.5 gap-y-0.5 @md:grid-cols-2 @2xl:grid-cols-3">
                  {officialEntries.map((entry) => (
                    <CatalogItem
                      key={entry.id}
                      icon={<AIIcon name={entry.name} role="provider" size={26} className="rounded-md bg-transparent" imageClassName="h-full w-full" />}
                      title={entry.name}
                      disabled={busy}
                      onClick={() => onPickCatalog(entry)}
                    />
                  ))}
                </div>
              </SettingsGroup>
            ) : null}

            {cloudEntries.length > 0 ? (
              <SettingsGroup
                title={t("settings:providers.catalog.tier_cloud")}
                className={
                  showCustom || oauthEntries.length > 0 || officialEntries.length > 0
                    ? "border-t border-[var(--ds-divider)] pt-3"
                    : undefined
                }
              >
                <div className="-mx-2.5 mt-0.5 grid gap-x-1.5 gap-y-0.5 @md:grid-cols-2 @2xl:grid-cols-3">
                  {cloudEntries.map((entry) => (
                    <CatalogItem
                      key={entry.id}
                      icon={<AIIcon name={entry.name} role="provider" size={26} className="rounded-md bg-transparent" imageClassName="h-full w-full" />}
                      title={entry.name}
                      disabled={busy}
                      onClick={() => onPickCatalog(entry)}
                    />
                  ))}
                </div>
              </SettingsGroup>
            ) : null}
          </SettingsStack>
        )}
      </div>
    </div>
  );
}
