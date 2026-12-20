import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown } from "lucide-react";
import { toast } from "sonner";

import { PermissionShieldIcon } from "~/components/ui/app-icons";
import { Button } from "~/components/ui/button";
import { IconSwap } from "~/components/ui/motion";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { confirmDialog } from "~/stores/confirm-store";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import type { WorkspaceDto } from "~/types";

// 权限档位下拉(工作区 M2-3):输入框旁,映射到按工具粒度的审批矩阵,
// workspace 级持久化(PATCH workspaces/:id),可随时切换。仅工作区容器内显示。
// 三档语义(与 pc-server/workspace/approval.ts 一致,2026-08-01 改版):
// - confirm_each 询问批准:write/edit/bash 均审批;read 免审
// - balanced 默认权限(新建默认,并记住上次选择):区内写免审,仅危险命令/区外写入审批
// - full_access 完全访问:全部免审,读写不限于区内、无路径黑名单(2026-08-23 起
//   系统目录/pc-data 也可写;恒生效的只剩体积闸门与 Windows 保留设备名阻断)

type Preset = WorkspaceDto["permissionPreset"];

const PRESETS: Preset[] = ["confirm_each", "balanced", "full_access"];

export const WorkspacePermissionPicker = React.memo(function WorkspacePermissionPicker({
  className,
}: {
  className?: string;
}) {
  const { t } = useTranslation("input");
  const container = usePaneContainer();
  const workspace = useWorkspaceStore((state) =>
    container === CHAT_CONTAINER
      ? undefined
      : state.workspaces.find((item) => item.id === container),
  );
  const refresh = useWorkspaceStore((state) => state.refresh);
  const [saving, setSaving] = React.useState(false);

  if (!workspace) return null;

  const currentValue: Preset = PRESETS.includes(workspace.permissionPreset)
    ? workspace.permissionPreset
    : "balanced";
  const isFullAccess = currentValue === "full_access";

  const applyPreset = async (preset: Preset) => {
    if (preset === workspace.permissionPreset || saving) return;
    // 升到完全访问是唯一需要拦一下的方向(下拉里一次误点,AI 就能动整台电脑);降级不问。
    if (
      preset === "full_access" &&
      !(await confirmDialog({
        title: t("workspace_permission.full_access_confirm_title"),
        description: t("workspace_permission.full_access_confirm_desc"),
        confirmLabel: t("workspace_permission.full_access_confirm"),
        danger: true,
      }))
    ) {
      return;
    }
    setSaving(true);
    try {
      await api.patch<{ workspace: WorkspaceDto }>(`workspaces/${workspace.id}`, { permissionPreset: preset });
      await refresh();
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workspace_permission.save_failed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          // 权限模式胶囊:常规态静息透明无底色(与右侧模型胶囊及左侧工具钮一致,仅悬停显柔和洗层);
          // 唯独完全访问(全机免审)采用危险语义色,一眼可辨防误放行。
          className={cn(
            "group/perm h-8 shrink gap-1.5 whitespace-nowrap rounded-full px-2 @max-2xl/composer:size-8 @max-2xl/composer:gap-0 @max-2xl/composer:px-0",
            isFullAccess
              ? "bg-[var(--ds-danger-bg)] !text-[var(--ds-danger)] hover:bg-[color-mix(in_srgb,var(--ds-danger)_14%,transparent)]"
              : "toolbar-btn !text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)] hover:!text-[var(--ds-text-primary)]",
            className,
          )}
          aria-label={t(`workspace_permission.${currentValue}`)}
        >
          <IconSwap activeKey={currentValue}>
            <PermissionShieldIcon preset={currentValue} className="size-4" />
          </IconSwap>
          <span className="min-w-0 truncate text-xs font-medium @max-2xl/composer:hidden">
            {t(`workspace_permission.${currentValue}`)}
          </span>
          <span className="inline-flex shrink-0 items-center @max-2xl/composer:hidden">
            <ChevronDown className="size-3 opacity-60 transition-transform duration-(--ds-duration-fast) ease-(--ds-ease-soft) group-data-[state=open]/perm:rotate-180 group-data-[state=open]/perm:duration-(--ds-duration-base)" />
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-72">
        {PRESETS.map((value) => {
          const selected = value === workspace.permissionPreset;
          return (
            <DropdownMenuItem
              key={value}
              data-active={(selected && value !== "full_access") || undefined}
              variant={value === "full_access" ? "destructive" : "default"}
              className="items-start py-2 whitespace-normal"
              onSelect={() => void applyPreset(value)}
            >
              <PermissionShieldIcon preset={value} className="mt-0.5 size-4" />
              <div className="min-w-0 flex-1">
                <div className="text-[0.8125rem] font-medium leading-tight">{t(`workspace_permission.${value}`)}</div>
                <div className="mt-0.5 text-xs leading-snug text-[var(--ds-text-secondary)]">
                  {t(`workspace_permission.${value}_hint`)}
                </div>
              </div>
              <Check
                className={cn(
                  "mt-0.5 size-4 shrink-0",
                  selected
                    ? value === "full_access"
                      ? "text-[var(--ds-danger)]"
                      : "!text-current"
                    : "opacity-0",
                )}
              />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
