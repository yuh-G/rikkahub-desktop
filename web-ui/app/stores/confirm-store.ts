// 7-4:Promise 化全局确认框。替代 window.confirm——WebView2 原生框标题栏硬编码
// "localhost:8080 显示",无法定制且样式割裂(项目在重命名 Dialog 处已认定不可接受)。
// 用法:`if (!(await confirmDialog({ title: "确定删除吗?" }))) return;`
// UI 由 root.tsx 挂载的 <GlobalConfirmDialog/> 渲染,同一时刻只存在一个请求,
// 新请求到来时旧请求按"取消"落定(与原生 confirm 的模态语义一致,实际不会并发)。
import type { ReactNode } from "react";
import { create } from "zustand";

export interface ConfirmOptions {
  title: string;
  /** 放在 DialogDescription(<p>)里:要分段时用 block 的 span。 */
  description?: ReactNode;
  /** 确认按钮文案;缺省用 common:confirm_dialog.confirm */
  confirmLabel?: string;
  /** 取消按钮文案;缺省用 common:confirm_dialog.cancel。两个选项都是正当选择时(而非"做/不做")用它说清取消的含义 */
  cancelLabel?: string;
  /** 危险操作(删除/恢复覆盖)确认钮走 destructive 样式,且默认焦点落在「取消」上:
   *  从菜单用键盘选「删除」后,手上那一下 Enter 不会直接删掉。 */
  danger?: boolean;
  /** 确认钮直接写动作(「删除」「恢复」),不让用户回头读标题才知道自己在确认什么;
   *  confirmLabel 优先。 */
  action?: "delete" | "restore" | "clear" | "discard";
}

/** true = 点了确认;false = 点了取消;null = 没选(Esc、点遮罩、被新请求顶掉)。 */
type ConfirmResult = boolean | null;

interface ConfirmStoreState {
  pending: (ConfirmOptions & { resolve: (result: ConfirmResult) => void; requestId?: number }) | null;
  open: (req: ConfirmOptions & { resolve: (result: ConfirmResult) => void }) => void;
  settle: (result: ConfirmResult) => void;
}

let requestSeq = 0;

export const useConfirmStore = create<ConfirmStoreState>((set, get) => ({
  pending: null,
  open: (req) => {
    get().pending?.resolve(null);
    // 每次请求一个新 id:连续两个确认框时第二个复用了第一个还在离场的 DOM,autoFocus 不会再执行,
    // 焦点会停在上一步刚点过的按钮上。按 id 重挂载,焦点规则每次都生效。
    set({ pending: { ...req, requestId: ++requestSeq } });
  },
  settle: (result) => {
    const current = get().pending;
    if (!current) return;
    set({ pending: null });
    current.resolve(result);
  },
}));

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) =>
    useConfirmStore.getState().open({ ...options, resolve: (result) => resolve(result === true) }),
  );
}

/** 两个按钮都是正当选择(而不是"做/不做")时用:Esc/点遮罩返回 null,调用方应当把它当作
 *  "整件事都不做了",而不是落到取消那一支。 */
export function confirmChoice(options: ConfirmOptions): Promise<boolean | null> {
  return new Promise((resolve) => useConfirmStore.getState().open({ ...options, resolve }));
}
