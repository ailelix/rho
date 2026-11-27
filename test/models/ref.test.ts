import { test, expect } from "bun:test";
import { parseModelRef } from "../../src/models/ref.ts";
test("provider ends at the first slash", () =>
  expect(parseModelRef("openrouter/qwen/qwen3.8-27b")).toEqual({ provider: "openrouter", model: "qwen/qwen3.8-27b" }));
test("a known level is a suffix", () =>
  expect(parseModelRef("anthropic/claude-opus-5-5:high")).toEqual({ provider: "anthropic", model: "claude-opus-5-5", level: "high" }));
test("other colon suffixes belong to the model id", () => {
  expect(parseModelRef("openrouter/nvidia/nemotron-3-ultra-550b-a55b:free").model).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  expect(parseModelRef("local/qwen3.8:27b")).toEqual({ provider: "local", model: "qwen3.8:27b" });
});
test("a ref without a provider is rejected", () => expect(() => parseModelRef("gpt-6")).toThrow(/provider/));
