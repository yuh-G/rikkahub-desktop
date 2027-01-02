// 设置的乐观写入工具。三条纪律(设置页拆成多个二级页、以及桌面端高频切换主题后尤其要紧):
// ① 只提交变更的字段——后端 settings/display 是字段级浅合并,整份快照回发会让一页
//    卸载时补发的旧值盖掉另一页刚保存的新值;
// ② 乐观更新一律基于 store 里的最新快照打补丁,不用调用方渲染时闭包里的 settings;
// ③ displaySetting 的全部写入共享单一串行合并队列 + 字段代际守卫(见 display-patch-guard.ts),
//    彻底消除并发 POST 在双栈回环套接字(127.0.0.1 / ::1)上的乱序落盘与迟到 SSE 旧帧回跳。
import { toast } from "sonner";

import i18n from "~/i18n";
import {
  clearPendingDisplayPatches,
  markDisplayBatchConfirmed,
  markDisplayBatchInFlight,
  recordOptimisticDisplayPatch,
  releaseDisplayBatchOnFailure,
  runWithLocalSettingsWrite,
} from "~/lib/display-patch-guard";
import api from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import type { DisplaySetting, Settings } from "~/types";

export { clearPendingDisplayPatches };

/**
 * 备份恢复前彻底清空待发 `queuedDisplayPatch` 队列与乐观回声守卫：
 * 防止恢复前刚排入微任务队列的旧主题/字号补丁在恢复后 POST 回新库，或篡改新收到的 `settings.displaySetting`。
 */
export function resetDisplayPatchesForRestore(): void {
  const dropped = queuedSubmissions;
  queuedDisplayPatch = {};
  queuedDisplayEpochs = new Map();
  queuedSubmissions = [];
  clearPendingDisplayPatches();
  for (const sub of dropped) {
    sub.resolve();
  }
}

/**
 * 把补丁打到 store 的最新 settings 上(无快照时不动)。补丁依赖现值(如改列表里的一项)时
 * 传函数,拿到的是此刻的最新快照。
 */
export function patchSettingsLocal(
  patch: Partial<Settings> | ((settings: Settings) => Partial<Settings>),
): void {
  const store = useSettingsStore.getState();
  if (!store.settings) return;
  const next = typeof patch === "function" ? patch(store.settings) : patch;
  runWithLocalSettingsWrite(() => {
    store.setSettings({ ...store.settings!, ...next });
  });
}

/**
 * 按 id 替换列表中的一项,不存在则追加。新建/保存后的乐观写入一律用它:SSE 回推可能先于
 * 请求响应到达,此时最新快照里已经有这一项,直接追加会出现重复条目。
 */
export function upsertById<T extends { id?: unknown }>(items: readonly T[], item: T): T[] {
  const id = String(item.id);
  return items.some((existing) => String(existing.id) === id)
    ? items.map((existing) => (String(existing.id) === id ? item : existing))
    : [...items, item];
}

function patchDisplayLocal(patch: Partial<DisplaySetting>): void {
  const settings = useSettingsStore.getState().settings;
  if (settings) {
    patchSettingsLocal({ displaySetting: { ...settings.displaySetting, ...patch } });
  }
}

interface QueuedDisplaySubmission {
  keys: Array<keyof DisplaySetting>;
  epochs: Map<keyof DisplaySetting, number>;
  beforeValues: Partial<DisplaySetting>;
  rollbackOnError: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

let queuedDisplayPatch: Partial<DisplaySetting> = {};
let queuedDisplayEpochs = new Map<keyof DisplaySetting, number>();
let queuedSubmissions: QueuedDisplaySubmission[] = [];
let displayDrainRunning = false;

async function drainDisplayPatchQueue(): Promise<void> {
  if (displayDrainRunning) return;
  displayDrainRunning = true;
  try {
    while (queuedSubmissions.length > 0) {
      const batchPatch = queuedDisplayPatch;
      const batchEpochs = queuedDisplayEpochs;
      const batchSubmissions = queuedSubmissions;

      queuedDisplayPatch = {};
      queuedDisplayEpochs = new Map();
      queuedSubmissions = [];

      markDisplayBatchInFlight(batchEpochs);
      try {
        await api.post<{ status: string }>("settings/display", batchPatch);
        markDisplayBatchConfirmed(batchEpochs);
        for (const sub of batchSubmissions) {
          sub.resolve();
        }
      } catch (error) {
        const stillLatestKeys = new Set(releaseDisplayBatchOnFailure(batchEpochs));
        const rollback: Partial<DisplaySetting> = {};
        let hasRollback = false;
        for (const sub of batchSubmissions) {
          if (!sub.rollbackOnError) continue;
          for (const key of sub.keys) {
            if (stillLatestKeys.has(key) && key in sub.beforeValues) {
              Object.assign(rollback, { [key]: sub.beforeValues[key] });
              hasRollback = true;
            }
          }
        }
        if (hasRollback) {
          patchDisplayLocal(rollback);
        }
        for (const sub of batchSubmissions) {
          if (sub.rollbackOnError) {
            sub.reject(error);
          } else {
            sub.reject(error);
          }
        }
      }
    }
  } finally {
    displayDrainRunning = false;
  }
}

function submitDisplayPatchInternal(
  patch: Partial<DisplaySetting>,
  rollbackOnError: boolean,
): Promise<void> {
  const keys = Object.keys(patch) as Array<keyof DisplaySetting>;
  if (keys.length === 0) return Promise.resolve();

  const before = useSettingsStore.getState().settings?.displaySetting;
  const beforeValues: Partial<DisplaySetting> = {};
  if (before) {
    for (const key of keys) {
      if (key in before) {
        Object.assign(beforeValues, { [key]: before[key] });
      }
    }
  }

  const epochs = recordOptimisticDisplayPatch(patch);
  patchDisplayLocal(patch);

  Object.assign(queuedDisplayPatch, patch);
  for (const [key, epoch] of epochs) {
    queuedDisplayEpochs.set(key, epoch);
  }

  return new Promise<void>((resolve, reject) => {
    queuedSubmissions.push({
      keys,
      epochs,
      beforeValues,
      rollbackOnError,
      resolve,
      reject,
    });
    void drainDisplayPatchQueue();
  });
}

/**
 * 提交 displaySetting 的部分字段:先乐观写本地并登记代际守卫,失败则把本次改过、且之后没被别处再改的
 * 字段回滚,并抛出(供自动保存显示失败态)。
 */
export async function saveDisplayPatch(patch: Partial<DisplaySetting>): Promise<void> {
  await submitDisplayPatchInternal(patch, true);
}

/**
 * 离线容忍型 displaySetting 写入(供主题/明暗/壁纸/语言切换使用):
 * 乐观更新本地并串行合并提交后端,网络异常时保留本地生效态、返回 false(不弹错不回滚)。
 */
export async function persistDisplayPatchSilent(patch: Partial<DisplaySetting>): Promise<boolean> {
  try {
    await submitDisplayPatchInternal(patch, false);
    return true;
  } catch {
    return false;
  }
}

/** 即点即存的开关/选择用:失败统一提示,调用方无需处理。 */
export function patchDisplay(patch: Partial<DisplaySetting>): void {
  saveDisplayPatch(patch).catch((error: unknown) => {
    toast.error(i18n.t("settings:common.save_failed"), {
      description: error instanceof Error ? error.message : undefined,
    });
  });
}
