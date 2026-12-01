import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RhoConfig } from "../../src/config/load.ts";
import { matchModels, ModelCatalog, parseModelsResponse, type CatalogProvider } from "../../src/models/catalog.ts";
import { DISCOVERED_FILE } from "../../src/models/discovered.ts";
import { createModelRuntime, knownProviderIds, writeModelsJson } from "../../src/models/runtime.ts";

// No pi.dev catalog fetches from tests.
beforeAll(() => { process.env.PI_OFFLINE = "1"; });

describe("parseModelsResponse", () => {
  test("reads OpenAI's { data } shape with OpenRouter's extras", () => {
    expect(parseModelsResponse({
      data: [
        { id: "a/one", context_length: 64000, architecture: { input_modalities: ["text", "image"] }, name: "One" },
        { id: "b", context_window: 8000 },
        { id: "b" },
        { nope: 1 },
        { id: "c", architecture: { input_modalities: ["text"] } },
      ],
    })).toEqual([
      { id: "a/one", name: "One", contextWindow: 64000, vision: true },
      { id: "b", contextWindow: 8000 },
      { id: "c", vision: false },
    ]);
  });

  test("a bare array is a list too; anything else is an error", () => {
    expect(parseModelsResponse([{ id: "x" }])).toEqual([{ id: "x" }]);
    expect(() => parseModelsResponse({ error: "nope" })).toThrow();
  });
});

describe("matchModels", () => {
  const providers: CatalogProvider[] = [
    { id: "relay", name: "relay", custom: true, models: [
      { id: "deepseek/deepseek-v4", ref: "relay/deepseek/deepseek-v4" },
      { id: "openai/gpt-5", ref: "relay/openai/gpt-5" },
    ] },
    { id: "openai", name: "OpenAI", custom: false, models: [{ id: "gpt-5", ref: "openai/gpt-5" }] },
  ];

  test("every typed word must appear; refs starting with the text come first", () => {
    expect(matchModels(providers, "gpt 5").map((m) => m.value)).toEqual(["relay/openai/gpt-5", "openai/gpt-5"]);
    expect(matchModels(providers, "openai/").map((m) => m.value)).toEqual(["openai/gpt-5", "relay/openai/gpt-5"]);
    expect(matchModels(providers, "DeepSeek").map((m) => m.value)).toEqual(["relay/deepseek/deepseek-v4"]);
  });

  test("reset is offered while it fits what was typed", () => {
    expect(matchModels(providers, "")[0]!.value).toBe("reset");
    expect(matchModels(providers, "re")[0]!.value).toBe("reset");
    expect(matchModels(providers, "gpt").some((m) => m.value === "reset")).toBe(false);
  });

  test("the list is capped", () => {
    expect(matchModels(providers, "", 2)).toHaveLength(3);
  });
});

describe("ModelCatalog", () => {
  const providers: RhoConfig["providers"] = {
    relay: { baseUrl: "http://relay.test/v1", api: "openai-completions", apiKeyEnv: "RELAY_TEST_KEY", headers: { "x-app": "rho", "x-env": "$RELAY_TEST_HEADER" } },
    other: { baseUrl: "http://other.test", api: "anthropic-messages" },
  };

  async function setup(fetchImpl: typeof fetch, now = () => 1_000_000) {
    process.env.RELAY_TEST_KEY = "secret";
    process.env.RELAY_TEST_HEADER = "from-env";
    const dir = mkdtempSync(join(tmpdir(), "rho-cat-"));
    const models = { "relay/pinned": { contextWindow: 4000 } };
    await writeModelsJson(dir, providers, models);
    const runtime = await createModelRuntime(dir);
    const catalog = new ModelCatalog({
      runtime,
      providers,
      agentDir: dir,
      builtinIds: await knownProviderIds(dir),
      rewriteModelsJson: () => writeModelsJson(dir, providers, models),
      fetch: fetchImpl,
      now,
      log: { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} },
    });
    return { dir, runtime, catalog };
  }

  test("a fetched model is listed and usable at once, after the [models] entries", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fake = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return Response.json({ data: [{ id: "pinned" }, { id: "vendor/big", context_length: 200000, architecture: { input_modalities: ["image"] } }] });
    }) as unknown as typeof fetch;
    const { dir, runtime, catalog } = await setup(fake);

    expect(catalog.list().find((p) => p.id === "relay")!.models.map((m) => m.id)).toEqual(["pinned"]);
    await catalog.refresh();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://relay.test/v1/models");
    expect(calls[0]!.headers.authorization).toBe("Bearer secret");
    expect(calls[0]!.headers["x-app"]).toBe("rho");
    expect(calls[0]!.headers["x-env"]).toBe("from-env");

    const relay = catalog.list().find((p) => p.id === "relay")!;
    expect(relay.custom).toBe(true);
    expect(relay.fetchedAt).toBe(1_000_000);
    expect(relay.models.map((m) => m.ref)).toEqual(["relay/pinned", "relay/vendor/big"]);
    expect(relay.models[0]!.contextWindow).toBe(4000);
    expect(relay.models[1]).toMatchObject({ contextWindow: 200000, vision: true });
    expect(runtime.getModel("relay", "vendor/big")).toBeDefined();
    expect(JSON.parse(readFileSync(join(dir, DISCOVERED_FILE), "utf8")).relay.models).toHaveLength(2);
  });

  test("a custom provider whose api is not OpenAI-style is not fetched", async () => {
    const urls: string[] = [];
    const { catalog } = await setup((async (url: string) => {
      urls.push(url);
      return Response.json({ data: [] });
    }) as unknown as typeof fetch);
    await catalog.refresh();
    expect(urls).toEqual(["http://relay.test/v1/models"]);
  });

  test("a failed fetch keeps the last list and says why", async () => {
    let fail = false;
    const { catalog } = await setup((async () => {
      if (fail) return new Response("no", { status: 502 });
      return Response.json({ data: [{ id: "kept" }] });
    }) as unknown as typeof fetch);
    await catalog.refresh();
    fail = true;
    await catalog.refresh(true);
    const relay = catalog.list().find((p) => p.id === "relay")!;
    expect(relay.models.map((m) => m.id)).toContain("kept");
    expect(relay.error).toContain("HTTP 502");
  });

  test("lists are refetched only when stale, unless forced; concurrent refreshes share one fetch", async () => {
    let t = 0;
    let fetches = 0;
    const { catalog } = await setup((async () => {
      fetches++;
      return Response.json({ data: [] });
    }) as unknown as typeof fetch, () => t);
    await Promise.all([catalog.refresh(), catalog.refresh()]);
    expect(fetches).toBe(1);
    t = 60_000;
    await catalog.fresh();
    expect(fetches).toBe(1);
    await catalog.fresh({ force: true });
    expect(fetches).toBe(2);
    t = 60_000 + 10 * 60_000;
    expect(catalog.stale()).toBe(true);
    await catalog.fresh();
    expect(fetches).toBe(3);
  });

  test("decisionModels queries /models?output_modalities=decisions and caches the result", async () => {
    const urls: string[] = [];
    let t = 0;
    const { catalog } = await setup((async (url: string) => {
      urls.push(url);
      return Response.json({
        data: [
          { id: "typesafe/jev-1.14", name: "Jev 1.14", context_length: 32768 },
          { id: "cloudflare/clef-flash", name: "Clef Flash" },
        ],
      });
    }) as unknown as typeof fetch, () => t);

    const first = await catalog.decisionModels();
    expect(urls).toEqual(["http://relay.test/v1/models?output_modalities=decisions"]);
    expect(first).toHaveLength(1);
    expect(first[0]!.models.map((m) => m.ref)).toEqual(["relay/typesafe/jev-1.14", "relay/cloudflare/clef-flash"]);

    // Cached until stale or forced
    t = 60_000;
    await catalog.decisionModels();
    expect(urls).toHaveLength(1);
    await catalog.decisionModels({ force: true });
    expect(urls).toHaveLength(2);
  });
});
