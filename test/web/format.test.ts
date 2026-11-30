import { describe, expect, test } from "bun:test";
import { formatTokens } from "../../web/src/lib/format";

describe("formatTokens", () => {
  test("small counts stay plain", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
  });

  test("K, M, B, T with at most three significant digits", () => {
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(1234)).toBe("1.23K");
    expect(formatTokens(45_600)).toBe("45.6K");
    expect(formatTokens(123_456)).toBe("123K");
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatTokens(2_340_000_000)).toBe("2.34B");
    expect(formatTokens(7_000_000_000_000)).toBe("7T");
  });

  test("rounding up to 1000 moves to the next unit", () => {
    expect(formatTokens(999_999)).toBe("1M");
    expect(formatTokens(999_600_000)).toBe("1B");
  });

  test("past T it keeps counting in T", () => {
    expect(formatTokens(5_000_000_000_000_000)).toBe("5000T");
  });

  test("missing values", () => {
    expect(formatTokens(null)).toBe("?");
    expect(formatTokens(undefined)).toBe("?");
    expect(formatTokens(Number.NaN)).toBe("?");
  });
});
