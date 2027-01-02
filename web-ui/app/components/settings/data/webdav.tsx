// components/settings/data/webdav.tsx — 备份与恢复 › WebDAV:连接配置(防抖自动保存)+ 光学凹槽备份范围 + 远端备份操作。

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
import type { WebDavConfig } from "~/types";
import { PasswordInput, SettingsField, SettingsGroup, SettingsRows } from "~/components/settings/shared";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { BackupScopeRow } from "~/components/settings/data/backup-scope";
import { RemoteBackupPanel } from "~/components/settings/data/remote";

export function WebDavBackupCard({
  config,
  className,
}: {
  config: WebDavConfig;
  className?: string;
}) {
  const { t } = useTranslation();
  const fieldId = React.useId();
  const anyBackupBusy = useIsAnyBackupBusy();
  const [webDavDraft, setWebDavDraft] = React.useState<WebDavConfig>(config);
  // R8-2:防抖自动保存统一走共享三件套 hook(保存窗口内键击不丢,语义见 hook 文件头)。
  const webDavAutosave = useAutosaveDraft(
    async () => {
      const result = await api.post<{ config: WebDavConfig }>("data/webdav/config", webDavDraft);
      patchSettingsLocal({ webDavConfig: result.config });
    },
    { onSaveError: (error) => toast.error((error as Error).message || t("settings:data.webdav_autosave_failed")) },
  );

  // 备份恢复后立即取消待发防抖并强制对齐新恢复的 webDavConfig，防止 700ms 陈旧草稿反向覆写刚恢复的设置
  React.useEffect(
    () =>
      onBackupRestored(() => {
        void webDavAutosave.discard();
        const latest = useSettingsStore.getState().settings?.webDavConfig;
        if (latest) {
          setWebDavDraft(latest);
        }
      }),
    [webDavAutosave],
  );

  React.useEffect(() => {
    // 用户正在编辑(含保存窗口内的键击)时不让 settings 回环覆盖草稿。
    if (webDavAutosave.isDirty()) return;
    setWebDavDraft(config);
  }, [config.url, config.username, config.password, config.path, JSON.stringify(config.items ?? [])]);

  const patchWebDav = (patch: Partial<WebDavConfig>) => {
    webDavAutosave.markDirty();
    setWebDavDraft((prev) => ({ ...prev, ...patch }));
  };
  const connectable = webDavDraft.url.trim() !== "";
  const selectedItems = sanitizeBackupItems(webDavDraft.items, ALL_BACKUP_ITEMS);

  return (
    <SettingsGroup
      className={className}
      title={t("settings:data.webdav_title")}
      description={t("settings:data.webdav_desc")}
      action={<AutosaveStatusRow status={webDavAutosave.status} onRetry={() => void webDavAutosave.saveNow()} />}
    >
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <SettingsField label={t("settings:data.server_url")} htmlFor={`${fieldId}-dav-url`}>
          <Input
            id={`${fieldId}-dav-url`}
            value={webDavDraft.url}
            disabled={anyBackupBusy}
            onChange={(event) => patchWebDav({ url: event.target.value })}
            placeholder="https://example.com/dav"
          />
        </SettingsField>
        <SettingsField label={t("settings:data.backup_path")} htmlFor={`${fieldId}-dav-path`}>
          <Input
            id={`${fieldId}-dav-path`}
            value={webDavDraft.path}
            disabled={anyBackupBusy}
            onChange={(event) => patchWebDav({ path: event.target.value })}
            placeholder="rikkahub_backups"
          />
        </SettingsField>
        <SettingsField label={t("settings:data.username")} htmlFor={`${fieldId}-dav-user`}>
          <Input
            id={`${fieldId}-dav-user`}
            value={webDavDraft.username}
            disabled={anyBackupBusy}
            onChange={(event) => patchWebDav({ username: event.target.value })}
          />
        </SettingsField>
        <SettingsField label={t("settings:data.password")} htmlFor={`${fieldId}-dav-pw`}>
          <PasswordInput
            id={`${fieldId}-dav-pw`}
            value={webDavDraft.password}
            disabled={anyBackupBusy}
            onChange={(password) => patchWebDav({ password })}
          />
        </SettingsField>
      </div>
      <SettingsRows className="mt-2">
        <BackupScopeRow
          value={selectedItems}
          onChange={(items) => patchWebDav({ items })}
          disabled={anyBackupBusy}
        />
      </SettingsRows>
      <RemoteBackupPanel
        kind="webdav"
        config={webDavDraft}
        items={selectedItems}
        ensureSaved={() => webDavAutosave.saveNow()}
        canConnect={connectable}
        canList={connectable}
      />
    </SettingsGroup>
  );
}
