// components/settings/data/backup.tsx — 数据管理 › 备份与恢复:本地备份与恢复、上次恢复报告、WebDAV、S3、隐藏助手恢复。
// WebDAV / S3 的配置表单在同目录 webdav.tsx / s3.tsx,远端操作共用 remote.tsx,按需勾选共用 backup-scope.tsx。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Download, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Notice } from "~/components/ui/notice";
import api, { appendWebAuthQuery, notifyWebAuthRequired } from "~/services/api";
import { handleBackupRestored } from "~/services/backup-refresh";
import { extractErrorMessage } from "~/lib/error";
import { isTauriEnvironment } from "~/lib/system-info";
import { patchSettingsLocal } from "~/lib/settings-patch";
import {
  patchBackupTask,
  sanitizeBackupItems,
  setLocalBackupItems,
  useBackupTaskStore,
  useIsAnyBackupBusy,
} from "~/stores/backup-task-store";
import type { BackupItem, Settings } from "~/types";
import { SettingsGroup, SettingsRows, SettingsStack } from "~/components/settings/shared";
import { BackupScopeRow } from "~/components/settings/data/backup-scope";
import { BackupProgress } from "~/components/settings/data/progress";
import { consumeBackupSse } from "~/components/settings/data/remote";
import {
  probeLocalBackupFile,
  probeLocalBackupPath,
  RestoreConfirmDialog,
  type RestoreConfirmTarget,
} from "~/components/settings/data/restore-confirm-dialog";
import { S3BackupCard } from "~/components/settings/data/s3";
import { WebDavBackupCard } from "~/components/settings/data/webdav";
import { AssistantRecoveryCard } from "~/components/settings/data/assistant-recovery";

function serializeItemsQueryParam(items: readonly BackupItem[]): string {
  return items.length > 0 ? items.join(",") : "none";
}

export function BackupSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  const importInputRef = React.useRef<HTMLInputElement>(null);
  const {
    localItems,
    exporting,
    importing,
    importPhase,
    importProgress,
    importStageProgress,
    exportLoaded: exportedBytes,
    exportTotal: exportTotalBytes,
    exportStageProgress,
  } = useBackupTaskStore();
  const anyBackupBusy = useIsAnyBackupBusy();
  const exportProgress = exportTotalBytes > 0 ? Math.round((exportedBytes / exportTotalBytes) * 100) : 0;

  type PendingLocalImport =
    | { mode: "file"; file: File; target: RestoreConfirmTarget }
    | { mode: "path"; sourcePath: string; fileName: string; target: RestoreConfirmTarget };

  const [pendingImport, setPendingImport] = React.useState<PendingLocalImport | null>(null);

  // 桌面端(Tauri)直接唤起系统保存对话框(移除历史多余的二次确认模态框)，
  // 并通过 `/api/data/export/to-path/stream` SSE 实时展示阶段进度条。
  const doExportToPickedPath = async () => {
    let target: string | null = null;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-")
        .replace(/T/, "_")
        .replace(/Z$/, "")
        .replace(/-/g, "")
        .slice(0, 15);
      target = await save({
        defaultPath: `rikkahub-backup-${stamp}.zip`,
        filters: [{ name: "Zip", extensions: ["zip"] }],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:data.export_failed"));
      return;
    }
    if (!target) return; // 用户取消:零生成零残留
    if (!target.toLowerCase().endsWith(".zip")) {
      target = `${target}.zip`;
    }

    patchBackupTask({
      exporting: true,
      exportStageProgress: { message: t("settings:data.preparing_file"), percent: 0 },
    });
    try {
      const data = await consumeBackupSse(
        "/api/data/export/to-path/stream",
        (message, percent) => {
          patchBackupTask({ exportStageProgress: { message, percent } });
        },
        JSON.stringify({ targetPath: target, items: localItems }),
      );
      toast.success(t("settings:data.export_done_path", { name: target }), { duration: 8000 });
      if (Array.isArray(data.warnings)) {
        for (const warning of data.warnings) {
          if (typeof warning === "string" && warning.trim()) {
            toast.warning(warning, { duration: 12000 });
          }
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:data.export_failed"));
    } finally {
      patchBackupTask({ exporting: false, exportStageProgress: null });
    }
  };

  const doExport = async () => {
    if (isTauriEnvironment()) {
      await doExportToPickedPath();
      return;
    }
    patchBackupTask({ exporting: true, exportLoaded: 0, exportTotal: 0, exportStageProgress: null });
    const prepToast = toast.loading(t("settings:data.export_preparing"));
    try {
      const itemsQuery = encodeURIComponent(serializeItemsQueryParam(localItems));
      const result: { blob: Blob; fileName: string; warnings: string[] } = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", appendWebAuthQuery(`/api/data/export?items=${itemsQuery}`));
        xhr.responseType = "blob";
        xhr.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            patchBackupTask({ exportTotal: ev.total, exportLoaded: ev.loaded });
          } else {
            patchBackupTask({ exportLoaded: ev.loaded });
          }
        };
        xhr.onerror = () => reject(new Error(t("settings:data.export_network_error")));
        xhr.onabort = () => reject(new Error(t("settings:data.export_cancelled")));
        xhr.onload = () => {
          if (xhr.status === 401) {
            notifyWebAuthRequired({ message: "Unauthorized", code: 401 });
            reject(new Error(t("settings:data.export_http_error", { status: 401 })));
            return;
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            const headerName = xhr.getResponseHeader("X-Export-Filename") || "";
            let warnings: string[] = [];
            const warningsHeader = xhr.getResponseHeader("X-Export-Warnings");
            if (warningsHeader) {
              try {
                const parsed = JSON.parse(warningsHeader);
                if (Array.isArray(parsed)) warnings = parsed.map((w) => String(w));
              } catch {
                warnings = [];
              }
            }
            const fallback = `rikkahub-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`;
            resolve({ blob: xhr.response as Blob, fileName: headerName || fallback, warnings });
          } else {
            reject(new Error(t("settings:data.export_http_error", { status: xhr.status })));
          }
        };
        xhr.send();
      });

      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = result.fileName;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);

      toast.dismiss(prepToast);
      toast.success(t("settings:data.export_done", { name: result.fileName }), { duration: 8000 });
      for (const warning of result.warnings) {
        toast.warning(warning, { duration: 12000 });
      }
    } catch (error) {
      toast.dismiss(prepToast);
      toast.error(extractErrorMessage(error, t("settings:data.export_failed")));
    } finally {
      patchBackupTask({ exporting: false, exportLoaded: 0, exportTotal: 0 });
    }
  };

  const handlePickImportFromTauriPath = async () => {
    let sourcePath: string | null = null;
    try {
      const { open: openPicker } = await import("@tauri-apps/plugin-dialog");
      const picked = await openPicker({
        multiple: false,
        directory: false,
        filters: [{ name: "Zip", extensions: ["zip"] }],
      });
      const candidate = Array.isArray(picked) ? picked[0] : picked;
      sourcePath = typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:data.import_failed"));
      return;
    }
    if (!sourcePath) return;

    const pickedPath = sourcePath;
    const baseName = pickedPath.replace(/\\/g, "/").split("/").pop() || pickedPath;
    setPendingImport({
      mode: "path",
      sourcePath: pickedPath,
      fileName: baseName,
      target: {
        fileName: baseName,
        sizeBytes: 0,
        preferredItems: localItems,
        inspection: null,
        probing: true,
      },
    });
    try {
      const probed = await probeLocalBackupPath(pickedPath);
      const resolvedName = probed.fileName || baseName;
      setPendingImport((current) =>
        current && current.mode === "path" && current.sourcePath === pickedPath
          ? {
              mode: "path",
              sourcePath: pickedPath,
              fileName: resolvedName,
              target: {
                fileName: resolvedName,
                sizeBytes: probed.sizeBytes,
                preferredItems: localItems,
                inspection: probed.inspection,
                probing: false,
              },
            }
          : current,
      );
    } catch (err) {
      setPendingImport((current) =>
        current && current.mode === "path" && current.sourcePath === pickedPath ? null : current,
      );
      toast.error(extractErrorMessage(err, t("settings:data.import_failed")));
    }
  };

  const handleTriggerLocalImport = () => {
    if (isTauriEnvironment()) {
      void handlePickImportFromTauriPath();
      return;
    }
    importInputRef.current?.click();
  };

  const handleSelectImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setPendingImport({
      mode: "file",
      file,
      target: {
        fileName: file.name,
        sizeBytes: file.size,
        preferredItems: localItems,
        inspection: null,
        probing: true,
      },
    });
    try {
      const inspection = await probeLocalBackupFile(file);
      setPendingImport((current) =>
        current && current.mode === "file" && current.file === file
          ? {
              mode: "file",
              file,
              target: {
                fileName: file.name,
                sizeBytes: file.size,
                preferredItems: localItems,
                inspection,
                probing: false,
              },
            }
          : current,
      );
    } catch (err) {
      setPendingImport((current) =>
        current && current.mode === "file" && current.file === file ? null : current,
      );
      toast.error(extractErrorMessage(err, t("settings:data.import_failed")));
    }
  };

  const applyCompletedImportPayload = async (
    result: {
      source?: unknown;
      format?: unknown;
      appliedItems?: unknown;
      restoredAtTimestamp?: unknown;
      summary?: unknown;
      warnings?: unknown;
      settings?: unknown;
    },
    fileName: string,
    chosenItems: BackupItem[],
  ) => {
    const format: "pc-zip" | "android-zip" =
      result.format === "android-zip" || result.source === "android-zip"
        ? "android-zip"
        : "pc-zip";
    await handleBackupRestored({
      settings: result.settings as Settings | undefined,
      event: {
        timestamp:
          typeof result.restoredAtTimestamp === "number" ? result.restoredAtTimestamp : undefined,
        source: `local:${fileName}`,
        format,
        appliedItems: Array.isArray(result.appliedItems)
          ? sanitizeBackupItems(result.appliedItems, chosenItems)
          : chosenItems,
      },
    });

    if (format === "android-zip") {
      const lines = Array.isArray(result.summary)
        ? result.summary.map((s) => String(s)).filter(Boolean)
        : [];
      toast.success(
        lines.length
          ? t("settings:data.import_android_lines", { lines: lines.join("；") })
          : t("settings:data.import_android"),
      );
    } else {
      toast.success(t("settings:data.import_done"));
    }
    if (Array.isArray(result.warnings)) {
      for (const warning of result.warnings) {
        if (typeof warning === "string" && warning.trim()) {
          toast.warning(warning, { duration: 15000 });
        }
      }
    }
  };

  const executeConfirmedImport = async (chosenItems: BackupItem[]) => {
    const active = pendingImport;
    setPendingImport(null);
    if (!active) return;

    if (active.mode === "path") {
      patchBackupTask({
        importing: true,
        importPhase: "processing",
        importProgress: 0,
        importStageProgress: { message: t("settings:data.preparing"), percent: 0 },
      });
      try {
        const data = await consumeBackupSse(
          "/api/data/import/from-path/stream",
          (message, percent) => {
            patchBackupTask({ importStageProgress: { message, percent } });
          },
          JSON.stringify({ sourcePath: active.sourcePath, items: chosenItems }),
        );
        await applyCompletedImportPayload(data, active.fileName, chosenItems);
      } catch (error) {
        toast.error(extractErrorMessage(error, t("settings:data.import_failed")));
      } finally {
        patchBackupTask({
          importing: false,
          importPhase: "idle",
          importProgress: 0,
          importStageProgress: null,
        });
      }
      return;
    }

    const { file } = active;
    patchBackupTask({
      importing: true,
      importPhase: "uploading",
      importProgress: 0,
      importStageProgress: null,
    });
    try {
      const itemsParam = serializeItemsQueryParam(chosenItems);
      const result = await new Promise<{
        status: string;
        source?: string;
        format?: "pc-zip" | "android-zip";
        appliedItems?: BackupItem[];
        restoredAtTimestamp?: number;
        summary?: string[];
        warnings?: string[];
        settings: Settings;
      }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", appendWebAuthQuery(`/api/data/import?items=${encodeURIComponent(itemsParam)}`));
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
        xhr.setRequestHeader("X-Backup-Items", itemsParam);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            patchBackupTask({ importProgress: pct });
          }
        };
        xhr.upload.onload = () => {
          patchBackupTask({ importPhase: "processing" });
        };
        xhr.onload = () => {
          if (xhr.status === 401) {
            notifyWebAuthRequired({ message: "Unauthorized", code: 401 });
            reject(new Error("HTTP 401"));
            return;
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText));
            } catch {
              reject(new Error("Invalid server response"));
            }
          } else {
            let serverError = `HTTP ${xhr.status}`;
            try {
              const parsed = JSON.parse(xhr.responseText) as { error?: string; errorCode?: string };
              serverError = extractErrorMessage(parsed, parsed.error || serverError);
            } catch {
              /* keep status code */
            }
            reject(new Error(serverError));
          }
        };
        xhr.onerror = () => reject(new Error(t("settings:data.import_network_error")));
        xhr.onabort = () => reject(new Error(t("settings:data.import_cancelled")));
        xhr.timeout = 0;
        xhr.send(file);
      });

      await applyCompletedImportPayload(result, file.name, chosenItems);
    } catch (error) {
      toast.error(extractErrorMessage(error, t("settings:data.import_failed")));
    } finally {
      patchBackupTask({
        importing: false,
        importPhase: "idle",
        importProgress: 0,
        importStageProgress: null,
      });
    }
  };

  return (
    <>
      <SettingsStack>
        <SettingsGroup
          title={t("settings:data.backup_title")}
          description={t("settings:data.backup_desc")}
        >
          <SettingsRows className="mt-2">
            <BackupScopeRow
              value={localItems}
              onChange={setLocalBackupItems}
              disabled={anyBackupBusy}
            />
          </SettingsRows>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              variant="tertiary"
              size="compact"
              onClick={() => void doExport()}
              disabled={anyBackupBusy}
            >
              {exporting ? <Loader2 className="animate-spin" /> : <Download />}
              {t("settings:data.export_backup")}
            </Button>
            <Button
              variant="tertiary"
              size="compact"
              onClick={handleTriggerLocalImport}
              disabled={anyBackupBusy}
            >
              {importing ? <Loader2 className="animate-spin" /> : <Upload />}
              {t("settings:data.import_backup")}
            </Button>
            <input
              ref={importInputRef}
              className="sr-only"
              type="file"
              accept="application/zip,.zip"
              onChange={(event) => void handleSelectImportFile(event)}
            />
          </div>
          {exporting ? (
            exportStageProgress ? (
              <BackupProgress
                label={exportStageProgress.message}
                detail={
                  exportStageProgress.percent > 0
                    ? t("settings:data.progress_percent", { percent: exportStageProgress.percent })
                    : undefined
                }
                percent={exportStageProgress.percent > 0 ? exportStageProgress.percent : null}
              />
            ) : (
              <BackupProgress
                label={exportTotalBytes > 0 ? t("settings:data.downloading") : t("settings:data.preparing_file")}
                detail={
                  exportTotalBytes > 0
                    ? t("settings:data.progress_mb", {
                        loaded: (exportedBytes / (1024 * 1024)).toFixed(1),
                        total: (exportTotalBytes / (1024 * 1024)).toFixed(1),
                        percent: exportProgress,
                      })
                    : undefined
                }
                percent={exportTotalBytes > 0 ? exportProgress : null}
                hint={exportTotalBytes === 0 ? t("settings:data.pack_slow") : undefined}
              />
            )
          ) : null}
          {importing ? (
            importStageProgress ? (
              <BackupProgress
                label={importStageProgress.message}
                detail={
                  importStageProgress.percent > 0
                    ? t("settings:data.progress_percent", { percent: importStageProgress.percent })
                    : undefined
                }
                percent={importStageProgress.percent > 0 ? importStageProgress.percent : null}
              />
            ) : (
              <BackupProgress
                label={
                  importPhase === "uploading"
                    ? t("settings:data.uploading")
                    : importPhase === "processing"
                      ? t("settings:data.extracting")
                      : t("settings:data.preparing")
                }
                detail={
                  importPhase === "uploading"
                    ? t("settings:data.progress_percent", { percent: importProgress })
                    : undefined
                }
                percent={importPhase === "uploading" ? importProgress : null}
                hint={importPhase === "processing" ? t("settings:data.extract_slow") : undefined}
              />
            )
          ) : null}
        </SettingsGroup>

        <RestoreReport report={settings.lastRestoreReport} />
        <WebDavBackupCard
          config={settings.webDavConfig}
          className="border-t border-[var(--ds-divider)] pt-6"
        />
        <S3BackupCard
          config={settings.s3Config}
          className="border-t border-[var(--ds-divider)] pt-6"
        />
      </SettingsStack>
      {/* 恢复卡自带扫描门控:无缺失时不渲染,放在栈尾不占健康用户的视野 */}
      <AssistantRecoveryCard />
      <RestoreConfirmDialog
        target={pendingImport?.target ?? null}
        onCancel={() => setPendingImport(null)}
        onConfirm={(chosen) => void executeConfirmedImport(chosen)}
      />
    </>
  );
}

/**
 * 上次恢复的降级与安全提示报告（包含 custom_js 安全提醒、会话库降级、损坏节点跳过、占位裂图提示等）。
 * 仅在确有安全提醒或降级项时常驻展示（纯正常去重不单独弹出），点击「知道了」由后端持久化清除。
 */
function RestoreReport({ report }: { report: Settings["lastRestoreReport"] }) {
  const { t } = useTranslation();
  const [dismissing, setDismissing] = React.useState(false);

  const extraWarnings = (report?.warnings ?? []).filter(Boolean);
  const placeholdersCreated = report?.placeholdersCreated ?? 0;
  const hasActionableFinding = Boolean(
    report &&
      (report.customJsWarning ||
        report.dbReadError ||
        report.messageNodesUnreadable > 0 ||
        placeholdersCreated > 0 ||
        extraWarnings.length > 0),
  );
  if (!report || !hasActionableFinding) return null;

  const dismiss = async () => {
    setDismissing(true);
    try {
      await api.delete("data/restore-report");
      patchSettingsLocal({ lastRestoreReport: null });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:common.save_failed"));
    } finally {
      setDismissing(false);
    }
  };
  return (
    <Notice
      tone="warning"
      action={
        <Button size="compact" variant="tertiary" disabled={dismissing} onClick={() => void dismiss()}>
          {t("settings:data.restore_report_dismiss")}
        </Button>
      }
    >
      <div className="font-medium">
        {t("settings:data.restore_report_title")} · {new Date(report.finishedAt).toLocaleString()}
      </div>
      <ul className="mt-1.5 list-inside list-disc space-y-0.5">
        {report.customJsWarning ? <li>{report.customJsWarning}</li> : null}
        {report.dbReadError ? (
          <li>{t("settings:data.restore_report_db_error", { error: report.dbReadError })}</li>
        ) : null}
        {report.messageNodesUnreadable > 0 ? (
          <li>{t("settings:data.restore_report_nodes_skipped", { count: report.messageNodesUnreadable })}</li>
        ) : null}
        {placeholdersCreated > 0 ? (
          <li>{t("settings:data.restore_report_placeholders", { count: placeholdersCreated })}</li>
        ) : null}
        {extraWarnings.map((warning, idx) => (
          <li key={idx}>{warning}</li>
        ))}
        {report.filesDeduped > 0 ? (
          <li className="text-[var(--ds-text-secondary)]">
            {t("settings:data.restore_report_files_deduped", { count: report.filesDeduped })}
          </li>
        ) : null}
      </ul>
    </Notice>
  );
}
