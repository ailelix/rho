import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDataDirLock } from "../../src/store/lock.ts";

let d: string;
beforeEach(() => { d = mkdtempSync(join(tmpdir(), "rho-lock-")); });
afterEach(() => rmSync(d, { recursive: true, force: true }));

/** The message the call throws, so the refusal is compared exactly. */
function refusal(f: () => unknown): string | undefined {
  try { f(); } catch (e) { return (e as Error).message; }
  return undefined;
}

test("a second engine on one data dir is refused", () => {
  const release = acquireDataDirLock(d, "tui");
  expect(readFileSync(join(d, "rho.lock"), "utf8")).toBe(`tui ${process.pid}`);
  expect(refusal(() => acquireDataDirLock(d, "serve"))).toBe(`a private rho tui is running on this data dir (pid ${process.pid})`);
  release();
  expect(existsSync(join(d, "rho.lock"))).toBe(false);
  const again = acquireDataDirLock(d, "tui");
  expect(refusal(() => acquireDataDirLock(d, "tui"))).toBe(`a private rho tui is running on this data dir (pid ${process.pid})`);
  again();
});

test("a private engine is refused while serve holds the lock", () => {
  const release = acquireDataDirLock(d, "serve");
  expect(refusal(() => acquireDataDirLock(d, "tui"))).toBe(`rho serve is running on this data dir (pid ${process.pid})`);
  release();
});

test("a stale lock is replaced", () => {
  writeFileSync(join(d, "rho.lock"), "serve 999999");
  const release = acquireDataDirLock(d, "tui");
  expect(readFileSync(join(d, "rho.lock"), "utf8")).toBe(`tui ${process.pid}`);
  release();
});
