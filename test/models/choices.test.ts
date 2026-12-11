import { describe, expect, test } from "bun:test";
import { providerKeyEnv } from "../../src/models/choices.ts";

describe("providerKeyEnv", () => {
  test("names the API key variable of a provider with none set", () => {
    expect(providerKeyEnv("openai", {})).toBe("OPENAI_API_KEY");
    expect(providerKeyEnv("anthropic", {})).toBe("ANTHROPIC_API_KEY");
  });

  test("prefers a variable that is set", () => {
    expect(providerKeyEnv("anthropic", { ANTHROPIC_AUTH_TOKEN: "t" })).toBe("ANTHROPIC_AUTH_TOKEN");
  });

  test("a provider with ambient credentials only has none", () => {
    expect(providerKeyEnv("amazon-bedrock", {})).toBeUndefined();
    expect(providerKeyEnv("no-such-provider", {})).toBeUndefined();
  });
});
