// model-providers/usage/balance-endpoint.ts — 金额轴(表达式余额)的端点拼装与取值,
// 从 checks.ts fetchProviderBalance 抽出的单一事实源:旧余额路由与新探针体系共用,
// 两处行为永不漂移。
//
// 语义(与原实现逐字节一致):
// - apiPath 以 http(s):// 开头 = 绝对 URL(余额端点不在 baseUrl 前缀下的供应商用,
//   如智谱钱包、智谱套餐接口);
// - 否则拼到剥掉尾部斜杠的 baseUrl 后,相对路径自动补前导 /;
// - 取值走 json-expression DSL(路径 a.b / a[0] 与 + - * / 运算),路径未命中返回
//   空串(由调用方决定报错形态),表达式语法错误抛 ParseError。

import { evaluateJsonExpr, ParseError } from "../../foundation/json-expression";

export function balanceEndpointOf(baseUrl: string, apiPath: string): string {
  const trimmedPath = apiPath.trim();
  if (/^https?:\/\//i.test(trimmedPath)) return trimmedPath;
  const base = baseUrl.replace(/\/+$/, "");
  return trimmedPath.startsWith("/") ? `${base}${trimmedPath}` : `${base}/${trimmedPath}`;
}

/** 表达式取值:命中返回原始字符串(调用方自行格式化);路径没取到值返回空串;
 *  表达式无效抛 ParseError(DSL 语法层错误,与「没取到」严格区分)。 */
export function balanceValueOf(resultPath: string, raw: unknown): string {
  return evaluateJsonExpr(resultPath.trim(), raw);
}

export { ParseError };
