// components/settings/general.tsx — 通用(个人资料 / 应用)与个性化(外观 / 快捷键)四页。
// 四页共用 displaySetting,全部经 lib/settings-patch 只提交自己改动的字段。

import * as React from "react";
import { Check, Monitor, Moon, Palette, Pencil, Plus, Sun, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AvatarCropper } from "~/components/avatar-cropper";
import { CustomThemeDialog } from "~/components/custom-theme-dialog";
import { FontPickerPair } from "~/components/font-picker";
import { MarkdownEntityLink, parseEntityLink } from "~/components/markdown/entity-link";
import { WallpaperSettingsPanel } from "~/components/wallpaper-settings";
import { CHAT_CJK_OVERRIDE_FAMILY, UI_CJK_OVERRIDE_FAMILY } from "~/lib/font-chain";
import { KeybindingSettings } from "~/components/keybinding-settings";
import {
  BUILTIN_COLOR_THEME_CATALOG,
  ThemeSwatchCircle,
  useResolvedThemeMode,
  useTheme,
  type CustomThemeCss,
  type ThemeMode,
  type UserTheme,
} from "~/components/theme-provider";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { SegmentedControl, type SegmentedItem } from "~/components/ui/segmented-tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Slider } from "~/components/ui/slider";
import {
  SEND_SHORTCUT_MODES,
  formatSendShortcutLabel,
  resolveSendShortcutMode,
  toSendShortcutDisplayPatch,
  type SendShortcutMode,
} from "~/lib/send-shortcut";
import { cn } from "~/lib/utils";
import { patchDisplay, patchSettingsLocal, saveDisplayPatch } from "~/lib/settings-patch";
import api from "~/services/api";
import type { AssistantAvatar, Settings } from "~/types";
import {
  InlineEditText,
  SettingsField,
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  SettingsStack,
  SettingsSwitchRow,
  textValue,
} from "~/components/settings/shared";
import { isTauriEnvironment, isWindowsPlatform, getSystemInfo } from "~/lib/system-info";
import { extractErrorMessage } from "~/lib/error";

interface PageProps {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

// 「显示思考内容」不在此列:思考卡流式中恒展开(字段保留透传,PC 不再读取)。
// 「Enter 发送」在快捷键页。
const DISPLAY_TOGGLES = [
  ["showUserAvatar", "settings:general.opt.show_user_avatar"],
  ["showModelName", "settings:general.opt.show_model_name"],
  ["showModelIcon", "settings:general.opt.show_model_icon"],
  ["showAssistantBubble", "settings:general.opt.show_assistant_bubble"],
  ["showTokenUsage", "settings:general.opt.show_token_usage"],
  ["enableAutoScroll", "settings:general.opt.auto_scroll"],
  ["notifyOnTaskComplete", "settings:general.opt.notify_on_task_complete"],
] as const;

const FONT_PREVIEW_FALLBACK = '"Noto Sans SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif';

const PREVIEW_SITE_URL = "https://rikkahub-desktop.pages.dev/";
const PREVIEW_REPO_URL = "https://github.com/yuh-G/rikkahub-desktop";
const PREVIEW_SITE_ENTITY = parseEntityLink(PREVIEW_SITE_URL)!;
const PREVIEW_REPO_ENTITY = parseEntityLink(PREVIEW_REPO_URL)!;

function MessageLinkIconPreview({ showIcon }: { showIcon: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="mt-1.5 inline-block rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-1.5 text-xs leading-relaxed text-[var(--ds-text-primary)]">
      {t("settings:general.opt.link_icon_preview_prefix")}
      <MarkdownEntityLink
        href={PREVIEW_SITE_URL}
        parsed={PREVIEW_SITE_ENTITY}
        childText={PREVIEW_SITE_URL}
        showIcon={showIcon}
        onClick={(event) => event.stopPropagation()}
      >
        {PREVIEW_SITE_URL}
      </MarkdownEntityLink>
      {t("settings:general.opt.link_icon_preview_middle")}
      <MarkdownEntityLink
        href={PREVIEW_REPO_URL}
        parsed={PREVIEW_REPO_ENTITY}
        childText={PREVIEW_REPO_URL}
        showIcon={showIcon}
        onClick={(event) => event.stopPropagation()}
      >
        {PREVIEW_REPO_URL}
      </MarkdownEntityLink>
      {t("settings:general.opt.link_icon_preview_suffix")}
    </div>
  );
}

/** 通用 › 个人资料:头像 + 昵称。分节纵排(标题在上、内容在下),头像点按即换,
 *  昵称行内编辑(显式提交,不走防抖自动保存)。不用 SettingsRow 的左右分栏——
 *  头像行与文字行高差大,左右分栏会把右侧控件顶到行中央、上下错落,右侧也形
 *  不成统一对齐列;纵排让两节共享同一条左基线,标题与内容垂直相邻,读起来顺。 */
export function ProfileSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const display = settings.displaySetting;
  const nickname = textValue(display.userNickname);
  const saveNickname = async (userNickname: string) => {
    try {
      await saveDisplayPatch({ userNickname });
    } catch (error) {
      toast.error(extractErrorMessage(error, t("settings:common.save_failed")));
    }
  };

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.avatar")}>
        <div className="flex items-center gap-4 pt-1">
          <AvatarCropper
            role="user"
            value={display.userAvatar ?? { type: "dummy" }}
            fallbackName={nickname || t("settings:general.nickname")}
            onChange={(avatar: AssistantAvatar) => saveDisplayPatch({ userAvatar: avatar })}
            avatarClassName="size-16"
          />
        </div>
      </SettingsGroup>
      <SettingsGroup title={t("settings:general.nickname")}>
        <div className="pt-1">
          <InlineEditText
            value={nickname}
            placeholder={t("settings:general.nickname_unset")}
            ariaLabel={t("settings:general.nickname")}
            allowEmpty
            className="text-sm"
            onCommit={saveNickname}
          />
        </div>
      </SettingsGroup>
    </SettingsStack>
  );
}

let cachedMinimizeToTray: boolean | null = null;
let cachedTrayAvailable: boolean | null = null;

export async function prefetchMinimizeToTray(): Promise<void> {
  if (!isTauriEnvironment() || (cachedMinimizeToTray !== null && cachedTrayAvailable !== null)) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const [minimized, available] = await Promise.all([
      invoke<boolean>("get_minimize_to_tray"),
      invoke<boolean>("is_tray_available").catch(() => true),
    ]);
    cachedMinimizeToTray = minimized;
    cachedTrayAvailable = available;
  } catch {
    // 桌面壳外的单元测试或早期未就绪环境静默忽略
  }
}

/** 通用 › 应用:对话显示、终端(Bash,仅 Windows)、应用窗口(仅桌面壳)。 */
export function AppSection({ settings }: PageProps) {
  const { t, i18n } = useTranslation();
  const shellPathId = React.useId();
  const languageId = React.useId();
  const display = settings.displaySetting;
  const currentLanguage = (i18n.resolvedLanguage ?? i18n.language).startsWith("zh") ? "zh-CN" : "en-US";

  // --- 关闭时最小化到托盘 —— 仅桌面壳渲染 ---
  // 该设置存在 Rust 侧的 user-config.json(跟数据目录同处),不走后端 API/SSE,
  // 因为窗口关闭的瞬间需要 Rust 直接读到它,而不是等前端回传。
  // 是否桌面壳同步可知,首帧即决定板块在不在;开关真值异步读,读到之前禁用、不显示勾选态
  // (否则关过托盘的用户会先看到 ON 再跳 OFF)。
  const tauri = isTauriEnvironment();
  const [minimizeToTray, setMinimizeToTray] = React.useState<boolean | null>(cachedMinimizeToTray);
  const [trayAvailable, setTrayAvailable] = React.useState<boolean>(cachedTrayAvailable ?? true);
  React.useEffect(() => {
    if (!tauri) return;
    let cancelled = false;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const [value, available] = await Promise.all([
          invoke<boolean>("get_minimize_to_tray"),
          invoke<boolean>("is_tray_available").catch(() => true),
        ]);
        cachedMinimizeToTray = value;
        cachedTrayAvailable = available;
        if (!cancelled) {
          setMinimizeToTray(value);
          setTrayAvailable(available);
        }
      } catch (err) {
        console.warn("[tray] get_minimize_to_tray failed", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tauri]);

  // --- 终端(Bash)路径:仅 Windows 渲染(Linux/Mac 用系统 shell,无此设置) ---
  // shellPath 是机器级绝对路径,存后端 settings(走 SSE 同步);输入框本地受控,
  // 提交(失焦/回车)才 POST。后端校验 .exe + existsSync,失败 toast 并回滚到上次值。
  const [isWindows, setIsWindows] = React.useState(isWindowsPlatform());
  const [shellPath, setShellPath] = React.useState(settings.shellPath ?? "");
  const [shellBusy, setShellBusy] = React.useState(false);
  React.useEffect(() => {
    let cancelled = false;
    void getSystemInfo().then(() => {
      if (!cancelled) setIsWindows(isWindowsPlatform());
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // SSE 推送/外部改动时同步回输入框(用户没在编辑时)。
  React.useEffect(() => {
    setShellPath(settings.shellPath ?? "");
  }, [settings.shellPath]);

  const submitShellPath = async () => {
    const trimmed = shellPath.trim();
    if (trimmed === (settings.shellPath ?? "")) return; // 无变化不打扰
    setShellBusy(true);
    try {
      await api.post("settings/shell-path", { shellPath: trimmed });
      patchSettingsLocal({ shellPath: trimmed });
      toast.success(t("settings:general.shell_recheck_ok"));
    } catch (err) {
      setShellPath(settings.shellPath ?? ""); // 回滚
      toast.error(extractErrorMessage(err, t("settings:general.shell_path_invalid")));
    } finally {
      setShellBusy(false);
    }
  };

  return (
    <SettingsStack>
      <SettingsRows>
        <SettingsRow
          label={t("settings:general.language")}
          description={t("settings:general.language_desc")}
          htmlFor={languageId}
          control={
            <Select value={currentLanguage} onValueChange={(lng) => void i18n.changeLanguage(lng)}>
              <SelectTrigger id={languageId} className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="zh-CN">{t("common:conversation_sidebar.language_zh_cn")}</SelectItem>
                <SelectItem value="en-US">{t("common:conversation_sidebar.language_en_us")}</SelectItem>
              </SelectContent>
            </Select>
          }
        />
      </SettingsRows>

      <SettingsGroup title={t("settings:general.display_title")}>
        <SettingsRows>
          <SettingsSwitchRow
            label={t("settings:general.opt.wide_layout")}
            checked={display.wideLayout === true}
            onCheckedChange={(checked) => patchDisplay({ wideLayout: checked })}
          />
          {DISPLAY_TOGGLES.map(([key, labelKey]) => (
            <SettingsSwitchRow
              key={key}
              label={t(labelKey)}
              checked={display[key] !== false}
              onCheckedChange={(checked) => patchDisplay({ [key]: checked })}
            />
          ))}
          <SettingsSwitchRow
            label={t("settings:general.opt.show_message_link_icons")}
            description={<MessageLinkIconPreview showIcon={display.showMessageLinkIcons !== false} />}
            checked={display.showMessageLinkIcons !== false}
            onCheckedChange={(checked) => patchDisplay({ showMessageLinkIcons: checked })}
          />
        </SettingsRows>
      </SettingsGroup>

      {isWindows && (
        <SettingsGroup
          title={t("settings:general.shell_title")}
          description={t("settings:general.shell_path_hint")}
          fields
        >
          <SettingsField label={t("settings:general.shell_path")} htmlFor={shellPathId}>
            <div className="flex items-center gap-2">
              <Input
                id={shellPathId}
                value={shellPath}
                disabled={shellBusy}
                placeholder={t("settings:general.shell_path_placeholder")}
                className="flex-1 font-mono text-xs"
                onChange={(event) => setShellPath(event.target.value)}
                onBlur={() => void submitShellPath()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void submitShellPath();
                }}
              />
              <Button
                type="button"
                variant="tertiary"
                size="compact"
                className="shrink-0"
                disabled={shellBusy}
                onClick={() => void submitShellPath()}
              >
                {t("settings:general.shell_recheck")}
              </Button>
            </div>
          </SettingsField>
        </SettingsGroup>
      )}

      {tauri && (
        <SettingsGroup title={t("settings:general.tray_title")} description={t("settings:general.tray_desc")}>
          <SettingsRows>
            <SettingsSwitchRow
              label={t("settings:general.minimize_to_tray")}
              description={
                trayAvailable
                  ? t("settings:general.minimize_to_tray_hint")
                  : t("settings:general.tray_unavailable_hint")
              }
              checked={trayAvailable && minimizeToTray === true}
              disabled={!trayAvailable || minimizeToTray === null}
              onCheckedChange={async (checked) => {
                // 乐观更新:先改 UI,失败回滚。invoke 走 Tauri command 写 user-config.json。
                const prev = minimizeToTray;
                cachedMinimizeToTray = checked;
                setMinimizeToTray(checked);
                try {
                  const { invoke } = await import("@tauri-apps/api/core");
                  await invoke("set_minimize_to_tray", { enabled: checked });
                } catch (err) {
                  cachedMinimizeToTray = prev;
                  setMinimizeToTray(prev);
                  toast.error(t("settings:common.save_failed"));
                  console.warn("[tray] set_minimize_to_tray failed", err);
                }
              }}
            />
          </SettingsRows>
        </SettingsGroup>
      )}
    </SettingsStack>
  );
}

/** 个性化 › 外观:主题与配色 + 字体与字号。 */
export function AppearanceSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const display = settings.displaySetting;
  const {
    theme,
    setTheme,
    colorTheme,
    setColorTheme,
    userThemes,
    addUserTheme,
    updateUserTheme,
    deleteUserTheme,
  } = useTheme();
  const resolvedThemeMode = useResolvedThemeMode();

  const [themeEditor, setThemeEditor] = React.useState<{
    open: boolean;
    mode: "create" | "edit";
    editing: UserTheme | null;
  }>({
    open: false,
    mode: "create",
    editing: null,
  });

  const themeModeItems = React.useMemo<SegmentedItem<ThemeMode>[]>(
    () => [
      {
        value: "light",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <Sun className="size-3.5" />
            <span>{t("conversation_sidebar.theme_light")}</span>
          </span>
        ),
      },
      {
        value: "dark",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <Moon className="size-3.5" />
            <span>{t("conversation_sidebar.theme_dark")}</span>
          </span>
        ),
      },
      {
        value: "system",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <Monitor className="size-3.5" />
            <span>{t("conversation_sidebar.theme_system")}</span>
          </span>
        ),
      },
    ],
    [t],
  );

  const handleThemeEditorSave = React.useCallback(
    ({ name, css }: { name: string; css: CustomThemeCss }) => {
      if (themeEditor.mode === "edit" && themeEditor.editing) {
        updateUserTheme(themeEditor.editing.id, { name, css });
        toast.success(t("conversation_sidebar.theme_updated"));
      } else {
        const created = addUserTheme({ name, css });
        setColorTheme(created.id);
        toast.success(t("conversation_sidebar.theme_created"));
      }
    },
    [addUserTheme, setColorTheme, t, themeEditor.editing, themeEditor.mode, updateUserTheme],
  );

  const handleDeleteUserTheme = React.useCallback(
    (id: string) => {
      const target = userThemes.find((ut) => ut.id === id);
      const wasActive = colorTheme === id;
      deleteUserTheme(id);
      toast.success(t("conversation_sidebar.theme_deleted"), {
        action: target
          ? {
              label: t("conversation_sidebar.undo"),
              onClick: () => {
                const restored = addUserTheme({ name: target.name, css: target.css });
                if (wasActive) setColorTheme(restored.id);
              },
            }
          : undefined,
      });
    },
    [addUserTheme, colorTheme, deleteUserTheme, setColorTheme, t, userThemes],
  );

  // 界面字号滑块的本地镜像值。受控 Slider 的 value 若等 POST→SSE 往返才更新,松手时 thumb 会
  // 被旧 value 弹回(用户体验为"拖过去又弹回来")。改用:onValueChange 只动本地(立即跟随),
  // onValueCommit(松手)才提交后端。display 变化时(重置按钮 / SSE 推送 / Ctrl+滚轮)同步回本地。
  const uiFontSizeValue = display.uiFontSize ?? 1;
  const [uiFontSlider, setUiFontSlider] = React.useState(uiFontSizeValue);
  React.useEffect(() => {
    setUiFontSlider(uiFontSizeValue);
  }, [uiFontSizeValue]);

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.theme_title")} fields>
        <SettingsField label={t("settings:general.theme_mode")}>
          <div>
            <SegmentedControl
              aria-label={t("settings:general.theme_mode")}
              items={themeModeItems}
              value={theme}
              onChange={setTheme}
            />
          </div>
        </SettingsField>

        <SettingsField
          label={t("settings:general.theme_color")}
          trailing={
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={() => setThemeEditor({ open: true, mode: "create", editing: null })}
            >
              <Plus className="size-3.5" />
              <span>{t("conversation_sidebar.new_custom_theme")}</span>
            </Button>
          }
        >
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {BUILTIN_COLOR_THEME_CATALOG.map((option) => {
              const selected = option.id === colorTheme;
              const swatch = option.preview[resolvedThemeMode];
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setColorTheme(option.id)}
                  className={cn(
                    "group flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-[background-color,box-shadow] duration-150",
                    selected
                      ? "bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)]"
                      : "bg-[var(--ds-on-surface)]/55 hover:bg-[var(--ds-on-surface)]",
                  )}
                >
                  <ThemeSwatchCircle
                    bg={swatch.bg}
                    accent={swatch.accent}
                    size="md"
                    className="transition-transform duration-(--ds-duration-base) ease-(--ds-ease-spring) group-hover:scale-105 group-active:scale-95"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[0.8125rem] font-medium leading-tight text-[var(--ds-text-primary)]">
                      {t(`conversation_sidebar.${option.labelKey}`)}
                    </div>
                    <div className="mt-0.5 truncate text-[0.6875rem] leading-tight text-[var(--ds-text-secondary)]">
                      {t(`conversation_sidebar.${option.descKey}`)}
                    </div>
                  </div>
                  <Check
                    className={cn(
                      "size-4 shrink-0 text-[var(--ds-accent)] transition-opacity",
                      selected ? "opacity-100" : "opacity-0",
                    )}
                  />
                </button>
              );
            })}

            {userThemes.map((ut) => {
              const selected = ut.id === colorTheme;
              return (
                <div
                  key={ut.id}
                  className={cn(
                    "group relative flex items-center gap-3 rounded-xl px-3 py-2.5 transition-[background-color,box-shadow] duration-150",
                    selected
                      ? "bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)]"
                      : "bg-[var(--ds-on-surface)]/55 hover:bg-[var(--ds-on-surface)]",
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setColorTheme(ut.id)}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  >
                    <span
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--ds-on-surface)] text-[var(--ds-icon)]"
                    >
                      <Palette className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[0.8125rem] font-medium leading-tight text-[var(--ds-text-primary)]">
                        {ut.name}
                      </div>
                      <div className="mt-0.5 truncate text-[0.6875rem] leading-tight text-[var(--ds-text-secondary)]">
                        {t("conversation_sidebar.user_themes")}
                      </div>
                    </div>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      className="rounded-md p-1 text-[var(--ds-icon)] opacity-0 transition-opacity hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] group-hover:opacity-100 focus-visible:opacity-100"
                      title={t("conversation_sidebar.edit_theme")}
                      aria-label={t("conversation_sidebar.edit_theme")}
                      onClick={() => setThemeEditor({ open: true, mode: "edit", editing: ut })}
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      className="rounded-md p-1 text-[var(--ds-icon)] opacity-0 transition-opacity hover:bg-[var(--ds-on-surface)] hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                      title={t("conversation_sidebar.delete_theme")}
                      aria-label={t("conversation_sidebar.delete_theme")}
                      onClick={() => handleDeleteUserTheme(ut.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                    <Check
                      className={cn(
                        "size-4 shrink-0 text-[var(--ds-accent)] transition-opacity",
                        selected ? "opacity-100" : "opacity-0",
                      )}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </SettingsField>

        <SettingsField label={t("settings:general.wallpaper_label")}>
          <WallpaperSettingsPanel />
        </SettingsField>
      </SettingsGroup>

      <CustomThemeDialog
        open={themeEditor.open}
        onOpenChange={(open) => setThemeEditor((prev) => ({ ...prev, open }))}
        mode={themeEditor.mode}
        editing={themeEditor.editing}
        onSave={handleThemeEditorSave}
      />

      <SettingsGroup title={t("settings:general.font_title")} fields>
        <div className="grid gap-5 md:grid-cols-2">
          <FontPickerPair
            label={t("settings:general.ui_font")}
            enValue={textValue(display.uiFontFamily)}
            cjkValue={textValue(display.uiFontFamilyCjk)}
            fallbackFamily={FONT_PREVIEW_FALLBACK}
            cjkOverrideFamily={UI_CJK_OVERRIDE_FAMILY}
            onChangeEn={(value, family) => patchDisplay({ uiFontFamily: value, uiFontFamilyCss: family })}
            onChangeCjk={(value, family) => patchDisplay({ uiFontFamilyCjk: value, uiFontFamilyCjkCss: family })}
          />
          {/* 预览兜底固定为默认链,不跟随界面字体——否则改界面字体时对话预览块跟着变,
              用户会误以为两个设置联动(内测反馈)。未设对话字体时实际聊天区仍继承界面字体。 */}
          <FontPickerPair
            label={t("settings:general.chat_font")}
            enValue={textValue(display.chatFontFamily)}
            cjkValue={textValue(display.chatFontFamilyCjk)}
            fallbackFamily={FONT_PREVIEW_FALLBACK}
            cjkOverrideFamily={CHAT_CJK_OVERRIDE_FAMILY}
            onChangeEn={(value, family) => patchDisplay({ chatFontFamily: value, chatFontFamilyCss: family })}
            onChangeCjk={(value, family) =>
              patchDisplay({ chatFontFamilyCjk: value, chatFontFamilyCjkCss: family })
            }
          />
        </div>
        <SettingsField
          label={t("settings:general.ui_font_size")}
          hint={t("settings:general.ui_font_size_hint")}
          trailing={
            <>
              <span className="text-xs tabular-nums text-[var(--ds-text-secondary)]">
                {Math.round(uiFontSlider * 100)}%
              </span>
              <Button
                type="button"
                variant="ghost"
                size="compact"
                disabled={(display.uiFontSize ?? null) === null}
                onClick={() => patchDisplay({ uiFontSize: null })}
              >
                {t("settings:general.reset")}
              </Button>
            </>
          }
        >
          <Slider
            value={[uiFontSlider]}
            min={0.85}
            max={1.8}
            step={0.01}
            formatValue={(v) => `${Math.round(v * 100)}%`}
            aria-label={t("settings:general.ui_font_size")}
            onValueChange={(value) => setUiFontSlider(value[0])}
            onValueCommit={(value) => {
              const next = value[0];
              // 1.00 视为"默认",存 null 以保持根字号完全等同于浏览器默认,
              // 避免任何浮点误差引入的默认态视觉偏差。
              const normalized = Math.abs(next - 1) < 0.001 ? null : Number(next.toFixed(2));
              patchDisplay({ uiFontSize: normalized });
            }}
          />
        </SettingsField>
      </SettingsGroup>
    </SettingsStack>
  );
}

/** 个性化 › 快捷键:发送快捷键 + 快捷键表。 */
export function ShortcutsSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const currentSendMode = resolveSendShortcutMode(settings.displaySetting);
  return (
    <KeybindingSettings
      leading={
        <SettingsRow
          label={t("settings:general.opt.send_on_enter")}
          description={t("settings:hotkeys.send_on_enter_desc", {
            mod: formatSendShortcutLabel("mod_enter"),
          })}
          htmlFor="send-shortcut-mode"
          control={
            <Select
              value={currentSendMode}
              onValueChange={(value) => {
                if (!SEND_SHORTCUT_MODES.includes(value as SendShortcutMode)) return;
                patchDisplay(toSendShortcutDisplayPatch(value as SendShortcutMode));
              }}
            >
              <SelectTrigger id="send-shortcut-mode" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SEND_SHORTCUT_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {formatSendShortcutLabel(mode)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      }
    />
  );
}
