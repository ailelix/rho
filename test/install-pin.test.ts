import { describe, expect, test } from "bun:test";
import { pinCommand, type FetchLike } from "../src/install/pin.ts";

const NPM_URL = "https://registry.npmjs.org/@modelcontextprotocol/server-filesystem/latest";
const NPM_MEMORY_URL = "https://registry.npmjs.org/@modelcontextprotocol/server-memory/latest";
const PYPI_URL = "https://pypi.org/pypi/mcp-server-fetch/json";

type Reply = { status?: number; body?: unknown } | Error;

/** A fetch that answers from recorded responses and remembers the URLs it was asked for. */
function recorded(byUrl: Record<string, Reply>) {
  const urls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    urls.push(url);
    const reply = byUrl[url];
    if (reply === undefined) throw new Error(`unexpected fetch: ${url}`);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => reply.body ?? {} };
  };
  return { fetcher, urls };
}

describe("pinCommand", () => {
  test("npx -y <pkg> pins to the npm latest, other tokens untouched", async () => {
    const { fetcher, urls } = recorded({ [NPM_URL]: { body: { version: "1.0.2" } } });
    const r = await pinCommand({ command: "npx -y @modelcontextprotocol/server-filesystem /tmp/data", fetch: fetcher });
    expect(r).toEqual({
      command: "npx -y @modelcontextprotocol/server-filesystem@1.0.2 /tmp/data",
      pinned: true,
      note: "pinned to @modelcontextprotocol/server-filesystem@1.0.2 (npm latest)",
    });
    expect(urls).toEqual([NPM_URL]);
  });

  test("a bare npx with no flags pins too", async () => {
    const { fetcher } = recorded({ [NPM_MEMORY_URL]: { body: { version: "2025.1.2" } } });
    const r = await pinCommand({ command: "npx @modelcontextprotocol/server-memory", fetch: fetcher });
    expect(r.command).toBe("npx @modelcontextprotocol/server-memory@2025.1.2");
    expect(r.pinned).toBe(true);
  });

  test("uvx <pkg> pins to the PyPI latest with ==", async () => {
    const { fetcher, urls } = recorded({ [PYPI_URL]: { body: { info: { version: "0.5.0" } } } });
    const r = await pinCommand({ command: "uvx mcp-server-fetch", fetch: fetcher });
    expect(r).toEqual({
      command: "uvx mcp-server-fetch==0.5.0",
      pinned: true,
      note: "pinned to mcp-server-fetch==0.5.0 (PyPI latest)",
    });
    expect(urls).toEqual([PYPI_URL]);
  });

  test("a trailing . is a positional, not the package", async () => {
    const { fetcher } = recorded({ [NPM_URL]: { body: { version: "1.0.2" } } });
    const r = await pinCommand({ command: "npx -y @modelcontextprotocol/server-filesystem .", fetch: fetcher });
    expect(r.command).toBe("npx -y @modelcontextprotocol/server-filesystem@1.0.2 .");
    expect(r.pinned).toBe(true);
  });

  test("a command whose first non-flag token is a path is not pinned", async () => {
    const { fetcher, urls } = recorded({});
    for (const command of ["uvx .", "npx -y .", "npx -y ./local/server", "uvx /opt/server"]) {
      const r = await pinCommand({ command, fetch: fetcher });
      expect(r).toEqual({ command, pinned: false, note: "not pinned: no registry package in the command" });
    }
    expect(urls).toEqual([]);
  });

  test("other command shapes pass through as not pinned", async () => {
    const { fetcher, urls } = recorded({});
    for (const command of [
      "docker run -i --rm mcp/server:latest",
      "node /opt/mcp/server.js --port 3000",
      "/usr/local/bin/mcp-server --verbose",
      "bunx @modelcontextprotocol/server-memory",
      "",
      "   ",
    ]) {
      const r = await pinCommand({ command, fetch: fetcher });
      expect(r.command).toBe(command);
      expect(r.pinned).toBe(false);
      expect(r.note).toContain("not pinned");
    }
    expect(urls).toEqual([]);
  });

  test("npx with no package token is not pinned", async () => {
    const { fetcher, urls } = recorded({});
    const r = await pinCommand({ command: "npx -y", fetch: fetcher });
    expect(r.command).toBe("npx -y");
    expect(r.pinned).toBe(false);
    expect(r.note).toContain("not pinned");
    expect(urls).toEqual([]);
  });

  test("a package that already names a version is left alone", async () => {
    const { fetcher, urls } = recorded({});
    const npm = await pinCommand({ command: "npx -y @modelcontextprotocol/server-memory@2025.1.2", fetch: fetcher });
    expect(npm).toEqual({
      command: "npx -y @modelcontextprotocol/server-memory@2025.1.2",
      pinned: false,
      note: "not pinned: @modelcontextprotocol/server-memory@2025.1.2 already names a version",
    });
    const pypi = await pinCommand({ command: "uvx mcp-server-fetch==0.5.0", fetch: fetcher });
    expect(pypi).toEqual({
      command: "uvx mcp-server-fetch==0.5.0",
      pinned: false,
      note: "not pinned: mcp-server-fetch==0.5.0 already names a version",
    });
    expect(urls).toEqual([]);
  });

  test("a non-200 registry reply leaves the command unpinned", async () => {
    const npm = await pinCommand({ command: "npx -y no-such-package", fetch: recorded({ "https://registry.npmjs.org/no-such-package/latest": { status: 404 } }).fetcher });
    expect(npm.command).toBe("npx -y no-such-package");
    expect(npm.pinned).toBe(false);
    expect(npm.note).toContain("not pinned");
    expect(npm.note).toContain("404");

    const pypi = await pinCommand({ command: "uvx no-such-server", fetch: recorded({ "https://pypi.org/pypi/no-such-server/json": { status: 500, body: {} } }).fetcher });
    expect(pypi.command).toBe("uvx no-such-server");
    expect(pypi.pinned).toBe(false);
    expect(pypi.note).toContain("not pinned");
    expect(pypi.note).toContain("500");
  });

  test("a fetch that throws (offline) leaves the command unpinned", async () => {
    const { fetcher } = recorded({ [PYPI_URL]: new Error("Failed to fetch") });
    const r = await pinCommand({ command: "uvx mcp-server-fetch", fetch: fetcher });
    expect(r.command).toBe("uvx mcp-server-fetch");
    expect(r.pinned).toBe(false);
    expect(r.note).toContain("not pinned");
    expect(r.note).toContain("could not reach");
  });

  test("a reply with no version leaves the command unpinned", async () => {
    const npm = await pinCommand({ command: "npx -y weird-package", fetch: recorded({ "https://registry.npmjs.org/weird-package/latest": { body: { name: "weird-package" } } }).fetcher });
    expect(npm.pinned).toBe(false);
    expect(npm.note).toContain("not pinned");
    expect(npm.note).toContain("no version");

    const pypi = await pinCommand({ command: "uvx weird-server", fetch: recorded({ "https://pypi.org/pypi/weird-server/json": { body: { info: {} } } }).fetcher });
    expect(pypi.pinned).toBe(false);
    expect(pypi.note).toContain("not pinned");
    expect(pypi.note).toContain("no version");
  });
});

test("a flag's next-token value is not taken for the package", async () => {
  // --registry's URL would corrupt the command if pinned; the bin after it is the package.
  const a = recorded({ "https://registry.npmjs.org/some-bin/latest": { body: { version: "1.0.0" } } });
  const r = await pinCommand({ command: "npx --registry https://example.com some-bin", fetch: a.fetcher });
  expect(r).toEqual({ command: "npx --registry https://example.com some-bin@1.0.0", pinned: true, note: "pinned to some-bin@1.0.0 (npm latest)" });
  // -p names the package to run from; the bin after it is what runs, and pinning the -p value was the old bug.
  const b = recorded({ "https://registry.npmjs.org/some-bin/latest": { body: { version: "2.0.0" } } });
  const p = await pinCommand({ command: "npx -p lodash some-bin", fetch: b.fetcher });
  expect(p).toEqual({ command: "npx -p lodash some-bin@2.0.0", pinned: true, note: "pinned to some-bin@2.0.0 (npm latest)" });
});
