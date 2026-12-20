import { beforeEach, describe, expect, test } from "bun:test";
import { clearFaviconCacheForTests, resolveSiteFavicon } from "../assets/favicons";

describe("Issue #81 后端连接池防饥饿契约", () => {
  beforeEach(() => {
    clearFaviconCacheForTests();
  });

  test("resolveSiteFavicon 对死锁 DNS 与超时海外聚合源施加硬预算（<= 3.2s 返回，绝不挂起 12.5s+）；预算截断不写负缓存", async () => {
    const start = performance.now();
    const result = await resolveSiteFavicon("unreachable-overseas-site.example.org", {
      dnsLookup: () => new Promise<readonly string[]>(() => {}),
      fetchFn: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    });
    const elapsedMs = performance.now() - start;

    expect(result).toBeNull();
    expect(elapsedMs).toBeLessThan(3_200);

    // 首次因预算耗尽截断了聚合源链，不算真实未命中：二次请求重新走完整候选链
    let extraCalls = 0;
    const countingDeps = {
      dnsLookup: async () => {
        extraCalls += 1;
        return ["93.184.216.34"];
      },
      fetchFn: async () => {
        extraCalls += 1;
        return new Response(null, { status: 404 });
      },
    };
    const retried = await resolveSiteFavicon("unreachable-overseas-site.example.org", countingDeps);
    expect(retried).toBeNull();
    expect(extraCalls).toBeGreaterThan(0);

    // 全部候选在预算内明确未命中才写负缓存：第三次请求零 DNS/网络调用
    const callsAfterRealMiss = extraCalls;
    const cachedResult = await resolveSiteFavicon("unreachable-overseas-site.example.org", countingDeps);
    expect(cachedResult).toBeNull();
    expect(extraCalls).toBe(callsAfterRealMiss);
  });
});
