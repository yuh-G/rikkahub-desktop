// 桌面端(md 及以上)的设置承载形态:盖在当前页面上的模态,背后主界面压暗虚化但不卸载
// (会话、输入框草稿原样保留)。root 常驻挂载,由 settings-dialog-store 开合。
// 窄屏不渲染模态,开着时被拉窄则把同一位置交接给 /settings 整页(反向交接见 routes/settings.tsx)。
import * as React from "react";
import { Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import { settingsPageKey } from "~/components/settings/settings-nav";
import {
  prefetchSettingsAsyncData,
  SETTINGS_DOCKED_PAGES,
  SETTINGS_PAGES,
} from "~/components/settings/settings-registry";
import {
  SettingsPageHeader,
  SettingsPageViewport,
  useSettingsSnapshot,
} from "~/components/settings/settings-panel";
import { SettingsSidebarNav, useSettingsSearchFocus } from "~/components/settings/settings-search";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "~/components/ui/dialog";
import { Kbd } from "~/components/ui/kbd";
import { windowDragRegionProps } from "~/components/window-controls";
import { useIsDesktop } from "~/hooks/use-mobile";
import { areHotkeysPaused } from "~/lib/hotkey-events";
import { DEFAULT_KEYBINDINGS, formatToken, normalizeTokens } from "~/lib/hotkeys";
import { prefersReducedMotion } from "~/lib/motion";
import { onStartupPending, onWebAuthRequired } from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import {
  closeSettingsDialog,
  currentSettingsSub,
  setSettingsDialogLocation,
  setSettingsDialogSection,
  setSettingsDialogSub,
  setSettingsNavQuery,
  useSettingsDialogStore,
  withSettingsLocation,
} from "~/stores/settings-dialog-store";

const SIZE_KEY = "settings-dialog-size";

function readDialogSize(): React.CSSProperties {
  try {
    const { width, height } = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "{}");
    if (Number.isFinite(width) && Number.isFinite(height)) return { width, height };
  } catch {
    // Storage may be unavailable.
  }
  return {};
}

export function SettingsDialog() {
  const [size, setSize] = React.useState(readDialogSize);

  function saveSize(next: React.CSSProperties) {
    setSize(next);
    try {
      if (next.width === undefined) localStorage.removeItem(SIZE_KEY);
      else localStorage.setItem(SIZE_KEY, JSON.stringify(next));
    } catch {
      // Keep the in-memory preference.
    }
  }
  const open = useSettingsDialogStore((state) => state.open);
  const isDesktop = useIsDesktop();
  const navigate = useNavigate();

  React.useEffect(() => {
    if (!open || isDesktop) return;
    const state = useSettingsDialogStore.getState();
    closeSettingsDialog();
    navigate(`/settings${withSettingsLocation(state.search, state.section, currentSettingsSub(state))}`);
  }, [open, isDesktop, navigate]);

  // 登录墙与启动迁移屏是 root 里的普通 fixed 层,排在模态 portal 之下;它们出现时必须让位,
  // 否则模态会压在登录墙上继续可操作(请求全 401)。
  React.useEffect(() => {
    const disposeAuth = onWebAuthRequired(() => closeSettingsDialog());
    const disposeStartup = onStartupPending(() => closeSettingsDialog());
    return () => {
      disposeAuth();
      disposeStartup();
    };
  }, []);

  return (
    <Dialog
      open={open && isDesktop}
      onOpenChange={(next) => {
        if (!next) closeSettingsDialog();
      }}
    >
      <DialogContent
        showCloseButton={false}
        overlayClassName="backdrop-blur-sm"
        // 顶带毛玻璃方案(v6 同款):遮罩覆盖整屏,以 --ds-overlay + backdrop-blur-sm 压暗虚化主界面,
        // 让真实顶带(品牌行 + [-口×])随内容一起毛玻璃;清晰可点的顶带由 z-[90] 替身层复刻(见 titlebar-overlay.tsx 头注)。
        // 替身与真实顶带逐字同源(共享 SidebarBrandRow / WindowControlsBar),模态开合
        // 无缝衔接——打开时顶带不变色、不位移,只是从「原生 chrome」换成「替身」。
        overlayProps={{
          "data-settings-overlay": true,
        } as React.HTMLAttributes<HTMLDivElement>}
        // 快捷键录制中 Esc 是"取消录制",由录制按钮自己消费;此时不能顺带关掉整个设置。
        // 侧栏搜索有输入时 Esc 先清空搜索,再按一次才关闭。
        onEscapeKeyDown={(event) => {
          // 行内编辑(记忆编辑框等)自己处理 Esc = 取消编辑;Radix 在捕获阶段先拿到 Esc,这里放行给它。
          if (event.target instanceof Element && event.target.closest("[data-local-escape]")) {
            event.preventDefault();
            return;
          }
          if (areHotkeysPaused()) {
            event.preventDefault();
            return;
          }
          if (useSettingsDialogStore.getState().navQuery) {
            event.preventDefault();
            setSettingsNavQuery("");
          }
        }}
        // Radix 默认聚焦第一个可聚焦元素(侧栏首项「通用」):停在别的一级时,焦点环落在一个
        // 并未选中的项上,像是选错了位置。改为聚焦当前一级的导航项,焦点与选中态一致。
        onOpenAutoFocus={(event) => {
          const active = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(
            'nav [aria-current="page"]',
          );
          if (!active) return;
          event.preventDefault();
          active.focus({ preventScroll: true });
        }}
        className="flex h-[min(720px,calc(100svh-48px))] w-[min(1060px,calc(100vw-32px))] max-w-none gap-0 overflow-hidden bg-[var(--ds-surface-200)] p-0 data-[state=closed]:zoom-out-[0.98] data-[state=open]:zoom-in-[0.97] sm:max-w-none"
        style={{
          // 居中基准 = 整视口(遮罩全屏覆盖后,面板不再从顶带下缘起算,回到标准视口居中)。
          // 居中偏移交给基础类的 translate-x/y-[-50%](tailwind v4 是独立 translate 属性,
          // 这里若再写 transform 会与之叠加成双重 -50%)。
          top: "50%",
          // Keep pointer tracking synchronous while retaining the dialog's open/close animations.
          transitionProperty: "opacity, transform",
          ...size,
          minWidth: "min(900px, 100vw - 32px)",
          maxWidth: "calc(100vw - 32px)",
          minHeight: "min(520px, 100svh - 48px)",
          maxHeight: "calc(100svh - 48px)",
        }}
      >
        <SettingsDialogBody />
        <div
          aria-hidden="true"
          className="absolute right-0 bottom-0 z-10 size-5 touch-none cursor-nwse-resize select-none after:absolute after:right-1 after:bottom-1 after:size-2 after:border-r-2 after:border-b-2 after:border-current after:opacity-40"
          onDoubleClick={() => saveSize({})}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            const handle = event.currentTarget;
            const panel = handle.parentElement!;
            const { clientX, clientY, pointerId } = event;
            const { offsetWidth, offsetHeight } = panel;
            handle.setPointerCapture(pointerId);
            handle.onpointermove = (move) => {
              if (move.pointerId !== pointerId) return;
              // Both edges move because the panel stays centered.
              panel.style.width = Math.max(0, offsetWidth + 2 * (move.clientX - clientX)) + "px";
              panel.style.height = Math.max(0, offsetHeight + 2 * (move.clientY - clientY)) + "px";
            };
            handle.onlostpointercapture = () => {
              handle.onpointermove = null;
              handle.onlostpointercapture = null;
              // Commit the clamped size even when React sees the same values as last time.
              const width = panel.offsetWidth;
              const height = panel.offsetHeight;
              panel.style.width = width + "px";
              panel.style.height = height + "px";
              saveSize({ width, height });
            };
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function SettingsDialogBody() {
  const { t } = useTranslation();
  const section = useSettingsDialogStore((state) => state.section);
  const sub = useSettingsDialogStore(currentSettingsSub);
  const { settings, setSettings } = useSettingsSnapshot();
  // 各重型子页(场景模型、供应商列表)首屏挂载均已压至 <5ms:不再走 useDeferredValue 拆成两帧提交,
  // 从而保证左栏高亮、页头高度/分段滑块与新页面内容在同一帧原子切换——零新旧错位、零二次降透明度闪动。
  const pageKey = settingsPageKey(section, sub);
  const docked = SETTINGS_DOCKED_PAGES.has(pageKey);
  const renderedHasSub = pageKey.includes("/");
  const Page = SETTINGS_PAGES[pageKey];
  useSettingsSearchFocus(pageKey);

  // 首开帧把模态壳体(毛玻璃遮罩 + 左栏 + 页头)优先交由 GPU 合成线程启动进场动画,
  // 下一帧再并发挂载右侧设置分页,避免首帧同步挂载吃掉 ease-out 前半程;
  // 同时首开帧不叠内层 .rk-content-enter,消除外层模态与内层内容的双重淡入割裂感。
  const [pageMounted, setPageMounted] = React.useState(() => prefersReducedMotion());
  React.useEffect(() => {
    if (pageMounted) {
      prefetchSettingsAsyncData();
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      React.startTransition(() => setPageMounted(true));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [pageMounted]);

  const initialPageKeyRef = React.useRef(pageKey);
  const hasSwitchedPageRef = React.useRef(false);
  if (initialPageKeyRef.current !== pageKey) {
    hasSwitchedPageRef.current = true;
  }
  const animatePageSwitch = hasSwitchedPageRef.current;

  return (
    <>
      <aside
        data-sidebar-surface=""
        className="flex w-56 shrink-0 flex-col border-r border-[var(--ds-divider)] bg-[var(--ds-surface-300)]"
      >
        <div
          className="flex shrink-0 select-none items-center gap-1.5 px-4 pt-4 pb-2"
          {...windowDragRegionProps()}
        >
          <DialogTitle className="text-sm font-medium text-[var(--ds-text-secondary)]">
            {t("settings:nav.dialog_title")}
          </DialogTitle>
          <OpenSettingsShortcut />
          <DialogDescription className="sr-only">{t("settings:nav.subtitle")}</DialogDescription>
        </div>
        <SettingsSidebarNav
          active={section}
          onSelect={setSettingsDialogSection}
          onLocate={setSettingsDialogLocation}
          focusShortcut
          listClassName="px-2 pb-3"
        />
      </aside>
      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* 页头兼作窗口拖拽区:无边框窗口被遮罩盖住后,它与左栏标题行是仅有的拖拽把手。
            关闭钮在标题行文档流内(拖拽放行选择器认得 button,不会误触拖拽)。 */}
        <SettingsPageHeader
          key={`header:${section}`}
          section={section}
          sub={sub}
          onSub={setSettingsDialogSub}
          trailing={
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mr-2 rounded-full text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              aria-label={t("settings:nav.close")}
              title={t("settings:nav.close")}
              onClick={closeSettingsDialog}
            >
              <X className="size-4" />
            </Button>
          }
        />
        {!pageMounted ? (
          <div className="min-h-0 flex-1" />
        ) : settings ? (
          <SettingsPageViewport
            key={pageKey}
            docked={docked}
            animate={animatePageSwitch}
            hasSub={renderedHasSub}
          >
            <Page settings={settings} onSettings={setSettings} />
          </SettingsPageViewport>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" />
            {t("settings:common.loading")}
          </div>
        )}
      </div>
    </>
  );
}

/** 标题旁的打开快捷键提示,显示用户当前生效的绑定;绑定被禁用则不显示。 */
function OpenSettingsShortcut() {
  const binding = useSettingsStore((state) => state.settings?.keybindings?.openSettings) ??
    DEFAULT_KEYBINDINGS.openSettings;
  if (!binding.enabled || !binding.keys?.length) return null;
  return (
    <span className="flex items-center gap-0.5" aria-hidden="true">
      {normalizeTokens(binding.keys).map((token) => (
        <Kbd key={token}>{formatToken(token)}</Kbd>
      ))}
    </span>
  );
}
