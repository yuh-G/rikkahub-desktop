import { expect, test } from "bun:test";
import { timeoutMs } from "./model-timeouts";

test("timeout overrides accept positive whole milliseconds within the timer range", () => {
  for (const value of [undefined, "", " ", "0", "-1", "1.5", "Infinity", "1e4", "12s", "2147483648"]) {
    expect(timeoutMs(value)).toBeUndefined();
  }
  expect(timeoutMs(" 1800000 ")).toBe(1_800_000);
  expect(timeoutMs("2147483647")).toBe(2_147_483_647);
});
