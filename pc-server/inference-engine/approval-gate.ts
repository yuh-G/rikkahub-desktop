// inference-engine/approval-gate.ts — 在途工具审批的等待/决定汇合点(P3;T2 迁出 pi-engine)
//
// 语义:run-and-suspend 引擎(pi)把审批内化到 customTool.execute 里(方案 §4.4)——工具
// 执行到需要审批时挂 pending 卡并在这里登记等待;用户经 tool-approval API 决定后,由
// resolveToolApproval 唤醒在途 execute 继续(放行/拒绝)。生成保持在跑(与聊天引擎
// "整批暂停→重触发续跑"的两段式不同,语义变化已在方案 §4.4 向用户披露,P3 验收演示)。
//
// 定位(T2):这是引擎无关的"等待者登记表"——任何把审批内化为 run-and-suspend 的引擎
// 都用它汇合;聊天引擎的 pause-resume 路径不经此表。迁出 pi-engine 与 events.ts 同层,
// 表明它不归属单一引擎。
//
// 纪律:零 pi 导入——tool-approval API(api/handlers/conversations.ts)要 import 本模块,
// 不能把引擎依赖树拖进 api 层;本模块也不碰 parts/SQLite/SSE(那是应用器与 API 的事),
// 只做"等待者登记表"这一件事。
//
// 生命周期:等待者随决定/中止即刻注销;引擎 runner 在生成收尾时 clearToolApprovalWaiters
// 兜底清扫(防泄漏)。跨重启的孤儿审批(卡 pending 但生成已死)不在本表——API 端
// 查不到等待者时按"仅记录状态"处理,见 handlers 注释。
//
// 会话级免问(P4.3,方案 §5.6):用户在审批卡上选「此会话内总是允许该工具」,同一会话里该工具
// 之后不再询问。只在内存:重启即忘,不进会话数据与备份;会话删除时清掉。记不记由调用方的
// 免问键决定(approval-flow 的 sessionAllowKey,插件工具与工作区会话里的 MCP 工具带),这里只存取。

export interface ToolApprovalDecision {
  approved: boolean;
  /** 拒绝理由(前端拒绝框可留空;放行时无意义)。 */
  reason?: string;
  /** ask_user 答复载荷(契约:扁平 JSON 字符串 {"answers":{qid:string}},tools/ask-user.ts)。
   *  仅 ask_user 路径填;普通审批工具恒 undefined。聊天引擎忽略它(其 resume 读持久化
   *  part 的 approvalState.answer);run-and-suspend 引擎(pi)靠它把答案送回在途 execute。 */
  answer?: string;
  /** 「此会话内总是允许该工具」。只对带免问键的审批生效(见 approval-flow)。 */
  alwaysAllowInSession?: boolean;
}

interface Waiter {
  conversationId: string;
  resolve: (decision: ToolApprovalDecision) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

const waiters = new Map<string, Waiter>();

function keyOf(conversationId: string, toolCallId: string): string {
  // \u0000 作分隔符(ID 里不可能出现);用转义写法,字面 NUL 会让 rg 把文件当二进制跳过。
  return `${conversationId}\u0000${toolCallId}`;
}

/** 登记一次审批等待。用户决定 → resolve;signal 中止 → reject AbortError(调用方负责
 *  把卡收敛为 denied 后再上抛,见 inference-engine/approval-flow.ts)。 */
export function waitForToolApproval(
  conversationId: string,
  toolCallId: string,
  signal?: AbortSignal,
): Promise<ToolApprovalDecision> {
  return new Promise<ToolApprovalDecision>((resolve, reject) => {
    const key = keyOf(conversationId, toolCallId);
    const onAbort = () => {
      waiters.delete(key);
      reject(new DOMException("Generation stopped", "AbortError"));
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    // 同键重复登记不应发生(toolCallId 唯一且一次执行只等待一次);真发生时旧等待者
    // 已成孤儿,按中止收敛,绝不让它悬挂。
    const stale = waiters.get(key);
    if (stale) {
      waiters.delete(key);
      stale.cleanup();
      stale.reject(new DOMException("Superseded by a newer approval wait", "AbortError"));
    }
    if (signal?.aborted) {
      reject(new DOMException("Generation stopped", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    waiters.set(key, {
      conversationId,
      resolve: (decision) => {
        cleanup();
        resolve(decision);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      cleanup,
    });
  });
}

/** 用户决定送达。返回 true = 有在途等待者被唤醒(生成在跑,API 不应再触发续跑);
 *  false = 无在途等待(孤儿审批:生成已死/已重启,API 仅记录状态)。 */
export function resolveToolApproval(
  conversationId: string,
  toolCallId: string,
  decision: ToolApprovalDecision,
): boolean {
  const key = keyOf(conversationId, toolCallId);
  const waiter = waiters.get(key);
  if (!waiter) return false;
  waiters.delete(key);
  waiter.resolve(decision);
  return true;
}

/** 生成收尾兜底:清扫该会话的全部在途等待(正常路径下等待者已随决定/中止注销,
 *  此处只防实现疏漏导致的 Promise 泄漏)。 */
export function clearToolApprovalWaiters(conversationId: string): void {
  for (const [key, waiter] of waiters) {
    if (waiter.conversationId !== conversationId) continue;
    waiters.delete(key);
    waiter.reject(new DOMException("Generation finished", "AbortError"));
  }
}

/** 测试观测面。 */
export function pendingToolApprovalCount(): number {
  return waiters.size;
}

const sessionAllowances = new Map<string, Set<string>>();

export function allowToolForSession(conversationId: string, key: string): void {
  let keys = sessionAllowances.get(conversationId);
  if (!keys) sessionAllowances.set(conversationId, (keys = new Set()));
  keys.add(key);
}

export function isToolAllowedForSession(conversationId: string, key: string): boolean {
  return sessionAllowances.get(conversationId)?.has(key) === true;
}

/** 会话删除时调用。 */
export function forgetSessionToolAllowances(conversationId: string): void {
  sessionAllowances.delete(conversationId);
}

/** 备份恢复静默期整表清空所有在途工具审批等待者与会话级免问记录。 */
export function clearAllToolApprovalState(): void {
  for (const [key, waiter] of Array.from(waiters.entries())) {
    waiters.delete(key);
    try {
      waiter.cleanup();
      waiter.reject(new DOMException("Backup restore interrupted approval", "AbortError"));
    } catch {
      /* ignore */
    }
  }
  waiters.clear();
  sessionAllowances.clear();
}
