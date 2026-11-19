import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServeIo } from "../src/serve.ts";

let home: string;
const saved = { TZ: process.env.TZ, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
beforeEach(() => { process.env.RHO_TEST_TOKEN = "t"; home = mkdtempSync(join(tmpdir(), "rho-serve-")); });
afterEach(() => {
  delete process.env.RHO_TEST_TOKEN;
  rmSync(home, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

class Exit extends Error { constructor(readonly code: number) { super(`exit ${code}`); } }

async function run(toml: string): Promise<{ code: number; err: string[] }> {
  writeFileSync(join(home, "rho.toml"), toml);
  const err: string[] = [];
  const io: ServeIo = { env: { HOME: home, RHO_HOME: home }, exit: (c) => { throw new Exit(c); }, stderr: (l) => err.push(l) };
  try { await serve({}, io); } catch (e) { if (e instanceof Exit) return { code: e.code, err }; throw e; }
  throw new Error("serve returned without exiting");
}

test("a role cycle exits 1 naming both roles", async () => {
  const r = await run(`[discord]\ntoken_env = "RHO_TEST_TOKEN"\nowner_id = "1"\n[roles]\ndefault = "@smol"\nsmol = "@default"\n`);
  expect(r.code).toBe(1);
  expect(r.err.join("\n")).toMatch(/^rho: .*default.*smol/s);
});

test("a missing [discord] section exits 1 with 'rho: no platform configured'", async () => {
  const r = await run(`[roles]\ndefault = "openai/gpt-6.1-sol"\n`);
  expect(r.code).toBe(1);
  expect(r.err).toEqual(["rho: no platform configured"]);
});
