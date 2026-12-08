import { describe, expect, test } from "bun:test";
import { langLoaderMap } from "../../web/src/lib/shiki-lang-map.ts";

describe("shiki-lang-map", () => {
  test("maps precompiled grammar paths to language names", () => {
    const tsLoader = async () => ({ default: [] });
    const tsAliasLoader = async () => ({ default: [] });
    const csharpLoader = async () => ({ default: [] });
    const indexLoader = async () => ({ default: [] });

    const out = langLoaderMap({
      "../../../node_modules/@shikijs/langs-precompiled/dist/typescript.mjs": tsLoader,
      "../../../node_modules/@shikijs/langs-precompiled/dist/ts.mjs": tsAliasLoader,
      "../../../node_modules/@shikijs/langs-precompiled/dist/c-sharp.mjs": csharpLoader,
      "../../../node_modules/@shikijs/langs-precompiled/dist/index.mjs": indexLoader,
    });

    expect(Object.keys(out).sort()).toEqual(["c-sharp", "ts", "typescript"]);
    expect(out["typescript"]).toBe(tsLoader);
    expect(out["ts"]).toBe(tsAliasLoader);
    expect(out["c-sharp"]).toBe(csharpLoader);
    expect(out["index"]).toBeUndefined();
  });
});
