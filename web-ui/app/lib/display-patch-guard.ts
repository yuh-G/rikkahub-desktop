// displaySetting 字段级乐观代际守卫（纯状态模块，零 store / API 循环依赖）。
//
// 根治桌面端（WebKitGTK / WebView2）连续切换主题色或明暗模式时的闪屏与回跳：
//   1. 用户连续点击主题 A → B 时，A 触发的 `/api/events` SSE `settings` 快照（或启动期其他模块在途的
//      `GET /api/settings`、模型能力回填广播）往往晚于 B 的本地乐观写入才抵达主线程；
//   2. 若无字段代际保护，迟到的旧快照会把 store 与 ThemeProvider 强行拽回 A（甚至初始值），造成
//      「闪一下切不过去，要按两下」以及「必须等一小段时间才能切下一个，切来切去一直闪」。
//
// 状态机纪律：
//   - 本地发起 displaySetting 字段修改时登记最新代际（queued → in_flight）；在途期间任何外部快照均不得覆盖该字段；
//   - 对应批次 POST 确认落盘后转入 awaiting_echo：
//       * 一旦收到服务端 SSE 快照中该字段已追平到本次提交值，立即解除守卫；
//       * 在短暂追平窗口（ECHO_CATCHUP_WINDOW_MS）内若收到早于本次 POST 序列化的在途旧帧，继续保留本地值；
//       * 超出追平窗口后自动放行，确保多窗口/外部修改仍以服务端为最终权威。
import type { DisplaySetting, Settings } from "~/types";

export type PendingDisplayStatus = "queued" | "in_flight" | "awaiting_echo";

interface PendingDisplayFieldEntry {
  epoch: number;
  value: unknown;
  status: PendingDisplayStatus;
  confirmedAt: number;
}

/** POST 返回 200 后等待 SSE 广播帧追平的最大保护窗口（毫秒）。 */
export const DISPLAY_ECHO_CATCHUP_WINDOW_MS = 2_500;

const pendingDisplayFields = new Map<keyof DisplaySetting, PendingDisplayFieldEntry>();
let nextDisplayEpoch = 0;
let localWriteDepth = 0;

function isSameDisplayValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** 包裹本地乐观写入（或备份恢复后的全量写入），跳过外部快照对账拦截。 */
export function runWithLocalSettingsWrite<T>(fn: () => T): T {
  localWriteDepth += 1;
  try {
    return fn();
  } finally {
    localWriteDepth -= 1;
  }
}

export function isInsideLocalSettingsWrite(): boolean {
  return localWriteDepth > 0;
}

/** 登记一批本地乐观修改的 displaySetting 字段，返回本次各字段分配到的代际号。 */
export function recordOptimisticDisplayPatch(
  patch: Partial<DisplaySetting>,
): Map<keyof DisplaySetting, number> {
  const epochs = new Map<keyof DisplaySetting, number>();
  for (const key of Object.keys(patch) as Array<keyof DisplaySetting>) {
    nextDisplayEpoch += 1;
    const epoch = nextDisplayEpoch;
    pendingDisplayFields.set(key, {
      epoch,
      value: patch[key],
      status: "queued",
      confirmedAt: 0,
    });
    epochs.set(key, epoch);
  }
  return epochs;
}

export function markDisplayBatchInFlight(
  epochs: ReadonlyMap<keyof DisplaySetting, number>,
): void {
  for (const [key, epoch] of epochs) {
    const current = pendingDisplayFields.get(key);
    if (current && current.epoch === epoch) {
      current.status = "in_flight";
    }
  }
}

export function markDisplayBatchConfirmed(
  epochs: ReadonlyMap<keyof DisplaySetting, number>,
  now = Date.now(),
): void {
  for (const [key, epoch] of epochs) {
    const current = pendingDisplayFields.get(key);
    if (current && current.epoch === epoch) {
      current.status = "awaiting_echo";
      current.confirmedAt = now;
    }
  }
}

/**
 * 释放指定批次仍处于最前代际的字段守卫（用于 POST 失败清理/回滚），
 * 返回实际仍归属该批次（未被用户后续新点击覆盖）的字段列表。
 */
export function releaseDisplayBatchOnFailure(
  epochs: ReadonlyMap<keyof DisplaySetting, number>,
): Array<keyof DisplaySetting> {
  const released: Array<keyof DisplaySetting> = [];
  for (const [key, epoch] of epochs) {
    const current = pendingDisplayFields.get(key);
    if (current && current.epoch === epoch) {
      pendingDisplayFields.delete(key);
      released.push(key);
    }
  }
  return released;
}

/** 清空所有在途 displaySetting 字段守卫（全量备份导入/远端恢复前或单测重置时调用）。 */
export function clearPendingDisplayPatches(): void {
  pendingDisplayFields.clear();
}

/**
 * 将外部抵达的服务端权威 Settings 快照（SSE `settings` 事件 / `GET /api/settings`）
 * 与本地尚未追平的 displaySetting 乐观字段对账合成。
 */
export function reconcileIncomingSettings(incoming: Settings, now = Date.now()): Settings {
  if (pendingDisplayFields.size === 0 || !incoming?.displaySetting) {
    return incoming;
  }

  let patchedDisplay: DisplaySetting | null = null;
  const incomingDisplay = incoming.displaySetting;

  for (const [key, entry] of pendingDisplayFields) {
    const incomingVal = incomingDisplay[key];
    if (entry.status === "awaiting_echo") {
      if (isSameDisplayValue(incomingVal, entry.value)) {
        pendingDisplayFields.delete(key);
        continue;
      }
      if (now - entry.confirmedAt >= DISPLAY_ECHO_CATCHUP_WINDOW_MS) {
        pendingDisplayFields.delete(key);
        continue;
      }
    }

    if (!isSameDisplayValue(incomingVal, entry.value)) {
      if (!patchedDisplay) {
        patchedDisplay = { ...incomingDisplay };
      }
      (patchedDisplay as Record<string, unknown>)[key as string] = entry.value;
    }
  }

  return patchedDisplay ? { ...incoming, displaySetting: patchedDisplay } : incoming;
}
