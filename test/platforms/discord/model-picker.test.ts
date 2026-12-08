import { describe, expect, test } from "bun:test";
import type { CatalogProvider } from "../../../src/models/catalog.ts";
import { parsePickerId, pickerId, pickerMessage } from "../../../src/platforms/discord/model-picker.ts";
import { keepProvider, modelAt, type PickerState } from "../../../src/platforms/shared/model-list.ts";

type Row = { components: { custom_id: string; options?: { label: string; value: string; description?: string; default?: boolean }[]; disabled?: boolean; placeholder?: string }[] };

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, ref: `relay/m${i}`, ...(i === 0 ? { contextWindow: 200000, vision: true } : {}) }));
const providers: CatalogProvider[] = [
  { id: "relay", name: "relay", custom: true, models: many(60) },
  { id: "openai", name: "OpenAI", custom: false, models: [{ id: "gpt-5", ref: "openai/gpt-5" }], error: "HTTP 502" },
  { id: "empty", name: "empty", custom: true, models: [] },
];
const state = (over: Partial<PickerState> = {}): PickerState => ({ current: "relay/m30", providers, provider: 0, page: 0, ...over });

describe("picker ids", () => {
  test("round-trip, and anything else is not a picker's", () => {
    expect(parsePickerId(pickerId("abc123", "next"))).toEqual({ id: "abc123", action: "next" });
    expect(parsePickerId("mp:abc:bogus")).toBeUndefined();
    expect(parsePickerId("approve:abc:once")).toBeUndefined();
  });
});

describe("pickerMessage", () => {
  test("shows the model in use, a provider select, a page of 25 models and the buttons", () => {
    const v = pickerMessage("x", state());
    expect(v.content).toContain("relay/m30");
    const [provRow, modelRow, buttons] = v.components as Row[];
    expect(provRow!.components[0]!.options!.map((o) => o.label)).toEqual(["relay", "OpenAI (openai)", "empty"]);
    expect(provRow!.components[0]!.options![0]!.default).toBe(true);
    const models = modelRow!.components[0]!;
    expect(models.options).toHaveLength(25);
    expect(models.placeholder).toContain("page 1 of 3");
    expect(models.options![0]!.description).toBe("200K context · vision");
    const ids = buttons!.components.map((b) => b.custom_id);
    expect(ids).toEqual(["mp:x:prev", "mp:x:next", "mp:x:type", "mp:x:refresh", "mp:x:reset"]);
    expect(buttons!.components[0]!.disabled).toBe(true);
    expect(buttons!.components[1]!.disabled).toBe(false);
  });

  test("a later page's options carry their place in the whole list, and the model in use is marked", () => {
    const s = state({ page: 1, current: "relay/m30:high" });
    const models = (pickerMessage("x", s).components as Row[])[1]!.components[0]!;
    expect(models.options![0]!.value).toBe("25");
    expect(models.options!.find((o) => o.default)?.label).toBe("m30");
    expect(modelAt(s, "30")?.ref).toBe("relay/m30");
  });

  test("a provider's error is shown; a provider with no models gets a disabled select", () => {
    expect(pickerMessage("x", state({ provider: 1 })).content).toContain("openai: HTTP 502");
    const models = (pickerMessage("x", state({ provider: 2 })).components as Row[])[1]!.components[0]!;
    expect(models.disabled).toBe(true);
    expect(models.options).toHaveLength(1);
  });

  test("with no providers there are only the buttons, and the text says to type one", () => {
    const v = pickerMessage("x", state({ providers: [] }));
    expect(v.components).toHaveLength(1);
    expect(v.content).toContain("Type a model");
  });
});

test("keepProvider finds the same provider again after a refresh, else the first", () => {
  expect(keepProvider(providers, "openai")).toBe(1);
  expect(keepProvider(providers, "gone")).toBe(0);
});
