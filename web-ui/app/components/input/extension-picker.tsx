// 输入框左下角「拓展」(D19,方案 §5.12):这里的开关只写当前会话(新会话发出前写草稿,见
// useExtensionSelection)。页签来自拓展类别表,列表组件与助手的「拓展管理」弹窗共用;徽标 = 各类已选且
// 此刻可用的条目数之和。插件只对工作区会话生效,所在列是聊天时「插件」页签只给一句说明、不计数。

import * as React from "react";
import { ExternalLink, PackageIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { usePickerPopover } from "~/hooks/use-picker-popover";
import type { ComposerPickerRequest } from "~/lib/client-commands";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import type { Settings } from "~/types";
import { Button } from "~/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SettingsLink, openSettings } from "~/components/settings/settings-link";
import { EXTENSION_CATEGORIES, type ExtensionCategoryId } from "~/components/settings/extensions/categories";
import {
  AVAILABLE_COUNTS,
  SELECTION_COUNTS,
  SELECTION_LISTS,
  useSkillSummaries,
} from "~/components/settings/extensions/selection-lists";
import type { ExtensionSelection } from "@server/assistants/extension-selection";

import { PickerErrorAlert } from "./picker-error-alert";

export interface ExtensionPickerButtonProps {
  settings: Settings | null;
  selection: ExtensionSelection;
  onChange: (patch: Partial<ExtensionSelection>) => Promise<void>;
  /** 选择的数据源已就绪(会话快照已到 / 新会话有草稿键)。 */
  ready: boolean;
  disabled?: boolean;
  /** /mcp、/skill 指令打开到对应页签的请求。 */
  openRequest?: ComposerPickerRequest | null;
  className?: string;
}

function ExtensionPickerButtonImpl({
  settings,
  selection,
  onChange,
  ready,
  disabled = false,
  openRequest,
  className,
}: ExtensionPickerButtonProps) {
  const { t } = useTranslation("input");
  const navigate = useNavigate();
  const canUse = Boolean(settings && ready && !disabled);
  const { open, setOpen, error, setError, popoverProps } = usePickerPopover(canUse);
  // 每次打开重拉技能目录,拿到刚在技能页新建的。
  const [openCount, setOpenCount] = React.useState(0);
  React.useEffect(() => {
    if (open) setOpenCount((count) => count + 1);
  }, [open]);
  const skills = useSkillSummaries(Boolean(settings), openCount);
  const [tab, setTab] = React.useState<ExtensionCategoryId | null>(null);
  const chatConversation = usePaneContainer() === CHAT_CONTAINER;

  // 只认新来的请求(重挂载不重放)。一类可选的都没有时按钮不出现,改去设置里对应的拓展页,入口不落空。
  const handledRequest = React.useRef(openRequest?.seq ?? 0);
  React.useEffect(() => {
    if (!openRequest || openRequest.seq === handledRequest.current) return;
    handledRequest.current = openRequest.seq;
    const target = openRequest.picker;
    if (target !== "mcp" && target !== "skills") return;
    const shown =
      settings !== null &&
      EXTENSION_CATEGORIES.some((item) => AVAILABLE_COUNTS[item.id]({ settings, skills, chatConversation }) > 0);
    if (!canUse || !shown) {
      openSettings(navigate, `?section=extensions&sub=${target}`);
      return;
    }
    setTab(target);
    setOpen(true);
  }, [canUse, chatConversation, navigate, openRequest, setOpen, settings, skills]);

  if (!settings) return null;
  const available = Object.fromEntries(
    EXTENSION_CATEGORIES.map((item) => [item.id, AVAILABLE_COUNTS[item.id]({ settings, skills, chatConversation })]),
  ) as Record<ExtensionCategoryId, number>;
  // 一类都没有可选的条目时不出现(入口在拓展页);否则打开时停在用户上次看的页签,初次落在第一个有内容的。
  const firstAvailable = EXTENSION_CATEGORIES.find((item) => available[item.id] > 0)?.id;
  if (!firstAvailable) return null;
  const activeTab = tab ?? firstAvailable;
  const selectedCount = EXTENSION_CATEGORIES.reduce(
    (sum, item) => sum + SELECTION_COUNTS[item.id]({ settings, skills, selection, chatConversation }),
    0,
  );
  const List = SELECTION_LISTS[activeTab];
  const handleChange = (patch: Partial<ExtensionSelection>) => {
    setError(null);
    onChange(patch).catch((updateError) => setError(extractErrorMessage(updateError, t("integrations.update_failed"))));
  };

  return (
    <Popover {...popoverProps}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!canUse}
          aria-label={t("integrations.title")}
          className={cn(
            "h-8 gap-1 rounded-full px-2 text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
            selectedCount > 0 &&
              "bg-[color-mix(in_srgb,var(--ds-brand-primary)_10%,transparent)] text-[var(--ds-brand-primary)] hover:bg-[color-mix(in_srgb,var(--ds-brand-primary)_15%,transparent)] hover:text-[var(--ds-brand-primary)]",
            className,
          )}
        >
          <PackageIcon className="size-4" strokeWidth={1.75} />
          {selectedCount > 0 ? (
            <span className="text-micro font-medium tabular-nums">{selectedCount}</span>
          ) : null}
        </Button>
      </PopoverTrigger>

      <PopoverContent side="top" align="start" sideOffset={8} className="w-[min(92vw,23.5rem)] p-1.5">
        <div className="flex flex-col gap-1.5">
          <div
            role="tablist"
            aria-label={t("integrations.title")}
            className="flex gap-0.5 overflow-x-auto rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-0.5"
          >
            {EXTENSION_CATEGORIES.map((item) => {
              const count = SELECTION_COUNTS[item.id]({ settings, skills, selection, chatConversation });
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "flex h-7 shrink-0 items-center gap-1 rounded-[10px] px-2.5 text-xs whitespace-nowrap transition-[color,background-color,box-shadow] duration-150 active:opacity-75 active:duration-0",
                    active
                      ? "bg-[var(--ds-surface-elevated)] font-medium text-[var(--ds-text-primary)] shadow-[var(--ds-elevation-100)]"
                      : "text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]",
                  )}
                >
                  <span>{t(item.labelKey)}</span>
                  {count > 0 ? (
                    <span
                      className={cn(
                        "rounded-full px-1 text-micro leading-4 tabular-nums",
                        active
                          ? "bg-[color-mix(in_srgb,var(--ds-brand-primary)_12%,transparent)] text-[var(--ds-brand-primary)]"
                          : "bg-[var(--ds-on-surface)] text-[var(--ds-text-tertiary)]",
                      )}
                    >
                      {count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          {error ? (
            <div className="px-1">
              <PickerErrorAlert error={error} />
            </div>
          ) : null}

          <ScrollArea className="max-h-[min(46vh,20rem)] [&>[data-slot=scroll-area-viewport]]:max-h-[inherit]">
            <div key={activeTab} role="tabpanel" className="rk-content-enter px-0.5 py-0.5">
              <List
                settings={settings}
                skills={skills}
                selection={selection}
                onChange={handleChange}
                disabled={!canUse}
                chatConversation={chatConversation}
                onNavigate={() => popoverProps.onOpenChange(false)}
              />
            </div>
          </ScrollArea>

          <div className="ds-menu-divider" />

          <SettingsLink
            search={`?section=extensions&sub=${activeTab}`}
            onClick={() => popoverProps.onOpenChange(false)}
            className="ds-menu-item text-[var(--ds-text-secondary)]"
          >
            <ExternalLink className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">{t("integrations.manage")}</span>
          </SettingsLink>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// memo:打字时 ChatInput 每键重渲染,这里的入参(设置、选择、回调)不变就跳过。
export const ExtensionPickerButton = React.memo(ExtensionPickerButtonImpl);
