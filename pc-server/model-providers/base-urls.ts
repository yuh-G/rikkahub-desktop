// model-providers/base-urls.ts — 供应商多协议 Base URL 换算与机器地址判定（零 Node/Bun 依赖，前后端共享）。
//
// 单一事实源：BUILTIN_BASE_URLS / PROVIDER_FORMAT_BASES / LEGACY_BASE_URLS 全部直接从
// catalog.ts 的 PROVIDER_CATALOG 派生，新增或修改预置供应商只需编辑 catalog.ts 一处。
// 同时支持按预置 ID 字符串或带 presetId 的供应商对象（含 *-2 多开副本）解析。

import {
  PROVIDER_CATALOG,
  presetIdOfProvider,
  type PresetIdentifiableProvider,
  type ProviderProtocolKind,
} from "./catalog";

export type ProviderKind = ProviderProtocolKind;

// 各协议的官方默认 base。三用途：①新建供应商兜底；②御三家/自定义类型切换的落点；
// ③ Base URL 输入框 placeholder。
export const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  claude: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

const NON_OAUTH_CATALOG = PROVIDER_CATALOG.filter((entry) => entry.tier !== "oauth");

/** 全部非订阅预置供应商的出厂 base（id → baseUrl），直接由 PROVIDER_CATALOG 派生。 */
export const BUILTIN_BASE_URLS: Readonly<Record<string, string>> = Object.fromEntries(
  NON_OAUTH_CATALOG.map((entry) => [entry.id, entry.baseUrl]),
);

/** 官方多协议镜像地址表（id → { [kind]: baseUrl }），直接由 PROVIDER_CATALOG.formatBases 派生。 */
export const PROVIDER_FORMAT_BASES: Readonly<Record<string, Partial<Record<ProviderKind, string>>>> =
  Object.fromEntries(
    NON_OAUTH_CATALOG.filter((entry) => entry.formatBases && Object.keys(entry.formatBases).length > 0).map(
      (entry) => [entry.id, entry.formatBases!],
    ),
  );

/** 历史迁域弃用出厂地址（如 MiniMax 旧域 minimaxi.com），由 PROVIDER_CATALOG.autoHealBaseUrls 派生。 */
export const LEGACY_BASE_URLS: readonly string[] = NON_OAUTH_CATALOG.flatMap(
  (entry) => entry.autoHealBaseUrls ?? [],
);

function normalizeTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function resolveEffectivePresetId(providerOrId: string | PresetIdentifiableProvider): string {
  if (typeof providerOrId === "string") return providerOrId;
  return presetIdOfProvider(providerOrId) ?? providerOrId.id;
}

/** 当前 base 是否「机器填的」——空串、任一协议官方默认、本供应商出厂地址、迁域旧地址、或本供应商
 *  登记过的任意协议镜像。用户自定义地址（中转站/自建网关）永不命中，切格式时一字节不动。 */
export function isMachineBaseUrl(
  providerOrId: string | PresetIdentifiableProvider,
  baseUrl: string,
): boolean {
  const trimmed = normalizeTrailingSlash(baseUrl);
  if (!trimmed) return true;
  const effectiveId = resolveEffectivePresetId(providerOrId);
  const formatBases = Object.values(PROVIDER_FORMAT_BASES[effectiveId] ?? {});
  const machineUrls = [
    ...Object.values(DEFAULT_BASE_URLS),
    ...Object.values(BUILTIN_BASE_URLS),
    ...LEGACY_BASE_URLS,
    ...formatBases,
  ];
  return machineUrls.some((u) => typeof u === "string" && normalizeTrailingSlash(u) === trimmed);
}

/** 切换 API 格式时换算 base（同时兼容原始预置项与带 presetId 的多开副本）：
 *  1. 用户自定义地址 → 一字节不动；
 *  2. 目标格式在本预置的 formatBases 有登记 → 直达官方镜像；
 *  3. 本预置有出厂地址（非御三家默认）→ 回自己家出厂地址，绝不漂移到御三家；
 *  4. 御三家互切或自定义供应商 → 落目标协议官方默认。 */
export function baseUrlForKindSwitch(
  providerOrId: string | PresetIdentifiableProvider,
  baseUrl: string,
  kind: ProviderKind,
): string {
  const effectiveId = resolveEffectivePresetId(providerOrId);
  const registered = PROVIDER_FORMAT_BASES[effectiveId]?.[kind];
  if (isMachineBaseUrl(effectiveId, baseUrl)) {
    if (registered) return registered;
    const builtin = BUILTIN_BASE_URLS[effectiveId];
    if (!builtin || Object.values(DEFAULT_BASE_URLS).includes(builtin)) {
      return DEFAULT_BASE_URLS[kind];
    }
    return builtin;
  }
  return normalizeTrailingSlash(baseUrl) || DEFAULT_BASE_URLS[kind];
}
