// model-providers/usage/probe-meta.ts — 探针元数据登记(纯数据,浏览器安全:web-ui 经
// @server 运行时引用本模块渲染「指定查询方式」下拉与动态凭据输入框,不得 import 任何
// 探针实现/Node 依赖,conventions-guard 锁)。实现文件从这里取 meta 配对 fetch——
// id 与凭据键全库单源,前后端永不漂移。
//
// 文案约定:探针展示名 = settings:providers.usage_probe.<id 中 - 换 _>;
// 凭据框文案 = settings:providers.usage_field.<key>。

import type { UsageProbeMeta } from "./types";

export const USAGE_PROBE_META = {
  zhipuCodingPlan: { id: "zhipu-coding-plan" },
  zhipuCodingPlanTeam: {
    id: "zhipu-coding-plan-team",
    credentialFields: [{ key: "zhipu_organization_id" }, { key: "zhipu_project_id" }],
  },
  minimaxCodingPlan: { id: "minimax-coding-plan" },
  volcengineCodingPlan: {
    id: "volcengine-coding-plan",
    credentialFields: [
      { key: "volcengine_access_key_id" },
      { key: "volcengine_secret_access_key", secret: true },
    ],
  },
  claudeOauth: { id: "claude-oauth-usage" },
  openaiCodex: { id: "openai-codex-usage" },
  kimiCoding: { id: "kimi-coding-usage" },
  // 以下两个是「登记位」:自动命中后给出明确的暂未接入文案,代替含糊的「没有可用
  // 读数」;令牌口径实证后在各自实现文件补 fetch 即插即用。
  githubCopilot: { id: "github-copilot-usage" },
  xaiGrok: { id: "xai-grok-usage" },
} as const satisfies Record<string, UsageProbeMeta>;

/** 前端下拉用的全量清单(表序与 registry 自动探测优先级一致)。 */
export const USAGE_PROBE_META_LIST: readonly UsageProbeMeta[] = [
  USAGE_PROBE_META.zhipuCodingPlan,
  USAGE_PROBE_META.minimaxCodingPlan,
  USAGE_PROBE_META.volcengineCodingPlan,
  USAGE_PROBE_META.zhipuCodingPlanTeam,
  USAGE_PROBE_META.claudeOauth,
  USAGE_PROBE_META.openaiCodex,
  USAGE_PROBE_META.kimiCoding,
  USAGE_PROBE_META.githubCopilot,
  USAGE_PROBE_META.xaiGrok,
];
