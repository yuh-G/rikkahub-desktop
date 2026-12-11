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
import type { UsageOAuthCredentialView, UsageProbeMeta, UsageProbeResult } from "./types";
import { zhipuCodingPlanProbe } from "./probes/zhipu-coding-plan";
import { zhipuCodingPlanTeamProbe } from "./probes/zhipu-coding-plan-team";
import { minimaxCodingPlanProbe } from "./probes/minimax-coding-plan";
import { volcengineCodingPlanProbe } from "./probes/volcengine-coding-plan";
import { claudeOauthUsageProbe } from "./probes/claude-oauth-usage";
import { openaiCodexUsageProbe } from "./probes/openai-codex-usage";
import { kimiCodingUsageProbe } from "./probes/kimi-coding-usage";
import { githubCopilotUsageProbe } from "./probes/github-copilot-usage";
import { xaiGrokUsageProbe } from "./probes/xai-grok-usage";

export interface UsageProbeContext {
  /** 出站 HTTP(执行器默认绑全局 fetch 壳;测试注入假件)。 */
  readonly http: UsageHttp;
  /** 当前时间(ms);测试注入固定值。 */
  readonly now: () => number;
  /** OAuth 订阅令牌(执行器绑 freshSubscriptionCredential 锁内刷新;测试注入假令牌)。
   *  chatCapable 闸门只护聊天出站,用量探针经此取令牌属合规通道(见 flows.ts 注释)。 */
  readonly oauthCredential: (provider: Provider) => Promise<UsageOAuthCredentialView>;
}

export interface UsageProbe {
  readonly meta: UsageProbeMeta;
  /** 自动探测命中口径;手动 adapter 路径不经过它。 */
  matches(provider: Provider): boolean;
  fetch(provider: Provider, ctx: UsageProbeContext): Promise<UsageProbeResult>;
}

/** 窗口探针登记表(表序 = 自动探测优先级,与 probe-meta.ts 的 USAGE_PROBE_META_LIST
 *  同序)。同域多形态(智谱团队版)靠「不参与 matches、仅手动指定」分流,排在从属
 *  探针之后;Copilot/Grok 为登记位(matches 命中 + 明确的暂未接入文案)。 */
export const USAGE_WINDOW_PROBES: readonly UsageProbe[] = [
  zhipuCodingPlanProbe,
  minimaxCodingPlanProbe,
  volcengineCodingPlanProbe,
  zhipuCodingPlanTeamProbe,
  claudeOauthUsageProbe,
  openaiCodexUsageProbe,
  kimiCodingUsageProbe,
  githubCopilotUsageProbe,
  xaiGrokUsageProbe,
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

/** 订阅探针的 flow 命中:已登录以 oauth.flow 为准,未登录看显式 oauthFlow 字段。
 *  实现住在 types.ts(探针与 registry 共用的零依赖层,防运行时环)。 */
export { oauthFlowIdOf } from "./types";
