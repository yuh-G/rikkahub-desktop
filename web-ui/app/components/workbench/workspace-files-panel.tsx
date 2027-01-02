import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ArrowLeft,
  BookOpenText,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  File,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  FolderSearch,
  FolderTree,
  Loader2,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";

import { HighlightedCode } from "~/components/markdown/code-block";
import Markdown from "~/components/markdown/markdown";
import { Button } from "~/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "~/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SegmentedTabs, type SegmentedItem } from "~/components/ui/segmented-tabs";
import { Textarea } from "~/components/ui/textarea";
import { copyTextToClipboard } from "~/lib/clipboard";
import { extractErrorMessage } from "~/lib/error";
import { isTauriEnvironment } from "~/lib/system-info";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { useWorkspaceStore } from "~/stores/workspace-store";

import { useOptionalWorkbench } from "./workbench-context";
import { WorkbenchHeaderBar } from "./workbench-host";

interface FileEntry {
  name: string;
  type: "file" | "dir";
  size: number;
  modifiedAt: number;
}

type FilePreview =
  | { kind: "text"; text: string; truncated: boolean; size: number }
  | { kind: "image"; dataUrl: string; size: number }
  | { kind: "binary"; size: number };

interface AgentsFileState {
  fileName: string;
  exists: boolean;
  content: string;
  template: string;
}

function joinRel(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;
const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|cpp|h|hpp|cs|rb|php|swift|vue|svelte|css|scss|less|html|htm|sql|graphql)$/i;
const DATA_EXT_RE = /\.(json|jsonc|jsonl|toml|ya?ml|ini|env|xml|lock)$/i;
const DOC_EXT_RE = /\.(md|mdx|txt|rst|log|csv|tsv|pdf|docx?)$/i;
const SHELL_EXT_RE = /\.(sh|bash|zsh|ps1|bat|cmd)$/i;

const EXT_TO_SHIKI_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "jsonc",
  md: "markdown",
  mdx: "mdx",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  c: "c",
  cpp: "cpp",
  h: "c",
  hpp: "cpp",
  cs: "csharp",
  css: "css",
  scss: "scss",
  html: "html",
  htm: "html",
  svg: "xml",
  xml: "xml",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  ps1: "powershell",
  vue: "vue",
  svelte: "svelte",
};

function inferShikiLanguage(filePath: string): string {
  const base = filePath.split("/").pop() ?? filePath;
  const lower = base.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "makefile") return "makefile";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return "text";
  const ext = lower.slice(dot + 1);
  return EXT_TO_SHIKI_LANG[ext] ?? "text";
}

function isMarkdownPath(filePath: string): boolean {
  return /\.(md|mdx)$/i.test(filePath);
}

function FileEntryIcon({ name }: { name: string }) {
  const cls = "size-3.5 shrink-0 text-[var(--ds-icon)]";
  if (IMAGE_EXT_RE.test(name)) return <FileImage className={cls} />;
  if (CODE_EXT_RE.test(name)) return <FileCode2 className={cls} />;
  if (DATA_EXT_RE.test(name)) return <FileJson className={cls} />;
  if (SHELL_EXT_RE.test(name)) return <Terminal className={cls} />;
  if (DOC_EXT_RE.test(name)) return <FileText className={cls} />;
  return <File className={cls} />;
}

export function WorkspaceFilesPanel({
  workspaceId,
  initialFile,
  onClose,
}: {
  workspaceId: string;
  initialFile?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const workbench = useOptionalWorkbench();
  const workspace = useWorkspaceStore((state) => state.workspaces.find((item) => item.id === workspaceId));
  const [children, setChildren] = React.useState<Record<string, FileEntry[] | undefined>>({});
  const [dirErrors, setDirErrors] = React.useState<Record<string, string | undefined>>({});
  const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set([""]));
  const [preview, setPreview] = React.useState<{ path: string; data: FilePreview | null } | null>(null);
  const [previewMode, setPreviewMode] = React.useState<"preview" | "source">("preview");
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<number>(0);

  React.useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );
  const [renameTarget, setRenameTarget] = React.useState<{ path: string; name: string } | null>(null);
  const [agentsDialog, setAgentsDialog] = React.useState<{ data: AgentsFileState | null } | null>(null);
  const [agentsDraft, setAgentsDraft] = React.useState("");
  const [agentsSaving, setAgentsSaving] = React.useState(false);
  const [rebindOpen, setRebindOpen] = React.useState(false);
  const [rebindRoot, setRebindRoot] = React.useState("");
  const [rebindSaving, setRebindSaving] = React.useState(false);

  const isMissingFolder = workspace?.type === "folder" && workspace.status === "missing";

  const loadDir = React.useCallback(
    async (relPath: string) => {
      setDirErrors((prev) => ({ ...prev, [relPath]: undefined }));
      try {
        const res = await api.get<{ entries: FileEntry[] }>(
          `workspaces/${workspaceId}/files?path=${encodeURIComponent(relPath)}`,
        );
        setChildren((prev) => ({ ...prev, [relPath]: res.entries }));
      } catch (err) {
        const msg = extractErrorMessage(err, t("workbench.files.failed"));
        setDirErrors((prev) => ({ ...prev, [relPath]: msg }));
      }
    },
    [t, workspaceId],
  );

  React.useEffect(() => {
    if (isMissingFolder) {
      setChildren({});
      setDirErrors({});
      return;
    }
    void loadDir("");
  }, [isMissingFolder, loadDir, workspace?.root]);

  React.useEffect(() => {
    workbench?.setSizeMode(preview !== null ? "expanded" : "compact");
  }, [preview, workbench]);

  const openPreview = React.useCallback(
    async (relPath: string) => {
      setPreview({ path: relPath, data: null });
      setPreviewMode(isMarkdownPath(relPath) ? "preview" : "source");
      setCopied(false);
      try {
        const res = await api.get<{ preview: FilePreview }>(
          `workspaces/${workspaceId}/files/content?path=${encodeURIComponent(relPath)}`,
        );
        setPreview((current) => (current?.path === relPath ? { path: relPath, data: res.preview } : current));
      } catch (err) {
        toast.error(extractErrorMessage(err, t("workbench.files.failed")));
        setPreview(null);
      }
    },
    [t, workspaceId],
  );

  React.useEffect(() => {
    if (initialFile) {
      void openPreview(initialFile);
    }
  }, [initialFile, openPreview]);

  const toggleDir = (relPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else {
        next.add(relPath);
        if (children[relPath] === undefined) void loadDir(relPath);
      }
      return next;
    });
  };

  const reloadParentOf = (relPath: string) => {
    const parent = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
    void loadDir(parent);
  };

  const doRename = async (newName: string) => {
    if (!renameTarget || !newName.trim() || newName === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    try {
      await api.post(`workspaces/${workspaceId}/files/rename`, { path: renameTarget.path, newName: newName.trim() });
      reloadParentOf(renameTarget.path);
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.failed")));
    } finally {
      setRenameTarget(null);
    }
  };

  const doDelete = async (target: { path: string; isDir: boolean }) => {
    const confirmed = await confirmDialog({
      title: t("workbench.files.delete"),
      description: t(
        target.isDir ? "workbench.files.delete_dir_confirm" : "workbench.files.delete_file_confirm",
        { name: target.path },
      ),
      danger: true,
      action: "delete",
    });
    if (!confirmed) return;
    try {
      await api.delete(`workspaces/${workspaceId}/files?path=${encodeURIComponent(target.path)}`);
      reloadParentOf(target.path);
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.failed")));
    }
  };

  const doReveal = async (relPath: string) => {
    try {
      await api.post(`workspaces/${workspaceId}/files/reveal`, { path: relPath });
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.failed")));
    }
  };

  const openAgentsDialog = async () => {
    setAgentsDialog({ data: null });
    try {
      const res = await api.get<{ agentsFile: AgentsFileState }>(`workspaces/${workspaceId}/agents-file`);
      setAgentsDialog((current) => (current ? { data: res.agentsFile } : current));
      setAgentsDraft(res.agentsFile.exists ? res.agentsFile.content : res.agentsFile.template);
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.failed")));
      setAgentsDialog(null);
    }
  };

  const saveAgentsFile = async () => {
    if (!agentsDialog?.data) return;
    setAgentsSaving(true);
    try {
      const wasNew = !agentsDialog.data.exists;
      await api.put(`workspaces/${workspaceId}/agents-file`, { content: agentsDraft });
      toast.success(t("workbench.files.agents_saved"));
      setAgentsDialog(null);
      if (wasNew) void loadDir("");
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.failed")));
    } finally {
      setAgentsSaving(false);
    }
  };

  const modeItems = React.useMemo<SegmentedItem<"preview" | "source">[]>(
    () => [
      { value: "preview", label: t("workbench.preview") },
      { value: "source", label: t("workbench.source_code") },
    ],
    [t],
  );

  const renderEntries = (relPath: string, depth: number): React.ReactNode => {
    const dirError = dirErrors[relPath];
    if (dirError) {
      return (
        <div
          className="flex items-center gap-2 px-3 py-1.5 text-xs text-[var(--ds-danger)]"
          style={{ paddingLeft: depth * 12 + 12 }}
        >
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{dirError}</span>
          <button
            type="button"
            onClick={() => void loadDir(relPath)}
            className="shrink-0 font-medium text-[var(--ds-brand-primary)] hover:underline"
          >
            {t("workbench.files.refresh")}
          </button>
        </div>
      );
    }

    const entries = children[relPath];
    if (entries === undefined) {
      return (
        <div
          className="flex h-7 items-center gap-2 px-3 text-xs text-[var(--ds-text-tertiary)]"
          style={{ paddingLeft: depth * 12 + 12 }}
        >
          <Loader2 className="size-3 animate-spin" />
        </div>
      );
    }
    if (entries.length === 0 && relPath === "") {
      return (
        <div className="px-3 py-8 text-center text-xs text-[var(--ds-text-tertiary)]">
          {t("workbench.files.empty_dir")}
        </div>
      );
    }
    return entries.map((entry) => {
      const entryPath = joinRel(relPath, entry.name);
      const isOpen = entry.type === "dir" && expanded.has(entryPath);
      return (
        <div key={entryPath}>
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <button
                type="button"
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData("text/plain", entryPath);
                  event.dataTransfer.effectAllowed = "copy";
                }}
                onClick={() => (entry.type === "dir" ? toggleDir(entryPath) : void openPreview(entryPath))}
                className={cn(
                  "group/file flex h-7 w-[calc(100%-12px)] mx-1.5 items-center gap-1.5 rounded-[8px] pr-2.5 text-left text-compact text-[var(--ds-text-primary)] transition-colors hover:bg-[var(--ds-on-surface)] active:opacity-75",
                )}
                style={{ paddingLeft: depth * 12 + 8 }}
              >
                {entry.type === "dir" ? (
                  <>
                    {isOpen ? (
                      <ChevronDown className="size-3 shrink-0 text-[var(--ds-text-tertiary)]" />
                    ) : (
                      <ChevronRight className="size-3 shrink-0 text-[var(--ds-text-tertiary)]" />
                    )}
                    {isOpen ? (
                      <FolderOpen className="size-3.5 shrink-0 text-[var(--ds-icon)]" />
                    ) : (
                      <Folder className="size-3.5 shrink-0 text-[var(--ds-icon)]" />
                    )}
                  </>
                ) : (
                  <>
                    <span className="w-3 shrink-0" />
                    <FileEntryIcon name={entry.name} />
                  </>
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {entry.type === "file" ? (
                  <span className="shrink-0 text-mini tabular-nums text-[var(--ds-text-tertiary)]">
                    {formatSize(entry.size)}
                  </span>
                ) : null}
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent className="min-w-44">
              <ContextMenuItem onSelect={() => setRenameTarget({ path: entryPath, name: entry.name })}>
                {t("workbench.files.rename")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => void doReveal(entryPath)}>
                {t("workbench.files.reveal")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                variant="destructive"
                onSelect={() => void doDelete({ path: entryPath, isDir: entry.type === "dir" })}
              >
                {t("workbench.files.delete")}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          {isOpen ? (
            <div className="relative">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-0 bottom-1 w-px bg-[var(--ds-on-surface-active)]"
                style={{ left: depth * 12 + 19 }}
              />
              {renderEntries(entryPath, depth + 1)}
            </div>
          ) : null}
        </div>
      );
    });
  };

  if (!workspace) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <WorkbenchHeaderBar icon={<FolderTree className="size-4" />} title={t("workbench.files.title")} onClose={onClose} />
        <div className="p-4 text-xs text-[var(--ds-text-tertiary)]">{t("workbench.files.workspace_missing")}</div>
      </div>
    );
  }

  const openRebindDialog = () => {
    setRebindRoot(workspace.root);
    setRebindOpen(true);
  };

  const browseRebindFolder = async () => {
    try {
      const { open: openPicker } = await import("@tauri-apps/plugin-dialog");
      const picked = await openPicker({ directory: true, multiple: false });
      if (typeof picked === "string" && picked) {
        setRebindRoot(picked);
      }
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.failed")));
    }
  };

  const submitRebindFolder = async () => {
    const nextRoot = rebindRoot.trim();
    if (!nextRoot) return;
    setRebindSaving(true);
    try {
      await api.patch(`workspaces/${workspace.id}`, { root: nextRoot });
      await useWorkspaceStore.getState().refresh({ force: true });
      setRebindOpen(false);
      toast.success(t("workbench.files.rebind_saved"));
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workbench.files.rebind_failed")));
    } finally {
      setRebindSaving(false);
    }
  };

  if (isMissingFolder) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <WorkbenchHeaderBar
          icon={<FolderTree className="size-4" />}
          title={workspace.name}
          onClose={onClose}
          actions={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              aria-label={t("workbench.files.refresh")}
              title={t("workbench.files.refresh")}
              onClick={() => void useWorkspaceStore.getState().refresh({ force: true })}
            >
              <RefreshCw className="size-3.5" />
            </Button>
          }
        />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 py-8 text-center">
          <div className="flex size-10 items-center justify-center rounded-full bg-[var(--ds-on-surface)] text-[var(--ds-icon)]">
            <FolderSearch className="size-5" />
          </div>
          <div className="space-y-1">
            <div className="text-sm font-medium text-[var(--ds-text-primary)]">
              {t("workbench.files.missing_folder_title")}
            </div>
            <p className="text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              {t("workbench.files.missing_folder_desc")}
            </p>
          </div>
          <div
            className="max-w-full rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] px-2.5 py-1.5 font-mono text-[0.6875rem] [overflow-wrap:anywhere] text-[var(--ds-text-tertiary)]"
            title={workspace.root}
          >
            {workspace.root}
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            <Button type="button" size="compact" variant="tertiary" onClick={openRebindDialog}>
              <FolderOpen className="size-3.5" />
              {t("workbench.files.rebind_folder")}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="ghost"
              onClick={() => void useWorkspaceStore.getState().refresh({ force: true })}
            >
              <RefreshCw className="size-3.5" />
              {t("workbench.files.refresh")}
            </Button>
          </div>
        </div>

        <Dialog open={rebindOpen} onOpenChange={setRebindOpen}>
          <DialogContent className="sm:max-w-[440px]">
            <DialogHeader>
              <DialogTitle>{t("workbench.files.rebind_dialog_title")}</DialogTitle>
              <DialogDescription>{t("workbench.files.rebind_dialog_desc")}</DialogDescription>
            </DialogHeader>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitRebindFolder();
              }}
              className="space-y-3"
            >
              <div className="flex items-center gap-2">
                <Input
                  value={rebindRoot}
                  onChange={(event) => setRebindRoot(event.target.value)}
                  placeholder={t("workbench.files.rebind_path_placeholder")}
                  className="min-w-0 flex-1 font-mono text-xs"
                  autoFocus
                />
                {isTauriEnvironment() ? (
                  <Button type="button" size="compact" variant="tertiary" onClick={() => void browseRebindFolder()}>
                    {t("workbench.files.rebind_browse")}
                  </Button>
                ) : null}
              </div>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setRebindOpen(false)}>
                  {t("workbench.files.cancel")}
                </Button>
                <Button type="submit" disabled={rebindSaving || !rebindRoot.trim()}>
                  {rebindSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
                  {t("workbench.files.confirm")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  if (preview) {
    const canMarkdownPreview = preview.data?.kind === "text" && isMarkdownPath(preview.path);
    const shikiLang = inferShikiLanguage(preview.path);
    const fileBaseName = preview.path.split("/").pop() ?? preview.path;
    const parentSegments = preview.path.includes("/") ? preview.path.split("/").slice(0, -1) : [];

    return (
      <div className="flex h-full min-h-0 flex-col">
        <WorkbenchHeaderBar
          onClose={onClose}
          leading={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              onClick={() => setPreview(null)}
              aria-label={t("workbench.files.back")}
            >
              <ArrowLeft className="size-4" />
            </Button>
          }
          icon={<FileEntryIcon name={fileBaseName} />}
          title={fileBaseName}
          subtitle={preview.data ? formatSize(preview.data.size) : undefined}
          actions={
            <>
              {canMarkdownPreview ? (
                <SegmentedTabs
                  size="sm"
                  aria-label={fileBaseName}
                  items={modeItems}
                  value={previewMode}
                  onChange={setPreviewMode}
                />
              ) : null}
              {preview.data?.kind === "text" ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                  aria-label={t(copied ? "workbench.copied" : "workbench.copy")}
                  title={t(copied ? "workbench.copied" : "workbench.copy")}
                  onClick={() => {
                    if (preview.data?.kind !== "text") return;
                    void copyTextToClipboard(preview.data.text).then(() => {
                      setCopied(true);
                      window.clearTimeout(copyTimerRef.current);
                      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
                    });
                  }}
                >
                  {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
                </Button>
              ) : null}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                aria-label={t("workbench.files.reveal")}
                title={t("workbench.files.reveal")}
                onClick={() => void doReveal(preview.path)}
              >
                <ExternalLink className="size-3.5" />
              </Button>
            </>
          }
        />

        {parentSegments.length > 0 ? (
          <div className="flex items-center gap-1 overflow-x-auto px-3 pt-1.5 pb-0.5 text-mini text-[var(--ds-text-tertiary)]">
            <button
              type="button"
              onClick={() => setPreview(null)}
              className="shrink-0 hover:text-[var(--ds-text-primary)]"
            >
              {workspace.name}
            </button>
            {parentSegments.map((seg, idx) => {
              const folderPath = parentSegments.slice(0, idx + 1).join("/");
              return (
                <React.Fragment key={folderPath}>
                  <span className="opacity-50">/</span>
                  <button
                    type="button"
                    onClick={() => {
                      setExpanded((prev) => new Set([...prev, "", folderPath]));
                      if (children[folderPath] === undefined) void loadDir(folderPath);
                      setPreview(null);
                    }}
                    className="shrink-0 hover:text-[var(--ds-text-primary)]"
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto">
          {preview.data === null ? (
            <div className="flex h-full items-center justify-center">
              <Loader2 className="size-4 animate-spin text-[var(--ds-text-tertiary)]" />
            </div>
          ) : preview.data.kind === "image" ? (
            <div className="flex h-full items-center justify-center p-4">
              <img
                src={preview.data.dataUrl}
                alt={preview.path}
                className="max-h-full max-w-full rounded-[var(--ds-radius-md)] object-contain shadow-[var(--ds-elevation-100)]"
              />
            </div>
          ) : preview.data.kind === "text" ? (
            <>
              {preview.data.truncated ? (
                <div className="bg-[var(--ds-warning-bg)] px-3 py-1.5 text-xs text-[var(--ds-warning)]">
                  {t("workbench.files.preview_truncated")}
                </div>
              ) : null}
              {canMarkdownPreview && previewMode === "preview" ? (
                <div className="p-5">
                  <Markdown content={preview.data.text} />
                </div>
              ) : (
                <HighlightedCode
                  code={preview.data.text}
                  language={shikiLang}
                  className="styled-scrollbar min-h-full bg-transparent"
                  preClassName="!p-4 !text-xs !leading-5"
                />
              )}
            </>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-[var(--ds-text-tertiary)]">
              {t("workbench.files.binary_preview", { size: formatSize(preview.data.size) })}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <WorkbenchHeaderBar
        icon={<FolderTree className="size-4" />}
        title={workspace.name}
        onClose={onClose}
        actions={
          <>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              aria-label={t("workbench.files.agents_edit")}
              title={t("workbench.files.agents_edit")}
              onClick={() => void openAgentsDialog()}
            >
              <BookOpenText className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
              aria-label={t("workbench.files.refresh")}
              title={t("workbench.files.refresh")}
              onClick={() => {
                const dirs = Array.from(expanded);
                if (!dirs.includes("")) dirs.unshift("");
                setChildren({});
                for (const dir of dirs) void loadDir(dir);
              }}
            >
              <RefreshCw className="size-3.5" />
            </Button>
          </>
        }
      />
      <button
        type="button"
        onClick={() => void doReveal("")}
        className="flex items-center gap-1.5 px-3 pt-1.5 pb-1 text-left transition-colors hover:text-[var(--ds-text-secondary)]"
        title={workspace.root}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[0.6875rem] text-[var(--ds-text-tertiary)]">
          {workspace.root}
        </span>
      </button>
      <div className="min-h-0 flex-1 overflow-auto py-1">{renderEntries("", 0)}</div>

      <Dialog open={renameTarget !== null} onOpenChange={(open) => { if (!open) setRenameTarget(null); }}>
        <DialogContent className="sm:max-w-[380px]">
          <DialogHeader>
            <DialogTitle>{t("workbench.files.rename")}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get("name");
              void doRename(String(value ?? ""));
            }}
          >
            <Input name="name" defaultValue={renameTarget?.name ?? ""} autoFocus />
            <DialogFooter className="mt-4">
              <Button type="button" variant="secondary" onClick={() => setRenameTarget(null)}>
                {t("workbench.files.cancel")}
              </Button>
              <Button type="submit">{t("workbench.files.confirm")}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={agentsDialog !== null} onOpenChange={(open) => { if (!open) setAgentsDialog(null); }}>
        <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {t("workbench.files.agents_dialog_title", { name: agentsDialog?.data?.fileName ?? "AGENTS.md" })}
            </DialogTitle>
            <DialogDescription>
              {agentsDialog?.data && !agentsDialog.data.exists
                ? t("workbench.files.agents_dialog_create_hint")
                : t("workbench.files.agents_dialog_edit_hint")}
            </DialogDescription>
          </DialogHeader>
          {agentsDialog?.data === null ? (
            <div className="flex h-48 items-center justify-center">
              <Loader2 className="size-5 animate-spin text-[var(--ds-text-tertiary)]" />
            </div>
          ) : (
            <Textarea
              value={agentsDraft}
              onChange={(event) => setAgentsDraft(event.target.value)}
              spellCheck={false}
              className="min-h-64 flex-1 resize-none font-mono text-xs leading-5"
            />
          )}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setAgentsDialog(null)}>
              {t("workbench.files.cancel")}
            </Button>
            <Button type="button" disabled={agentsSaving || !agentsDialog?.data} onClick={() => void saveAgentsFile()}>
              {agentsSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {t("workbench.files.agents_save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
