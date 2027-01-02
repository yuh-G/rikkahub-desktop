// components/settings/data/backup-scope.tsx — 单行光学凹槽多选胶囊 BackupItemsControl & BackupScopeRow（总方案 §8.2）
//
// 设计纪律：
//   - 严格遵循 shared.tsx 无卡片行式版式与 SegmentedControl 光学海拔体系；
//   - 外轨 `h-8 rounded-[var(--ds-radius-pill)] bg-[var(--ds-on-surface)] p-[0.1875rem]`（零 1px 硬边框）；
//   - 内嵌两颗可独立切换的药丸按钮 `[ 对话与记忆 ]` (DATABASE) 与 `[ 文件与附件 ]` (FILES)，允许全不选 (= 仅基础设置 `[]`)；
//   - 选中态纯白抬升 `bg-[var(--ds-surface-elevated)] shadow-[var(--ds-elevation-100)]` + `<IconSwap>` 品牌色 `<Check />`；
//   - 左侧 description 随 4 种组合实时呈现单行白话说明，本地 / WebDAV / S3 三处共用。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check } from "lucide-react";

import { SettingsRow } from "~/components/settings/shared";
import { IconSwap } from "~/components/ui/motion";
import { cn } from "~/lib/utils";
import { ALL_BACKUP_ITEMS, sanitizeBackupItems } from "~/stores/backup-task-store";
import type { BackupItem } from "~/types";

export function toggleBackupItemSelection(
  current: readonly BackupItem[],
  target: BackupItem,
): BackupItem[] {
  const normalized = sanitizeBackupItems(current, []);
  const has = normalized.includes(target);
  const next = has ? normalized.filter((item) => item !== target) : [...normalized, target];
  return ALL_BACKUP_ITEMS.filter((item) => next.includes(item));
}

export function backupScopeDescriptionKey(items: readonly BackupItem[]): string {
  const hasDb = items.includes("DATABASE");
  const hasFiles = items.includes("FILES");
  if (hasDb && hasFiles) return "settings:data.scope_desc_all";
  if (hasDb) return "settings:data.scope_desc_db_only";
  if (hasFiles) return "settings:data.scope_desc_files_only";
  return "settings:data.scope_desc_settings_only";
}

export function BackupItemsControl({
  value,
  onChange,
  disabled = false,
  disabledItems,
  className,
  "aria-label": ariaLabel,
}: {
  value: readonly BackupItem[];
  onChange: (next: BackupItem[]) => void;
  disabled?: boolean;
  /** 恢复预检弹窗专用：包内不含的数据域自动置灰不可勾。 */
  disabledItems?: ReadonlySet<BackupItem>;
  className?: string;
  "aria-label"?: string;
}) {
  const { t } = useTranslation();
  const normalized = sanitizeBackupItems(value, []);

  return (
    <div
      role="group"
      aria-label={ariaLabel ?? t("settings:data.backup_scope_label")}
      className={cn(
        "inline-flex h-8 items-center gap-1 rounded-[var(--ds-radius-pill)] bg-[var(--ds-on-surface)] p-[0.1875rem]",
        className,
      )}
    >
      {ALL_BACKUP_ITEMS.map((item) => {
        const checked = normalized.includes(item);
        const itemDisabled = disabled || Boolean(disabledItems?.has(item));
        const label =
          item === "DATABASE"
            ? t("settings:data.scope_pill_database")
            : t("settings:data.scope_pill_files");

        return (
          <button
            key={item}
            type="button"
            aria-pressed={checked}
            disabled={itemDisabled}
            onClick={() => onChange(toggleBackupItemSelection(normalized, item))}
            className={cn(
              "inline-flex h-[1.625rem] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--ds-radius-pill)] px-3 text-xs font-medium leading-none outline-none",
              "transition-[background-color,color,box-shadow,opacity] duration-(--ds-duration-fast) ease-(--ds-ease-swift) active:opacity-70 active:duration-0 focus-visible:ring-2 focus-visible:ring-ring/50",
              "disabled:cursor-not-allowed disabled:opacity-40",
              checked
                ? "bg-[var(--ds-surface-elevated)] text-[var(--ds-text-primary)] shadow-[var(--ds-elevation-100)]"
                : "bg-transparent text-[var(--ds-text-secondary)] hover:text-[var(--ds-text-primary)]",
            )}
          >
            <IconSwap activeKey={checked ? "checked" : "unchecked"} className="size-3.5 shrink-0">
              {checked ? (
                <Check className="size-3.5 text-[var(--ds-brand-primary)]" strokeWidth={2.4} />
              ) : (
                <span aria-hidden className="size-1.5 rounded-full bg-current opacity-35" />
              )}
            </IconSwap>
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function BackupScopeRow({
  value,
  onChange,
  disabled = false,
  className,
}: {
  value: readonly BackupItem[];
  onChange: (next: BackupItem[]) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const normalized = sanitizeBackupItems(value, []);

  return (
    <SettingsRow
      className={className}
      label={t("settings:data.backup_scope_label")}
      description={t(backupScopeDescriptionKey(normalized))}
      control={
        <BackupItemsControl
          value={normalized}
          onChange={onChange}
          disabled={disabled}
        />
      }
    />
  );
}
