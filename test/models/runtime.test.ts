import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISCOVERED_FILE } from "../../src/models/discovered.ts";
import { createModelRuntime, findModel, providerKeyEnvNames, supportsImages, writeModelsJson } from "../../src/models/runtime.ts";
import { parseModelRef } from "../../src/models/ref.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "rho-rt-"));
const readJson = (dir: string) => JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));

test("writes providers and keeps other keys", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { old: { baseUrl: "x" } }, custom: 1 }));
  await writeModelsJson(dir, { openrouter: { baseUrl: "https://r/api/v1", apiKeyEnv: "OR_KEY" } }, {});
  const j = readJson(dir);
  expect(j.custom).toBe(1);
  expect(j.providers.openrouter).toEqual({ baseUrl: "https://r/api/v1", apiKey: "$OR_KEY" });
  expect(j.providers.old).toBeUndefined();
});

test("creates the agent dir when missing", async () => {
  const dir = join(tmp(), "nested", "agent");
  await writeModelsJson(dir, {}, {});
  expect(readJson(dir).providers).toEqual({});
});

test("maps model overrides into the provider's modelOverrides", async () => {
  const dir = tmp();
  await writeModelsJson(dir, {}, { "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free": { contextWindow: 32768, vision: false } });
  expect(readJson(dir).providers.openrouter.modelOverrides["nvidia/nemotron-3-ultra-550b-a55b:free"]).toEqual({ contextWindow: 32768, input: ["text"] });
});

test("vision true maps to text+image", async () => {
  const dir = tmp();
  await writeModelsJson(dir, {}, { "openrouter/x/y": { vision: true } });
  expect(readJson(dir).providers.openrouter.modelOverrides["x/y"]).toEqual({ input: ["text", "image"] });
});

test("an override for a provider unknown to pi and rho is a ConfigError", async () => {
  await expect(writeModelsJson(tmp(), {}, { "nope/m": { contextWindow: 1 } })).rejects.toThrow(/models\."nope\/m"/);
});

test("an unknown provider without api is a ConfigError", async () => {
  await expect(writeModelsJson(tmp(), { myllm: { baseUrl: "https://x" } }, {})).rejects.toThrow(/providers\.myllm.*api/);
});

test("an unknown provider without base_url is a ConfigError (pi needs it for custom models)", async () => {
  await expect(writeModelsJson(tmp(), { myllm: { api: "openai-completions" } }, {})).rejects.toThrow(/providers\.myllm.*base_url/);
});

test("an unknown provider with api is accepted and keeps headers", async () => {
  const dir = tmp();
  await writeModelsJson(dir, { myllm: { baseUrl: "https://x", api: "openai-completions", headers: { a: "b" } } }, {});
  expect(readJson(dir).providers.myllm).toEqual({ baseUrl: "https://x", api: "openai-completions", headers: { a: "b" } });
});

test("a custom provider's [models] entries become its models, so findModel works offline", async () => {
  const dir = tmp();
  await writeModelsJson(dir, { myllm: { baseUrl: "http://localhost:11434/v1", api: "openai-completions", apiKeyEnv: "MYLLM_KEY" } }, {
    "myllm/qwen3:32b": { contextWindow: 32768, vision: false },
    "myllm/llava": { vision: true },
  });
  const p = readJson(dir).providers.myllm;
  expect(p.models).toEqual([{ id: "qwen3:32b", contextWindow: 32768, input: ["text"] }, { id: "llava", input: ["text", "image"] }]);
  expect(p.modelOverrides).toBeUndefined();
  const rt = await createModelRuntime(dir);
  const m = findModel(rt, parseModelRef("myllm/qwen3:32b"));
  expect([m.id, m.contextWindow, supportsImages(m)]).toEqual(["qwen3:32b", 32768, false]);
  expect(supportsImages(findModel(rt, parseModelRef("myllm/llava")))).toBe(true);
});

test("a known provider keeps modelOverrides even when [providers] changes it", async () => {
  const dir = tmp();
  await writeModelsJson(dir, { openrouter: { baseUrl: "https://relay/api/v1" } }, { "openrouter/x/y": { contextWindow: 1000 } });
  const p = readJson(dir).providers.openrouter;
  expect(p.modelOverrides).toEqual({ "x/y": { contextWindow: 1000 } });
  expect(p.models).toBeUndefined();
});

test("findModel resolves catalog models offline", async () => {
  const rt = await createModelRuntime(tmp());
  const m = findModel(rt, parseModelRef("openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"));
  expect(m.id).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  expect(typeof supportsImages(m)).toBe("boolean");
});

test("findModel names an unknown model", async () => {
  const rt = await createModelRuntime(tmp());
  expect(() => findModel(rt, { provider: "openrouter", model: "nope" })).toThrow(/unknown model openrouter\/nope/);
});

test("supportsImages checks input", () => {
  expect(supportsImages({ input: ["text", "image"] } as any)).toBe(true);
  expect(supportsImages({ input: ["text"] } as any)).toBe(false);
});

test("a custom provider gains its discovered models after its [models] entries, and an entry wins over a discovered one", async () => {
  const dir = tmp();
  writeFileSync(join(dir, DISCOVERED_FILE), JSON.stringify({
    relay: { fetchedAt: 1, models: [{ id: "a/one", contextWindow: 64000 }, { id: "b/two", contextWindow: 200000, vision: true, name: "Two" }] },
    gone: { fetchedAt: 1, models: [{ id: "x" }] },
  }));
  await writeModelsJson(dir, { relay: { baseUrl: "http://relay/v1", api: "openai-completions" } }, { "relay/a/one": { contextWindow: 32000 } });
  const j = readJson(dir);
  expect(j.providers.relay.models).toEqual([
    { id: "a/one", contextWindow: 32000, input: ["text"] },
    { id: "b/two", name: "Two", contextWindow: 200000, input: ["text", "image"] },
  ]);
  // A provider no longer in [providers] gets nothing from the stale cache.
  expect(j.providers.gone).toBeUndefined();
});

test("a discovered list for a built-in provider is ignored: pi's catalog serves those", async () => {
  const dir = tmp();
  writeFileSync(join(dir, DISCOVERED_FILE), JSON.stringify({ openrouter: { fetchedAt: 1, models: [{ id: "x" }] } }));
  await writeModelsJson(dir, { openrouter: { apiKeyEnv: "OR_KEY" } }, {});
  expect(readJson(dir).providers.openrouter).toEqual({ apiKey: "$OR_KEY" });
});

test("a malformed discovered file is ignored", async () => {
  const dir = tmp();
  writeFileSync(join(dir, DISCOVERED_FILE), "{nope");
  await writeModelsJson(dir, { relay: { baseUrl: "http://relay/v1", api: "openai-completions" } }, {});
  expect(readJson(dir).providers.relay.models).toBeUndefined();
});

test("writeModelsJson writes mode 0600 and providerKeyEnvNames hides env secrets regardless of auth source", async () => {
  const dir = tmp();
  await writeModelsJson(dir, { openrouter: { apiKeyEnv: "OR_KEY" } }, {});
  expect(statSync(join(dir, "models.json")).mode & 0o777).toBe(0o600);

  const rt = await createModelRuntime(dir);
  const hidden = providerKeyEnvNames(rt, {
    ANTHROPIC_API_KEY: "sk-ant",
    OPENAI_API_KEY: "sk-oai",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    AWS_BEARER_TOKEN_BEDROCK: "bedrock-tok",
    SAFE_PUBLIC_VAR: "hello",
  });
  expect(hidden.includes("ANTHROPIC_API_KEY")).toBe(true);
  expect(hidden.includes("OPENAI_API_KEY")).toBe(true);
  expect(hidden.includes("AWS_SECRET_ACCESS_KEY")).toBe(true);
  expect(hidden.includes("AWS_BEARER_TOKEN_BEDROCK")).toBe(true);
  expect(hidden.includes("SAFE_PUBLIC_VAR")).toBe(false);
  for (const name of hidden) expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
});
