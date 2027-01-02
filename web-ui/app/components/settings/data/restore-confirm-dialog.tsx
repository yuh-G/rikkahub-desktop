// components/settings/data/restore-confirm-dialog.tsx — 恢复前零内存归档预检与按需勾选确认弹窗（总方案 §8.4）
//
// 核心机制：
//   1. 本地备份文件：仅用 `File.slice` 切取首 32 字节 + 尾 128 KiB 中央目录（即使 10 GB 大包也 < 5 ms、零内存翻倍）
//      调用 `POST /api/data/inspect` 识别 `桌面端备份 (pc-zip)` vs `APP 端备份 (android-zip)` 及包内所含数据域；
//      若包内含数万文件导致中央目录超出 128 KiB，自动按服务端返回的 `centralDirOffset` 二次精切补齐；
//   2. WebDAV / S3 远端归档：通过服务端 HTTP `Range` 尾块探针预检，无需下载数 GB 归档即可在弹窗展示包内构成；
//   3. 按需勾选本次要恢复的 `[ 对话与记忆 ]` / `[ 文件与附件 ]`（包内不含项自动置灰），实时说明覆盖/合并/保留语义，
//      并在 `pendingMemoryCount > 0` 且勾选恢复 `DATABASE` 时显式提醒待确认记忆将被覆盖。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";

import { BackupItemsControl } from "~/components/settings/data/backup-scope";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Notice } from "~/components/ui/notice";
import { StatusBadge } from "~/components/ui/status-badge";
import api, { ApiError } from "~/services/api";
import {
  ALL_BACKUP_ITEMS,
  sanitizeBackupItems,
  type RemoteBackupItem,
  type RemoteKind,
} from "~/stores/backup-task-store";
import { useMemoryStore } from "~/stores/memory-store";
import type { ArchiveInspection, BackupItem } from "~/types";

const LOCAL_HEAD_PROBE_BYTES = 64 * 1024;
const LOCAL_TAIL_PROBE_BYTES = 128 * 1024;
const MAX_FALLBACK_CD_SLICE_BYTES = 32 * 1024 * 1024;
const MAX_FALLBACK_MANIFEST_SLICE_BYTES = 4 * 1024 * 1024;

export const FATAL_INVALID_ARCHIVE_ERROR_CODES: ReadonlySet<string> = new Set([
  "legacy_json_unsupported",
  "not_a_zip",
  "not_a_rikkahub_backup",
  "invalid_backup_settings",
  "invalid_backup_database",
  "archive_corrupt",
  "unsafe_archive_path",
]);

interface LocalTailInspectResponse {
  status: "ok";
  complete: boolean;
  inspection: ArchiveInspection | null;
  centralDirOffset?: number;
  centralDirSize?: number;
  entryCount?: number;
  eocd64Slice?: { offset: number; length: number };
  manifestSlice?: { offset: number; length: number };
  preliminaryInspection?: ArchiveInspection;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const sub = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    let chunk = "";
    for (let i = 0; i < sub.byteLength; i += 1) {
      chunk += String.fromCharCode(sub[i]!);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

function formatArchiveSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * 零内存本地备份包预检：切片读取首 64KiB（单次覆盖小型 `pc-backup.json`）与尾 128KiB 发送至 `POST /api/data/inspect`。
 * - 非 `.zip` 或已退役的 pre-v1.5.0 `.json` 直接抛出服务端结构化可读错误毫秒级拦截；
 * - 对 Zip64 EOCD 位于尾窗之外、超大中央目录或较大 `pc-backup.json` 自动按精确偏移补切一次；
 * - 其余超限大归档安全降级进入恢复弹窗，交由服务端磁盘 `ZipReader` 流式校验，绝不误拦合法大包。
 */
export async function probeLocalBackupFile(file: File): Promise<ArchiveInspection> {
  const headBuf = new Uint8Array(
    await file.slice(0, Math.min(LOCAL_HEAD_PROBE_BYTES, file.size)).arrayBuffer(),
  );
  const tailStart = Math.max(0, file.size - LOCAL_TAIL_PROBE_BYTES);
  const tailBuf = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
  const headBase64 = uint8ToBase64(headBuf);
  const tailBase64 = uint8ToBase64(tailBuf);
  const extraSlices: Array<{ offset: number; base64: string }> = [];

  const postInspect = (overrideTailBase64?: string) =>
    api.post<LocalTailInspectResponse>(
      "data/inspect",
      {
        channel: "local-tail",
        headBase64,
        tailBase64: overrideTailBase64 ?? tailBase64,
        ...(extraSlices.length > 0 ? { extraSlices } : {}),
        totalSize: file.size,
      },
      { timeout: 30_000 },
    );

  let current: LocalTailInspectResponse;
  try {
    current = await postInspect();
  } catch (err) {
    if (err instanceof ApiError && err.errorCode && FATAL_INVALID_ARCHIVE_ERROR_CODES.has(err.errorCode)) {
      throw err;
    }
    throw err;
  }

  if (current.complete && current.inspection) {
    return current.inspection;
  }

  try {
    // 1. Zip64 EOCD 位于末尾 128KiB 之外（如带扩展扇区/超长注释）：精确补切 56 字节
    if (!current.complete && current.eocd64Slice) {
      const { offset, length } = current.eocd64Slice;
      if (offset >= 0 && length > 0 && offset + length <= file.size) {
        const sliceBytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
        extraSlices.push({ offset, base64: uint8ToBase64(sliceBytes) });
        current = await postInspect();
        if (current.complete && current.inspection) {
          return current.inspection;
        }
      }
    }

    // 2. 超多文件归档（Central Directory > 128KiB）：补切完整中央目录
    let activeTailBase64: string | undefined;
    if (
      !current.complete &&
      !current.manifestSlice &&
      typeof current.centralDirOffset === "number" &&
      current.centralDirOffset >= 0 &&
      file.size - current.centralDirOffset <= MAX_FALLBACK_CD_SLICE_BYTES
    ) {
      const fullTailBuf = new Uint8Array(
        await file.slice(current.centralDirOffset, file.size).arrayBuffer(),
      );
      activeTailBase64 = uint8ToBase64(fullTailBuf);
      current = await postInspect(activeTailBase64);
      if (current.complete && current.inspection) {
        return current.inspection;
      }
    }

    // 3. `pc-backup.json` 超出首 64KiB 或不在偏移 0：按中央目录给出的精确偏移补切一次清单头部
    if (!current.complete && current.manifestSlice) {
      const { offset, length } = current.manifestSlice;
      if (
        offset >= 0 &&
        length > 0 &&
        length <= MAX_FALLBACK_MANIFEST_SLICE_BYTES &&
        offset + length <= file.size
      ) {
        const manifestBuf = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
        extraSlices.push({ offset, base64: uint8ToBase64(manifestBuf) });
        current = await postInspect(activeTailBase64);
        if (current.complete && current.inspection) {
          return current.inspection;
        }
      }
      if (current.preliminaryInspection) {
        return current.preliminaryInspection;
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.errorCode && FATAL_INVALID_ARCHIVE_ERROR_CODES.has(err.errorCode)) {
      throw err;
    }
    if (current.preliminaryInspection) {
      return current.preliminaryInspection;
    }
  }

  // 极端超大目录树兜底：允许继续进入恢复弹窗由流式落盘期解析完整中央目录
  return {
    format: "pc-zip",
    pcManifestVersion: null,
    includedItems: ["DATABASE", "FILES"],
    hasSettings: true,
    hasDatabase: true,
    hasFiles: true,
    entryCount: current.entryCount ?? 0,
    totalUncompressedBytes: file.size,
    totalCompressedBytes: file.size,
    exportedAt: null,
  };
}

/**
 * Tauri 桌面端本机路径零拷贝预检：直接由同机环回服务端只读打开 `sourcePath` 解析中央目录，无需经 WebView2 读取文件字节。
 */
export async function probeLocalBackupPath(
  sourcePath: string,
): Promise<{ inspection: ArchiveInspection; sizeBytes: number; fileName: string }> {
  const res = await api.post<{
    status: "ok";
    inspection: ArchiveInspection;
    sizeBytes: number;
    fileName: string;
  }>("data/inspect/from-path", { sourcePath }, { timeout: 30_000 });
  return {
    inspection: res.inspection,
    sizeBytes: typeof res.sizeBytes === "number" ? res.sizeBytes : 0,
    fileName: typeof res.fileName === "string" && res.fileName ? res.fileName : sourcePath,
  };
}

/**
 * 远端 WebDAV / S3 备份包 HTTP Range 预检：
 * - 服务器不支持 Range 或瞬时网络异常时返回 `null`（优雅回退，不阻断恢复）；
 * - 若 Range 预检已成功读取归档并确凿判定为非法/伪装/损坏归档（`FATAL_INVALID_ARCHIVE_ERROR_CODES`），
 *   直接向上抛出结构化 `ApiError`，毫秒级拦截而绝不盲目下载数 GB 无效文件。
 */
export async function probeRemoteBackupArchive(
  kind: RemoteKind,
  item: RemoteBackupItem,
): Promise<ArchiveInspection | null> {
  try {
    const res = await api.post<{ status: "ok"; inspection: ArchiveInspection | null }>(
      "data/inspect",
      {
        channel: kind,
        fileName: item.displayName,
        size: item.size,
      },
      { timeout: 20_000 },
    );
    return res.inspection ?? null;
  } catch (err) {
    if (err instanceof ApiError && err.errorCode && FATAL_INVALID_ARCHIVE_ERROR_CODES.has(err.errorCode)) {
      throw err;
    }
    return null;
  }
}

export function deriveInitialRestoreSelection(
  preferredItems: readonly BackupItem[],
  inspection: ArchiveInspection | null,
): { selected: BackupItem[]; disabledSet: Set<BackupItem> } {
  const disabledSet = new Set<BackupItem>();
  if (inspection) {
    if (!inspection.hasDatabase) disabledSet.add("DATABASE");
    if (!inspection.hasFiles) disabledSet.add("FILES");
  }
  const available = ALL_BACKUP_ITEMS.filter((item) => !disabledSet.has(item));
  const preferred = sanitizeBackupItems(preferredItems, ALL_BACKUP_ITEMS).filter(
    (item) => !disabledSet.has(item),
  );
  // 若用户在备份面板只勾了某一项但包内有对应项，沿用用户偏好；若偏好过滤后为空但包内有可用项，默认全选包内可用项以免误以为不能恢复
  const selected =
    preferred.length > 0 || preferredItems.length === 0 ? preferred : available;
  return { selected, disabledSet };
}

export interface RestoreConfirmTarget {
  fileName: string;
  sizeBytes: number;
  preferredItems: BackupItem[];
  /** 已提前完成的本地预检，或异步执行中的远端 Range 预检 Promise。 */
  inspection: ArchiveInspection | null;
  probing?: boolean;
}

export function RestoreConfirmDialog({
  target,
  onCancel,
  onConfirm,
}: {
  target: RestoreConfirmTarget | null;
  onCancel: () => void;
  onConfirm: (selectedItems: BackupItem[]) => void;
}) {
  const { t } = useTranslation();
  const pendingMemoryCount = useMemoryStore((state) => state.snapshot?.pending?.length ?? 0);

  // 退场过渡期间保留上一帧内容，防止淡出瞬间文字塌缩
  const lastTargetRef = React.useRef<RestoreConfirmTarget | null>(target);
  if (target) lastTargetRef.current = target;
  const shown = target ?? lastTargetRef.current;

  const [selectedItems, setSelectedItems] = React.useState<BackupItem[]>(["DATABASE", "FILES"]);
  const [disabledItems, setDisabledItems] = React.useState<Set<BackupItem>>(() => new Set());

  React.useEffect(() => {
    if (!target) return;
    if (target.probing) {
      setSelectedItems(sanitizeBackupItems(target.preferredItems, ALL_BACKUP_ITEMS));
      setDisabledItems(new Set());
      return;
    }
    const derived = deriveInitialRestoreSelection(target.preferredItems, target.inspection);
    setSelectedItems(derived.selected);
    setDisabledItems(derived.disabledSet);
  }, [target]);

  const inspection = shown?.inspection ?? null;
  const probing = Boolean(shown?.probing);
  const isAndroid = inspection?.format === "android-zip";
  const willRestoreDb = selectedItems.includes("DATABASE");
  const willRestoreFiles = selectedItems.includes("FILES");

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent className="max-w-[460px]">
        <DialogHeader>
          <DialogTitle>{t("settings:data.restore_dialog_title")}</DialogTitle>
          <DialogDescription>
            {t("settings:data.restore_dialog_subtitle")}
          </DialogDescription>
        </DialogHeader>

        {shown ? (
          <div className="space-y-4">
            {/* 归档身份与来源摘要条 */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-[var(--ds-text-primary)]" title={shown.fileName}>
                  {shown.fileName}
                </div>
                <div className="mt-0.5 text-mini tabular-nums text-[var(--ds-text-tertiary)]">
                  {formatArchiveSize(shown.sizeBytes)}
                  {inspection?.entryCount ? ` · ${t("settings:data.archive_entries", { count: inspection.entryCount })}` : ""}
                </div>
              </div>
              <div className="shrink-0">
                {probing ? (
                  <StatusBadge tone="neutral">
                    <Loader2 className="mr-1 inline size-3 animate-spin" />
                    {t("settings:data.probing_archive")}
                  </StatusBadge>
                ) : inspection ? (
                  <StatusBadge tone={isAndroid ? "brand" : "success"}>
                    {isAndroid ? t("settings:data.origin_android") : t("settings:data.origin_pc")}
                  </StatusBadge>
                ) : (
                  <StatusBadge tone="neutral">{t("settings:data.origin_unknown")}</StatusBadge>
                )}
              </div>
            </div>

            {/* 本次恢复内容按需多选胶囊 */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--ds-text-primary)]">
                  {t("settings:data.restore_scope_label")}
                </span>
                <BackupItemsControl
                  value={selectedItems}
                  onChange={setSelectedItems}
                  disabled={probing}
                  disabledItems={disabledItems}
                />
              </div>
              {!probing && inspection && (!inspection.hasDatabase || !inspection.hasFiles) ? (
                <p className="text-mini text-[var(--ds-text-tertiary)]">
                  {!inspection.hasDatabase && !inspection.hasFiles
                    ? t("settings:data.archive_missing_both")
                    : !inspection.hasDatabase
                      ? t("settings:data.archive_missing_db")
                      : t("settings:data.archive_missing_files")}
                </p>
              ) : null}
            </div>

            {/* 动态覆盖 / 合并 / 保留规则白话清单 */}
            <ul className="list-inside list-disc space-y-1 text-xs leading-relaxed text-[var(--ds-text-secondary)]">
              <li>
                {isAndroid
                  ? t("settings:data.impact_settings_android")
                  : t("settings:data.impact_settings_pc")}
              </li>
              <li>
                {willRestoreDb
                  ? isAndroid
                    ? t("settings:data.impact_db_merge")
                    : t("settings:data.impact_db_replace")
                  : t("settings:data.impact_db_keep")}
              </li>
              <li>
                {willRestoreFiles
                  ? isAndroid
                    ? t("settings:data.impact_files_merge")
                    : t("settings:data.impact_files_replace")
                  : t("settings:data.impact_files_keep")}
              </li>
            </ul>

            {/* 待确认记忆覆盖预警（仅桌面端替换恢复会覆盖 pending 队列；APP 端合并恢复从不触碰 pending） */}
            {!isAndroid && willRestoreDb && pendingMemoryCount > 0 ? (
              <Notice tone="warning">
                <div className="text-xs">
                  {t("settings:data.pending_memory_warn", { count: pendingMemoryCount })}
                </div>
              </Notice>
            ) : null}
          </div>
        ) : null}

        <DialogFooter className="pt-1">
          <Button type="button" variant="secondary" onClick={onCancel}>
            {t("common:confirm_dialog.cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={probing}
            onClick={() => onConfirm(selectedItems)}
          >
            {t("settings:data.confirm_restore_action")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
