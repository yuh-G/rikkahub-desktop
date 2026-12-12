import * as React from "react";
import { useTranslation } from "react-i18next";
import i18n from "~/i18n";

import { ArrowLeft, Loader2 } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";

import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import {
  resolveSettingsLocation,
  resolveSettingsSub,
  settingsPageKey,
  type SettingsLocation,
  type SettingsTabId,
} from "~/components/settings/settings-nav";
import {
  SETTINGS_PAGE_PANEL_ID,
  SettingsPageHeader,
  useSettingsSnapshot,
} from "~/components/settings/settings-panel";
import { SettingsSidebarNav, useSettingsSearchFocus } from "~/components/settings/settings-search";
import { SETTINGS_PAGES, SETTINGS_DOCKED_PAGES } from "~/components/settings/settings-registry";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useIsDesktop } from "~/hooks/use-mobile";
import { cn } from "~/lib/utils";
import {
  openSettingsDialog,
  rememberSettingsLocation,
  useSettingsDialogStore,
  withSettingsLocation,
} from "~/stores/settings-dialog-store";

export function meta() {
  return [{ title: i18n.t("settings:nav.meta_title") }];
}

/** 进入整页时的位置:地址栏有合法位置则用之(二级缺省时取记忆/默认),否则回到记忆的一级。纯读,不写 store。 */
function initialLocation(search: string): SettingsLocation {
  const fromUrl = resolveSettingsLocation(search);
  const state = useSettingsDialogStore.getState();
  const section = fromUrl?.section ?? state.section;
  return { section, sub: resolveSettingsSub(section, fromUrl?.sub ?? state.subBySection[section]) };
}

// /settings 路由在两种形态间分流:窄屏渲染整页钻取式;桌面端把深链交给设置模态,
// 自身让位回到上一页(直达或拉宽窗口时)。路由始终存在——深链、窄屏访问都依赖它。
export default function SettingsRoute() {
  const isDesktop = useIsDesktop();
  const location = useLocation();
  const [current, setCurrent] = React.useState<SettingsLocation>(() => initialLocation(location.search));
  // 深链带来的位置记进共用记忆(渲染期不写 store,放到提交后)。
  React.useEffect(() => {
    rememberSettingsLocation(current);
    // 只在进入时记一次;之后的切换由 SettingsPage 的 go() 负责写记忆。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return isDesktop ? (
    <SettingsRouteHandoff search={withSettingsLocation(location.search, current.section, current.sub)} />
  ) : (
    <SettingsPage
      location={current}
      onLocation={setCurrent}
      initialContentOpen={resolveSettingsLocation(location.search) !== null}
    />
  );
}

function SettingsRouteHandoff({ search }: { search: string }) {
  const navigate = useNavigate();
  React.useLayoutEffect(() => {
    openSettingsDialog(search);
    // 有站内上一页则退回(模态盖在用户原本所在的页面上),直达则落到首页。整页切位置时
    // 用 replace 改写过地址栏,location.key 不再可靠;React Router 在 history.state 记的
    // 栈序号 idx 才是"站内是否有上一页"的真值——误判会让 navigate(-1) 跳出应用。
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate("/", { replace: true });
    // 只在挂载时交接一次;search 随后的变化与本次交接无关。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <div className="h-svh bg-background" />;
}

function SettingsPage({
  location,
  onLocation,
  initialContentOpen,
}: {
  location: SettingsLocation;
  onLocation: (location: SettingsLocation) => void;
  initialContentOpen: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { settings, setSettings } = useSettingsSnapshot();
  // issue(1.4.1 反馈):手机浏览器访问时设置页只剩左栏可见——固定 w-64+flex-1 双栏
  // 在窄屏下内容区被挤出且 overflow-hidden 不可滑。窄屏改钻取式:先导航列表,
  // 点击进全屏内容并带返回。
  const [contentOpen, setContentOpen] = React.useState(initialContentOpen);

  // 用户主动换位置:写进共用的二级记忆,并把地址栏改写成纯位置——刷新能回到当前页,
  // 页内一次性深链参数(providerId…)随之去掉,不会在页面重挂载时再次生效。replace 不进
  // 历史,返回手势仍是离开设置。
  const go = (section: SettingsTabId, sub: string | null) => {
    const resolved = rememberSettingsLocation({ section, sub });
    onLocation({ section, sub: resolved });
    navigate(`/settings${withSettingsLocation("", section, resolved)}`, { replace: true });
  };
  const targetPageKey = settingsPageKey(location.section, location.sub);
  const pageKey = React.useDeferredValue(targetPageKey);
  const isPagePending = pageKey !== targetPageKey;
  const renderedHasSub = pageKey.includes("/");
  const renderedPage = React.useMemo(() => {
    if (!settings) return null;
    const Page = SETTINGS_PAGES[pageKey];
    return <Page settings={settings} onSettings={setSettings} />;
  }, [pageKey, settings, setSettings]);
  useSettingsSearchFocus(pageKey);
  // 钻进内容 / 退回导航只换显示的一屏;切二级时内容按页键重新挂载、从顶部开始。
  const openContent = (section: SettingsTabId, sub: string | null) => {
    go(section, sub);
    setContentOpen(true);
  };

  if (!settings) {
    return (
      <div className="flex h-svh flex-col overflow-hidden bg-background">
        <WindowControlsBar className="mt-1.5 mr-2" data-app-titlebar="" />
        <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" />
          {t("settings:common.loading")}
        </div>
      </div>
    );
  }

  const docked = SETTINGS_DOCKED_PAGES.has(pageKey);

  return (
    <div className="flex h-svh overflow-hidden bg-background">
      <aside
        data-sidebar-surface=""
        data-app-titlebar=""
        className={cn(
          "rk-content-enter w-full flex-col bg-sidebar text-sidebar-foreground",
          contentOpen ? "hidden" : "flex",
        )}
      >
        {/* 品牌行(SidebarBrandRow 三页同源)+ 返回键与设置标题;两行都是窗口拖拽区
            (放行选择器已覆盖 asChild Link 的 <a>)。 */}
        <div className="border-b border-divider px-4 pb-3 pt-1">
          <SidebarBrandRow />
          <div className="mt-2 flex items-center gap-2" {...windowDragRegionProps()}>
            <Button asChild size="icon-sm" variant="ghost">
              <Link to="/" aria-label={t("settings:nav.back")}>
                <ArrowLeft className="size-4" />
              </Link>
            </Button>
            <div className="text-sm font-semibold">{t("settings:nav.subtitle")}</div>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col pt-2">
          <SettingsSidebarNav
            active={location.section}
            onSelect={(next) => openContent(next, useSettingsDialogStore.getState().subBySection[next] ?? null)}
            onLocate={openContent}
            listClassName="px-2 pb-2"
          />
        </div>
      </aside>
      <div
        className={cn(
          "rk-content-enter min-w-0 flex-1 flex-col bg-[var(--ds-surface-200)] text-foreground",
          contentOpen ? "flex" : "hidden",
        )}
      >
        <WindowControlsBar className="mt-1.5 mr-2" data-app-titlebar="" />
        <SettingsPageHeader
          key={`header:${location.section}`}
          section={location.section}
          sub={location.sub}
          onSub={(sub) => go(location.section, sub)}
          className="pt-2"
          leading={
            <Button
              size="icon-sm"
              variant="ghost"
              className="-ml-2 shrink-0"
              aria-label={t("settings:nav.back")}
              onClick={() => setContentOpen(false)}
            >
              <ArrowLeft className="size-4" />
            </Button>
          }
        />
        <main className="flex min-h-0 flex-1 flex-col">
          {docked ? (
            // 停靠页不走 Radix ScrollArea(其 display:table 内容层掐断栏内滚动的高度链),
            // 定高 + overflow 收口的容器让 Split 栏内滚动接管。窄屏钻取式下 Split 堆叠成
            // 单栏、栏内滚动类不生效(@2xl 以下),堆叠内容的滚动靠 min-h-0 撑出来的这根
            // 容器滚动条——双栏宽时 Split 定高占满、容器本身无溢出,滚动条不出现。
            <div
              key={pageKey}
              id={SETTINGS_PAGE_PANEL_ID}
              role={renderedHasSub ? "tabpanel" : undefined}
              className={cn(
                "rk-content-enter mx-auto min-h-0 w-full max-w-5xl overflow-y-auto px-6 pt-1 pb-8 transition-opacity duration-(--ds-duration-micro)",
                isPagePending && "opacity-75",
              )}
            >
              {renderedPage}
            </div>
          ) : (
            <ScrollArea
              key={pageKey}
              className={cn(
                "rk-content-enter h-full transition-opacity duration-(--ds-duration-micro)",
                isPagePending && "opacity-75",
              )}
            >
              <div
                id={SETTINGS_PAGE_PANEL_ID}
                role={renderedHasSub ? "tabpanel" : undefined}
                className="mx-auto w-full max-w-5xl px-6 pt-1 pb-8"
              >
                {renderedPage}
              </div>
            </ScrollArea>
          )}
        </main>
      </div>
    </div>
  );
}
