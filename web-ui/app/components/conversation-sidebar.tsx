import * as React from "react";

import dayjs from "dayjs";
import type { TFunction } from "i18next";
import { toast } from "sonner";
import {
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  MoreHorizontal,
  MoveRight,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { Link } from "react-router";
import { SettingsLink } from "~/components/settings/settings-link";
import { useIsDesktop } from "~/hooks/use-mobile";
import { useTranslation } from "react-i18next";

import { InfiniteScrollArea } from "~/components/extended/infinite-scroll-area";
import { AvatarCropper } from "~/components/avatar-cropper";
import { RenameConversationDialog } from "~/components/rename-conversation-dialog";
import { WallpaperSettingsDialog } from "~/components/wallpaper-settings";
import {
  ChecklistSelectIcon,
  ChromaticLensIcon,
  ComposeNewIcon,
  HairlinePlusIcon,
  ImageCanvasIcon,
  MoonCrescentIcon,
  SelectionBoxIcon,
  SettingsHexNutIcon,
  SignOutPortalIcon,
  SunMicroRayIcon,
} from "~/components/ui/app-icons";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuConfirmItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { PickerErrorAlert } from "~/components/input/picker-error-alert";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
} from "~/components/ui/sidebar";
import { UIAvatar } from "~/components/ui/ui-avatar";
import {
  BUILTIN_COLOR_THEME_CATALOG,
  ThemeSwatchCircle,
  useActiveWallpaperMode,
  useResolvedThemeMode,
  useTheme,
  type CustomThemeCss,
  type UserTheme,
} from "~/components/theme-provider";
import { ConversationSearchButton } from "~/components/conversation-search-button";
import { CustomThemeDialog } from "~/components/custom-theme-dialog";
import { getAssistantDisplayName } from "~/lib/display";
import { cn, scrollBehavior } from "~/lib/utils";
import { conversationTitleOrEmpty } from "~/lib/display";
import { saveDisplayPatch } from "~/lib/settings-patch";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { clearWebAuthToken } from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { useConversationEngineStatus } from "~/stores/conversation-store";
import { warmConversationStream } from "~/stores/conversation-stream";
import { useImageStudioStore } from "~/stores/image-studio-store";
import api from "~/services/api";
import type { AssistantAvatar, AssistantProfile, AssistantTag, ConversationListDto } from "~/types";

type ConversationListItem =
  | { type: "pinned-header" }
  | { type: "date-header"; date: string; label: string }
  | { type: "item"; conversation: ConversationListDto };

function getDateLabel(date: dayjs.Dayjs, t: TFunction): string {
  const today = dayjs().startOf("day");
  const yesterday = today.subtract(1, "day");

  if (date.isSame(today, "day")) return t("conversation_sidebar.today");
  if (date.isSame(yesterday, "day")) return t("conversation_sidebar.yesterday");

  const native = date.toDate();
  const sameYear = date.year() === today.year();
  const formatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  return formatter.format(native);
}

function groupConversations(
  conversations: ConversationListDto[],
  t: TFunction,
): ConversationListItem[] {
  const items: ConversationListItem[] = [];
  const pinned = conversations.filter((c) => c.isPinned);
  const unpinned = conversations.filter((c) => !c.isPinned);

  if (pinned.length > 0) {
    items.push({ type: "pinned-header" });
    for (const c of pinned) {
      items.push({ type: "item", conversation: c });
    }
  }

  let lastDate: string | null = null;
  for (const c of unpinned) {
    const date = dayjs(c.updateAt).startOf("day");
    const dateKey = date.format("YYYY-MM-DD");
    if (dateKey !== lastDate) {
      items.push({ type: "date-header", date: dateKey, label: getDateLabel(date, t) });
      lastDate = dateKey;
    }
    items.push({ type: "item", conversation: c });
  }

  return items;
}

export type SidebarProfileSubtitleSpec =
  | { mode: "none" }
  | { mode: "status"; text: string; tone?: "idle" | "running" | "warning" }
  | { mode: "bio"; bio?: string | null }
  | { mode: "calendar"; date?: Date; locale?: string };

export interface ResolvedSidebarProfileSubtitle {
  text: string;
  tone?: "idle" | "running" | "warning";
  tabular?: boolean;
}

export function resolveSidebarProfileSubtitle(
  spec: SidebarProfileSubtitleSpec | undefined,
  defaultLocale?: string,
): ResolvedSidebarProfileSubtitle | null {
  if (!spec || spec.mode === "none") return null;
  if (spec.mode === "status") {
    const trimmed = spec.text.trim();
    return trimmed ? { text: trimmed, tone: spec.tone ?? "idle" } : null;
  }
  if (spec.mode === "bio") {
    const trimmed = spec.bio?.trim() ?? "";
    return trimmed ? { text: trimmed } : null;
  }
  if (spec.mode === "calendar") {
    const target = spec.date ?? new Date();
    const locale = spec.locale || defaultLocale || undefined;
    const datePart = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    }).format(target);
    const weekdayPart = new Intl.DateTimeFormat(locale, {
      weekday: "short",
    }).format(target);
    return { text: `${datePart} · ${weekdayPart}`, tabular: true };
  }
  return null;
}

export interface ConversationSidebarProps {
  conversations: ConversationListDto[];
  activeId: string | null;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  userName: string;
  userAvatar?: AssistantAvatar | null;
  /** 用户头像下方副标题插槽(默认 mode:"none" 采用 U-A 单行纯粹极简;预留 status / bio / calendar 零侵入扩展)。 */
  profileSubtitle?: SidebarProfileSubtitleSpec;
  assistants: AssistantProfile[];
  assistantTags: AssistantTag[];
  currentAssistantId: string | null;
  onSelect: (id: string, messageId?: string) => void;
  onAssistantChange: (assistantId: string) => Promise<void>;
  onPin?: (id: string) => Promise<void>;
  onRegenerateTitle?: (id: string) => Promise<void>;
  onMoveToAssistant?: (id: string, assistantId: string) => Promise<void>;
  onUpdateTitle?: (id: string, title: string) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  onDeleteMany?: (ids: string[]) => Promise<void>;
  onCreateConversation?: () => void;
  webAuthEnabled?: boolean;
}

interface ConversationListRowProps {
  conversation: ConversationListDto;
  isActive: boolean;
  assistants: AssistantProfile[];
  onSelect: (id: string, messageId?: string) => void;
  onPin?: (id: string) => Promise<void>;
  onRegenerateTitle?: (id: string) => Promise<void>;
  onMoveToAssistant?: (id: string, assistantId: string) => Promise<void>;
  onUpdateTitle?: (id: string, title: string) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
}

const ConversationListRow = React.memo(
  ({
    conversation,
    isActive,
    assistants,
    onSelect,
    onPin,
    onRegenerateTitle,
    onMoveToAssistant,
    onUpdateTitle,
    onDelete,
    selectionMode = false,
    selected = false,
    onToggleSelect,
  }: ConversationListRowProps) => {
    const { t } = useTranslation();
    const [menuOpen, setMenuOpen] = React.useState(false);
    const actionRef = React.useRef<HTMLButtonElement>(null);
    const [pendingAction, setPendingAction] = React.useState<string | null>(null);
    const [renameOpen, setRenameOpen] = React.useState(false);
    const [renameEverOpened, setRenameEverOpened] = React.useState(false);
    // 域4-1(交互审查 2A):生成中绿点升级为双态——琥珀=有工具审批在等待用户裁决,
    // 仍归"生成中"语义(approval 等待期间 isGenerating 保持 true),故琥珀取代而非并列。
    // 窄选择器订阅本行会话的瞬态状态,压缩/重试/审批帧跳变才重渲染本行。
    const engineStatus = useConversationEngineStatus(conversation.id);
    const awaitingApproval = engineStatus?.phase === "awaiting_approval";
    const waitingLabel = engineStatus?.dialog ? "conversation_sidebar.awaiting_answer" : "conversation_sidebar.awaiting_approval";

    const moveTargets = React.useMemo(
      () => assistants.filter((assistant) => assistant.id !== conversation.assistantId),
      [assistants, conversation.assistantId],
    );

    const hasMenuAction = Boolean(
      onPin || onRegenerateTitle || onMoveToAssistant || onUpdateTitle || onDelete,
    );

    const runAction = React.useCallback(
      async (
        actionId: string,
        action: () => Promise<void>,
        messages?: { success?: string; error?: string },
      ) => {
        setPendingAction(actionId);
        const loadingToastId =
          actionId === "regenerate-title"
            ? toast.loading(t("conversation_sidebar.regenerate_title_loading"))
            : undefined;
        try {
          await action();
          setMenuOpen(false);
          if (loadingToastId) toast.dismiss(loadingToastId);
          if (messages?.success) {
            toast.success(messages.success);
          }
        } catch (error) {
          console.error("Conversation action failed", error);
          if (loadingToastId) toast.dismiss(loadingToastId);
          toast.error(
            error instanceof Error
              ? error.message
              : (messages?.error ?? t("conversation_sidebar.action_failed_retry")),
          );
        } finally {
          setPendingAction(null);
        }
      },
      [t],
    );
    const isDesktop = useIsDesktop();
    const [moveDrilled, setMoveDrilled] = React.useState(false);

    return (
      <SidebarMenuItem hasAction={hasMenuAction && !selectionMode}>
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) setMoveDrilled(false);
            // 菜单关闭时 Radix 把焦点还给「⋯」钮:鼠标点按留下的 :focus 会让 focus-within
            // 常显类滞留(菜单已关「⋯」仍常显)。收回鼠标焦点,键盘焦点(:focus-visible)不动。
            if (!open && actionRef.current?.matches(":focus:not(:focus-visible)")) {
              actionRef.current.blur();
            }
          }}
        >
          <SidebarMenuButton
            isActive={isActive}
            onPointerDown={(event) => {
              if (event.button === 0 && !isActive && !selectionMode) {
                warmConversationStream(conversation.id);
              }
            }}
            onClick={() => {
              if (selectionMode) {
                onToggleSelect?.(conversation.id);
                return;
              }
              onSelect(conversation.id);
            }}
            onContextMenu={(event) => {
              if (!hasMenuAction) return;
              event.preventDefault();
              setMenuOpen(true);
            }}
          >
            <span className="flex w-full items-center gap-2">
              {selectionMode && (
                <span className="rikkahub-animate-scale-in shrink-0 text-primary">
                  <SelectionBoxIcon
                    key={selected ? "checked" : "unchecked"}
                    checked={selected}
                    className={cn("size-4", selected && "rikkahub-icon-in")}
                  />
                </span>
              )}
              <span className="flex-1 truncate">
                {conversationTitleOrEmpty(conversation.title) || t("conversation_sidebar.unnamed_conversation")}
              </span>
              {conversation.isPinned && <Pin className="size-3 text-primary" aria-hidden />}
              {conversation.isGenerating && (
                <span
                  className={cn(
                    "inline-block size-2 rounded-full",
                    awaitingApproval ? "animate-pulse bg-warning" : "bg-success",
                  )}
                  aria-label={t(awaitingApproval ? waitingLabel : "conversation_sidebar.generating")}
                  title={t(awaitingApproval ? waitingLabel : "conversation_sidebar.generating")}
                />
              )}
            </span>
          </SidebarMenuButton>

          {hasMenuAction && !selectionMode && (
            <>
              <DropdownMenuTrigger asChild>
                <SidebarMenuAction
                  ref={actionRef}
                  showOnHover
                  aria-label={t("conversation_sidebar.conversation_actions")}
                  disabled={pendingAction !== null}
                  onClick={(event) => {
                    event.stopPropagation();
                  }}
                >
                  <MoreHorizontal className="size-4" />
                </SidebarMenuAction>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side={isDesktop ? "right" : "bottom"}
                align={isDesktop ? "start" : "end"}
                className={isDesktop ? "w-48" : "w-52"}
              >
                {!isDesktop && moveDrilled && onMoveToAssistant ? (
                  <>
                    <DropdownMenuItem
                      onSelect={(event) => {
                        event.preventDefault();
                        setMoveDrilled(false);
                      }}
                      className="font-medium text-[var(--ds-text-secondary)]"
                    >
                      <ChevronLeft className="size-4" />
                      <span className="min-w-0 flex-1 truncate">
                        {t("conversation_sidebar.move_to_assistant")}
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {moveTargets.length === 0 ? (
                      <DropdownMenuItem disabled>
                        {t("conversation_sidebar.no_available_assistants")}
                      </DropdownMenuItem>
                    ) : (
                      moveTargets.map((assistant) => (
                        <DropdownMenuItem
                          key={assistant.id}
                          disabled={pendingAction !== null}
                          onSelect={(event) => {
                            event.preventDefault();
                            void runAction(
                              `move:${assistant.id}`,
                              async () => {
                                await onMoveToAssistant(conversation.id, assistant.id);
                              },
                              {
                                success: t("conversation_sidebar.moved_to_assistant", {
                                  assistant: getAssistantDisplayName(assistant.name),
                                }),
                                error: t("conversation_sidebar.move_conversation_failed"),
                              },
                            );
                          }}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {getAssistantDisplayName(assistant.name)}
                          </span>
                        </DropdownMenuItem>
                      ))
                    )}
                  </>
                ) : (
                  <>
                {onPin && (
                  <DropdownMenuItem
                    disabled={pendingAction !== null}
                    onSelect={(event) => {
                      event.preventDefault();
                      void runAction(
                        "pin",
                        async () => {
                          await onPin(conversation.id);
                        },
                        {
                          success: conversation.isPinned
                            ? t("conversation_sidebar.unpin_success")
                            : t("conversation_sidebar.pin_success"),
                          error: conversation.isPinned
                            ? t("conversation_sidebar.unpin_failed")
                            : t("conversation_sidebar.pin_failed"),
                        },
                      );
                    }}
                  >
                    {conversation.isPinned ? (
                      <PinOff className="size-4" />
                    ) : (
                      <Pin className="size-4" />
                    )}
                    <span>
                      {conversation.isPinned
                        ? t("conversation_sidebar.unpin")
                        : t("conversation_sidebar.pin")}
                    </span>
                  </DropdownMenuItem>
                )}

                {onRegenerateTitle && (
                  <DropdownMenuItem
                    disabled={pendingAction !== null}
                    onSelect={(event) => {
                      event.preventDefault();
                      void runAction(
                        "regenerate-title",
                        async () => {
                          await onRegenerateTitle(conversation.id);
                        },
                        {
                          success: t("conversation_sidebar.regenerate_title_success"),
                          error: t("conversation_sidebar.regenerate_title_failed"),
                        },
                      );
                    }}
                  >
                    <RefreshCw
                      className={cn(
                        "size-4",
                        pendingAction === "regenerate-title" && "animate-spin",
                      )}
                    />
                    <span>{t("conversation_sidebar.regenerate_title")}</span>
                  </DropdownMenuItem>
                )}

                {onUpdateTitle && (
                  <DropdownMenuItem
                    disabled={pendingAction !== null}
                    onSelect={(event) => {
                      event.preventDefault();
                      setMenuOpen(false);
                      setRenameEverOpened(true);
                      setRenameOpen(true);
                    }}
                  >
                    <Pencil className="size-4" />
                    <span>{t("conversation_sidebar.edit_title")}</span>
                  </DropdownMenuItem>
                )}

                {onMoveToAssistant &&
                  (isDesktop ? (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger
                        disabled={pendingAction !== null || moveTargets.length === 0}
                      >
                        <MoveRight className="size-4" />
                        <span>{t("conversation_sidebar.move_to_assistant")}</span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent>
                        {moveTargets.length === 0 ? (
                          <DropdownMenuItem disabled>
                            {t("conversation_sidebar.no_available_assistants")}
                          </DropdownMenuItem>
                        ) : (
                          moveTargets.map((assistant) => (
                            <DropdownMenuItem
                              key={assistant.id}
                              disabled={pendingAction !== null}
                              onSelect={(event) => {
                                event.preventDefault();
                                void runAction(
                                  `move:${assistant.id}`,
                                  async () => {
                                    await onMoveToAssistant(conversation.id, assistant.id);
                                  },
                                  {
                                    success: t("conversation_sidebar.moved_to_assistant", {
                                      assistant: getAssistantDisplayName(assistant.name),
                                    }),
                                    error: t("conversation_sidebar.move_conversation_failed"),
                                  },
                                );
                              }}
                            >
                              {getAssistantDisplayName(assistant.name)}
                            </DropdownMenuItem>
                          ))
                        )}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : (
                    <DropdownMenuItem
                      disabled={pendingAction !== null || moveTargets.length === 0}
                      onSelect={(event) => {
                        event.preventDefault();
                        setMoveDrilled(true);
                      }}
                    >
                      <MoveRight className="size-4" />
                      <span className="min-w-0 flex-1 truncate">
                        {t("conversation_sidebar.move_to_assistant")}
                      </span>
                      <ChevronRight className="ml-auto size-3.5 shrink-0 opacity-60" />
                    </DropdownMenuItem>
                  ))}

                {onDelete && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuConfirmItem
                      disabled={pendingAction !== null}
                      icon={<Trash2 className="size-4" />}
                      label={t("conversation_sidebar.delete_conversation")}
                      confirmLabel={t("conversation_sidebar.confirm_delete")}
                      onConfirm={() => {
                        void runAction(
                          "delete",
                          async () => {
                            await onDelete(conversation.id);
                          },
                          {
                            success: t("conversation_sidebar.delete_success"),
                            error: t("conversation_sidebar.delete_failed"),
                          },
                        );
                      }}
                    />
                  </>
                )}
                  </>
                )}
              </DropdownMenuContent>
            </>
          )}
        </DropdownMenu>
        {onUpdateTitle && (renameOpen || renameEverOpened) ? (
          <RenameConversationDialog
            open={renameOpen}
            onOpenChange={setRenameOpen}
            currentTitle={conversationTitleOrEmpty(conversation.title)}
            onConfirm={(nextTitle) => {
              if (!onUpdateTitle) return;
              void runAction(
                "update-title",
                async () => {
                  await onUpdateTitle(conversation.id, nextTitle);
                },
                {
                  success: t("conversation_sidebar.title_updated"),
                  error: t("conversation_sidebar.title_update_failed"),
                },
              );
            }}
          />
        ) : null}
      </SidebarMenuItem>
    );
  },
);

// 明暗切换(前端重构A1):自主副标题卡迁入侧栏底部,与主题色入口相邻。
export function ThemeModeToggle() {
  const { setTheme } = useTheme();
  const resolvedThemeMode = useResolvedThemeMode();
  const { t } = useTranslation("page");
  const isDark = resolvedThemeMode === "dark";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
      onClick={() => {
        setTheme(isDark ? "light" : "dark");
      }}
      aria-label={
        isDark ? t("conversations.theme_toggle.to_light") : t("conversations.theme_toggle.to_dark")
      }
      title={
        isDark ? t("conversations.theme_toggle.to_light") : t("conversations.theme_toggle.to_dark")
      }
    >
      {isDark ? (
        <MoonCrescentIcon key="moon" className="rikkahub-icon-in size-4" />
      ) : (
        <SunMicroRayIcon key="sun" className="rikkahub-icon-in size-4" />
      )}
    </Button>
  );
}

/**
 * 主题色与自定义壁纸同源菜单（主对话侧栏与图像创作工作台共用）：
 * 内置配色、用户自定义配色新建/编辑/删除与自定义壁纸弹窗全部单源收敛。
 */
export function ThemePaletteMenu({
  align = "end",
  triggerClassName,
}: {
  align?: "start" | "center" | "end";
  triggerClassName?: string;
} = {}) {
  const { t } = useTranslation();
  const {
    colorTheme,
    setColorTheme,
    userThemes,
    addUserTheme,
    updateUserTheme,
    deleteUserTheme,
  } = useTheme();
  const resolvedThemeMode = useResolvedThemeMode();
  const activeWallpaperMode = useActiveWallpaperMode();

  const [themeMenuOpen, setThemeMenuOpen] = React.useState(false);
  const [wallpaperDialogOpen, setWallpaperDialogOpen] = React.useState(false);
  const [themeEditor, setThemeEditor] = React.useState<{
    open: boolean;
    mode: "create" | "edit";
    editing: UserTheme | null;
  }>({ open: false, mode: "create", editing: null });

  const currentColorThemeOption = BUILTIN_COLOR_THEME_CATALOG.find(
    (option) => option.id === colorTheme,
  );
  const currentColorLabel = currentColorThemeOption
    ? t(`conversation_sidebar.${currentColorThemeOption.labelKey}`)
    : (userThemes.find((ut) => ut.id === colorTheme)?.name ??
      t("conversation_sidebar.color_default"));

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
    [addUserTheme, setColorTheme, themeEditor.editing, themeEditor.mode, updateUserTheme, t],
  );

  const openCreateTheme = React.useCallback(() => {
    setThemeEditor({ open: true, mode: "create", editing: null });
  }, []);

  const openEditTheme = React.useCallback((userTheme: UserTheme) => {
    setThemeEditor({ open: true, mode: "edit", editing: userTheme });
  }, []);

  const handleDeleteTheme = React.useCallback(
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

  return (
    <>
      <CustomThemeDialog
        open={themeEditor.open}
        onOpenChange={(open) => setThemeEditor((prev) => ({ ...prev, open }))}
        mode={themeEditor.mode}
        editing={themeEditor.editing}
        onSave={handleThemeEditorSave}
      />

      <WallpaperSettingsDialog
        open={wallpaperDialogOpen}
        onOpenChange={setWallpaperDialogOpen}
      />

      <DropdownMenu modal={false} open={themeMenuOpen} onOpenChange={setThemeMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(
              "text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]",
              triggerClassName,
            )}
            type="button"
            aria-label={t("conversation_sidebar.theme_color_label", {
              label: currentColorLabel,
            })}
            title={t("conversation_sidebar.theme_color_label", {
              label: currentColorLabel,
            })}
          >
            <ChromaticLensIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-56" side="top" align={align}>
          <DropdownMenuLabel>{t("conversation_sidebar.theme_color")}</DropdownMenuLabel>
          {BUILTIN_COLOR_THEME_CATALOG.map((option) => {
            const selected = option.id === colorTheme;
            const swatch = option.preview[resolvedThemeMode];
            return (
              <DropdownMenuItem
                key={option.id}
                onSelect={() => {
                  setColorTheme(option.id);
                }}
              >
                <ThemeSwatchCircle bg={swatch.bg} accent={swatch.accent} size="sm" />
                <span className="flex-1 truncate">
                  {t(`conversation_sidebar.${option.labelKey}`)}
                </span>
                <Check className={selected ? "size-4 text-[var(--ds-accent)]" : "size-4 opacity-0"} />
              </DropdownMenuItem>
            );
          })}

          {userThemes.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t("conversation_sidebar.user_themes")}</DropdownMenuLabel>
              {userThemes.map((ut) => {
                const selected = ut.id === colorTheme;
                return (
                  <div
                    key={ut.id}
                    role="menuitem"
                    tabIndex={-1}
                    data-active={selected || undefined}
                    className="ds-menu-item group relative outline-none"
                    onClick={() => {
                      setColorTheme(ut.id);
                      setThemeMenuOpen(false);
                    }}
                  >
                    <span className="flex-1 truncate">{ut.name}</span>
                    <Check className={selected ? "size-4 !text-current" : "size-4 opacity-0"} />
                    <span className="absolute right-1.5 flex items-center gap-0.5 rounded-[8px] bg-[var(--ds-menu-bg)] px-1 opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        className="rounded p-1 text-muted-foreground hover:text-foreground"
                        title={t("conversation_sidebar.edit_theme")}
                        onClick={(event) => {
                          event.stopPropagation();
                          setThemeMenuOpen(false);
                          openEditTheme(ut);
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        className="rounded p-1 text-muted-foreground hover:text-destructive"
                        title={t("conversation_sidebar.delete_theme")}
                        onClick={(event) => {
                          event.stopPropagation();
                          setThemeMenuOpen(false);
                          handleDeleteTheme(ut.id);
                        }}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </span>
                  </div>
                );
              })}
            </>
          ) : null}

          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={openCreateTheme}>
            <HairlinePlusIcon className="size-4" />
            <span>{t("conversation_sidebar.new_custom_theme")}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setWallpaperDialogOpen(true)}>
            <ImageCanvasIcon className="size-4" />
            <span className="flex-1 truncate">{t("conversation_sidebar.custom_wallpaper")}</span>
            {activeWallpaperMode ? (
              <span className="size-1.5 shrink-0 rounded-full bg-[var(--ds-brand-primary)]" />
            ) : null}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

export const ConversationSidebar = React.memo(
  ({
    conversations,
    activeId,
    loading,
    error,
    hasMore,
    loadMore,
    userName,
    userAvatar,
    profileSubtitle,
    assistants,
    assistantTags,
    currentAssistantId,
    onSelect,
    onAssistantChange,
    onPin,
    onRegenerateTitle,
    onMoveToAssistant,
    onUpdateTitle,
    onDelete,
    onDeleteMany,
    onCreateConversation,
    webAuthEnabled = false,
  }: ConversationSidebarProps) => {
    const { t, i18n } = useTranslation();
    const hasRunningImageGeneration = useImageStudioStore((s) =>
      s.pendingBatches.some((b) => b.status === "running"),
    );

    const [pickerOpen, setPickerOpen] = React.useState(false);
    const [selectedTagIds, setSelectedTagIds] = React.useState<string[]>([]);
    const [switchingAssistantId, setSwitchingAssistantId] = React.useState<string | null>(null);
    const [switchError, setSwitchError] = React.useState<string | null>(null);
    const [showBackToTop, setShowBackToTop] = React.useState(false);
    const [profileOpen, setProfileOpen] = React.useState(false);
    const [profileSaving, setProfileSaving] = React.useState(false);
    const [profileName, setProfileName] = React.useState(userName);
    const [profileAvatar, setProfileAvatar] = React.useState<AssistantAvatar>(
      userAvatar ?? { type: "dummy" },
    );
    const [selectionMode, setSelectionMode] = React.useState(false);
    const [selectedConversationIds, setSelectedConversationIds] = React.useState<string[]>([]);
    const [batchDeleting, setBatchDeleting] = React.useState(false);
    const [localProfile, setLocalProfile] = React.useState<{
      name: string;
      avatar: AssistantAvatar;
    }>({
      name: userName,
      avatar: userAvatar ?? { type: "dummy" },
    });

    const currentAssistant = React.useMemo(
      () =>
        assistants.find((assistant) => assistant.id === currentAssistantId) ??
        assistants[0] ??
        null,
      [assistants, currentAssistantId],
    );

    const groupedItems = React.useMemo(
      () => groupConversations(conversations, t),
      [conversations, i18n.resolvedLanguage, t],
    );

    const filteredAssistants = React.useMemo(() => {
      if (selectedTagIds.length === 0) {
        return assistants;
      }
      return assistants.filter((assistant) =>
        assistant.tags.some((tagId) => selectedTagIds.includes(tagId)),
      );
    }, [assistants, selectedTagIds]);

    const toggleTag = React.useCallback((tagId: string) => {
      setSelectedTagIds((current) =>
        current.includes(tagId) ? current.filter((id) => id !== tagId) : [...current, tagId],
      );
    }, []);

    const handleAssistantSelect = React.useCallback(
      async (assistantId: string) => {
        if (assistantId === currentAssistantId) {
          setPickerOpen(false);
          return;
        }
        setSwitchError(null);
        setSwitchingAssistantId(assistantId);
        try {
          await onAssistantChange(assistantId);
          setPickerOpen(false);
        } catch (switchAssistantError) {
          if (switchAssistantError instanceof Error) {
            setSwitchError(switchAssistantError.message);
          } else {
            setSwitchError(t("conversation_sidebar.switch_assistant_failed"));
          }
        } finally {
          setSwitchingAssistantId(null);
        }
      },
      [currentAssistantId, onAssistantChange],
    );

    const handleBackToTop = React.useCallback(() => {
      const scrollContainer = document.getElementById("conversationScrollTarget");
      if (!scrollContainer) return;
      scrollContainer.scrollTo({ top: 0, behavior: scrollBehavior() });
    }, []);

    const handleWebLogout = React.useCallback(() => {
      clearWebAuthToken();
      toast.success(t("conversation_sidebar.web_session_cleared"));
      window.location.reload();
    }, [t]);

    const toggleConversationSelection = React.useCallback((conversationId: string) => {
      setSelectedConversationIds((current) =>
        current.includes(conversationId)
          ? current.filter((id) => id !== conversationId)
          : [...current, conversationId],
      );
    }, []);

    const leaveSelectionMode = React.useCallback(() => {
      setSelectionMode(false);
      setSelectedConversationIds([]);
    }, []);

    const handleBatchDelete = React.useCallback(async () => {
      if (!onDeleteMany || selectedConversationIds.length === 0) return;
      if (
        !(await confirmDialog({
          title: t("conversation_sidebar.batch_delete_confirm", { count: selectedConversationIds.length }),
          danger: true, action: "delete",
        }))
      )
        return;
      setBatchDeleting(true);
      try {
        await onDeleteMany(selectedConversationIds);
        toast.success(
          t("conversation_sidebar.batch_deleted", { count: selectedConversationIds.length }),
        );
        leaveSelectionMode();
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("conversation_sidebar.delete_failed"),
        );
      } finally {
        setBatchDeleting(false);
      }
    }, [leaveSelectionMode, onDeleteMany, selectedConversationIds, t]);

    React.useEffect(() => {
      setLocalProfile({ name: userName, avatar: userAvatar ?? { type: "dummy" } });
    }, [userAvatar, userName]);

    React.useEffect(() => {
      if (!profileOpen) {
        setProfileName(localProfile.name);
        setProfileAvatar(localProfile.avatar);
      }
    }, [localProfile.avatar, localProfile.name, profileOpen]);

    const saveProfile = React.useCallback(
      async (nextName: string, nextAvatar: AssistantAvatar) => {
        const normalizedName = nextName.trim() || userName;
        await saveDisplayPatch({
          userNickname: normalizedName,
          userAvatar: nextAvatar,
        });
        setLocalProfile({ name: normalizedName, avatar: nextAvatar });
        await refreshSettingsStore();
      },
      [userName],
    );

    const handleProfileSave = React.useCallback(async () => {
      setProfileSaving(true);
      try {
        await saveProfile(profileName, profileAvatar);
        toast.success(t("conversation_sidebar.profile_saved"));
        setProfileOpen(false);
      } catch (profileError) {
        toast.error(
          profileError instanceof Error
            ? profileError.message
            : t("conversation_sidebar.profile_save_failed"),
        );
      } finally {
        setProfileSaving(false);
      }
    }, [profileAvatar, profileName, saveProfile, t]);

    React.useEffect(() => {
      const scrollContainer = document.getElementById("conversationScrollTarget");
      if (!scrollContainer) return;

      const handleScroll = () => {
        setShowBackToTop(scrollContainer.scrollTop > 240);
      };

      handleScroll();
      scrollContainer.addEventListener("scroll", handleScroll, { passive: true });
      return () => {
        scrollContainer.removeEventListener("scroll", handleScroll);
      };
    }, [conversations.length]);

    const resolvedProfileSubtitle = React.useMemo(
      () => resolveSidebarProfileSubtitle(profileSubtitle, i18n.resolvedLanguage),
      [profileSubtitle, i18n.resolvedLanguage],
    );

    return (
      <Sidebar collapsible="offcanvas" variant="sidebar">
        <SidebarHeader className="p-2 pt-2.5">
          {/* 品牌行已上移到画布顶带(conversations.tsx),此处只余头像行。
              默认采用 U-A 单行纯粹极简(28px 头像与右侧折叠钮同轴居中,悬停轻浮编辑微标);
              当传入 profileSubtitle(B/C/D 扩展槽位)且解析出有效文案时平滑展开为双行。 */}
          <div className="flex items-center gap-1">
          <Dialog open={profileOpen} onOpenChange={setProfileOpen}>
            <DialogTrigger asChild>
              <button
                type="button"
                className={cn(
                  "group/profile flex min-w-0 flex-1 items-center rounded-[var(--ds-radius-sm)] px-2 text-left transition-colors hover:bg-sidebar-accent active:opacity-70 active:duration-0",
                  resolvedProfileSubtitle ? "gap-2.5 py-2" : "h-9 gap-2.5 py-1.5",
                )}
              >
                <UIAvatar
                  role="user"
                  size="sm"
                  name={localProfile.name}
                  avatar={localProfile.avatar}
                  className={cn(
                    "ring-1 ring-sidebar-border/70",
                    resolvedProfileSubtitle ? "size-8" : "size-7",
                  )}
                />
                {resolvedProfileSubtitle ? (
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium leading-none">
                      {localProfile.name}
                    </div>
                    <div
                      className={cn(
                        "mt-1 flex items-center gap-1.5 truncate text-xs text-muted-foreground",
                        resolvedProfileSubtitle.tabular && "tabular-nums",
                      )}
                    >
                      {resolvedProfileSubtitle.tone === "running" ? (
                        <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
                      ) : resolvedProfileSubtitle.tone === "warning" ? (
                        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-warning" aria-hidden />
                      ) : null}
                      <span className="truncate">{resolvedProfileSubtitle.text}</span>
                    </div>
                  </div>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium leading-none">
                      {localProfile.name}
                    </span>
                    <Pencil
                      aria-hidden
                      className="size-3 shrink-0 text-[var(--ds-icon)] opacity-0 transition-opacity group-hover/profile:opacity-60"
                    />
                  </>
                )}
              </button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>{t("conversation_sidebar.edit_profile")}</DialogTitle>
                <DialogDescription>{t("conversation_sidebar.edit_profile_description")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="flex items-center gap-3">
                  <AvatarCropper
                    role="user"
                    hint={false}
                    fallbackName={profileName || userName}
                    value={profileAvatar}
                    onChange={(avatar) => {
                      setProfileAvatar(avatar);
                    }}
                  />
                  <div className="min-w-0 flex-1 text-sm text-muted-foreground">
                    {profileName || userName}
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium" htmlFor="profile-name">
                    {t("conversation_sidebar.profile_name")}
                  </label>
                  <Input
                    id="profile-name"
                    value={profileName}
                    onChange={(event) => setProfileName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing && !profileSaving) {
                        event.preventDefault();
                        void handleProfileSave();
                      }
                    }}
                    placeholder={t("conversation_sidebar.profile_name_placeholder")}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setProfileOpen(false)}>
                  {t("conversation_sidebar.cancel")}
                </Button>
                <Button onClick={() => void handleProfileSave()} disabled={profileSaving}>
                  {profileSaving ? t("conversation_sidebar.saving") : t("conversation_sidebar.save")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <SidebarTrigger className="mr-0.5 shrink-0 text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]" />
          </div>
        </SidebarHeader>
        <SidebarContent className="min-h-0">
          <SidebarGroup className="pb-1">
            {/* 顶部主操作组:去除压抑灰底卡片,采用无框通透列表 + 底部极细分割线 */}
            <div className="space-y-0.5 border-b border-sidebar-border/60 px-0.5 pb-2.5">
              <Button
                variant="ghost"
                size="sm"
                className="group/new-btn h-8.5 w-full justify-start gap-2.5 rounded-[var(--ds-radius-sm)] px-2 font-medium text-compact text-[var(--ds-text-primary)]"
                onClick={onCreateConversation}
              >
                <ComposeNewIcon className="size-[17px] text-[var(--ds-icon)] transition-colors group-hover/new-btn:text-[var(--ds-text-primary)]" />
                <span className="truncate">{t("conversation_sidebar.new_conversation")}</span>
              </Button>

              <ConversationSearchButton onSelect={onSelect} />
              {selectionMode ? (
                <div className="rikkahub-animate-fade-in flex items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8.5 flex-1 justify-start rounded-[var(--ds-radius-sm)] px-2 font-medium text-compact tabular-nums"
                    onClick={() => void handleBatchDelete()}
                    disabled={batchDeleting || selectedConversationIds.length === 0}
                  >
                    {batchDeleting ? (
                      <RefreshCw className="size-4 animate-spin" />
                    ) : (
                      <Trash2 className="size-4" />
                    )}
                    {selectedConversationIds.length > 0
                      ? t("conversation_sidebar.delete_count", { n: selectedConversationIds.length })
                      : t("conversation_sidebar.delete_theme")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8.5 shrink-0 rounded-[var(--ds-radius-sm)] px-2 text-xs"
                    onClick={() => {
                      const allSelected =
                        conversations.length > 0 && selectedConversationIds.length === conversations.length;
                      setSelectedConversationIds(allSelected ? [] : conversations.map((c) => c.id));
                    }}
                    disabled={conversations.length === 0}
                  >
                    {conversations.length > 0 && selectedConversationIds.length === conversations.length
                      ? t("conversation_sidebar.clear_selection")
                      : t("conversation_sidebar.select_all")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={leaveSelectionMode}
                    aria-label={t("conversation_sidebar.exit_multi_select")}
                    title={t("conversation_sidebar.exit_multi_select")}
                  >
                    <X className="size-4" />
                  </Button>
                </div>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="group/multi-btn h-8.5 w-full justify-start gap-2.5 rounded-[var(--ds-radius-sm)] px-2 font-medium text-compact text-[var(--ds-text-primary)]"
                  onClick={() => setSelectionMode(true)}
                  disabled={!onDeleteMany || conversations.length === 0}
                >
                  <ChecklistSelectIcon className="size-[17px] text-[var(--ds-icon)] transition-colors group-hover/multi-btn:text-[var(--ds-text-primary)]" />
                  <span className="truncate">{t("conversation_sidebar.multi_select_delete")}</span>
                </Button>
              )}
            </div>
          </SidebarGroup>

          <SidebarGroup className="flex min-h-0 flex-1 flex-col">
            <SidebarGroupLabel>{t("conversation_sidebar.conversations")}</SidebarGroupLabel>
            <InfiniteScrollArea
              dataLength={conversations.length}
              next={loadMore}
              hasMore={hasMore}
              scrollTargetId="conversationScrollTarget"
            >
              <SidebarMenu>
                {loading && (
                  <SidebarMenuItem>
                    <div className="px-2 py-2 text-xs text-muted-foreground">
                      {t("conversation_sidebar.loading")}
                    </div>
                  </SidebarMenuItem>
                )}
                {error && (
                  <SidebarMenuItem>
                    <div className="px-2 py-2 text-xs text-destructive">{error}</div>
                  </SidebarMenuItem>
                )}
                {!loading && !error && conversations.length === 0 && (
                  <SidebarMenuItem>
                    <div className="px-2 py-2 text-xs text-muted-foreground">
                      {t("conversation_sidebar.no_conversations")}
                    </div>
                  </SidebarMenuItem>
                )}
                {groupedItems.map((listItem) => {
                  if (listItem.type === "pinned-header") {
                    return (
                      <SidebarMenuItem key="pinned_header">
                        <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium text-[var(--ds-text-secondary)]">
                          <Pin className="size-3" />
                          {t("conversation_sidebar.pinned")}
                        </div>
                      </SidebarMenuItem>
                    );
                  }
                  if (listItem.type === "date-header") {
                    return (
                      <SidebarMenuItem key={`date_${listItem.date}`}>
                        <div className="px-2 py-1.5 text-xs font-medium text-[var(--ds-text-secondary)]">
                          {listItem.label}
                        </div>
                      </SidebarMenuItem>
                    );
                  }
                  const item = listItem.conversation;
                  return (
                    <ConversationListRow
                      key={item.id}
                      conversation={item}
                      isActive={item.id === activeId}
                      assistants={assistants}
                      onSelect={onSelect}
                      onPin={onPin}
                      onRegenerateTitle={onRegenerateTitle}
                      onMoveToAssistant={onMoveToAssistant}
                      onUpdateTitle={onUpdateTitle}
                      onDelete={onDelete}
                      selectionMode={selectionMode}
                      selected={selectedConversationIds.includes(item.id)}
                      onToggleSelect={toggleConversationSelection}
                    />
                  );
                })}
              </SidebarMenu>
            </InfiniteScrollArea>
            <div
              className={cn(
                "pointer-events-none absolute right-0 bottom-4 left-0 flex justify-center transition-[opacity,translate,scale] ease-(--ds-ease-soft)",
                showBackToTop
                  ? "translate-y-0 scale-100 opacity-100 duration-(--ds-duration-fast)"
                  : "translate-y-2 scale-90 opacity-0 duration-(--ds-duration-micro)",
              )}
            >
              <Button
                type="button"
                variant="secondary"
                size="icon-sm"
                tabIndex={showBackToTop ? 0 : -1}
                aria-hidden={!showBackToTop}
                className={cn("shadow-sm", showBackToTop ? "pointer-events-auto" : "pointer-events-none")}
                aria-label={t("conversation_sidebar.back_to_top")}
                title={t("conversation_sidebar.back_to_top")}
                onClick={handleBackToTop}
              >
                <ArrowUp className="size-4" />
              </Button>
            </div>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter>
          <Popover
            open={pickerOpen}
            onOpenChange={(open) => {
              setPickerOpen(open);
              if (!open) {
                setSwitchError(null);
              }
            }}
          >
            <PopoverTrigger asChild>
              {/* 助手选择行复用会话行配方(同一 SidebarMenuButton):常态无边框无
                  填充融入侧栏,悬停 on-surface 晕染与会话行同形;点击就近在左下角
                  弹出紧凑无框 DsMenu 浮层,告别跨半屏居中大弹窗。 */}
              <SidebarMenuButton>
                {currentAssistant ? (
                  <>
                    <UIAvatar
                      key={currentAssistant.id}
                      role="assistant"
                      assistantId={currentAssistant.id}
                      size="sm"
                      name={getAssistantDisplayName(currentAssistant.name)}
                      avatar={currentAssistant.avatar}
                    />
                    <span className="flex-1 truncate">
                      {getAssistantDisplayName(currentAssistant.name)}
                    </span>
                  </>
                ) : (
                  <span className="flex-1 truncate">
                    {t("conversation_sidebar.select_assistant")}
                  </span>
                )}
              </SidebarMenuButton>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" sideOffset={6} className="w-64 p-1.5">
              <div className="flex flex-col gap-1">
                <div className="ds-menu-label">{t("conversation_sidebar.select_assistant")}</div>

                {assistantTags.length > 0 ? (
                  <div className="flex flex-wrap gap-1 px-1.5 pb-1">
                    {assistantTags.map((tag) => {
                      const selected = selectedTagIds.includes(tag.id);
                      return (
                        <button
                          key={tag.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => toggleTag(tag.id)}
                          className={cn(
                            "inline-flex h-6 items-center rounded-full px-2.5 text-xs transition-colors active:opacity-75",
                            selected
                              ? "bg-[var(--ds-action-primary)] font-medium text-[var(--ds-action-primary-text)]"
                              : "bg-[var(--ds-on-surface)] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface-active)] hover:text-[var(--ds-text-primary)]",
                          )}
                        >
                          {tag.name}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {switchError ? (
                  <div className="px-1">
                    <PickerErrorAlert error={switchError} />
                  </div>
                ) : null}

                <ScrollArea className="max-h-[280px] [&>[data-slot=scroll-area-viewport]]:max-h-[inherit]">
                  <div className="flex flex-col gap-0.5">
                    {filteredAssistants.map((assistant) => {
                      const selected = assistant.id === currentAssistantId;
                      const switching = switchingAssistantId === assistant.id;
                      const displayName = getAssistantDisplayName(assistant.name);
                      return (
                        <button
                          key={assistant.id}
                          type="button"
                          data-active={selected || undefined}
                          className="ds-menu-item"
                          onClick={() => void handleAssistantSelect(assistant.id)}
                          disabled={switchingAssistantId !== null}
                        >
                          <UIAvatar
                            role="assistant"
                            assistantId={assistant.id}
                            size="sm"
                            name={displayName}
                            avatar={assistant.avatar}
                          />
                          <span className="min-w-0 flex-1 truncate">{displayName}</span>
                          {switching ? (
                            <LoaderCircle className="size-3.5 shrink-0 animate-spin text-[var(--ds-icon)]" />
                          ) : selected ? (
                            <Check className="size-4 shrink-0 !text-current" />
                          ) : null}
                        </button>
                      );
                    })}
                    {filteredAssistants.length === 0 ? (
                      <div className="px-2.5 py-4 text-center text-xs text-[var(--ds-text-tertiary)]">
                        {t("conversation_sidebar.no_assistants_by_tag")}
                      </div>
                    ) : null}
                  </div>
                </ScrollArea>

                <div className="ds-menu-divider" />

                <SettingsLink
                  search="?section=assistants"
                  onClick={() => setPickerOpen(false)}
                  className="ds-menu-item text-[var(--ds-text-secondary)]"
                >
                  <SettingsHexNutIcon className="size-3.5" />
                  <span className="min-w-0 flex-1 truncate">{t("conversation_sidebar.manage_assistants")}</span>
                </SettingsLink>
              </div>
            </PopoverContent>
          </Popover>

          <div className="flex flex-wrap items-center gap-1">
            {webAuthEnabled && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
                type="button"
                onClick={handleWebLogout}
                aria-label={t("conversation_sidebar.sign_out_web")}
                title={t("conversation_sidebar.sign_out_web")}
              >
                <SignOutPortalIcon className="size-4" />
              </Button>
            )}

            <Button
              asChild
              variant="ghost"
              size="icon-sm"
              className="text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              type="button"
              aria-label={t("conversation_sidebar.settings", "Settings")}
              title={t("conversation_sidebar.settings", "Settings")}
            >
              <SettingsLink>
                <SettingsHexNutIcon className="size-4" />
              </SettingsLink>
            </Button>

            <Button
              asChild
              variant="ghost"
              size="icon-sm"
              className="relative text-[var(--ds-icon)] hover:text-[var(--ds-text-primary)]"
              type="button"
              aria-label={t("conversation_sidebar.image_generation")}
              title={t("conversation_sidebar.image_generation")}
            >
              <Link
                to="/images"
                onClick={() => useImageStudioStore.getState().rememberChatPath()}
              >
                <ImageCanvasIcon className="size-4" />
                {hasRunningImageGeneration ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1 right-1 size-1.5 animate-pulse rounded-full bg-[var(--ds-brand-primary)]"
                  />
                ) : null}
              </Link>
            </Button>

            <ThemePaletteMenu align="end" />

            <ThemeModeToggle />

            <a
              href="https://rikkahub-desktop.pages.dev/"
              target="_blank"
              rel="noopener noreferrer"
              className="ml-auto truncate whitespace-nowrap text-xs font-normal text-foreground/80 hover:text-foreground transition-colors"
              title="RikkaHub"
            >
              RikkaHub
            </a>
          </div>

        </SidebarFooter>
      </Sidebar>
    );
  },
);
