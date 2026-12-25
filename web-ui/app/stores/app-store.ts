import { create } from "zustand";

import { createChatInputSlice } from "~/stores/slices/chat-input-slice";
import { createClockSlice } from "~/stores/slices/clock-slice";
import { createSettingsSlice } from "~/stores/slices/settings-slice";
import type { AppCoreStoreState, ChatInputSlice } from "~/stores/slices/types";

export const useAppStore = create<AppCoreStoreState>()((...args) => ({
  ...createSettingsSlice(...args),
  ...createClockSlice(...args),
}));

// 高频输入草稿与低频全局设置物理隔离为两个独立 Zustand 实例：
// 彻底阻断输入框逐字敲击(setText)唤醒全应用数百个 useSettingsStore 订阅选择器。
export const useChatInputStore = create<ChatInputSlice>()(createChatInputSlice);

export const useSettingsStore = useAppStore;
export const useClockStore = useAppStore;

export type {
  AppCoreStoreState,
  AppStoreState,
  ChatInputSlice,
  ClockSlice,
  Draft,
  SettingsSlice,
} from "~/stores/slices/types";
