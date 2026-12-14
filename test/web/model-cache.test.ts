import { describe, expect, test } from "bun:test";
import { MODEL_LISTS_MAX_AGE_MS, listsNeedReload, touchesModelLists } from "../../web/src/lib/model-cache.ts";

describe("listsNeedReload", () => {
  const t0 = 1_000_000;

  test("never loaded: load", () => {
    expect(listsNeedReload({ loadedAt: undefined, now: t0, invalidated: false })).toBe(true);
  });

  test("fresh and not invalidated: keep", () => {
    expect(listsNeedReload({ loadedAt: t0, now: t0 + MODEL_LISTS_MAX_AGE_MS - 1, invalidated: false })).toBe(false);
  });

  test("older than the max age: reload, so a page left open picks up renamed upstream models", () => {
    expect(listsNeedReload({ loadedAt: t0, now: t0 + MODEL_LISTS_MAX_AGE_MS, invalidated: false })).toBe(true);
  });

  test("invalidated by a save: reload even when fresh", () => {
    expect(listsNeedReload({ loadedAt: t0, now: t0 + 1, invalidated: true })).toBe(true);
  });

  test("the max age matches the server catalog's ten minutes", () => {
    expect(MODEL_LISTS_MAX_AGE_MS).toBe(10 * 60_000);
  });
});

describe("touchesModelLists", () => {
  test("provider, model and key changes touch the lists", () => {
    expect(touchesModelLists(["models.relay/x"])).toBe(true);
    expect(touchesModelLists(["providers.relay"])).toBe(true);
    expect(touchesModelLists(["env.OPENAI_API_KEY"])).toBe(true);
  });

  test("other keys, roles included, do not", () => {
    expect(touchesModelLists(["roles.default"])).toBe(false);
    expect(touchesModelLists(["runs.max_turns", "log.level"])).toBe(false);
    expect(touchesModelLists([])).toBe(false);
  });
});
