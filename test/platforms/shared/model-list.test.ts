import { describe, expect, test } from "bun:test";
import type { CatalogProvider } from "../../../src/models/catalog.ts";
import { bareRef, formatModelList, keepProvider, modelAt, pageCount } from "../../../src/platforms/shared/model-list.ts";

const providers: CatalogProvider[] = [
  {
    id: "openai",
    name: "OpenAI",
    custom: false,
    models: [
      { id: "gpt-5", ref: "openai/gpt-5", contextWindow: 200000, vision: true },
      { id: "gpt-5-mini", ref: "openai/gpt-5-mini" },
    ],
  },
  {
    id: "relay",
    name: "relay",
    custom: true,
    models: [{ id: "m1", ref: "relay/m1", reasoning: true }],
  },
];

describe("model-list helpers", () => {
  test("bareRef strips thinking level suffix", () => {
    expect(bareRef("openai/gpt-5:high")).toBe("openai/gpt-5");
    expect(bareRef("openai/gpt-5")).toBe("openai/gpt-5");
  });

  test("pageCount and modelAt", () => {
    expect(pageCount(providers[0], 1)).toBe(2);
    expect(pageCount(undefined, 8)).toBe(1);
    expect(modelAt({ current: "openai/gpt-5", providers, provider: 0, page: 0 }, "1")?.ref).toBe("openai/gpt-5-mini");
    expect(modelAt({ current: "openai/gpt-5", providers, provider: 0, page: 0 }, "bad")).toBeUndefined();
  });

  test("keepProvider preserves provider index when still present", () => {
    expect(keepProvider(providers, "relay")).toBe(1);
    expect(keepProvider(providers, "gone")).toBe(0);
  });

  test("formatModelList renders a numbered list marking the current model", () => {
    const out = formatModelList(providers, "openai/gpt-5:high");
    expect(out).toContain("🤖 Model: **openai/gpt-5:high**");
    expect(out).toContain("**OpenAI (openai)**");
    expect(out).toContain("1. `openai/gpt-5` — 200K context · vision *(current)*");
    expect(out).toContain("2. `openai/gpt-5-mini`");
    expect(out).toContain("3. `relay/m1` — reasoning");
    expect(out).toContain("/model <provider/model>");
  });

  test("formatModelList handles empty providers", () => {
    const out = formatModelList([], "a/b", "/rho model");
    expect(out).toContain("No provider with credentials is set up yet");
    expect(out).toContain("/rho model <provider/model>");
  });
});
