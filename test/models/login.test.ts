import { describe, expect, test } from "bun:test";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { authTypesOf, interaction, loginProvider, type Prompts } from "../../src/models/login.ts";

/** A scripted prompt surface: records every call, answers from a queue. */
function prompts(answers: (string | boolean | undefined)[] = []) {
  const calls: { kind: string; message: string }[] = [];
  const infos: string[] = [];
  const notes: string[] = [];
  const next = () => answers.shift();
  const p: Prompts = {
    async select(o) { calls.push({ kind: "select", message: o.message }); return next() as string | undefined; },
    async autocomplete(o) { calls.push({ kind: "autocomplete", message: o.message }); return next() as string | undefined; },
    async text(o) { calls.push({ kind: "text", message: o.message }); return next() as string | undefined; },
    async secret(o) { calls.push({ kind: "secret", message: o.message }); return next() as string | undefined; },
    info: (l) => infos.push(l),
    note: (l) => notes.push(l),
    async confirm() { calls.push({ kind: "confirm", message: "" }); return next() as boolean | undefined; },
  };
  return { p, calls, infos, notes };
}

function runtime(auth: { oauth?: boolean; apiKeyLogin?: boolean }, login: ModelRuntime["login"]) {
  return {
    getProvider: (id: string) => ({
      id,
      auth: {
        ...(auth.oauth ? { oauth: { name: "OAuth", login: async () => ({} as never) } } : {}),
        ...(auth.apiKeyLogin ? { apiKey: { name: "Key", login: async () => ({} as never) } } : { apiKey: { name: "Key" } }),
      },
    }),
    login,
  } as unknown as ModelRuntime;
}

describe("authTypesOf", () => {
  test("oauth first, then an interactive api key", () => {
    expect(authTypesOf(runtime({ oauth: true, apiKeyLogin: true }, async () => ({} as never)), "p")).toEqual(["oauth", "api_key"]);
    expect(authTypesOf(runtime({ apiKeyLogin: true }, async () => ({} as never)), "p")).toEqual(["api_key"]);
    expect(authTypesOf(runtime({}, async () => ({} as never)), "p")).toEqual([]);
    expect(authTypesOf({ getProvider: () => undefined } as unknown as ModelRuntime, "p")).toEqual([]);
  });
});

describe("interaction", () => {
  test("a select answer is the option id", async () => {
    const s = prompts(["opt-b"]);
    const i = interaction(s.p);
    const v = await i.prompt({ type: "select", message: "pick", options: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }] });
    expect(v).toBe("opt-b");
    expect(s.calls).toEqual([{ kind: "select", message: "pick" }]);
  });

  test("a secret goes through secret(), never through info()", async () => {
    const s = prompts(["sk-123"]);
    const i = interaction(s.p);
    expect(await i.prompt({ type: "secret", message: "key?" })).toBe("sk-123");
    expect(s.calls[0]!.kind).toBe("secret");
    expect(s.infos.join("")).not.toContain("sk-123");
  });

  test("manual_code and text both ask for text", async () => {
    const s = prompts(["code-1", "word"]);
    const i = interaction(s.p);
    expect(await i.prompt({ type: "manual_code", message: "code?" })).toBe("code-1");
    expect(await i.prompt({ type: "text", message: "word?" })).toBe("word");
    expect(s.calls.map((c) => c.kind)).toEqual(["text", "text"]);
  });

  test("a cancelled prompt rejects instead of answering empty", async () => {
    const s = prompts([undefined]);
    await expect(interaction(s.p).prompt({ type: "text", message: "x" })).rejects.toThrow("cancelled");
  });

  test("an already-aborted signal rejects without prompting", async () => {
    const s = prompts(["unused"]);
    const ac = new AbortController();
    ac.abort();
    await expect(interaction(s.p, ac.signal).prompt({ type: "text", message: "x" })).rejects.toThrow("cancelled");
    expect(s.calls).toEqual([]);
  });

  test("events are printed: an auth URL, a device code, and a link", () => {
    const s = prompts();
    const i = interaction(s.p);
    i.notify({ type: "auth_url", url: "https://x/auth", instructions: "then come back" });
    i.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://x/device", expiresInSeconds: 600 });
    i.notify({ type: "info", message: "working", links: [{ url: "https://y", label: "the docs" }] });
    expect(s.infos[0]).toContain("https://x/auth");
    expect(s.infos[0]).toContain("then come back");
    expect(s.infos[1]).toContain("ABCD-1234");
    expect(s.infos[1]).toContain("https://x/device");
    expect(s.infos[2]).toContain("the docs");
  });
});

describe("loginProvider", () => {
  test("a successful login calls pi once with the provider, the kind and rho's name", async () => {
    const seen: unknown[] = [];
    const rt = runtime({ apiKeyLogin: true }, async (id, type, _i, opts) => { seen.push({ id, type, opts }); return { kind: "api_key", key: "k" } as never; });
    const s = prompts();
    expect(await loginProvider({ runtime: rt, provider: "p", prompts: s.p })).toBe("ok");
    expect(seen).toEqual([{ id: "p", type: "api_key", opts: { agentName: "rho" } }]);
  });

  test("two kinds: the owner chooses", async () => {
    const types: string[] = [];
    const rt = runtime({ oauth: true, apiKeyLogin: true }, async (_id, type) => { types.push(type); return {} as never; });
    const s = prompts(["oauth"]);
    expect(await loginProvider({ runtime: rt, provider: "p", prompts: s.p })).toBe("ok");
    expect(types).toEqual(["oauth"]);
    expect(s.calls[0]!.message).toContain("log in");
  });

  test("a provider with no interactive flow gives no-login and calls nothing", async () => {
    let called = 0;
    const rt = runtime({}, async () => { called++; return {} as never; });
    expect(await loginProvider({ runtime: rt, provider: "p", prompts: prompts().p })).toBe("no-login");
    expect(called).toBe(0);
  });

  test("cancelling the kind prompt is cancelled, not failed", async () => {
    const rt = runtime({ oauth: true, apiKeyLogin: true }, async () => ({} as never));
    const s = prompts([undefined]);
    expect(await loginProvider({ runtime: rt, provider: "p", prompts: s.p })).toBe("cancelled");
    expect(s.notes).toEqual([]);
  });

  test("a cancelled pi prompt is cancelled", async () => {
    const rt = runtime({ apiKeyLogin: true }, async (_id, _t, i) => {
      await i.prompt({ type: "secret", message: "key?" });   // the scripted answer is undefined → Cancelled
      return {} as never;
    });
    const s = prompts([undefined]);
    expect(await loginProvider({ runtime: rt, provider: "p", prompts: s.p })).toBe("cancelled");
  });

  test("a thrown login is failed, with pi's reason noted", async () => {
    const rt = runtime({ apiKeyLogin: true }, async () => { throw new Error("bad key"); });
    const s = prompts();
    expect(await loginProvider({ runtime: rt, provider: "p", prompts: s.p })).toBe("failed");
    expect(s.notes.join(" ")).toContain("bad key");
  });

  test("aborting the signal settles even when a prompt never resolves", async () => {
    const ac = new AbortController();
    const neverPrompts: Prompts = {
      ...prompts().p,
      text: () => new Promise<string | undefined>(() => {}),
    };
    const rt = runtime({ apiKeyLogin: true }, async (_id, _t, i) => {
      await i.prompt({ type: "text", message: "wait forever" });
      return {} as never;
    });
    const pending = loginProvider({ runtime: rt, provider: "p", prompts: neverPrompts, signal: ac.signal });
    setTimeout(() => ac.abort(), 15);
    expect(await pending).toBe("cancelled");
  });
});
