// components/wallpaper-settings.tsx — 自定义背景壁纸调控台(设置页内嵌面板 + 侧栏调色快捷浮窗共用):
// 支持一键切换通透画境(pane)与全景琉璃(glass)双范式,实时拖拽 OKLCH 色相浸染度与云母不透明度。

import * as React from "react";
import { ImagePlus, Loader2, RotateCcw, Sparkles, Trash2, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ThemeSwatchCircle, useTheme } from "~/components/theme-provider";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { SegmentedControl, type SegmentedItem } from "~/components/ui/segmented-tabs";
import { Slider } from "~/components/ui/slider";
import { Switch } from "~/components/ui/switch";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import {
  bakeAndUploadWallpaper,
  buildWallpaperAssetUrl,
  clearUploadedWallpapers,
  DEFAULT_WALLPAPER_CARD_OPACITY,
  DEFAULT_WALLPAPER_TINT_STRENGTH,
  oklchToRgb,
  rgbToHex,
} from "~/lib/wallpaper-engine";
import type { WallpaperMode } from "~/types";

const MAX_WALLPAPER_BYTES = 25 * 1024 * 1024;
const ACCEPTED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

// 模块级单调上传世代号与取消控制器:保证用户快速换图、关闭悬浮窗后重传或中途点击「清除」时，
// 旧的异步烘焙/上传请求立即中断且绝不回写覆盖最新状态或残留孤儿壁纸文件。
let activeWallpaperUploadEpoch = 0;
let activeWallpaperAbortController: AbortController | null = null;
let clearedAtWallpaperEpoch = 0;

function beginWallpaperUploadSession(): { epoch: number; controller: AbortController } {
  activeWallpaperAbortController?.abort();
  const controller = new AbortController();
  activeWallpaperAbortController = controller;
  activeWallpaperUploadEpoch += 1;
  return { epoch: activeWallpaperUploadEpoch, controller };
}

function invalidateInflightWallpaperUploads(markCleared: boolean): number {
  activeWallpaperAbortController?.abort();
  activeWallpaperAbortController = null;
  activeWallpaperUploadEpoch += 1;
  if (markCleared) {
    clearedAtWallpaperEpoch = activeWallpaperUploadEpoch;
  }
  return activeWallpaperUploadEpoch;
}

export function WallpaperSettingsPanel({ className }: { className?: string }) {
  const { t } = useTranslation();
  const { wallpaper, setWallpaper, previewWallpaperPatch, commitWallpaperPatch } = useTheme();
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = React.useState(false);
  const [dragOver, setDragOver] = React.useState(false);

  const modeItems = React.useMemo<SegmentedItem<WallpaperMode>[]>(
    () => [
      { value: "pane", label: t("settings:general.wallpaper_mode_pane") },
      { value: "glass", label: t("settings:general.wallpaper_mode_glass") },
    ],
    [t],
  );

  const processFile = React.useCallback(
    async (file: File | null | undefined) => {
      if (!file) return;
      const validMime =
        ACCEPTED_TYPES.has(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name);
      if (!validMime || file.size <= 0 || file.size > MAX_WALLPAPER_BYTES) {
        toast.error(t("settings:general.wallpaper_invalid_file"));
        return;
      }
      const { epoch, controller } = beginWallpaperUploadSession();
      setUploading(true);
      try {
        const created = await bakeAndUploadWallpaper(file, wallpaper ?? undefined, controller.signal);
        if (epoch !== activeWallpaperUploadEpoch) {
          if (clearedAtWallpaperEpoch >= epoch) {
            void clearUploadedWallpapers().catch(() => {
              /* 已被清除操作接管:后台尽力回收晚到文件 */
            });
          }
          return;
        }
        setWallpaper(created);
        toast.success(t("settings:general.wallpaper_uploaded"));
      } catch (err) {
        if (controller.signal.aborted || epoch !== activeWallpaperUploadEpoch) return;
        toast.error(extractErrorMessage(err, t("settings:general.wallpaper_upload_failed")));
      } finally {
        if (epoch === activeWallpaperUploadEpoch) {
          activeWallpaperAbortController = null;
          setUploading(false);
        }
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [setWallpaper, t, wallpaper],
  );

  const handleClear = React.useCallback(async () => {
    invalidateInflightWallpaperUploads(true);
    setUploading(false);
    setWallpaper(null);
    try {
      await clearUploadedWallpapers();
    } catch {
      // 本地配置已清除，磁盘清理尽力而为
    }
    toast.success(t("settings:general.wallpaper_cleared"));
  }, [setWallpaper, t]);

  const handleResetParams = React.useCallback(() => {
    commitWallpaperPatch({
      tintStrength: DEFAULT_WALLPAPER_TINT_STRENGTH,
      cardOpacity: DEFAULT_WALLPAPER_CARD_OPACITY,
      autoThemeSync: true,
    });
  }, [commitWallpaperPatch]);

  const paramsModified =
    Boolean(wallpaper) &&
    (wallpaper!.tintStrength !== DEFAULT_WALLPAPER_TINT_STRENGTH ||
      wallpaper!.cardOpacity !== DEFAULT_WALLPAPER_CARD_OPACITY ||
      !wallpaper!.autoThemeSync);

  const extractedSwatches = React.useMemo(() => {
    if (!wallpaper) return null;
    const bgHex = rgbToHex(wallpaper.palette.avgRgb);
    const accentHex = rgbToHex(
      oklchToRgb(0.55, wallpaper.palette.accentChroma, wallpaper.palette.accentHue),
    );
    return { bgHex, accentHex };
  }, [wallpaper]);

  return (
    <div className={cn("space-y-3", className)}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(event) => void processFile(event.target.files?.[0])}
      />

      {!wallpaper ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => !uploading && fileInputRef.current?.click()}
          onKeyDown={(event) => {
            if ((event.key === "Enter" || event.key === " ") && !uploading) {
              event.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            void processFile(event.dataTransfer.files?.[0]);
          }}
          className={cn(
            "group flex cursor-pointer items-center gap-3.5 rounded-xl px-4 py-3.5 transition-[background-color,box-shadow] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            dragOver
              ? "bg-[var(--ds-on-surface-active)] shadow-[var(--ds-elevation-100)]"
              : "bg-[var(--ds-on-surface)]/55 hover:bg-[var(--ds-on-surface)]",
          )}
        >
          <span
            data-ds-round-control="true"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--ds-surface-elevated)] text-[var(--ds-brand-primary)] shadow-[var(--ds-elevation-100)]"
          >
            {uploading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ImagePlus className="size-4" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-compact font-medium text-[var(--ds-text-primary)]">
              {uploading
                ? t("settings:general.wallpaper_uploading")
                : t("settings:general.wallpaper_empty_title")}
            </div>
            <div className="mt-0.5 text-mini leading-relaxed text-[var(--ds-text-secondary)]">
              {t("settings:general.wallpaper_empty_hint")}
            </div>
          </div>
          <Button
            type="button"
            variant="tertiary"
            size="compact"
            disabled={uploading}
            className="shrink-0 pointer-events-none"
          >
            {t("settings:general.wallpaper_upload")}
          </Button>
        </div>
      ) : (
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            void processFile(event.dataTransfer.files?.[0]);
          }}
          className={cn(
            "space-y-3.5 rounded-xl bg-[var(--ds-on-surface)]/45 p-3.5 transition-colors",
            dragOver && "bg-[var(--ds-on-surface-active)]",
          )}
        >
          {/* 顶部缩略图 + 提取色相徽章 + 开关与更换/移除动作 */}
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => !uploading && fileInputRef.current?.click()}
              disabled={uploading}
              title={t("settings:general.wallpaper_replace")}
              className="group relative h-12 w-20 shrink-0 overflow-hidden rounded-lg bg-[var(--ds-surface-300)] shadow-[var(--ds-elevation-100)] outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <img
                src={buildWallpaperAssetUrl(wallpaper.sharpFile)}
                alt={wallpaper.name}
                className="size-full object-cover transition-transform duration-200 group-hover:scale-105 motion-reduce:group-hover:scale-100"
              />
              {uploading ? (
                <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-white">
                  <Loader2 className="size-4 animate-spin" />
                </span>
              ) : null}
            </button>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-compact font-medium text-[var(--ds-text-primary)]">
                  {wallpaper.name}
                </span>
                {extractedSwatches ? (
                  <ThemeSwatchCircle
                    bg={extractedSwatches.bgHex}
                    accent={extractedSwatches.accentHex}
                    size="sm"
                    className="size-3.5"
                  />
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  disabled={uploading}
                  className="h-6 px-2 text-mini text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="size-3" />
                  <span>{t("settings:general.wallpaper_replace")}</span>
                </Button>
                {paramsModified ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    className="h-6 px-2 text-mini text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
                    onClick={handleResetParams}
                  >
                    <RotateCcw className="size-3" />
                    <span>{t("settings:general.wallpaper_reset_params")}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  disabled={uploading}
                  className="h-6 px-2 text-mini text-[var(--ds-text-secondary)] hover:text-destructive"
                  onClick={() => void handleClear()}
                >
                  <Trash2 className="size-3" />
                  <span>{t("settings:general.wallpaper_clear")}</span>
                </Button>
              </div>
            </div>

            <Switch
              checked={wallpaper.enabled}
              onCheckedChange={(checked) => commitWallpaperPatch({ enabled: checked })}
              aria-label={t("settings:general.wallpaper_label")}
            />
          </div>

          {/* 范式切换 + 浸染度与通透度实时滑块 */}
          <div
            className={cn(
              "space-y-3.5 pt-1 transition-opacity duration-150",
              !wallpaper.enabled && "pointer-events-none opacity-45",
            )}
          >
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--ds-text-primary)]">
                  {t("settings:general.wallpaper_mode")}
                </span>
              </div>
              <SegmentedControl
                aria-label={t("settings:general.wallpaper_mode")}
                items={modeItems}
                value={wallpaper.mode}
                onChange={(nextMode) => commitWallpaperPatch({ mode: nextMode })}
              />
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--ds-text-secondary)]">
                    {t("settings:general.wallpaper_tint_strength")}
                  </span>
                  <span className="font-mono text-mini tabular-nums text-[var(--ds-text-primary)]">
                    {Math.round(wallpaper.tintStrength)}%
                  </span>
                </div>
                <Slider
                  min={0}
                  max={100}
                  step={1}
                  value={[wallpaper.tintStrength]}
                  formatValue={(val) => `${Math.round(val)}%`}
                  onValueChange={([val]) => {
                    if (typeof val === "number") previewWallpaperPatch({ tintStrength: val });
                  }}
                  onValueCommit={([val]) => {
                    if (typeof val === "number") commitWallpaperPatch({ tintStrength: val });
                  }}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--ds-text-secondary)]">
                    {wallpaper.mode === "glass"
                      ? t("settings:general.wallpaper_card_opacity")
                      : t("settings:general.wallpaper_reading_scrim")}
                  </span>
                  <span className="font-mono text-mini tabular-nums text-[var(--ds-text-primary)]">
                    {Math.round(wallpaper.cardOpacity)}%
                  </span>
                </div>
                <Slider
                  min={24}
                  max={86}
                  step={1}
                  value={[wallpaper.cardOpacity]}
                  formatValue={(val) => `${Math.round(val)}%`}
                  onValueChange={([val]) => {
                    if (typeof val === "number") previewWallpaperPatch({ cardOpacity: val });
                  }}
                  onValueCommit={([val]) => {
                    if (typeof val === "number") commitWallpaperPatch({ cardOpacity: val });
                  }}
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-0.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ds-text-primary)]">
                  <Sparkles className="size-3.5 text-[var(--ds-brand-primary)]" />
                  <span>{t("settings:general.wallpaper_auto_theme")}</span>
                </div>
                <div className="mt-0.5 text-mini text-[var(--ds-text-secondary)]">
                  {t("settings:general.wallpaper_auto_theme_desc")}
                </div>
              </div>
              <Switch
                size="sm"
                checked={wallpaper.autoThemeSync}
                onCheckedChange={(checked) => commitWallpaperPatch({ autoThemeSync: checked })}
                aria-label={t("settings:general.wallpaper_auto_theme")}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 侧栏底部快捷调色菜单呼出的无暗幕悬浮壁纸工作台:停靠左下角不遮挡中央欢迎语与对话主卡,便于真机实时对比通透画境与全景琉璃双范式。 */
export function WallpaperSettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName="bg-transparent"
        className="sm:top-auto sm:bottom-12 sm:left-5 sm:max-w-[400px] sm:translate-x-0 sm:translate-y-0"
      >
        <DialogHeader>
          <DialogTitle>{t("settings:general.wallpaper_dialog_title")}</DialogTitle>
          <DialogDescription>{t("settings:general.wallpaper_dialog_desc")}</DialogDescription>
        </DialogHeader>
        <WallpaperSettingsPanel />
      </DialogContent>
    </Dialog>
  );
}
