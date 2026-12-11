// model-providers/balance-api-key.test.ts — 余额专用密钥覆盖(#balanceApiKey)的行为锁。
// 三条:①非空 → Authorization 覆盖为 Bearer <密钥>,其余头(供应商级自定义头等)原样保留;
// ②空串/缺省/纯空白 → 一字节不动,行为与旧版完全一致;③纯函数,不改传入的 provider。

import { describe, expect, test } from "bun:test";
import type { Provider } from "../foundation/types";
import { applyBalanceApiKeyOverride } from "./checks";

const provider = (balanceApiKey?: string) =>
  ({ id: "p", type: "openai", apiKey: "sk-chat", balanceApiKey }) as unknown as Provider;

describe("applyBalanceApiKeyOverride — 余额专用密钥(OpenRouter Management Key 等场景)", () => {
  test("非空 → 覆盖 Authorization 为专用密钥,其余头保留", () => {
    const headers = { Authorization: "Bearer sk-chat", "Content-Type": "application/json", "X-Custom": "keep" };
    applyBalanceApiKeyOverride(provider("sk-or-v1-mgmt"), headers);
    expect(headers.Authorization).toBe("Bearer sk-or-v1-mgmt");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Custom"]).toBe("keep");
  });

  test("空串/缺省/纯空白 → 原头一字节不动(旧版行为)", () => {
    for (const balanceApiKey of [undefined, "", "   "]) {
      const headers = { Authorization: "Bearer sk-chat" };
      applyBalanceApiKeyOverride(provider(balanceApiKey), headers);
      expect(headers.Authorization).toBe("Bearer sk-chat");
    }
  });

  test("纯函数:不改 provider 对象,两端密钥同时在场时覆盖不串味", () => {
    const item = provider("sk-or-v1-mgmt");
    const headers: Record<string, string> = {};
    applyBalanceApiKeyOverride(item, headers);
    expect(headers.Authorization).toBe("Bearer sk-or-v1-mgmt");
    expect(item.apiKey).toBe("sk-chat");
    expect(item.balanceApiKey).toBe("sk-or-v1-mgmt");
  });
});
