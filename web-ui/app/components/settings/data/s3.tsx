// components/settings/data/s3.tsx — 备份与恢复 › S3:3×2 对称连接网格(含 S3Config.path 实时 s3:// 预览)+ 光学凹槽备份范围 + 远端操作。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Input } from "~/components/ui/input";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import api from "~/services/api";
import { onBackupRestored } from "~/services/backup-refresh";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { useSettingsStore } from "~/stores/app-store";
import { ALL_BACKUP_ITEMS, sanitizeBackupItems, useIsAnyBackupBusy } from "~/stores/backup-task-store";
import type { S3Config } from "~/types";
import {
  PasswordInput,
  SettingsField,
  SettingsGroup,
  SettingsRows,
  SettingsSwitchRow,
} from "~/components/settings/shared";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { BackupScopeRow } from "~/components/settings/data/backup-scope";
import { RemoteBackupPanel } from "~/components/settings/data/remote";

export function formatS3TargetPreview(bucket: string, rawPath: string, rootLabel: string): string {
  const b = bucket.trim() || "<bucket>";
  const cleanPrefix = rawPath.trim().replace(/^\/+|\/+$/g, "");
  return cleanPrefix ? `s3://${b}/${cleanPrefix}/` : `s3://${b}/ (${rootLabel})`;
}

export function S3BackupCard({
  config,
  className,
}: {
  config: S3Config;
  className?: string;
}) {
  const { t } = useTranslation();
  const fieldId = React.useId();
  const anyBackupBusy = useIsAnyBackupBusy();
  const [s3Draft, setS3Draft] = React.useState<S3Config>(config);
  const s3Autosave = useAutosaveDraft(
    async () => {
      const result = await api.post<{ config: S3Config }>("data/s3/config", s3Draft);
      patchSettingsLocal({ s3Config: result.config });
    },
    { onSaveError: (error) => toast.error((error as Error).message || t("settings:data.s3_autosave_failed")) },
  );

  // 备份恢复后立即取消待发防抖并强制对齐新恢复的 s3Config，防止 700ms 陈旧草稿反向覆写刚恢复的设置
  React.useEffect(
    () =>
      onBackupRestored(() => {
        void s3Autosave.discard();
        const latest = useSettingsStore.getState().settings?.s3Config;
        if (latest) {
          setS3Draft(latest);
        }
      }),
    [s3Autosave],
  );

  React.useEffect(() => {
    // 同 WebDAV:编辑中不让 settings 回环覆盖草稿。
    if (s3Autosave.isDirty()) return;
    setS3Draft(config);
  }, [
    config.endpoint,
    config.region,
    config.accessKeyId,
    config.secretAccessKey,
    config.bucket,
    config.path,
    config.pathStyle,
    JSON.stringify(config.items ?? []),
  ]);

  const patchS3 = (patch: Partial<S3Config>) => {
    s3Autosave.markDirty();
    setS3Draft((prev) => ({ ...prev, ...patch }));
  };
  const hasCompleteS3Creds =
    s3Draft.bucket.trim() !== "" &&
    s3Draft.accessKeyId.trim() !== "" &&
    s3Draft.secretAccessKey.trim() !== "";
  const selectedItems = sanitizeBackupItems(s3Draft.items, ALL_BACKUP_ITEMS);
  const s3Preview = formatS3TargetPreview(
    s3Draft.bucket,
    s3Draft.path ?? "",
    t("settings:data.s3.bucket_root"),
  );

  return (
    <SettingsGroup
      className={className}
      title={t("settings:data.s3_title")}
      description={t("settings:data.s3_desc")}
      action={<AutosaveStatusRow status={s3Autosave.status} onRetry={() => void s3Autosave.saveNow()} />}
    >
      {/* 对称 3×2 网格：Endpoint | Region，Bucket | 备份路径 (path)，Access Key ID | Secret Access Key */}
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <SettingsField label={t("settings:data.endpoint_label")} htmlFor={`${fieldId}-s3-endpoint`}>
          <Input
            id={`${fieldId}-s3-endpoint`}
            value={s3Draft.endpoint}
            disabled={anyBackupBusy}
            onChange={(event) => patchS3({ endpoint: event.target.value })}
            placeholder="https://s3.example.com"
          />
        </SettingsField>
        <SettingsField label={t("settings:data.s3.region")} htmlFor={`${fieldId}-s3-region`}>
          <Input
            id={`${fieldId}-s3-region`}
            value={s3Draft.region}
            disabled={anyBackupBusy}
            onChange={(event) => patchS3({ region: event.target.value })}
            placeholder="auto"
          />
        </SettingsField>
        <SettingsField label={t("settings:data.s3.bucket")} htmlFor={`${fieldId}-s3-bucket`}>
          <Input
            id={`${fieldId}-s3-bucket`}
            value={s3Draft.bucket}
            disabled={anyBackupBusy}
            onChange={(event) => patchS3({ bucket: event.target.value })}
            placeholder="my-rikkahub-bucket"
          />
        </SettingsField>
        <SettingsField
          label={t("settings:data.backup_path")}
          htmlFor={`${fieldId}-s3-path`}
          trailing={
            <span
              className="max-w-[13rem] truncate font-mono text-[0.6875rem] text-[var(--ds-text-tertiary)]"
              title={s3Preview}
            >
              {s3Preview}
            </span>
          }
        >
          <Input
            id={`${fieldId}-s3-path`}
            value={s3Draft.path ?? ""}
            disabled={anyBackupBusy}
            onChange={(event) => patchS3({ path: event.target.value })}
            placeholder={t("settings:data.s3.path_placeholder")}
          />
        </SettingsField>
        <SettingsField label={t("settings:data.s3.access_key_id")} htmlFor={`${fieldId}-s3-akid`}>
          <Input
            id={`${fieldId}-s3-akid`}
            value={s3Draft.accessKeyId}
            disabled={anyBackupBusy}
            onChange={(event) => patchS3({ accessKeyId: event.target.value })}
          />
        </SettingsField>
        <SettingsField label={t("settings:data.s3.secret_access_key")} htmlFor={`${fieldId}-s3-secret`}>
          <PasswordInput
            id={`${fieldId}-s3-secret`}
            value={s3Draft.secretAccessKey}
            disabled={anyBackupBusy}
            onChange={(secretAccessKey) => patchS3({ secretAccessKey })}
          />
        </SettingsField>
      </div>
      <SettingsRows className="mt-2">
        <SettingsSwitchRow
          label={t("settings:data.s3.path_style")}
          description={t("settings:data.s3.path_style_desc")}
          checked={s3Draft.pathStyle}
          disabled={anyBackupBusy}
          onCheckedChange={(pathStyle) => patchS3({ pathStyle })}
        />
        <BackupScopeRow
          value={selectedItems}
          onChange={(items) => patchS3({ items })}
          disabled={anyBackupBusy}
        />
      </SettingsRows>
      <RemoteBackupPanel
        kind="s3"
        config={s3Draft}
        items={selectedItems}
        ensureSaved={() => s3Autosave.saveNow()}
        canConnect={hasCompleteS3Creds}
        canList={hasCompleteS3Creds}
      />
    </SettingsGroup>
  );
}
