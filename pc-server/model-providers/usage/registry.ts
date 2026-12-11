// model-providers/usage/registry.ts — 窗口轴探针注册表与解析(单一事实源)。
//
// 两轴纪律:本表只收「窗口探针」(厂商套餐适配器,产百分比多窗口读数);金额轴
// (balanceOption 表达式)是独立的第二轴,由执行器与命中的窗口探针合并成一份
// UsageReading(probes/expression-balance.ts),不参与本表竞争——否则同域两轴供应商
// (智谱:套餐窗口 + 钱包余额)会在一次表扫描里互斥,先命中者吃掉另一轴。
//
// 解析顺序:usageOption.adapter 手动指定 → 表序扫描 matches()。探针的 matches 自行
// 声明命中口径(presetId / OAuth flow / baseUrl host),注册表保持无脑表驱动——新增
// 预置供应商 = catalog 一行 + 探针一文件登记,不改这里(基建原则③)。手动 adapter 指向
// 不存在的 id 返回 null(设置页下拉只列真探针,此处只兜底)。
//
// 优先级纪律:自动探测按表序首个命中即止;同域多形态(智谱个人/团队版)靠「团队版不
// 参与 matches、仅手动指定」分流,不靠表序赌博。

import type { Provider } from "../../foundation/types";
import type { UsageHttp } from "./http";
import type { UsageProbeMeta, UsageProbeResult } from "./types";
import { zhipuCodingPlanProbe } from "./probes/zhipu-coding-plan";
import { zhipuCodingPlanTeamProbe } from "./probes/zhipu-coding-plan-team";
import { minimaxCodingPlanProbe } from "./probes/minimax-coding-plan";

export interface UsageProbeContext {
  /** 出站 HTTP(执行器默认绑全局 fetch 壳;测试注入假件)。 */
  readonly http: UsageHttp;
  /** 当前时间(ms);测试注入固定值。 */
  readonly now: () => number;
}

export interface UsageProbe {
  readonly meta: UsageProbeMeta;
  /** 自动探测命中口径;手动 adapter 路径不经过它。 */
  matches(provider: Provider): boolean;
  fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult>;
}

/** 窗口探针登记表(表序 = 自动探测优先级)。同域多形态(智谱团队版)靠「不参与
 *  matches、仅手动指定」分流,排在表尾以示从属。 */
export const USAGE_WINDOW_PROBES: readonly UsageProbe[] = [
  zhipuCodingPlanProbe,
  minimaxCodingPlanProbe,
  zhipuCodingPlanTeamProbe,
];

/** 手动指定 → 自动探测(参数化注入探针表,测试不碰模块级注册表)。 */
export function resolveWindowProbeIn(provider: Provider, probes: readonly UsageProbe[]): UsageProbe | null {
  const manual = String(provider.usageOption?.adapter ?? "").trim();
  if (manual) return probes.find((probe) => probe.meta.id === manual) ?? null;
  return probes.find((probe) => probe.matches(provider)) ?? null;
}

export function resolveWindowProbe(provider: Provider): UsageProbe | null {
  return resolveWindowProbeIn(provider, USAGE_WINDOW_PROBES);
}

/** 窗口轴总开关:缺省启用(探针可用即生效),enabled:false 显式关闭。
 *  金额轴的开关仍是 balanceOption.enabled,两轴独立。 */
export function usageEnabledFor(provider: Provider): boolean {
  return provider.usageOption?.enabled !== false;
}
