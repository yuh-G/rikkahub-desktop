// 设置 → 拓展 → 插件(D20,方案 §5.13 / P6.2):页内视图栈的宿主。按栈顶渲染视图并记住各视图的
// 滚动位置;接住深链 `?plugin=<id>[&tab=]`(新开的
// 页面没有内存里的栈)。列表与更新两份补充数据在这里取,首页与详情共用。
import * as React from "react";
import { useTranslation } from "react-i18next";

import type { SectionProps } from "~/components/settings/extensions/common";
import { SETTINGS_PAGE_PANEL_ID } from "~/components/settings/settings-panel";
import { ViewTransition } from "~/components/ui/motion";
import { refreshPluginList, refreshPluginUpdates } from "~/lib/plugins-api";
import { getSettingsParam } from "~/stores/settings-dialog-store";
import {
  parsePluginDetailTab,
  pluginViewKey,
  rememberPluginScroll,
  resetPluginsView,
  setPluginsScrolled,
  showPluginDetail,
  topPluginView,
  usePluginsViewStore,
  type PluginView,
} from "~/stores/plugins-view-store";
import type { Settings } from "~/types";

import { PluginDetailView } from "./detail-view";
import { PluginsHomeView } from "./home-view";
import { PluginMarketDetailView } from "./market-detail-view";
import { PluginMarketView } from "./market-view";
import { PluginUploadView } from "./upload-view";

export function PluginsSection({ settings }: SectionProps) {
  const stack = usePluginsViewStore((state) => state.stack);
  const direction = usePluginsViewStore((state) => state.direction);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const view = topPluginView(stack);
  const viewKey = pluginViewKey(view);
  const backLabel = usePluginViewTitle(stack.length > 1 ? stack[stack.length - 2] : null, settings);

  // 布局副作用:深链在首帧之前换好栈,不先闪一帧首页。
  React.useLayoutEffect(() => {
    const pluginId = getSettingsParam("plugin");
    if (pluginId) showPluginDetail(pluginId, parsePluginDetailTab(getSettingsParam("tab")));
    return resetPluginsView;
  }, []);
  usePluginViewScroll(rootRef, viewKey, direction);
  usePluginSupplements(settings);

  return (
    // overflow-x-clip:宽内容不撑出横向滚动条(clip 不成为滚动容器,吸顶仍相对设置的内容面板)。
    // 两侧各留 12px 再裁:列表行的悬停底色、返回键的底色向外伸出 8–10px,裁在内容边上会切掉圆角与左半截。
    <div ref={rootRef} className="@container -mx-3 overflow-x-clip px-3">
      <ViewTransition
        viewKey={viewKey}
        direction={direction === "forward" ? 1 : direction === "back" ? -1 : 0}
      >
        <PluginViewOutlet view={view} settings={settings} backLabel={backLabel} />
      </ViewTransition>
    </div>
  );
}

export interface PluginViewProps {
  settings: Settings;
  /** 「← 上一视图的标题」;首页没有。 */
  backLabel: string | null;
}

function PluginViewOutlet({ view, settings, backLabel }: PluginViewProps & { view: PluginView }) {
  if (view.kind === "home") return <PluginsHomeView settings={settings} />;
  if (view.kind === "detail") {
    return <PluginDetailView settings={settings} pluginId={view.pluginId} initialTab={view.tab} backLabel={backLabel ?? ""} />;
  }
  if (view.kind === "market") return <PluginMarketView settings={settings} backLabel={backLabel ?? ""} />;
  if (view.kind === "market-detail") {
    return <PluginMarketDetailView settings={settings} sourceId={view.sourceId} name={view.name} backLabel={backLabel ?? ""} />;
  }
  return <PluginUploadView backLabel={backLabel ?? ""} />;
}

/** 视图的标题(也是下一层「返回」按钮上的字)。 */
function usePluginViewTitle(view: PluginView | null, settings: Settings): string | null {
  const { t } = useTranslation();
  if (!view) return null;
  switch (view.kind) {
    case "home":
      return t("settings:plugins.title");
    case "market":
      return t("settings:plugins.market");
    case "upload":
      return t("settings:plugins.upload_title");
    case "market-detail":
      return view.name;
    case "detail":
      return (settings.enginePlugins ?? []).find((record) => record.id === view.pluginId)?.name ?? view.pluginId;
  }
}

/**
 * 滚动容器为设置页外层共享的 ScrollArea 视口([data-slot="scroll-area-viewport"],兜底回落内容面板)。
 * 滚动时记下当前位置并标出「滚离了顶部」;换视图时把离开那一页的位置存进仓库,前进归零,返回恢复。
 * 用布局副作用:新视图首帧就在对的位置上。
 */
function usePluginViewScroll(
  rootRef: React.RefObject<HTMLDivElement | null>,
  viewKey: string,
  direction: "forward" | "back" | null,
) {
  const lastTop = React.useRef(0);
  const shownKey = React.useRef(viewKey);
  const scrollerOf = () => {
    const panel = rootRef.current?.closest<HTMLElement>(`#${SETTINGS_PAGE_PANEL_ID}`);
    return panel?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? panel ?? null;
  };

  React.useEffect(() => {
    const scroller = scrollerOf();
    if (!scroller) return;
    const onScroll = () => {
      lastTop.current = scroller.scrollTop;
      setPluginsScrolled(scroller.scrollTop > 0);
    };
    onScroll();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, []);

  React.useLayoutEffect(() => {
    if (shownKey.current === viewKey) return;
    rememberPluginScroll(shownKey.current, lastTop.current);
    shownKey.current = viewKey;
    const scroller = scrollerOf();
    if (!scroller) return;
    scroller.scrollTop = direction === "back" ? (usePluginsViewStore.getState().scrollByView[viewKey] ?? 0) : 0;
    lastTop.current = scroller.scrollTop;
    setPluginsScrolled(scroller.scrollTop > 0);
  }, [viewKey]);
}

/** 记录的增删与重装会改 id / installedAt:那时重取列表(包在不在、加载失败);更新检查只在进页时取一次(后端缓存 10 分钟)。 */
function usePluginSupplements(settings: Settings) {
  const signature = (settings.enginePlugins ?? []).map((record) => `${record.id}@${record.installedAt}`).join("|");
  React.useEffect(() => {
    void refreshPluginList();
  }, [signature]);
  React.useEffect(() => {
    void refreshPluginUpdates();
  }, []);
}
