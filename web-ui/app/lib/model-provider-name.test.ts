import { expect, test } from "bun:test";
import { modelProviderName } from "./model-provider-name";

test("historical provider labels follow settings without guessing missing or duplicate IDs", () => {
  const a = { name: "A", models: [{ id: "1" }] };
  const b = { name: "B", models: [{ id: "1" }] };
  const providers = [a];
  expect(modelProviderName(providers, "1")).toBe("A");
  expect(modelProviderName(providers, "2")).toBeUndefined();
  expect(modelProviderName([a, b], "1")).toBeNull();
  expect(modelProviderName([b], "1")).toBe("B");
});
