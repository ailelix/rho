import { describe, expect, test } from "bun:test";
import en from "../../src/i18n/en.json";
import zhCN from "../../src/i18n/zh-CN.json";
import { pickLanguage } from "../../src/i18n/index.ts";

function flattenKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, path));
    } else {
      expect(typeof v).toBe("string");
      expect((v as string).trim().length).toBeGreaterThan(0);
      keys.push(path);
    }
  }
  return keys.sort();
}

describe("i18n catalogs", () => {
  test("en and zh-CN have identical key sets and non-empty strings", () => {
    const enKeys = flattenKeys(en as Record<string, unknown>);
    const zhKeys = flattenKeys(zhCN as Record<string, unknown>);
    expect(zhKeys).toEqual(enKeys);
  });

  test("pickLanguage selects zh-CN or en from Accept-Language or saved preference", () => {
    expect(pickLanguage("zh-CN,zh;q=0.9,en;q=0.8")).toBe("zh-CN");
    expect(pickLanguage("zh-TW,zh;q=0.9")).toBe("zh-CN");
    expect(pickLanguage("en-US,en;q=0.9")).toBe("en");
    expect(pickLanguage(null)).toBe("en");
    expect(pickLanguage("zh-CN", "en")).toBe("en");
    expect(pickLanguage("en-US", "zh-CN")).toBe("zh-CN");
  });
});
