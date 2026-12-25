import * as React from "react";
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  FileText,
  Package,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import Logo from "~/components/logo";
import Markdown from "~/components/markdown/markdown";
import { Button } from "~/components/ui/button";
import { Collapse } from "~/components/ui/collapse";
import { CopyButton } from "~/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/ui/dialog";
import { Notice } from "~/components/ui/notice";
import { ScrollArea } from "~/components/ui/scroll-area";
import { restartDesktopApp } from "~/lib/desktop-restart";
import { openExternal } from "~/lib/external-link";
import { isTauriEnvironment } from "~/lib/system-info";
import { cn } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";

export type UpdateInfo = {
  current: string;
  latest: string;
  isNewer: boolean;
  isSkipped?: boolean;
  title: string;
  notes: string;
  htmlUrl: string;
  downloadUrl: string;
  fileName: string;
  size: number;
  cachedInstallerPath?: string | null;
  /** 运行平台，决定走哪种更新应用流程（win→NSIS 安装器，linux→二进制替换）。 */
  platform?: "win" | "mac" | "linux";
  /** 容器化部署（Docker 等）无法原地更新，前端改为提示 docker pull。 */
  containerized?: boolean;
  /** 系统包管理器部署（AUR / pacman / apt / Nix，位于 /opt 或 /usr）无法原地写盘，提示走包管理器升级。 */
  packageManaged?: boolean;
};

export type UpdateStage =
  | "latest"
  | "overview"
  | "downloading"
  | "ready"
  | "launching"
  | "error";

interface UpdateDialogProps {
  info: UpdateInfo;
  open: boolean;
  onClose: () => void;
}

export function formatVersionTag(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return "";
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

export function formatTransferSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  const mb = bytesPerSec / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
  const kb = bytesPerSec / 1024;
  return `${Math.max(1, Math.round(kb))} KB/s`;
}

export function extractFileName(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] || trimmed;
}

export function resolveDisplayReleaseTitle(info: UpdateInfo, fallback: string): string {
  const raw = info.title?.trim();
  if (!raw) return fallback;
  const normalizedTitle = raw.replace(/^v/i, "").toLowerCase();
  const normalizedLatest = info.latest.trim().replace(/^v/i, "").toLowerCase();
  if (!normalizedTitle || normalizedTitle === normalizedLatest) return fallback;
  return raw;
}

export function resolveUpdateStage(params: {
  isNewer: boolean;
  downloading: boolean;
  installerLaunching: boolean;
  installerPath: string | null;
  errorMessage: string | null;
}): UpdateStage {
  if (!params.isNewer) return "latest";
  if (params.installerLaunching) return "launching";
  if (params.downloading) return "downloading";
  if (params.errorMessage) return "error";
  if (params.installerPath) return "ready";
  return "overview";
}

function StepJourneyRail({
  stage,
  errorKind,
}: {
  stage: UpdateStage;
  errorKind: "download" | "launch";
}) {
  const { t } = useTranslation("common");
  const activeStep =
    stage === "overview"
      ? 0
      : stage === "downloading" || (stage === "error" && errorKind === "download")
        ? 1
        : 2;

  const steps = [
    { key: "overview", label: t("update.step_overview") },
    { key: "download", label: t("update.step_download") },
    { key: "install", label: t("update.step_install") },
  ] as const;

  return (
    <div
      aria-label="Update progress"
      className="flex items-center gap-2 px-6 pb-3.5 select-none"
    >
      {steps.map((step, idx) => {
        const isDone = idx < activeStep || (idx === 2 && stage === "launching");
        const isCurrent = idx === activeStep && !isDone;
        const isErrorStep = stage === "error" && idx === activeStep;

        return (
          <React.Fragment key={step.key}>
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  "inline-flex size-5 shrink-0 items-center justify-center rounded-full text-mini font-medium tabular-nums transition-colors duration-200",
                  isErrorStep
                    ? "bg-[var(--ds-danger-bg)] text-[var(--ds-danger)]"
                    : isDone
                      ? "bg-[var(--ds-success-bg)] text-[var(--ds-success)]"
                      : isCurrent
                        ? "bg-[var(--ds-brand-primary)] text-[var(--ds-brand-primary-text)]"
                        : "bg-[var(--ds-on-surface)] text-[var(--ds-text-secondary)]",
                )}
              >
                {isDone ? <Check className="size-3 stroke-[2.5]" /> : idx + 1}
              </span>
              <span
                className={cn(
                  "truncate text-xs transition-colors duration-200",
                  isErrorStep
                    ? "font-medium text-[var(--ds-danger)]"
                    : isCurrent
                      ? "font-medium text-[var(--ds-text-primary)]"
                      : "text-[var(--ds-text-secondary)]",
                )}
              >
                {step.label}
              </span>
            </div>
            {idx < steps.length - 1 ? (
              <div
                aria-hidden="true"
                className="relative h-px flex-1 overflow-hidden rounded-full bg-[var(--ds-divider)]"
              >
                <div
                  className={cn(
                    "absolute inset-y-0 left-0 rounded-full transition-all duration-300 ease-(--ds-ease-soft)",
                    idx < activeStep
                      ? "w-full bg-[var(--ds-success)] opacity-60"
                      : isCurrent
                        ? "w-1/2 bg-[var(--ds-brand-primary)] opacity-45"
                        : "w-0",
                  )}
                />
              </div>
            ) : null}
          </React.Fragment>
        );
      })}
    </div>
  );
}

function ReleaseNotesSheet({
  notes,
  title,
  htmlUrl,
  maxHeightClass = "max-h-[284px]",
}: {
  notes: string;
  title: string;
  htmlUrl?: string;
  maxHeightClass?: string;
}) {
  const { t } = useTranslation("common");
  const trimmedNotes = notes.trim();

  const handleNotesClick = React.useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.getAttribute("href")?.trim();
    if (!href || href.startsWith("#")) return;
    if (/^https?:\/\//i.test(href)) {
      event.preventDefault();
      void openExternal(href);
    }
  }, []);

  return (
    <div className="overflow-hidden rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-100)] shadow-[var(--ds-tool-card-shadow)]">
      <div className="flex items-center justify-between gap-3 border-b border-[var(--ds-divider)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="size-4 shrink-0 text-[var(--ds-icon)]" />
          <span className="truncate text-compact font-medium text-[var(--ds-text-primary)]">
            {title}
          </span>
        </div>
        {htmlUrl ? (
          <button
            type="button"
            onClick={() => void openExternal(htmlUrl)}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] focus-visible:ring-2 focus-visible:ring-ring/40 outline-none"
          >
            <span>{t("update.view_on_github")}</span>
            <ArrowUpRight className="size-3" />
          </button>
        ) : null}
      </div>
      {trimmedNotes ? (
        <ScrollArea data-update-scroll="" className={maxHeightClass}>
          <div className="px-4 py-3.5" onClick={handleNotesClick}>
            <Markdown
              content={trimmedNotes}
              className="rk-update-notes"
              showMessageLinkIcons={false}
            />
          </div>
        </ScrollArea>
      ) : (
        <div className="px-4 py-5 text-xs leading-relaxed text-[var(--ds-text-tertiary)]">
          {t("update.notes_empty")}
        </div>
      )}
    </div>
  );
}

function PackagePathStrip({
  installerPath,
  sizeBytes,
}: {
  installerPath: string;
  sizeBytes: number;
}) {
  const { t } = useTranslation("common");
  const fileName = extractFileName(installerPath);
  const sizeLabel = formatByteSize(sizeBytes);

  return (
    <div className="flex items-center gap-2.5 rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-300)]/70 px-3 py-2 shadow-[var(--ds-tool-card-shadow)]">
      <div className="flex size-7 shrink-0 items-center justify-center rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-elevated)] text-[var(--ds-text-secondary)] shadow-[var(--ds-elevation-100)]">
        <Package className="size-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-mono text-xs font-medium text-[var(--ds-text-primary)]">
            {fileName}
          </span>
          {sizeLabel ? (
            <span className="shrink-0 font-mono text-mini text-[var(--ds-text-tertiary)] tabular-nums">
              {sizeLabel}
            </span>
          ) : null}
        </div>
        <div
          className="truncate font-mono text-mini text-[var(--ds-text-tertiary)]"
          title={installerPath}
        >
          {installerPath}
        </div>
      </div>
      <CopyButton
        text={installerPath}
        label={t("update.copy_path")}
        copiedLabel={t("update.copied_path")}
        className="size-7 shrink-0"
      />
    </div>
  );
}

export function UpdateDialog({ info, open, onClose }: UpdateDialogProps) {
  const { t } = useTranslation("common");
  const isTauri = isTauriEnvironment();
  const [downloading, setDownloading] = React.useState(false);
  const [downloadProgress, setDownloadProgress] = React.useState(0);
  const [downloadedBytes, setDownloadedBytes] = React.useState(0);
  const [totalBytes, setTotalBytes] = React.useState(0);
  const [speedBytesPerSec, setSpeedBytesPerSec] = React.useState(0);
  const [installerPath, setInstallerPath] = React.useState<string | null>(
    info.cachedInstallerPath ?? null,
  );
  const [installerSize, setInstallerSize] = React.useState<number>(info.size || 0);
  const [installerCached, setInstallerCached] = React.useState(!!info.cachedInstallerPath);
  const [installerLaunching, setInstallerLaunching] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [errorKind, setErrorKind] = React.useState<"download" | "launch">("download");
  const [notesExpanded, setNotesExpanded] = React.useState(false);

  const abortRef = React.useRef<AbortController | null>(null);
  const speedSampleRef = React.useRef<{ time: number; bytes: number; ema: number }>({
    time: 0,
    bytes: 0,
    ema: 0,
  });

  // 当检查到新版本对象变化时（例如从设置页再次触发检查更新），同步缓存状态。
  React.useEffect(() => {
    setInstallerPath(info.cachedInstallerPath ?? null);
    setInstallerCached(Boolean(info.cachedInstallerPath));
    setInstallerSize(info.size || 0);
    setErrorMessage(null);
    setNotesExpanded(false);
  }, [info.latest, info.cachedInstallerPath, info.size]);

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const canDirectUpdate =
    info.isNewer &&
    !info.containerized &&
    !info.packageManaged &&
    Boolean(info.downloadUrl);

  const stage = resolveUpdateStage({
    isNewer: info.isNewer,
    downloading,
    installerLaunching,
    installerPath,
    errorMessage,
  });

  // 首开帧由外层 DialogContent 统一播放进场动效，内层主体不叠双重 .rk-content-enter 透明度层；
  // 仅在弹窗已打开状态下发生过任意阶段跃迁(含返回 overview)后启用阶段切换淡入（与 SettingsDialogBody 闩锁同构）。
  const openedStageRef = React.useRef<UpdateStage | null>(null);
  const hasSwitchedStageRef = React.useRef(false);
  if (!open) {
    openedStageRef.current = null;
    hasSwitchedStageRef.current = false;
  } else if (openedStageRef.current === null) {
    openedStageRef.current = stage;
  } else if (openedStageRef.current !== stage) {
    hasSwitchedStageRef.current = true;
  }
  const animateStageSwitch = open && hasSwitchedStageRef.current;

  const isLocked = stage === "downloading" || stage === "launching";

  const resetTransientDownload = () => {
    setDownloading(false);
    setDownloadProgress(0);
    setDownloadedBytes(0);
    setTotalBytes(0);
    setSpeedBytesPerSec(0);
    speedSampleRef.current = { time: 0, bytes: 0, ema: 0 };
  };

  const handleClose = () => {
    if (isLocked) return;
    onClose();
    resetTransientDownload();
    setErrorMessage(null);
    setNotesExpanded(false);
  };

  const cancelDownload = () => {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
    resetTransientDownload();
    setErrorMessage(null);
    toast.info(t("update.download_cancelled"));
  };

  const skipThisVersion = async () => {
    try {
      await api.post("update/skip", { version: info.latest });
      toast.success(t("update.skip_success", { version: info.latest }));
    } catch {
      toast.error(t("update.op_failed"));
    }
    onClose();
  };

  const downloadAndInstall = async () => {
    if (!info.downloadUrl || downloading) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setErrorMessage(null);
    setDownloading(true);
    setDownloadProgress(0);
    setDownloadedBytes(0);
    setTotalBytes(info.size || 0);
    setSpeedBytesPerSec(0);
    speedSampleRef.current = { time: performance.now(), bytes: 0, ema: 0 };

    try {
      // 后端用 text/event-stream 流式推 {type:"progress"|"done"|"error"}。fetch + ReadableStream
      // 解析每个事件实时更新进度条——之前 XHR 监听响应进度,但后端 arrayBuffer 下完才返回,
      // 下载期间一个字节都不吐,进度条自然不动。
      const res = await fetch(appendWebAuthQuery("/api/update/download"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: info.downloadUrl, fileName: info.fileName }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const result = { path: "", size: 0, done: false };
      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data: ")) return;
        let evt: {
          type?: string;
          loaded?: number;
          total?: number;
          percent?: number;
          path?: string;
          size?: number;
          message?: string;
        };
        try {
          evt = JSON.parse(trimmed.slice(6));
        } catch {
          return;
        }
        if (evt.type === "progress") {
          const loaded = Number(evt.loaded) || 0;
          const total = Number(evt.total) || info.size || 0;
          const percent = Number(evt.percent) || 0;
          setTotalBytes(total);
          setDownloadedBytes(loaded);
          setDownloadProgress(percent);

          const now = performance.now();
          const sample = speedSampleRef.current;
          const elapsedMs = now - sample.time;
          if (elapsedMs >= 260 && loaded > sample.bytes) {
            const instant = ((loaded - sample.bytes) * 1000) / elapsedMs;
            const smoothed = sample.ema > 0 ? sample.ema * 0.65 + instant * 0.35 : instant;
            speedSampleRef.current = { time: now, bytes: loaded, ema: smoothed };
            setSpeedBytesPerSec(smoothed);
          }
        } else if (evt.type === "done") {
          result.path = String(evt.path ?? "");
          result.size = Number(evt.size) || 0;
          result.done = true;
        } else if (evt.type === "error") {
          throw new Error(String(evt.message || t("update.download_failed")));
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      }
      if (buffer.trim()) handleLine(buffer);
      if (!result.done) throw new Error(t("update.download_incomplete"));
      setInstallerPath(result.path);
      setInstallerSize(result.size || info.size || 0);
      setInstallerCached(false);
      setDownloadProgress(100);
      setNotesExpanded(false);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      const message = err instanceof Error ? err.message : t("update.download_failed");
      setErrorKind("download");
      setErrorMessage(message);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setDownloading(false);
    }
  };

  // Windows only: hand the downloaded installer to the Tauri shell, which launches it as a
  // detached NSIS process and then we exit so the installer's "close target app" check passes.
  const launchAndExit = async () => {
    if (!installerPath) return;
    setErrorMessage(null);
    setInstallerLaunching(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("launch_installer", { path: installerPath });
      toast.success(t("update.installer_launched"));
      await new Promise((resolve) => setTimeout(resolve, 800));
      const { exit } = await import("@tauri-apps/plugin-process");
      await exit(0);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : t("update.installer_launch_failed");
      setErrorKind("launch");
      setErrorMessage(message);
      setInstallerLaunching(false);
    }
  };

  // Linux: the binary was downloaded + chmod'd by the backend. Ask it to atomically swap
  // process.execPath (plus companion `rikkahub` shell) for the new files. The running process
  // keeps serving on the old inode until it exits; inside the Tauri desktop shell we then
  // invoke `restart_app` to cleanly release the single-instance lock and relaunch the new binary.
  const applyUpdate = async () => {
    if (!installerPath) return;
    setErrorMessage(null);
    setInstallerLaunching(true);
    try {
      await api.post("update/apply", { path: installerPath });
      if (isTauri) {
        toast.success(t("update.applied_restarting"));
        await new Promise((resolve) => setTimeout(resolve, 300));
        await restartDesktopApp();
        return;
      }
      toast.success(t("update.applied_restart"));
      setInstallerLaunching(false);
      handleClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : t("update.apply_failed");
      setErrorKind("launch");
      setErrorMessage(message);
      setInstallerLaunching(false);
    }
  };

  const releaseTitle = resolveDisplayReleaseTitle(info, t("update.notes"));
  const packageSizeLabel = formatByteSize(installerSize || info.size);
  const speedLabel = formatTransferSpeed(speedBytesPerSec);
  const etaLabel = (() => {
    if (speedBytesPerSec <= 0 || totalBytes <= 0 || downloadedBytes >= totalBytes) return "";
    const remainingSec = Math.ceil((totalBytes - downloadedBytes) / speedBytesPerSec);
    if (!Number.isFinite(remainingSec) || remainingSec <= 0) return "";
    if (remainingSec < 60) return t("update.eta_seconds", { seconds: remainingSec });
    return t("update.eta_minutes", { minutes: Math.ceil(remainingSec / 60) });
  })();

  const isExtracting =
    downloading && info.platform === "linux" && downloadProgress >= 100;

  const headerTitle =
    stage === "latest"
      ? t("update.title_latest")
      : stage === "downloading"
        ? t("update.title_downloading")
        : stage === "ready"
          ? t("update.title_ready")
          : stage === "launching"
            ? t("update.title_launching")
            : stage === "error"
              ? t("update.title_error")
              : t("update.title_new");

  const ambientGlow =
    stage === "ready" || stage === "latest"
      ? "radial-gradient(280px 140px at 36px 24px, color-mix(in srgb, var(--ds-success) 11%, transparent), transparent 76%)"
      : stage === "error"
        ? "radial-gradient(280px 140px at 36px 24px, color-mix(in srgb, var(--ds-danger) 11%, transparent), transparent 76%)"
        : "radial-gradient(280px 140px at 36px 24px, color-mix(in srgb, var(--ds-brand-primary) 10%, transparent), transparent 76%)";

  const hasNotes = Boolean(info.notes && info.notes.trim().length > 0);
  const effectiveTotalBytes = totalBytes > 0 ? totalBytes : info.size;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      {/* 下载或启动安装过程中屏蔽遮罩点击与 Esc，防止误关闭丢进度或打断退出过渡。 */}
      <DialogContent
        data-update-dialog=""
        data-stage={stage}
        tabIndex={-1}
        style={{ fontFamily: "var(--rikkahub-ui-font, var(--font-sans))" }}
        className="max-w-[540px] gap-0 overflow-hidden p-0"
        showCloseButton={!isLocked}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        onInteractOutside={(event) => {
          if (isLocked) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (isLocked) event.preventDefault();
        }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-36 transition-opacity duration-300"
          style={{ backgroundImage: ambientGlow }}
        />

        {/* ── 顶栏：品牌徽章 + 标题 + 版本跃迁胶囊 ───────────────────────── */}
        <div className="relative z-[1] flex items-start gap-3.5 px-6 pt-5 pb-4">
          <div
            aria-hidden="true"
            className={cn(
              "flex size-11 shrink-0 items-center justify-center rounded-[13px] transition-colors duration-200",
              stage === "ready" || stage === "latest"
                ? "bg-[var(--ds-success-bg)] text-[var(--ds-success)] shadow-[inset_0_0.5px_0_rgba(255,255,255,0.22)]"
                : stage === "error"
                  ? "bg-[var(--ds-danger-bg)] text-[var(--ds-danger)] shadow-[inset_0_0.5px_0_rgba(255,255,255,0.18)]"
                  : "bg-[var(--ds-surface-elevated)] text-[var(--ds-brand-primary)] shadow-[var(--ds-elevation-100)]",
            )}
          >
            {stage === "ready" || stage === "latest" ? (
              <CheckCircle2 className="size-5" />
            ) : stage === "error" ? (
              <AlertCircle className="size-5" />
            ) : (
              <Logo className="size-6" />
            )}
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-0.5 pr-7">
            <DialogTitle className="pr-0 text-[1.0625rem] leading-snug font-medium tracking-[-0.02em]">
              {headerTitle}
            </DialogTitle>
            <DialogDescription asChild>
              {info.isNewer ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ds-text-secondary)]">
                  <span className="inline-flex items-center rounded-md bg-[var(--ds-on-surface)] px-1.5 py-0.5 font-mono text-xs font-medium text-[var(--ds-text-secondary)] tabular-nums">
                    {formatVersionTag(info.current)}
                  </span>
                  <ArrowRight className="size-3 shrink-0 text-[var(--ds-icon)]" />
                  <span className="inline-flex items-center rounded-md bg-[var(--ds-pill-bg)] px-1.5 py-0.5 font-mono text-xs font-medium text-[var(--ds-brand-primary)] tabular-nums">
                    {formatVersionTag(info.latest)}
                  </span>
                  {packageSizeLabel ? (
                    <span className="pl-0.5 font-mono text-xs text-[var(--ds-text-secondary)] tabular-nums">
                      · {packageSizeLabel}
                    </span>
                  ) : null}
                </div>
              ) : (
                <p className="text-xs leading-relaxed text-[var(--ds-text-secondary)]">
                  {t("update.desc_latest", {
                    current: info.current,
                    latest: info.latest || t("update.unknown"),
                  })}
                </p>
              )}
            </DialogDescription>
          </div>
        </div>

        {/* ── 三步旅程导航（仅可应用内直连更新时呈现） ─────────────────────── */}
        {canDirectUpdate ? <StepJourneyRail stage={stage} errorKind={errorKind} /> : null}

        {/* ── 阶段主体内容区 ─────────────────────────────────────────────── */}
        <div
          key={stage}
          className={cn(
            "relative z-[1] space-y-3 px-6 pb-5",
            animateStageSwitch && "rk-content-enter",
          )}
        >
          {stage === "latest" ? (
            <div className="flex items-center gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-100)] px-4 py-3.5 shadow-[var(--ds-tool-card-shadow)]">
              <ShieldCheck className="size-4 shrink-0 text-[var(--ds-success)]" />
              <div className="min-w-0 flex-1 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
                {t("update.desc_latest", {
                  current: formatVersionTag(info.current),
                  latest: info.latest ? formatVersionTag(info.latest) : t("update.unknown"),
                })}
              </div>
            </div>
          ) : null}

          {stage === "overview" ? (
            <>
              {info.containerized ? (
                <div className="flex items-start gap-2.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-warning-bg)] px-3.5 py-3 text-xs leading-relaxed text-[var(--ds-warning)]">
                  <Terminal className="mt-0.5 size-3.5 shrink-0" />
                  <p className="min-w-0 flex-1">
                    {t("update.containerized_prefix")}
                    <code className="mx-1 rounded bg-[var(--ds-surface-100)]/80 px-1.5 py-0.5 font-mono text-mini text-[var(--ds-text-primary)] shadow-[var(--ds-tool-card-shadow)]">
                      docker pull
                    </code>
                    {t("update.containerized_suffix")}
                  </p>
                  <CopyButton
                    text="docker pull"
                    label={t("update.copy_command")}
                    copiedLabel={t("update.copied_command")}
                    className="-mt-0.5 shrink-0 text-[var(--ds-warning)] hover:bg-[var(--ds-surface-100)]/50 hover:text-[var(--ds-warning)]"
                  />
                </div>
              ) : info.packageManaged ? (
                <Notice tone="warning" icon={<Package className="size-3.5" />}>
                  {t("update.package_managed_notice")}
                </Notice>
              ) : !info.downloadUrl ? (
                <Notice tone="info" icon={<ExternalLink className="size-3.5" />}>
                  {t("update.manual_download_hint")}
                </Notice>
              ) : null}

              <ReleaseNotesSheet
                notes={info.notes}
                title={releaseTitle}
                htmlUrl={info.htmlUrl}
              />
            </>
          ) : null}

          {stage === "downloading" ? (
            <>
              <div className="space-y-3.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-100)] p-4 shadow-[var(--ds-tool-card-shadow)]">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="relative flex size-2 shrink-0">
                        <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--ds-brand-primary)] opacity-45" />
                        <span className="relative inline-flex size-2 rounded-full bg-[var(--ds-brand-primary)]" />
                      </span>
                      <span className="text-sm font-medium text-[var(--ds-text-primary)]">
                        {isExtracting
                          ? t("update.extracting")
                          : downloadProgress > 0 || downloadedBytes > 0
                            ? t("update.downloading_file")
                            : t("update.connecting")}
                      </span>
                    </div>
                    {info.fileName ? (
                      <div className="truncate pl-4 font-mono text-mini text-[var(--ds-text-tertiary)]">
                        {info.fileName}
                      </div>
                    ) : null}
                  </div>
                  <div className="shrink-0 font-mono text-[1.375rem] leading-none font-medium tracking-[-0.03em] text-[var(--ds-text-primary)] tabular-nums">
                    {downloadProgress > 0 ? `${downloadProgress}%` : "—"}
                  </div>
                </div>

                <div
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={downloadProgress > 0 ? downloadProgress : undefined}
                  className="relative h-2 w-full overflow-hidden rounded-full bg-[var(--ds-on-surface)]"
                >
                  {downloadProgress > 0 ? (
                    <div
                      className="relative h-full overflow-hidden rounded-full bg-[var(--ds-brand-primary)] transition-[width] duration-200 ease-(--ds-ease-soft)"
                      style={{ width: `${Math.min(100, Math.max(2, downloadProgress))}%` }}
                    >
                      {downloadProgress < 100 ? (
                        <div
                          aria-hidden="true"
                          className="rk-update-sheen absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-white/35 to-transparent"
                        />
                      ) : null}
                    </div>
                  ) : (
                    <div className="rk-progress-indeterminate h-full rounded-full bg-[var(--ds-brand-primary)]" />
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ds-text-secondary)] tabular-nums">
                  <span className="font-mono text-mini">
                    {effectiveTotalBytes > 0
                      ? `${formatByteSize(downloadedBytes) || "0 KB"} / ${formatByteSize(effectiveTotalBytes)}`
                      : downloadedBytes > 0
                        ? formatByteSize(downloadedBytes)
                        : t("update.updating")}
                  </span>
                  <div className="flex items-center gap-2 text-mini text-[var(--ds-text-tertiary)]">
                    {speedLabel ? <span className="font-mono">{speedLabel}</span> : null}
                    {speedLabel && etaLabel ? <span aria-hidden="true">·</span> : null}
                    {etaLabel ? <span>{etaLabel}</span> : null}
                  </div>
                </div>
              </div>

              {hasNotes ? (
                <div>
                  <button
                    type="button"
                    onClick={() => setNotesExpanded((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] focus-visible:ring-2 focus-visible:ring-ring/40 outline-none"
                  >
                    <ChevronDown
                      className={cn(
                        "size-3.5 transition-transform duration-200 ease-(--ds-ease-soft)",
                        notesExpanded && "rotate-180",
                      )}
                    />
                    <span>{notesExpanded ? t("update.hide_notes") : t("update.view_notes")}</span>
                  </button>
                  <Collapse open={notesExpanded}>
                    <div className="pt-2">
                      <ReleaseNotesSheet
                        notes={info.notes}
                        title={releaseTitle}
                        htmlUrl={info.htmlUrl}
                        maxHeightClass="max-h-[168px]"
                      />
                    </div>
                  </Collapse>
                </div>
              ) : null}
            </>
          ) : null}

          {stage === "ready" ? (
            <>
              <div className="space-y-3.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-100)] p-4 shadow-[var(--ds-tool-card-shadow)]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--ds-success-bg)] px-2.5 py-0.5 text-mini font-medium text-[var(--ds-success)]">
                    <Check className="size-3 stroke-[2.4]" />
                    {installerCached
                      ? t("update.ready_cached_badge")
                      : t("update.ready_downloaded_badge")}
                  </span>
                </div>

                <p className="ds-cjk-no-orphan text-compact leading-relaxed text-[var(--ds-text-primary)]">
                  {info.platform === "linux"
                    ? t(isTauri ? "update.linux_ready_desktop" : "update.linux_ready")
                    : t("update.ready_win_guide")}
                </p>

                <div className="flex items-center gap-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-success-bg)] px-3 py-2 text-xs text-[var(--ds-success)]">
                  <ShieldCheck className="size-3.5 shrink-0" />
                  <span>{t("update.data_safe_hint")}</span>
                </div>

                {installerPath && info.platform !== "linux" ? (
                  <PackagePathStrip
                    installerPath={installerPath}
                    sizeBytes={installerSize || info.size}
                  />
                ) : null}
              </div>

              {hasNotes ? (
                <div>
                  <button
                    type="button"
                    onClick={() => setNotesExpanded((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-[var(--ds-text-secondary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] focus-visible:ring-2 focus-visible:ring-ring/40 outline-none"
                  >
                    <ChevronDown
                      className={cn(
                        "size-3.5 transition-transform duration-200 ease-(--ds-ease-soft)",
                        notesExpanded && "rotate-180",
                      )}
                    />
                    <span>{notesExpanded ? t("update.hide_notes") : t("update.view_notes")}</span>
                  </button>
                  <Collapse open={notesExpanded}>
                    <div className="pt-2">
                      <ReleaseNotesSheet
                        notes={info.notes}
                        title={releaseTitle}
                        htmlUrl={info.htmlUrl}
                        maxHeightClass="max-h-[176px]"
                      />
                    </div>
                  </Collapse>
                </div>
              ) : null}
            </>
          ) : null}

          {stage === "launching" ? (
            <div className="flex flex-col items-center gap-3.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-100)] px-6 py-8 text-center shadow-[var(--ds-tool-card-shadow)]">
              <div className="relative flex size-14 items-center justify-center">
                <span
                  aria-hidden="true"
                  className="rk-update-orbit absolute inset-0 rounded-full border-2 border-[var(--ds-on-surface)] border-t-[var(--ds-brand-primary)]"
                />
                <div className="flex size-10 items-center justify-center rounded-full bg-[var(--ds-surface-elevated)] text-[var(--ds-brand-primary)] shadow-[var(--ds-elevation-100)]">
                  <Logo className="size-5" />
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-sm font-medium text-[var(--ds-text-primary)]">
                  {info.platform === "linux"
                    ? t(
                        isTauri
                          ? "update.launching_linux_desktop_title"
                          : "update.launching_linux_server_title",
                      )
                    : t("update.launching_win_title")}
                </div>
                <p className="ds-cjk-no-orphan max-w-[360px] text-xs leading-relaxed text-[var(--ds-text-secondary)]">
                  {info.platform === "linux"
                    ? t(
                        isTauri
                          ? "update.launching_linux_desktop_desc"
                          : "update.launching_linux_server_desc",
                      )
                    : t("update.launching_win_desc")}
                </p>
              </div>
            </div>
          ) : null}

          {stage === "error" ? (
            <div className="space-y-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-100)] p-4 shadow-[var(--ds-tool-card-shadow)]">
              <Notice tone="danger" icon={<AlertCircle className="size-3.5" />}>
                <span className="break-words">{errorMessage}</span>
              </Notice>
              <p className="ds-cjk-no-orphan text-xs leading-relaxed text-[var(--ds-text-secondary)]">
                {errorKind === "launch"
                  ? t("update.error_launch_hint")
                  : t("update.error_download_hint")}
              </p>
              {errorKind === "launch" && installerPath && info.platform !== "linux" ? (
                <PackagePathStrip
                  installerPath={installerPath}
                  sizeBytes={installerSize || info.size}
                />
              ) : null}
            </div>
          ) : null}
        </div>

        {/* ── 底部操作栏（统一胶囊按钮语言，无生硬 1px outline 边框） ───────── */}
        <div className="relative z-[1] flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ds-divider)] bg-[color-mix(in_srgb,var(--ds-surface-300)_42%,transparent)] px-6 py-3.5">
          {stage === "latest" ? (
            <div className="ml-auto flex items-center gap-2">
              <Button type="button" size="sm" onClick={handleClose}>
                {t("update.got_it")}
              </Button>
            </div>
          ) : stage === "overview" ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="px-2.5 text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
                onClick={() => void skipThisVersion()}
              >
                {t("update.skip_version")}
              </Button>
              <div className="flex items-center gap-2">
                {info.containerized || info.packageManaged ? (
                  <>
                    {info.htmlUrl ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => void openExternal(info.htmlUrl)}
                      >
                        <ExternalLink className="size-3.5" />
                        {t("update.view_release")}
                      </Button>
                    ) : null}
                    <Button type="button" size="sm" onClick={handleClose}>
                      {t("update.later")}
                    </Button>
                  </>
                ) : !info.downloadUrl ? (
                  <>
                    <Button type="button" variant="secondary" size="sm" onClick={handleClose}>
                      {t("update.later")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => info.htmlUrl && void openExternal(info.htmlUrl)}
                    >
                      <ExternalLink className="size-3.5" />
                      {t("update.goto_github")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button type="button" variant="secondary" size="sm" onClick={handleClose}>
                      {t("update.later")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void downloadAndInstall()}
                      disabled={!info.downloadUrl}
                    >
                      <Download className="size-3.5" />
                      {t("update.update_now")}
                    </Button>
                  </>
                )}
              </div>
            </>
          ) : stage === "downloading" ? (
            <>
              <span className="min-w-0 truncate text-xs text-[var(--ds-text-secondary)]">
                {t("update.download_auto_ready_hint")}
              </span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={cancelDownload}
              >
                {t("update.cancel_download")}
              </Button>
            </>
          ) : stage === "ready" ? (
            <>
              {installerCached ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="px-2.5 text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
                  onClick={() => void skipThisVersion()}
                >
                  {t("update.skip_version")}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                {info.platform === "linux" ? (
                  <>
                    <Button type="button" variant="secondary" size="sm" onClick={handleClose}>
                      {t("update.restart_later")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void applyUpdate()}
                      disabled={installerLaunching}
                    >
                      <RotateCw className="size-3.5" />
                      {t(isTauri ? "update.apply_restart" : "update.apply_update")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button type="button" variant="secondary" size="sm" onClick={handleClose}>
                      {t("update.update_later")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void launchAndExit()}
                      disabled={installerLaunching}
                    >
                      <RotateCw className="size-3.5" />
                      {t("update.restart_update")}
                    </Button>
                  </>
                )}
              </div>
            </>
          ) : stage === "launching" ? (
            <div className="ml-auto text-xs text-[var(--ds-text-secondary)]">
              {t("update.updating")}
            </div>
          ) : (
            /* stage === "error" */
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="px-2.5 text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]"
                onClick={() => {
                  setErrorMessage(null);
                  if (errorKind === "download") {
                    setInstallerPath(null);
                  }
                }}
              >
                {t("update.back_to_notes")}
              </Button>
              <div className="flex items-center gap-2">
                {info.htmlUrl ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void openExternal(info.htmlUrl)}
                  >
                    <ExternalLink className="size-3.5" />
                    {t("update.goto_github")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    if (errorKind === "launch" && installerPath) {
                      if (info.platform === "linux") {
                        void applyUpdate();
                      } else {
                        void launchAndExit();
                      }
                    } else {
                      void downloadAndInstall();
                    }
                  }}
                >
                  <RefreshCw className="size-3.5" />
                  {errorKind === "launch"
                    ? t("update.retry_install")
                    : t("update.retry_download")}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
