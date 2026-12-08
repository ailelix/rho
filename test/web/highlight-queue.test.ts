import { describe, expect, test } from "bun:test";
import { createHighlightQueue } from "../../web/src/lib/highlight-queue.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("highlight-queue", () => {
  test("runs one highlight at a time", async () => {
    let pending = 0;
    let maxPending = 0;
    const order: string[] = [];
    const gates: Array<{ code: string; resolve: (v: string | undefined) => void }> = [];

    const q = createHighlightQueue(
      (code, lang, dark) => {
        pending++;
        maxPending = Math.max(maxPending, pending);
        order.push(`${code}:${lang}:${dark}`);
        const d = deferred<string | undefined>();
        gates.push({
          code,
          resolve: (v) => {
            pending--;
            d.resolve(v);
          },
        });
        return d.promise;
      },
      { yieldToEventLoop: async () => {} },
    );

    const p1 = q.request("a", "ts", true);
    const p2 = q.request("b", "ts", true);
    const p3 = q.request("c", "ts", true);

    await Promise.resolve();
    expect(gates).toHaveLength(1);
    expect(maxPending).toBe(1);

    gates[0]!.resolve("<a/>");
    await new Promise((r) => setTimeout(r, 0));
    expect(gates).toHaveLength(2);
    expect(maxPending).toBe(1);

    gates[1]!.resolve("<b/>");
    await new Promise((r) => setTimeout(r, 0));
    expect(gates).toHaveLength(3);
    expect(maxPending).toBe(1);

    gates[2]!.resolve("<c/>");
    expect(await Promise.all([p1, p2, p3])).toEqual(["<a/>", "<b/>", "<c/>"]);
    expect(order).toEqual(["a:ts:true", "b:ts:true", "c:ts:true"]);
  });

  test("yields to the event loop between highlights", async () => {
    let yields = 0;
    const q = createHighlightQueue(
      async (code) => `<pre>${code}</pre>`,
      {
        yieldToEventLoop: async () => {
          yields++;
        },
      },
    );

    const res = await Promise.all([
      q.request("a", "ts", true),
      q.request("b", "ts", true),
      q.request("c", "ts", true),
    ]);
    expect(res).toEqual(["<pre>a</pre>", "<pre>b</pre>", "<pre>c</pre>"]);
    expect(yields).toBe(2);
  });

  test("a cached result is returned without highlighting again", async () => {
    let calls = 0;
    const q = createHighlightQueue(
      async (code, lang, dark) => {
        calls++;
        return `<pre>${code}:${lang}:${dark}</pre>`;
      },
      { yieldToEventLoop: async () => {} },
    );

    const first = await q.request("x", "ts", true);
    const second = await q.request("x", "ts", true);
    expect(calls).toBe(1);
    expect(first).toBe("<pre>x:ts:true</pre>");
    expect(second).toBe("<pre>x:ts:true</pre>");
    expect(q.cached("x", "ts", true)).toBe("<pre>x:ts:true</pre>");
  });

  test("light and dark are cached separately", async () => {
    let calls = 0;
    const q = createHighlightQueue(
      async (code, lang, dark) => {
        calls++;
        return `<pre class="${dark ? "dark" : "light"}">${code}:${lang}</pre>`;
      },
      { yieldToEventLoop: async () => {} },
    );

    await q.request("x", "ts", true);
    await q.request("x", "ts", false);
    expect(calls).toBe(2);
    expect(q.cached("x", "ts", true)).toBe('<pre class="dark">x:ts</pre>');
    expect(q.cached("x", "ts", false)).toBe('<pre class="light">x:ts</pre>');
  });

  test("identical in-flight requests share one run", async () => {
    let calls = 0;
    const gate = deferred<string | undefined>();
    const q = createHighlightQueue(
      () => {
        calls++;
        return gate.promise;
      },
      { yieldToEventLoop: async () => {} },
    );

    const p1 = q.request("x", "ts", true);
    const p2 = q.request("x", "ts", true);
    expect(calls).toBe(1);
    gate.resolve("<pre>shared</pre>");
    expect(await Promise.all([p1, p2])).toEqual(["<pre>shared</pre>", "<pre>shared</pre>"]);
    expect(calls).toBe(1);
  });

  test("drops the oldest entry beyond maxEntries", async () => {
    const q = createHighlightQueue(
      async (code) => `<pre>${code}</pre>`,
      { maxEntries: 2, yieldToEventLoop: async () => {} },
    );

    await q.request("a", "ts", true);
    await q.request("b", "ts", true);
    await q.request("c", "ts", true);

    expect(q.cached("a", "ts", true)).toBeUndefined();
    expect(q.cached("b", "ts", true)).toBe("<pre>b</pre>");
    expect(q.cached("c", "ts", true)).toBe("<pre>c</pre>");
  });

  test("undefined results are not cached", async () => {
    let calls = 0;
    const q = createHighlightQueue(
      async () => {
        calls++;
        return undefined;
      },
      { yieldToEventLoop: async () => {} },
    );

    expect(await q.request("x", "unknown", true)).toBeUndefined();
    expect(q.cached("x", "unknown", true)).toBeUndefined();
    expect(await q.request("x", "unknown", true)).toBeUndefined();
    expect(calls).toBe(2);
  });
});
