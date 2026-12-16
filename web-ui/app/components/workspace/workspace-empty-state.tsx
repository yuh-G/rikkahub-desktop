import * as React from "react";
import { useTranslation } from "react-i18next";
import { FolderSearch, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { EmptyGreeting } from "~/components/empty-greeting";
import { useOptionalWorkbench } from "~/components/workbench/workbench-context";
import { WorkspaceShellNotice } from "~/components/workspace/workspace-shell-notice";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { useWorkspaceStore } from "~/stores/workspace-store";
import type { WorkspaceDto } from "~/types";

// 工作区容器首屏空态(W-A 极简静奢形态):
// 上方为工作区语境动态问候大标题,下方为无框「📁 文件夹名」轻量空间锚点(悬停查看完整路径,点击开关右侧文件面板)。
// B6-①b:folder 型根目录丢失(status=missing)时,空态改为"警告 + 失效路径 + 重绑表单"。

export function resolveWorkspaceFolderLabel(workspace: WorkspaceDto): string {
  if (workspace.type === "folder" && workspace.root) {
    const trimmed = workspace.root.trim().replace(/[\\/]+$/, "");
    const base = trimmed.split(/[\\/]/).pop();
    if (base) return base;
  }
  return workspace.name;
}

/** folder 型 missing 态的重绑面板:内嵌路径输入 + 浏览,提交 PATCH root。 */
function MissingRebindPanel({ workspace }: { workspace: WorkspaceDto }) {
  const { t } = useTranslation("page");
  const refresh = useWorkspaceStore((state) => state.refresh);
  const [root, setRoot] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);

  const browse = async () => {
    try {
      const { open: openPicker } = await import("@tauri-apps/plugin-dialog");
      const picked = await openPicker({ directory: true, multiple: false });
      if (typeof picked === "string" && picked) setRoot(picked);
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workspace.create.pick_failed")));
    }
  };

  const submit = async () => {
    const trimmed = root.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await api.patch<{ workspace: WorkspaceDto }>(`workspaces/${workspace.id}`, { root: trimmed });
      await refresh();
      toast.success(t("workspace.menu.rebind_success"));
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workspace.menu.rebind_failed")));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mb-6 flex flex-col items-center">
      <div className="w-full max-w-md rounded-[var(--ds-radius-lg)] border border-warning/30 bg-warning/5 px-4 py-4 text-left">
        <div className="flex items-start gap-2.5">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" strokeWidth={2} />
          <div className="min-w-0 flex-1">
            <div className="text-compact font-medium text-foreground">{t("workspace.empty.missing_title")}</div>
            <div className="mt-1 text-xs leading-5 text-muted-foreground">{t("workspace.empty.missing_desc")}</div>
            <div className="mt-1.5 truncate font-mono text-mini text-[var(--ds-text-tertiary)]" title={workspace.root}>
              {workspace.root}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <Input
                value={root}
                onChange={(event) => setRoot(event.target.value)}
                placeholder={t("workspace.create.folder_path_placeholder")}
                className="h-8 flex-1 font-mono text-xs"
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) void submit();
                }}
              />
              <Button type="button" variant="outline" size="sm" className="h-8 shrink-0" onClick={() => void browse()}>
                <FolderSearch className="mr-1 size-3.5" />
                {t("workspace.create.browse")}
              </Button>
            </div>
            <Button
              type="button"
              size="sm"
              className="mt-2.5 h-8"
              disabled={!root.trim() || submitting}
              onClick={() => void submit()}
            >
              {t("workspace.empty.missing_rebind")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WorkspaceEmptyState({
  workspace,
  seedKey,
}: {
  workspace: WorkspaceDto;
  seedKey?: string | null;
}) {
  const workbench = useOptionalWorkbench();

  if (workspace.type === "folder" && workspace.status === "missing") {
    return (
      <div className="mb-6">
        <WorkspaceShellNotice />
        <MissingRebindPanel workspace={workspace} />
      </div>
    );
  }

  const folderLabel = resolveWorkspaceFolderLabel(workspace);
  const fullPathTitle = workspace.type === "folder" && workspace.root ? workspace.root : workspace.name;
  const filesPanelOpen =
    workbench?.panel?.type === "workspace-files" &&
    workbench.panel.payload.workspaceId === workspace.id;

  const handleToggleFilesDrawer = () => {
    if (!workbench) return;
    if (filesPanelOpen) {
      workbench.closePanel();
    } else {
      workbench.openPanel({
        type: "workspace-files",
        title: workspace.name,
        payload: { workspaceId: workspace.id },
      });
    }
  };

  return (
    <div className="mb-6 flex flex-col items-center text-center">
      <WorkspaceShellNotice />
      <EmptyGreeting scope="workspace" seedKey={seedKey} />
      <button
        type="button"
        data-empty-hero-subpill=""
        onClick={workbench ? handleToggleFilesDrawer : undefined}
        title={fullPathTitle}
        aria-pressed={workbench ? filesPanelOpen : undefined}
        className={cn(
          "mt-2 inline-flex max-w-xs items-center gap-1.5 rounded-full bg-[var(--ds-hero-pill-bg)] px-2.5 py-1 text-xs text-[var(--ds-hero-subtext)] shadow-[var(--ds-hero-pill-shadow)] transition-colors",
          workbench
            ? "cursor-pointer hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-hero-text)] active:opacity-75"
            : "cursor-default",
        )}
      >
        <span aria-hidden="true" className="shrink-0 leading-none">
          📁
        </span>
        <span className="truncate font-medium">{folderLabel}</span>
      </button>
    </div>
  );
}
