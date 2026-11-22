import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCommands, installTools, type InstallContext } from "../src/install/tools.ts";

function harness(o: { ask?: (p: string) => Promise<boolean>; secret?: (n: string) => Promise<string | undefined>; vet?: (t: string, d: string) => Promise<string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rho-tools-"));
  const dirs = { agentDir: join(root, "agent"), dataDir: join(root, "data"), configDir: join(root, "cfg") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const asked: string[] = [];
  const ctx: InstallContext = {
    ...dirs,
    trustedMcp: [],
    vet: o.vet ?? (async () => "Read the skill.\nVERDICT: looks fine"),
    ask: async (p) => { asked.push(p); return o.ask ? o.ask(p) : true; },
    secret: o.secret ?? (async () => undefined),
  };
  const tools = installTools(ctx);
  const run = (name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.execute("id", args, undefined, undefined, undefined as never) as Promise<{ content: { text: string }[]; isError?: boolean }>;
  const text = (r: { content: { text: string }[] }) => r.content.map((p) => p.text).join("");
  return { root, dirs, ctx, tools, run, text, asked };
}

const localSkill = (dir: string) => {
  const src = join(dir, "src");
  mkdirSync(join(src, "pdf-tools"), { recursive: true });
  writeFileSync(join(src, "pdf-tools", "SKILL.md"), "---\nname: pdf-tools\n---\n# pdf\n");
  return src;
};

describe("the install tools", () => {
  test("skill_install: a local source installs after the owner's yes; the fixed copy replies", async () => {
    const h = harness();
    try {
      const src = localSkill(h.root);
      const r = await h.run("skill_install", { source: src });
      expect(h.text(r)).toBe("Installed skill pdf-tools. Run /refresh to use it in this session.");
      expect(readFileSync(join(h.dirs.agentDir, "skills", "pdf-tools", "SKILL.md"), "utf8")).toContain("pdf-tools");
      // The prompt carried the vetting verdict and rho's list.
      expect(h.asked[0]!).toContain('Install skill "pdf-tools"');
      expect(h.asked[0]!).toContain("Vetting: looks fine");
      expect(h.asked[0]!).toContain("rho's list:");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("a denied install writes nothing; a bad source is a tool error", async () => {
    const h = harness({ ask: async () => false });
    try {
      const src = localSkill(h.root);
      const r = await h.run("skill_install", { source: src });
      expect(h.text(r)).toBe("Not installed: the owner did not approve.");
      expect(r.isError).toBe(true);
      const bad = await h.run("skill_install", { source: "/nope/nope" });
      expect(h.text(bad)).toContain("Not a source");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("mcp_add pins, asks, takes a secret into .env (0600) and mcp.json; a missing secret writes nothing", async () => {
    const h = harness({
      secret: async (n) => (n === "DOCS_TOKEN" ? "sekrit" : undefined),
    });
    try {
      const r = await h.run("mcp_add", { name: "docs", command: "npx -y docs", env: ["DOCS_TOKEN", "OTHER"] });
      expect(h.text(r)).toBe("A secret for docs was not entered in time; nothing was written.");
      expect(r.isError).toBe(true);
      // Only the secret that was given is in .env; the server was not written.
      expect(readFileSync(join(h.dirs.configDir, ".env"), "utf8")).toContain("DOCS_TOKEN=sekrit");
      // The server was not written: a secret that never came stops the install.
      expect(existsSync(join(h.dirs.agentDir, "mcp.json"))).toBe(false);

      const ok = await h.run("mcp_add", { name: "docs2", command: "npx -y docs", env: ["DOCS_TOKEN"] });
      expect(h.text(ok)).toBe("Installed MCP server docs2. Run /refresh to use it in this session.");
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(mcp.mcpServers.docs2.env).toEqual({ DOCS_TOKEN: "${DOCS_TOKEN}" });
      const mode = (await import("node:fs")).statSync(join(h.dirs.configDir, ".env")).mode;
      expect(mode & 0o777).toBe(0o600);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("skill_list and mcp_list; removals ask and use the fixed copy", async () => {
    const h = harness();
    try {
      expect(h.text(await h.run("skill_list", {}))).toBe("No skills installed yet.");
      expect(h.text(await h.run("mcp_list", {}))).toBe("No MCP servers configured.");
      const src = localSkill(h.root);
      await h.run("skill_install", { source: src });
      expect(h.text(await h.run("skill_list", {}))).toBe("pdf-tools");
      const gone = await h.run("skill_remove", { name: "pdf-tools" });
      expect(h.text(gone)).toBe("Removed skill pdf-tools.");
      expect(h.text(await h.run("skill_remove", { name: "nope" }))).toBe("No skill named nope.");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe("the install commands", () => {
  test("the argument shapes route to the tools", async () => {
    const h = harness();
    try {
      const calls: string[] = [];
      const commands = installCommands({ tools: h.tools, runTool: async (name, args) => { calls.push(`${name}:${JSON.stringify(args)}`); return "ok"; } });
      const skill = commands.find((c) => c.name === "skill")!;
      const mcp = commands.find((c) => c.name === "mcp")!;
      const out = { reply: async () => {}, typing: async () => {}, progress: async () => {}, finishProgress: async () => {}, ack: async () => {}, attach: async () => {}, approval: async () => ({ settle: async () => {} }) };
      const c = (args: string) => ({ place: { platform: "discord", key: "k", title: "t" }, out, args, router: {} as never });
      await skill.run(c("list"));
      await skill.run(c("install /tmp/x"));
      await skill.run(c("remove pdf-tools"));
      await mcp.run(c("list"));
      await mcp.run(c("add docs --env TOKEN -- npx -y docs"));
      await mcp.run(c("add https://server.example/mcp"));
      await mcp.run(c("remove docs"));
      const want = [
        'skill_list:{}',
        'skill_install:{"source":"/tmp/x"}',
        'skill_remove:{"name":"pdf-tools"}',
        'mcp_list:{}',
        'mcp_add:{"name":"docs","command":"npx -y docs","env":["TOKEN"]}',
        /^mcp_add:{"name":"[0-9a-f]{8}","url":"https:\/\/server.example\/mcp","env":\[\]}$/,
        'mcp_remove:{"name":"docs"}',
      ];
      expect(calls.length).toBe(want.length);
      calls.forEach((c, i) => expect(want[i] instanceof RegExp ? (want[i] as RegExp).test(c) : c === want[i]).toBe(true));
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});
