import * as React from "react";
import { useTranslation } from "react-i18next";
import { FolderTree } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useOptionalWorkbench } from "~/components/workbench/workbench-context";
import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { cn } from "~/lib/utils";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import { useWorkspaceStore } from "~/stores/workspace-store";

/** 文件面板入口(M3-5):仅工作区容器内显示,开关 Workbench 的 workspace-files 面板。 */
export function WorkspaceFilesButton({
  className,
  iconOnly = false,
}: {
  className?: string;
  iconOnly?: boolean;
}) {
  const { t } = useTranslation();
  const workbench = useOptionalWorkbench();
  const container = usePaneContainer();
  const workspace = useWorkspaceStore((state) =>
    container === CHAT_CONTAINER
      ? undefined
      : state.workspaces.find((item) => item.id === container),
  );

  if (!workspace || !workbench) return null;

  const isOpen = workbench.panel?.type === "workspace-files"
    && workbench.panel.payload.workspaceId === workspace.id;

  return (
    <Button
      type="button"
      variant="ghost"
      size={iconOnly ? "icon-sm" : "sm"}
      aria-pressed={isOpen}
      aria-label={t("workbench.files.title")}
      title={t("workbench.files.title")}
      className={cn(
        iconOnly
          ? "size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          : "h-8 gap-1 rounded-full px-2 text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]",
        isOpen &&
          "bg-[color-mix(in_srgb,var(--ds-brand-primary)_10%,transparent)] text-[var(--ds-brand-primary)] hover:bg-[color-mix(in_srgb,var(--ds-brand-primary)_15%,transparent)] hover:text-[var(--ds-brand-primary)]",
        className,
      )}
      onClick={() => {
        if (isOpen) workbench.closePanel();
        else {
          workbench.openPanel({
            type: "workspace-files",
            title: workspace.name,
            payload: { workspaceId: workspace.id },
          });
        }
      }}
    >
      <FolderTree className="size-4" strokeWidth={1.75} />
    </Button>
  );
}
