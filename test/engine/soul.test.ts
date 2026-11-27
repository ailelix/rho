import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSoul, SOUL_MAX_BYTES, soulPath, soulSection, soulWarning } from "../../src/engine/soul.ts";

let agentDir: string;
beforeEach(() => { agentDir = mkdtempSync(join(tmpdir(), "rho-soul-")); });
afterEach(() => { rmSync(agentDir, { recursive: true, force: true }); });

describe("SOUL.md", () => {
  test("absent, or empty, loads nothing and warns nothing", () => {
    expect(readSoul(agentDir)).toEqual({ kind: "absent" });
    writeFileSync(soulPath(agentDir), "  \n\n");
    expect(readSoul(agentDir)).toEqual({ kind: "absent" });
    expect(soulWarning(agentDir)).toBeUndefined();
  });

  test("within the cap it loads whole, trimmed", () => {
    writeFileSync(soulPath(agentDir), "\nYou are terse.\n");
    expect(readSoul(agentDir)).toEqual({ kind: "loaded", text: "You are terse." });
    expect(soulWarning(agentDir)).toBeUndefined();
  });

  test("exactly at the cap loads; one byte over is not loaded at all and warns", () => {
    writeFileSync(soulPath(agentDir), "x".repeat(SOUL_MAX_BYTES));
    expect(readSoul(agentDir).kind).toBe("loaded");
    // A Chinese character is three UTF-8 bytes: the cap counts bytes, not characters.
    writeFileSync(soulPath(agentDir), "灵".repeat(Math.floor(SOUL_MAX_BYTES / 3) + 1));
    const r = readSoul(agentDir);
    expect(r).toEqual({ kind: "over", bytes: (Math.floor(SOUL_MAX_BYTES / 3) + 1) * 3 });
    expect(soulWarning(agentDir)).toContain(`over its ${SOUL_MAX_BYTES}-byte cap; it is not loaded`);
  });

  test("a directory in its place is unreadable and warns", () => {
    mkdirSync(soulPath(agentDir));
    expect(readSoul(agentDir).kind).toBe("unreadable");
    expect(soulWarning(agentDir)).toContain("not loaded");
  });

  test("the section names the file and says it is the owner's own instruction", () => {
    const s = soulSection(agentDir, "Be kind.");
    expect(s).toContain(soulPath(agentDir));
    expect(s).toContain("owner's own instructions");
    expect(s.endsWith("Be kind.")).toBe(true);
  });
});
