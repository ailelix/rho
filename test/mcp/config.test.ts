import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRhoMcpConfig } from "../../src/mcp/config.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-mcp-cfg-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("loadRhoMcpConfig", () => {
  test("missing mcp.json returns empty servers and no errors", () => {
    expect(loadRhoMcpConfig(dir)).toEqual({ servers: [], errors: [] });
  });

  test("defaults omitted exposure to deferred in memory without touching disk mcp.json", () => {
    const raw = JSON.stringify({
      mcpServers: {
        fs: { command: "npx", args: ["-y", "server"] },
        docs: { url: "https://example.com/mcp", exposure: "direct" },
        code: { url: "https://code.example.com/mcp", exposure: "codemode" },
        legacy: { url: "https://old.example.com/mcp", exposure: "codemode-deferred" },
        quiet: { command: "q", exposure: "hidden" },
      },
    }, null, 2);
    const file = join(dir, "mcp.json");
    writeFileSync(file, raw);

    const loaded = loadRhoMcpConfig(dir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.projectConfig).toBeUndefined();
    const byName = Object.fromEntries(loaded.servers.map((s) => [s.name, s]));
    expect(byName.fs!.config.exposure).toBe("deferred");
    expect(byName.docs!.config.exposure).toBe("direct");
    expect(byName.code!.config.exposure).toBe("codemode");
    expect(byName.legacy!.config.exposure).toBe("codemode");
    expect(byName.quiet!.config.exposure).toBe("hidden");

    // Disk file stays untouched without injected "exposure": "deferred".
    expect(readFileSync(file, "utf8")).toBe(raw);
    expect(JSON.parse(raw).mcpServers.fs.exposure).toBeUndefined();
  });

  test("handles BOM, toolExposure, autoEnableCodemode, and reports validation/namespace errors", () => {
    const file = join(dir, "mcp.json");
    writeFileSync(
      file,
      "\uFEFF" + JSON.stringify({
        autoEnableCodemode: false,
        mcpServers: {
          "good-srv": { command: "x", toolExposure: { secret: "hidden", search: "deferred" } },
          good_srv: { command: "y" },
          bad_exp: { command: "z", exposure: "bogus" },
          insecure: { url: "http://example.com/mcp", auth: { provider: "openai" } },
          "bad name": { command: "w" },
        },
      }),
    );

    const loaded = loadRhoMcpConfig(dir);
    expect(loaded.autoEnableCodemode).toBe(false);
    expect(loaded.servers.map((s) => s.name)).toEqual(["good-srv"]);
    expect(loaded.servers[0]!.config.exposure).toBe("deferred");
    expect(loaded.servers[0]!.config.toolExposure).toEqual({ secret: "hidden", search: "deferred" });
    expect(loaded.errors.some((e) => e.includes('conflicts with "good-srv"'))).toBe(true);
    expect(loaded.errors.some((e) => e.includes("bad_exp"))).toBe(true);
    expect(loaded.errors.some((e) => e.includes("insecure"))).toBe(true);
    expect(loaded.errors.some((e) => e.includes("bad name"))).toBe(true);
  });

  test("malformed JSON returns parse error", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mcp.json"), "{ not json");
    const loaded = loadRhoMcpConfig(dir);
    expect(loaded.servers).toEqual([]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]).toContain("mcp.json:");
  });
});
