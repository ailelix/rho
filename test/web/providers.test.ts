import { describe, expect, test } from "bun:test";
import { addableProviders, catalogModel, configuredProviders, providerReferences } from "../../web/src/lib/providers.ts";
import type { BuiltinProviderView, CustomProviderView } from "../../src/web/settings.ts";

const b = (id: string, name: string, extra: Partial<BuiltinProviderView> = {}): BuiltinProviderView => ({
  id, name, auth: "api_key", configured: false, hasSecret: false, keySource: null, credentialStored: false, models: [], ...extra,
});
const c = (id: string): CustomProviderView => ({ id, baseUrl: "https://x", api: "openai-completions", hasSecret: false });

describe("configuredProviders", () => {
  test("nothing configured gives no rows", () => {
    expect(configuredProviders({ builtins: [b("openai", "OpenAI")], custom: [], models: [] })).toEqual([]);
  });

  test("an override counts as configured; built-ins by name, then custom by id", () => {
    const rows = configuredProviders({
      builtins: [
        b("zai", "Z.ai", { configured: true }),
        b("anthropic", "Anthropic", { override: { baseUrl: "https://proxy" } }),
        b("openai", "OpenAI"),
      ],
      custom: [c("relay"), c("local")],
      models: [],
    });
    expect(rows.map((r) => `${r.kind}:${r.provider.id}`)).toEqual(["builtin:anthropic", "builtin:zai", "custom:local", "custom:relay"]);
  });
});

describe("addableProviders", () => {
  const all = [b("openai", "OpenAI"), b("anthropic", "Anthropic", { configured: true }), b("google", "Google Gemini")];

  test("lists the unconfigured ones by name", () => {
    expect(addableProviders(all, "").map((p) => p.id)).toEqual(["google", "openai"]);
  });

  test("every typed word must match the name or id", () => {
    expect(addableProviders(all, "open ai").map((p) => p.id)).toEqual(["openai"]);
    expect(addableProviders(all, "GEMINI").map((p) => p.id)).toEqual(["google"]);
  });

  test("no match gives nothing", () => {
    expect(addableProviders(all, "zzz")).toEqual([]);
  });
});

describe("providerReferences", () => {
  test("names roles and model overrides that use the provider", () => {
    const roles = [
      { name: "default", model: "anthropic/a", fallback: [] },
      { name: "plan", model: "openai/b", fallback: ["anthropic/c"] },
      { name: "smol", model: "@default", fallback: [] },
    ];
    const models = [{ ref: "anthropic/x" }, { ref: "openai/y" }];
    expect(providerReferences("anthropic", roles, models)).toEqual(["role default", "role plan", "model anthropic/x"]);
  });

  test("a provider id that is a prefix of another is not a match", () => {
    expect(providerReferences("open", [{ name: "default", model: "openai/b", fallback: [] }], [])).toEqual([]);
  });
});

describe("catalogModel", () => {
  const lists = [
    { id: "openai", name: "OpenAI", custom: false, models: [{ id: "gpt-4o", ref: "openai/gpt-4o", contextWindow: 128000, vision: true }] },
    { id: "relay", name: "relay", custom: true, models: [{ id: "m", ref: "relay/m" }] },
  ];

  test("finds a model by its ref", () => {
    expect(catalogModel(lists, "openai/gpt-4o")).toMatchObject({ contextWindow: 128000, vision: true });
    expect(catalogModel(lists, " relay/m ")?.id).toBe("m");
  });

  test("an unknown ref finds nothing", () => {
    expect(catalogModel(lists, "myllm/qwen3:32b")).toBeUndefined();
  });
});
