import * as React from "react";
import { useTranslation } from "react-i18next";

import { Check, Code2, Copy, X } from "lucide-react";

import { HighlightedCode } from "~/components/markdown/code-block";
import Markdown from "~/components/markdown/markdown";
import { MermaidDiagram } from "~/components/markdown/mermaid-diagram";
import { Button } from "~/components/ui/button";
import { SegmentedTabs, type SegmentedItem } from "~/components/ui/segmented-tabs";
import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";

import { getCodePreviewLanguage } from "./code-preview-language";
import { WorkspaceFilesPanel } from "./workspace-files-panel";
import type { WorkbenchPanel } from "./workbench-context";

interface WorkbenchHostProps {
  panel: WorkbenchPanel;
  onClose: () => void;
  className?: string;
}

interface WorkbenchPanelRenderer {
  render: (panel: WorkbenchPanel, onClose: () => void) => React.ReactNode;
}

function readStringField(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === "string" ? value : "";
}

/** 工作台统一单行 40px 融合头栏:彻底废除原先"外层标题+类型枚举 + 内层二次工具栏"的双头栏堆叠。 */
export function WorkbenchHeaderBar({
  icon,
  title,
  subtitle,
  leading,
  actions,
  onClose,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  leading?: React.ReactNode;
  actions?: React.ReactNode;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--ds-on-surface)] px-3">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {leading}
        {icon ? <span className="inline-flex shrink-0 text-[var(--ds-icon)]">{icon}</span> : null}
        <span className="truncate text-compact font-medium text-[var(--ds-text-primary)]">{title}</span>
        {subtitle ? (
          <span className="shrink-0 text-mini tabular-nums text-[var(--ds-text-tertiary)]">{subtitle}</span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        <Button
          aria-label={t("workbench.close_panel")}
          title={t("workbench.close_panel")}
          type="button"
          size="icon-xs"
          variant="ghost"
          className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
          onClick={onClose}
        >
          <X className="size-4" />
        </Button>
      </div>
    </header>
  );
}

function CodePreviewPanel({ panel, onClose }: { panel: WorkbenchPanel; onClose: () => void }) {
  const { t } = useTranslation();
  const [mode, setMode] = React.useState<"preview" | "source">("preview");
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<number>(0);

  React.useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const language = readStringField(panel.payload, "language");
  const normalizedLanguage = getCodePreviewLanguage(language);
  const code = readStringField(panel.payload, "code");

  const canRenderPreview =
    normalizedLanguage === "html" ||
    normalizedLanguage === "svg" ||
    normalizedLanguage === "markdown" ||
    normalizedLanguage === "mermaid";

  React.useEffect(() => {
    setMode(canRenderPreview ? "preview" : "source");
  }, [canRenderPreview, panel.payload]);

  const modeItems = React.useMemo<SegmentedItem<"preview" | "source">[]>(
    () => [
      { value: "preview", label: t("workbench.preview") },
      { value: "source", label: t("workbench.source_code") },
    ],
    [t],
  );

  const handleCopy = React.useCallback(() => {
    if (!code) return;
    void copyTextToClipboard(code).then(() => {
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    });
  }, [code]);

  const iframeDoc = React.useMemo(() => {
    if (normalizedLanguage === "html") {
      return code;
    }
    if (normalizedLanguage === "svg") {
      return `<!doctype html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;padding:16px;background:transparent;">${code}</body></html>`;
    }
    return "";
  }, [code, normalizedLanguage]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <WorkbenchHeaderBar
        icon={<Code2 className="size-4" />}
        title={panel.title || language || "Code"}
        onClose={onClose}
        actions={
          <>
            {canRenderPreview ? (
              <SegmentedTabs
                size="sm"
                aria-label={panel.title}
                items={modeItems}
                value={mode}
                onChange={setMode}
              />
            ) : null}
            {code ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="size-7 rounded-full text-[var(--ds-icon)] hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)]"
                onClick={handleCopy}
                aria-label={t(copied ? "workbench.copied" : "workbench.copy")}
                title={t(copied ? "workbench.copied" : "workbench.copy")}
              >
                {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              </Button>
            ) : null}
          </>
        }
      />

      <div className="flex-1 min-h-0">
        {mode === "preview" && canRenderPreview ? (
          normalizedLanguage === "markdown" ? (
            <div className="h-full overflow-auto p-5">
              <Markdown content={code} />
            </div>
          ) : normalizedLanguage === "mermaid" ? (
            <MermaidDiagram code={code} fullHeight />
          ) : (
            <iframe
              title={panel.title}
              sandbox="allow-scripts"
              srcDoc={iframeDoc}
              className="h-full w-full border-0"
            />
          )
        ) : code ? (
          <HighlightedCode
            code={code}
            language={language}
            className="styled-scrollbar h-full bg-transparent"
            preClassName="!p-4 !text-xs !leading-5"
          />
        ) : (
          <pre className="h-full overflow-auto p-4 font-mono text-xs text-[var(--ds-text-tertiary)]">
            {t("workbench.empty_content")}
          </pre>
        )}
      </div>
    </div>
  );
}

function UnknownPanel({ panel, onClose }: { panel: WorkbenchPanel; onClose: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <WorkbenchHeaderBar title={panel.title} onClose={onClose} />
      <div className="flex-1 overflow-auto p-4">
        <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3 font-mono text-xs">
          <pre>{JSON.stringify(panel.payload, null, 2)}</pre>
        </div>
      </div>
    </div>
  );
}

const PANEL_RENDERERS: Record<string, WorkbenchPanelRenderer> = {
  "code-preview": {
    render: (panel, onClose) => <CodePreviewPanel panel={panel} onClose={onClose} />,
  },
  // 工作区文件面板(M3-5,§4.4)
  "workspace-files": {
    render: (panel, onClose) => (
      <WorkspaceFilesPanel
        workspaceId={readStringField(panel.payload, "workspaceId")}
        initialFile={readStringField(panel.payload, "initialFile") || undefined}
        onClose={onClose}
      />
    ),
  },
};

export function WorkbenchHost({ panel, onClose, className }: WorkbenchHostProps) {
  const renderer = PANEL_RENDERERS[panel.type];

  return (
    <section className={cn("flex h-full min-h-0 flex-col text-[var(--ds-text-primary)]", className)}>
      <div key={`${panel.type}:${readStringField(panel.payload, "workspaceId") || panel.title}`} className="rk-content-enter flex h-full min-h-0 flex-1 flex-col">
        {renderer ? renderer.render(panel, onClose) : <UnknownPanel panel={panel} onClose={onClose} />}
      </div>
    </section>
  );
}
