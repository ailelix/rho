import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDataDirLock } from "../src/store/lock.ts";

let d: string;
beforeEach(() => { d = mkdtempSync(join(tmpdir(), "rho-lock-")); });
afterEach(() => rmSync(d, { recursive: true, force: true }));

test("a second engine on one data dir is refused", () => {
  const release = acquireDataDirLock(d, "tui");
  expect(readFileSync(join(d, "rho.lock"), "utf8")).toBe(`tui ${process.pid}`);
  expect(() => acquireDataDirLock(d, "serve")).toThrow(`a private rho tui is running on this data dir (pid ${process.pid})`);
  release();
  expect(existsSync(join(d, "rho.lock"))).toBe(false);
  const again = acquireDataDirLock(d, "tui");
  expect(() => acquireDataDirLock(d, "tui")).toThrow(`a private rho tui is running on this data dir (pid ${process.pid})`);
  again();
});

test("a private engine is refused while serve holds the lock", () => {
  const release = acquireDataDirLock(d, "serve");
  expect(() => acquireDataDirLock(d, "tui")).toThrow(`rho serve is running on this data dir (pid ${process.pid})`);
  release();
});

test("a stale lock is replaced", () => {
  writeFileSync(join(d, "rho.lock"), "serve 999999");
  const release = acquireDataDirLock(d, "tui");
  expect(readFileSync(join(d, "rho.lock"), "utf8")).toBe(`tui ${process.pid}`);
  release();
});
