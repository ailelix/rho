import { describe, expect, test } from "bun:test";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  defaultRoles, modelChoices, parseChannels, parseMcpServer, parseOwnerId, providerChoices, systemTimezone,
} from "../src/setup/steps.ts";

function fakeRuntime(providers: { id: string; name: string; oauth?: boolean; configured: boolean; models: { id: string; reasoning?: boolean; map?: Record<string, string | null> }[] }[]): ModelRuntime {
  return {
    getProviders: () => providers.map((p) => ({
      id: p.id, name: p.name,
      auth: p.oauth ? { oauth: {} } : { apiKey: {} },
      getModels: () => p.models.map((m) => ({ id: m.id, provider: p.id, reasoning: m.reasoning ?? false, thinkingLevelMap: m.map })),
    })),
    getModels: (id?: string) => (providers.find((p) => p.id === id)?.models ?? []).map((m) => ({ id: m.id, reasoning: m.reasoning ?? false, thinkingLevelMap: m.map })),
    getProviderAuthStatus: (id: string) => ({ configured: providers.find((p) => p.id === id)?.configured ?? false }),
  } as unknown as ModelRuntime;
}

describe("providerChoices", () => {
  test("lists pi's providers, sorted, with auth kind and whether they are configured", () => {
    const rt = fakeRuntime([
      { id: "openrouter", name: "OpenRouter", configured: true, models: [] },
      { id: "anthropic", name: "Anthropic", oauth: true, configured: false, models: [] },
      { id: "local", name: "Local", configured: false, models: [] },
    ]);
    expect(providerChoices(rt)).toEqual([
      { id: "anthropic", name: "Anthropic", auth: "oauth", configured: false },
      { id: "local", name: "Local", auth: "api_key", configured: false },
      { id: "openrouter", name: "OpenRouter", auth: "api_key", configured: true },
    ]);
  });
});

describe("modelChoices", () => {
  test("plain refs, then thinking levels for a reasoning model", () => {
    const rt = fakeRuntime([{ id: "p", name: "P", configured: true, models: [
      { id: "plain" },
      { id: "smart", reasoning: true, map: { high: "high", max: null } },
    ] }]);
    const c = modelChoices(rt, "p");
    expect(c[0]).toBe("p/plain");
    expect(c).toContain("p/smart");
    expect(c).toContain("p/smart:high");
    expect(c).not.toContain("p/smart:max");
    expect(c).not.toContain("p/plain:high");
  });
  test("an unknown provider is empty, not an error", () => {
    expect(modelChoices(fakeRuntime([]), "nope")).toEqual([]);
  });
});

describe("defaultRoles", () => {
  test("one model, with vision on default and the cheap roles on smol", () => {
    expect(defaultRoles("p/m")).toEqual({
      default: "p/m", smol: "p/m", vision: "@default", compact: "@smol", title: "@smol", approval: "@smol",
    });
    expect(defaultRoles("p/m", "p/cheap").smol).toBe("p/cheap");
  });
});

describe("parseOwnerId", () => {
  test("17–20 digits only", () => {
    expect(parseOwnerId("900000000000000009")).toBe("900000000000000009");
    expect(parseOwnerId("12345678901234567")).toBe("12345678901234567");
    expect(parseOwnerId("1234567890123456")).toBeUndefined();
    expect(parseOwnerId("12345678901234567890")).toBe("12345678901234567890");
    expect(parseOwnerId("123456789012345678901")).toBeUndefined();
    expect(parseOwnerId("abc")).toBeUndefined();
    expect(parseOwnerId("@900000000000000009")).toBeUndefined();
    expect(parseOwnerId(" 900000000000000009 ")).toBeUndefined();
  });
});

describe("parseChannels", () => {
  test("comma and space separated, deduped, order kept", () => {
    expect(parseChannels("1, 2  3")).toEqual(["1", "2", "3"]);
    expect(parseChannels("5 5 6")).toEqual(["5", "6"]);
    expect(parseChannels("")).toEqual([]);
    expect(parseChannels("  , ")).toEqual([]);
  });
});

describe("parseMcpServer", () => {
  test("name: command args", () => {
    expect(parseMcpServer("notion: npx -y notion-mcp")).toEqual({ name: "notion", command: "npx", args: ["-y", "notion-mcp"] });
    expect(parseMcpServer("  docs :  server --port 1 ")).toEqual({ name: "docs", command: "server", args: ["--port", "1"] });
  });
  test("the split is at the first colon, so a name cannot contain one", () => {
    expect(parseMcpServer("a:b: npx x")).toEqual({ name: "a", command: "b:", args: ["npx", "x"] });
  });
  test("refuses a line with no name, no colon, or no command", () => {
    expect(parseMcpServer("npx notion-mcp")).toBeUndefined();
    expect(parseMcpServer("notion:")).toBeUndefined();
    expect(parseMcpServer(": npx x")).toBeUndefined();
    expect(parseMcpServer("")).toBeUndefined();
  });
});

describe("systemTimezone", () => {
  test("TZ wins, then the runtime's zone", () => {
    expect(systemTimezone({ TZ: "Asia/Shanghai" })).toBe("Asia/Shanghai");
    expect(typeof systemTimezone({})).toBe("string");
    expect(systemTimezone({}).length).toBeGreaterThan(0);
    expect(systemTimezone({ TZ: "" })).toBe(systemTimezone({}));
  });
});
