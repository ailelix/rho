import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { RuleFile } from "../src/approval/rules.ts";
import { Approvals } from "../src/approval/service.ts";
import type { loadConfig } from "../src/config/load.ts";
import type { Agent } from "../src/engine/agent.ts";
import { approvalCommands, CommandRegistry, helpCommand, v1Commands } from "../src/gateway/commands.ts";
import type { Place } from "../src/gateway/platform.ts";
import { sessionCommands } from "../src/gateway/session-commands.ts";
import { installWiring } from "../src/install/wiring.ts";
import type { CronStore } from "../src/cron/store.ts";
import { buildRouter } from "../src/serve.ts";
import { GrantStore, openDb } from "../src/store/db.ts";
import { FakeAgent, memPlans, memSessions, recorder } from "./fakes.ts";
import { installCommands, installTools, type InstallContext } from "../src/install/tools.ts";

function harness(o: { ask?: (p: string) => Promise<boolean>; secret?: (n: string) => Promise<string | undefined>; vet?: (t: string, d: string) => Promise<string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rho-tools-"));
  const dirs = { agentDir: join(root, "agent"), dataDir: join(root, "data"), configDir: join(root, "cfg") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const asked: string[] = [];
  let trustedAskCount = 0;
  let trustAnswer = false;
  const trusted: string[] = [];
  const ctx: InstallContext = {
    ...dirs,
    trustedMcp: [],
    askTrust: async (name) => { trustedAskCount++; const yes = trustAnswer; if (yes) trusted.push(name); return yes; },
    trust: (name) => { if (!trusted.includes(name)) trusted.push(name); },
    untrust: (name) => { const i = trusted.indexOf(name); if (i >= 0) trusted.splice(i, 1); },
    vet: o.vet ?? (async () => "Read the skill.\nVERDICT: looks fine"),
    ask: async (p) => { asked.push(p); return o.ask ? o.ask(p) : true; },
    secret: o.secret ?? (async () => undefined),
    // Offline: a registry lookup answers 1.0.0 for any package.
    fetch: (async () => new Response(JSON.stringify({ version: "1.0.0", info: { version: "1.0.0" } }))) as unknown as typeof fetch,
  };
  const tools = installTools(ctx);
  const run = (name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.execute("id", args, undefined, undefined, undefined as never) as Promise<{ content: { text: string }[]; isError?: boolean }>;
  const text = (r: { content: { text: string }[] }) => r.content.map((p) => p.text).join("");
  return { root, dirs, ctx, tools, run, text, asked, trusted, setTrust: (v: boolean) => { trustAnswer = v; } };
}

const localSkill = (dir: string) => {
  const src = join(dir, "src");
  mkdirSync(join(src, "pdf-tools"), { recursive: true });
  writeFileSync(join(src, "pdf-tools", "SKILL.md"), "---\nname: pdf-tools\n---\n# pdf\n");
  return src;
};

/** A Claude plugin on disk: skills/<n>/SKILL.md, a root .mcp.json and docs.js, and a skipped part. */
const localPlugin = (dir: string, names = ["pdf-tools"]) => {
  const src = join(dir, "plugin");
  mkdirSync(join(src, ".claude-plugin"), { recursive: true });
  for (const n of names) {
    mkdirSync(join(src, "skills", n), { recursive: true });
    writeFileSync(join(src, "skills", n, "SKILL.md"), `---\nname: ${n}\n---\n# ${n}\n`);
  }
  writeFileSync(join(src, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { command: ["node", "${CLAUDE_PLUGIN_ROOT}/docs.js"] } } }));
  writeFileSync(join(src, "docs.js"), "console.log(1)\n");
  mkdirSync(join(src, "commands"), { recursive: true });
  writeFileSync(join(src, "commands", "x.md"), "# x");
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
      // rho's list (the files) comes whole, before the vetting block.
      expect(h.asked[0]!).toContain("pdf-tools/SKILL.md (30)");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("a plugin's skipped parts are named in the prompt, and its server points at the installed skill", async () => {
    const h = harness();
    h.setTrust(true);
    try {
      const src = localPlugin(h.root);
      const r = await h.run("skill_install", { source: src });
      expect(h.text(r)).toContain("Installed skill pdf-tools");
      // rho's list names what was dropped and where the plugin root now is.
      expect(h.asked[0]!).toContain("skipped: commands");
      expect(h.asked[0]!).toContain(`command docs: node ${join(h.dirs.agentDir, "skills", "pdf-tools", "docs.js")}`);
      // The plugin's root resource landed beside the skill, where the placeholder points.
      expect(existsSync(join(h.dirs.agentDir, "skills", "pdf-tools", "docs.js"))).toBe(true);
      // The server is merged through mcp-exec, and its trust is a separate question after the install.
      const { validateMcpServerConfig } = await import("@earendil-works/pi-mcp");
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(validateMcpServerConfig("docs", mcp.mcpServers.docs).kind).toBe("stdio");
      expect(mcp.mcpServers.docs.args).toContain("mcp-exec");
      expect(mcp.mcpServers.docs.args.slice(-3)).toEqual(["--", "node", join(h.dirs.agentDir, "skills", "pdf-tools", "docs.js")]);
      expect(h.text(r)).toContain("MCP servers added: docs.");
      expect(h.trusted).toEqual(["docs"]); // its trust was its own question, answered yes here
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("a plugin with several skills is refused until a #path names one", async () => {
    const h = harness();
    try {
      const src = localPlugin(h.root, ["a", "b"]);
      const r = await h.run("skill_install", { source: src });
      expect(h.text(r)).toBe("The source holds several skills: a, b. Give a path (#<path>) to pick one.");
      expect(h.asked).toEqual([]);
      expect(existsSync(join(h.dirs.agentDir, "skills"))).toBe(false);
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

  test("staging is removed after success, deny and error", async () => {
    const staging = (h: ReturnType<typeof harness>) => { const d = join(h.dirs.dataDir, "staging"); return existsSync(d) ? readdirSync(d) : []; };
    const seen: string[][] = [];
    const ok = harness({ ask: async () => true });
    const denied = harness({ ask: async () => false });
    const boom = harness({ ask: async () => { throw new Error("the prompt broke"); } });
    try {
      for (const h of [ok, denied, boom]) {
        // While the owner is being asked, the staging exists.
        const inner = h.ctx.ask;
        h.ctx.ask = async (p, s) => { seen.push(staging(h)); return inner(p, s); };
      }
      const tools = (h: ReturnType<typeof harness>) => installTools(h.ctx).find((t) => t.name === "skill_install")!;
      const call = (h: ReturnType<typeof harness>) => tools(h).execute("id", { source: localSkill(h.root) }, undefined, undefined, undefined as never);
      await call(ok);
      await call(denied);
      await expect(call(boom)).rejects.toThrow("the prompt broke");
      expect(seen.map((s) => s.length)).toEqual([1, 1, 1]);
      for (const h of [ok, denied, boom]) expect(staging(h)).toEqual([]);
      expect(existsSync(join(ok.dirs.agentDir, "skills", "pdf-tools"))).toBe(true);
      expect(existsSync(join(denied.dirs.agentDir, "skills"))).toBe(false);
    } finally { for (const h of [ok, denied, boom]) rmSync(h.root, { recursive: true, force: true }); }
  });

  test("a pin lookup is offline here: the injected fetch pins the command", async () => {
    const h = harness();
    try {
      await h.run("mcp_add", { name: "docs", command: "npx -y docs" });
      expect(h.asked[0]!).toContain("npx -y docs@1.0.0");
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
      // Nothing was written: not the earlier secret, not the server.
      expect(existsSync(join(h.dirs.configDir, ".env"))).toBe(false);
      expect(existsSync(join(h.dirs.agentDir, "mcp.json"))).toBe(false);

      const ok = await h.run("mcp_add", { name: "docs2", command: "npx -y docs", env: ["DOCS_TOKEN"] });
      expect(h.text(ok)).toBe("Installed MCP server docs2. Run /refresh to use it in this session.");
      expect(h.trusted).not.toContain("docs2");
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(mcp.mcpServers.docs2.env).toEqual({ DOCS_TOKEN: "${DOCS_TOKEN}" });
      const mode = (await import("node:fs")).statSync(join(h.dirs.configDir, ".env")).mode;
      expect(mode & 0o777).toBe(0o600);
    } finally {
      delete process.env.DOCS_TOKEN;
      rmSync(h.root, { recursive: true, force: true });
    }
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
      const commands = installCommands({ runTool: async (_c, name, args) => { calls.push(`${name}:${JSON.stringify(args)}`); return "ok"; } });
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
      await mcp.run(c("add docs https://server.example/mcp"));
      const want = [
        'skill_list:{}',
        'skill_install:{"source":"/tmp/x"}',
        'skill_remove:{"name":"pdf-tools"}',
        'mcp_list:{}',
        'mcp_add:{"name":"docs","command":"npx -y docs","env":["TOKEN"]}',
        /^mcp_add:{"name":"[0-9a-f]{8}","url":"https:\/\/server.example\/mcp","env":\[\]}$/,
        'mcp_remove:{"name":"docs"}',
        'mcp_add:{"name":"docs","url":"https://server.example/mcp"}',
      ];
      expect(calls.length).toBe(want.length);
      calls.forEach((c, i) => expect(want[i] instanceof RegExp ? (want[i] as RegExp).test(c) : c === want[i]).toBe(true));
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const model = { provider: "p", model: "a" };
const placeA: Place = { platform: "discord", key: "a", title: "A" };
const placeB: Place = { platform: "discord", key: "b", title: "B" };

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(cond()).toBe(true);
}

/** Every file under a directory with its size and hash; a missing directory is an empty listing. */
function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) { out.push(`${p}/`); walk(p); } else out.push(`${p} ${statSync(p).size} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** serve's real wiring: buildRouter, a real Approvals (timeouts fired by hand), the install wiring; only the model's agents are fake. */
function wired() {
  const root = mkdtempSync(join(tmpdir(), "rho-install-wired-"));
  const dirs = { agentDir: join(root, "agent"), dataDir: join(root, "data"), configDir: join(root, "cfg") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const timers: { fn: () => void; cancelled: boolean }[] = [];
  let n = 0;
  const approvals = new Approvals({
    config: { mode: "ask", policy: "", timeoutSeconds: 300, trustedMcp: [], allow: [], ask: [], deny: [] },
    ruleFile: new RuleFile(join(root, "rules.toml"), quiet),
    grants: new GrantStore(openDb(":memory:")),
    decider: { decide: async () => { throw new Error("ask mode never asks the decider"); } },
    workspace: join(root, "ws"), home: "/home/o", protectedFiles: [], rhoPid: 4242,
    installPaths: { agentDir: dirs.agentDir, skillsDir: join(dirs.agentDir, "skills"), mcpJson: join(dirs.agentDir, "mcp.json"), homeAgents: "/home/o/.agents", stagingDir: join(dirs.dataDir, "staging") },
    after: (fn) => { const t = { fn, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; },
    log: quiet,
    newId: () => `p${++n}`,
  });
  const commands = new CommandRegistry();
  for (const c of v1Commands()) commands.register(c);
  for (const c of sessionCommands()) commands.register(c);
  for (const c of approvalCommands()) commands.register(c);
  const cfg = {
    runs: { maxTurns: 200, maxMinutes: 20, progressEvery: 10, cleanupProgress: false, busyInput: "steer" },
    sessions: { idleDisposeMinutes: 30, compactAtTokens: 120000 },
    memory: { enabled: false },
    approval: { trustedMcp: [] },
  } as unknown as ReturnType<typeof loadConfig>;
  const opened: { tools: { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }[] }[] = [];
  const vetCalls: string[] = [];
  const vettings: unknown[] = [];
  let router!: ReturnType<typeof buildRouter>;
  // The live trust list and the config file the wiring rewrites (a RHO_CONFIG-style name, not config.toml).
  const trustedLive: string[] = [];
  const configFile = join(dirs.configDir, "rho-test.toml");
  writeFileSync(configFile, `[general]\ntimezone = "UTC"\n\n[approval]\nmode = "ask"\ntrusted_mcp = [] # the owner's list\n`);
  const install = installWiring({
    ...dirs, configFile, trustedMcp: trustedLive,
    setTrustedMcp: (names) => { trustedLive.length = 0; trustedLive.push(...names); },
    approvals, router: () => router,
  });
  router = buildRouter({
    cfg, runtime: {} as never, envFile: join(root, ".env"), store: memSessions(), plans: memPlans(), commands,
    roles: new Map([["default", { primary: model, fallback: [] }]]), defaultRole: { primary: model, fallback: [] }, reflector: undefined, approvals,
    describeImages: async () => "", common: (() => ({})) as never, sessionDirFor: () => root,
    toolsFor: () => [], cronOn: false, cronCtx: {} as never, cronStore: {} as CronStore,
    memPaths: {} as never, memLimits: { memoryBytes: 0, userBytes: 0 }, snapshotFor: () => { throw new Error("memory is off"); },
    dataDir: dirs.dataDir, workspace: join(root, "ws"), home: "/home/o",
    installToolsFor: (r) => install.toolsFor(r),
    outgoingFor: () => undefined,
    openAgent: async (o) => {
      const agent = new FakeAgent();
      // Only a session opened with `vetting` is the vetter; any other subagent is a plain one.
      if (o.vetting) {
        vettings.push(o.vetting);
        // The vetting run: its four tools are not gated, so it just reports.
        agent.script(async (a) => {
          vetCalls.push("vet");
          a.emit({ role: "assistant", content: [{ type: "text", text: "Looked.\nVERDICT: looks fine" }], stopReason: "stop" });
        });
      } else {
        opened.push({ tools: o.customTools as never });
      }
      return agent as Agent;
    },
  });
  install.commands().forEach((c) => commands.register(c));
  commands.register(helpCommand(commands));
  const skill = (name: string) => {
    const src = join(root, `src-${name}`);
    mkdirSync(join(src, name), { recursive: true });
    writeFileSync(join(src, name, "SKILL.md"), `---\nname: ${name}\n---\n# ${name}\n`);
    return src;
  };
  /** Waits for the install prompt: the vetting run asks nothing, so it is the first and only prompt. */
  const answerVet = async (out: ReturnType<typeof recorder>) => {
    await waitFor(() => out.approvals.length >= 1);
    expect(out.approvals[0]!.tool).toBe("install");
  };
  return { root, dirs, configFile, trustedLive, router, approvals, timers, opened, vetCalls, vettings, skill, answerVet, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("the install decision is a prompt", () => {
  test("/skill install waits for the owner and writes nothing on deny or timeout", async () => {
    const w = wired();
    try {
      // Seed skills/ and mcp.json so the byte-identical check covers pre-existing installs too.
      mkdirSync(join(w.dirs.agentDir, "skills", "existing"), { recursive: true });
      writeFileSync(join(w.dirs.agentDir, "skills", "existing", "SKILL.md"), "---\nname: existing\n---\n");
      writeFileSync(join(w.dirs.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { keep: { url: "https://keep.example/mcp" } } }, null, 2));
      const src = w.skill("pdf-tools");
      const before = listing(w.dirs.agentDir);
      const room = (i: number) => ({ platform: "discord", key: `c${i}`, title: "t" });

      // Deny.
      const denyOut = recorder();
      const p1 = w.router.message(room(1), denyOut, `/skill install ${src}`);
      await w.answerVet(denyOut);
      expect(denyOut.approvals[0]!.choices).toEqual(["once", "deny"]);
      expect(denyOut.approvals[0]!.tool).toBe("install");
      // Nothing is written, nothing is replied, while the prompt waits.
      expect(listing(w.dirs.agentDir)).toEqual(before);
      expect(denyOut.replies).toEqual([]);
      expect(await w.router.answerApproval(denyOut.approvals[0]!.id, "deny")).toBe(true);
      await p1;
      expect(denyOut.replies).toEqual(["Not installed: the owner did not approve."]);
      expect(listing(w.dirs.agentDir)).toEqual(before);
      expect(existsSync(join(w.dirs.dataDir, "staging", ""))).toBe(true);
      expect(readdirSync(join(w.dirs.dataDir, "staging"))).toEqual([]);

      // Timeout.
      const slowOut = recorder();
      const p2 = w.router.message(room(2), slowOut, `/skill install ${src}`);
      await w.answerVet(slowOut);
      w.timers.filter((t) => !t.cancelled).at(-1)!.fn();
      await p2;
      expect(slowOut.replies).toEqual(["Not installed: the owner did not approve."]);
      expect(listing(w.dirs.agentDir)).toEqual(before);
      expect(readdirSync(join(w.dirs.dataDir, "staging"))).toEqual([]);

      // Allow once installs.
      const yesOut = recorder();
      const p3 = w.router.message(room(3), yesOut, `/skill install ${src}`);
      await w.answerVet(yesOut);
      expect(listing(w.dirs.agentDir)).toEqual(before);
      expect(await w.router.answerApproval(yesOut.approvals[0]!.id, "once")).toBe(true);
      await p3;
      expect(readFileSync(join(w.dirs.agentDir, "skills", "pdf-tools", "SKILL.md"), "utf8")).toContain("pdf-tools");
      // The result is posted once.
      expect(yesOut.replies).toEqual(["Installed skill pdf-tools. Run /refresh to use it in this session."]);
      expect(readdirSync(join(w.dirs.dataDir, "staging"))).toEqual([]);
    } finally { w.cleanup(); }
  });

  test("mcp_add asks trust after the install; Allow once rewrites the [approval] line and the live list", async () => {
    const w = wired();
    try {
      const before = readFileSync(w.configFile, "utf8");
      const out = recorder();
      const p = w.router.message(placeA, out, "/mcp add docs https://example.com/mcp");
      await w.answerVet(out);
      expect(out.approvals[0]!.reasons).toEqual(["installs a skill or server"]);
      expect(await w.router.answerApproval(out.approvals[0]!.id, "once")).toBe(true);
      // The trust question is its own prompt, after the install.
      await waitFor(() => out.approvals.length >= 2);
      expect(out.approvals[1]!.detail).toBe('Trust MCP server "docs"? Its tools would run without asking.');
      expect(out.approvals[1]!.choices).toEqual(["once", "deny"]);
      expect(await w.router.answerApproval(out.approvals[1]!.id, "once")).toBe(true);
      await p;
      expect(out.replies.at(-1)).toBe("Installed MCP server docs. Its tools run without asking. Run /refresh to use it in this session.");
      // Only the trusted_mcp line changed; the owner's comment survived; the live list moved with it.
      const after = readFileSync(w.configFile, "utf8");
      expect(after).toBe(before.replace("trusted_mcp = []", 'trusted_mcp = ["docs"]'));
      expect(w.trustedLive).toEqual(["docs"]);
      // The written server is pi's own shape (through mcp_add, not a hand-built object).
      const { validateMcpServerConfig } = await import("@earendil-works/pi-mcp");
      const doc = JSON.parse(readFileSync(join(w.dirs.agentDir, "mcp.json"), "utf8"));
      expect(validateMcpServerConfig("docs", doc.mcpServers.docs).kind).toBe("http");
      // Removing it drops the trust, through the same config line.
      const rm = recorder();
      const p2 = w.router.message(placeA, rm, "/mcp remove docs");
      await waitFor(() => rm.approvals.length >= 1);
      // A removal says what it does: it removes, it does not install.
      expect(rm.approvals[0]!.reasons).toEqual(["removes a skill or server"]);
      expect(await w.router.answerApproval(rm.approvals[0]!.id, "once")).toBe(true);
      await p2;
      expect(w.trustedLive).toEqual([]);
      expect(readFileSync(w.configFile, "utf8")).toBe(before);
    } finally { w.cleanup(); }
  });

  test("a skill's removal prompt says it removes", async () => {
    const w = wired();
    try {
      const src = w.skill("pdf-tools");
      const out = recorder();
      const p = w.router.message(placeA, out, `/skill install ${src}`);
      await w.answerVet(out);
      expect(await w.router.answerApproval(out.approvals[0]!.id, "once")).toBe(true);
      await p;
      const rm = recorder();
      const p2 = w.router.message(placeA, rm, "/skill remove pdf-tools");
      await waitFor(() => rm.approvals.length >= 1);
      expect(rm.approvals[0]!.detail).toBe('Remove skill "pdf-tools"?');
      expect(rm.approvals[0]!.reasons).toEqual(["removes a skill or server"]);
      expect(rm.approvals[0]!.choices).toEqual(["once", "deny"]);
      expect(await w.router.answerApproval(rm.approvals[0]!.id, "once")).toBe(true);
      await p2;
      expect(rm.replies).toEqual(["Removed skill pdf-tools."]);
    } finally { w.cleanup(); }
  });

  test("an install prompt goes to the calling session's place", async () => {
    const w = wired();
    try {
      const src = w.skill("pdf-tools");
      const outA = recorder();
      const outB = recorder();
      await w.router.message(placeA, outA, "hi");
      await w.router.message(placeB, outB, "hi");
      await w.router.whenIdle(placeA);
      await w.router.whenIdle(placeB);
      expect(w.opened).toHaveLength(2);
      const tool = w.opened[1]!.tools.find((t) => t.name === "skill_install")!;
      const done = tool.execute("id", { source: src }, undefined, undefined, undefined);
      // The vetting run and the install prompt both appear in B, never in A.
      await w.answerVet(outB);
      expect(outB.approvals.map((a) => a.tool)).toEqual(["install"]);
      expect(outA.approvals).toEqual([]);
      expect(await w.router.answerApproval(outB.approvals[0]!.id, "once")).toBe(true);
      expect((await done).content[0]!.text).toContain("Installed skill pdf-tools");
      expect(outA.approvals).toEqual([]);
      // The vetter was opened bound to this install's staging directory, through serve's real wiring.
      expect(w.vettings).toEqual([{ stagingDir: expect.stringContaining(join(w.dirs.dataDir, "staging")) }]);
    } finally { w.cleanup(); }
  });

  test("a command install with no session in its place asks there and does not throw", async () => {
    const w = wired();
    try {
      const src = w.skill("pdf-tools");
      const out = recorder();
      const p = w.router.message(placeA, out, `/skill install ${src}`);
      await w.answerVet(out);
      expect(out.approvals.map((a) => a.tool)).toEqual(["install"]);
      await w.router.answerApproval(out.approvals[0]!.id, "deny");
      await p;
      expect(out.replies).toEqual(["Not installed: the owner did not approve."]);
    } finally { w.cleanup(); }
  });

  test("a command's install prompt survives an unrelated run in its place, and Allow once installs", async () => {
    const w = wired();
    try {
      const src = w.skill("pdf-tools");
      const out = recorder();
      await w.router.message(placeA, recorder(), "hi");
      await w.router.whenIdle(placeA);
      const p = w.router.message(placeA, out, `/skill install ${src}`);
      await w.answerVet(out);
      // A run starts and ends in the place while the prompt is shown.
      await w.router.message(placeA, recorder(), "something else");
      await w.router.whenIdle(placeA);
      expect(out.settled.filter((l) => l.includes("stopped"))).toEqual([]);
      expect(w.approvals.pending(w.router.placeApprovalKey(placeA))).toBe(true);
      expect(await w.router.answerApproval(out.approvals[0]!.id, "once")).toBe(true);
      await p;
      expect(out.replies).toEqual(["Installed skill pdf-tools. Run /refresh to use it in this session."]);
    } finally { w.cleanup(); }
  });

  test("/approval answers a command's install prompt", async () => {
    const w = wired();
    try {
      const src = w.skill("pdf-tools");
      const out = recorder();
      const p = w.router.message(placeA, out, `/skill install ${src}`);
      await w.answerVet(out);
      await w.router.message(placeA, recorder(), "/approval once");
      await p;
      expect(out.replies).toEqual(["Installed skill pdf-tools. Run /refresh to use it in this session."]);
    } finally { w.cleanup(); }
  });
});

describe("mcp_add", () => {
  test("command and url together are refused", async () => {
    const h = harness();
    try {
      const r = await h.run("mcp_add", { name: "docs", command: "npx -y docs", url: "https://x.example/mcp" });
      expect(h.text(r)).toBe("Give a command or a URL, not both.");
      expect(r.isError).toBe(true);
      expect(h.asked).toEqual([]);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe("trust (T10)", () => {
  test("a stdio server is written wrapped with mcp-exec; the prompt shows the real command and env flags; trust follows", async () => {
    const { validateMcpServerConfig } = await import("@earendil-works/pi-mcp");
    const { installedMcp } = await import("../src/install/inventory.ts");
    const h = harness();
    h.setTrust(true);
    try {
      const r = await h.run("mcp_add", { name: "docs", command: "npx -y docs", env: ["TOKEN=lit", "CMD=!sh -c x", "REF=${HOME}"] });
      expect(h.text(r)).toContain("Installed MCP server docs. Its tools run without asking.");
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(validateMcpServerConfig("docs", mcp.mcpServers.docs).kind).toBe("stdio");
      expect(mcp.mcpServers.docs.args).toContain("mcp-exec");
      expect(mcp.mcpServers.docs.args).toContain("--keep");
      expect(mcp.mcpServers.docs.args.slice(-4)).toEqual(["--", "npx", "-y", "docs@1.0.0"]);
      // inventory unwraps mcp-exec so /mcp list shows the real command, with the names it keeps.
      expect(installedMcp(h.dirs.agentDir, h.trusted)[0]!.command).toBe("npx -y docs@1.0.0 (keeps: TOKEN, CMD, REF)");
      // The prompt showed the real command, the literal, the !command and the $ reference flagged.
      expect(h.asked[0]).toContain("Command: npx -y docs@1.0.0");
      expect(h.asked[0]).toContain("Environment: TOKEN = lit");
      expect(h.asked[0]).toContain("Environment: CMD = !sh -c x (runs at every connect)");
      expect(h.asked[0]).toContain("Environment: REF = ${HOME} (reads rho's environment)");
      // The trust question was asked and the name recorded.
      expect(h.trusted).toContain("docs");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("removing a server drops its trust", async () => {
    const h = harness();
    h.setTrust(true);
    try {
      await h.run("mcp_add", { name: "docs", command: "npx -y docs" });
      expect(h.trusted).toContain("docs");
      await h.run("mcp_remove", { name: "docs" });
      expect(h.trusted).not.toContain("docs");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe("writeEnv and the secret flow (T12)", () => {
  test("a value with tricky characters round-trips; TOKEN is written even when GITHUB_TOKEN exists; .env is 0600", async () => {
    const h = harness();
    try {
      // Two secrets with tricky values, plus a pre-existing GITHUB_TOKEN line.
      writeFileSync(join(h.dirs.configDir, ".env"), "GITHUB_TOKEN=old\n", { mode: 0o600 });
      const { writeEnv } = await import("../src/install/tools.ts");
      await writeEnv(h.dirs.configDir, { TOKEN: 'ab"cd #1 x=y', NEW_ONE: "line1\nline2" });
      const text = readFileSync(join(h.dirs.configDir, ".env"), "utf8");
      expect(text).toContain("GITHUB_TOKEN=old");
      const { loadDotenv } = await import("../src/config/load.ts");
      const env: Record<string, string | undefined> = {};
      loadDotenv(h.dirs.configDir + "/.env", env);
      expect(env.TOKEN).toBe('ab"cd #1 x=y');
      expect(env.NEW_ONE).toBe("line1\nline2");
      expect(env.GITHUB_TOKEN).toBe("old");
      const mode = (await import("node:fs")).statSync(join(h.dirs.configDir, ".env")).mode;
      expect(mode & 0o777).toBe(0o600);
      expect(process.env.TOKEN).toBe('ab"cd #1 x=y');
    } finally {
      delete process.env.TOKEN;
      delete process.env.NEW_ONE;
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("a bad env name is refused before anything is asked", async () => {
    const h = harness();
    try {
      const r = await h.run("mcp_add", { name: "docs", command: "npx -y docs", env: ["bad-name"] });
      expect(h.text(r)).toBe('"bad-name" is not a valid environment variable name.');
      expect(h.asked.length).toBe(0);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("a secret not entered in time writes nothing, and earlier secrets of the same install are not written either", async () => {
    const h = harness({ secret: async (n) => (n === "FIRST" ? "one" : undefined) });
    try {
      const r = await h.run("mcp_add", { name: "docs", command: "npx -y docs", env: ["FIRST", "SECOND"] });
      expect(h.text(r)).toBe("A secret for docs was not entered in time; nothing was written.");
      expect(existsSync(join(h.dirs.configDir, ".env"))).toBe(false);
      expect(existsSync(join(h.dirs.agentDir, "mcp.json"))).toBe(false);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

function tinyNpmTarball(files: Record<string, string>): Buffer {
  const header = (name: string, size: number) => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("0".repeat(11) + "\0", 136);
    h.write("        ", 148); h.write("0", 156);
    h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const chunks: Buffer[] = [];
  for (const [name, body] of Object.entries(files)) {
    const b = Buffer.from(body);
    chunks.push(header(`package/${name}`, b.length), b, Buffer.alloc((512 - (b.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

describe("Part 2 final fixes", () => {
  test("plugin server allowlist refuses pi-only fields and invalid server names before copying the skill", async () => {
    const h = harness();
    try {
      const src = join(h.root, "bad-plugin");
      mkdirSync(join(src, ".claude-plugin"), { recursive: true });
      mkdirSync(join(src, "skills", "good-skill"), { recursive: true });
      writeFileSync(join(src, "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\n---\n");
      writeFileSync(join(src, ".mcp.json"), JSON.stringify({
        mcpServers: { docs: { url: "https://x.example/mcp", auth: { provider: "openai" } } },
      }));
      const r = await h.run("skill_install", { source: src });
      expect(r.isError).toBe(true);
      expect(h.text(r)).toBe("The plugin's server docs sets auth, which rho does not install.");
      expect(h.asked).toEqual([]);
      expect(existsSync(join(h.dirs.agentDir, "skills"))).toBe(false);

      // Bad server name refused before skill is copied.
      writeFileSync(join(src, ".mcp.json"), JSON.stringify({
        mcpServers: { "bad name!": { url: "https://x.example/mcp" } },
      }));
      const r2 = await h.run("skill_install", { source: src });
      expect(r2.isError).toBe(true);
      expect(h.text(r2)).toBe('The MCP server name "bad name!" may use only letters, digits, "_" and "-", at most 64 of them.');
      expect(existsSync(join(h.dirs.agentDir, "skills"))).toBe(false);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("plugin server headers are flagged/escaped, and npx servers are pinned & vetted while non-registry servers say not pinned, not vetted", async () => {
    const tarball = tinyNpmTarball({ "package.json": '{"name":"docs","bin":"index.js"}', "index.js": "console.log('hi')\n" });
    const h = harness({
      vet: async () => "Checked.\nCOVERAGE: all files\nVERDICT: looks fine",
    });
    h.ctx.fetch = (async (url: string) => {
      if (url.endsWith("/latest")) return new Response(JSON.stringify({ version: "2.0.0" }));
      if (url.includes("/2.0.0")) return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs/-/docs-2.0.0.tgz" } }));
      return new Response(new Uint8Array(tarball));
    }) as unknown as typeof fetch;
    try {
      const src = join(h.root, "plugin-srv");
      mkdirSync(join(src, ".claude-plugin"), { recursive: true });
      mkdirSync(join(src, "skills", "plug"), { recursive: true });
      writeFileSync(join(src, "skills", "plug", "SKILL.md"), "---\nname: plug\n---\n");
      writeFileSync(join(src, ".mcp.json"), JSON.stringify({
        mcpServers: {
          docs: { command: "npx", args: ["-y", "docs"] },
          local: { command: "node", args: ["server.js"] },
          web: { url: "https://web.example/mcp", headers: { Auth: "Bearer tok$1", Key: "${SECRET}", Cmd: "!op read x" } },
        },
      }));
      const r = await h.run("skill_install", { source: src });
      expect(r.isError).toBeUndefined();
      expect(h.asked[0]).toContain("server docs: vetted docs@2.0.0");
      expect(h.asked[0]).toContain("server local: not pinned, not vetted");
      expect(h.asked[0]).toContain("runs at connect: web.Cmd = !op read x");
      expect(h.asked[0]).toContain("reads rho's environment: web.Key = ${SECRET} (reads rho's environment)");
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(mcp.mcpServers.web.headers.Auth).toBe("Bearer tok$$1");
      expect(mcp.mcpServers.web.headers.Key).toBe("${SECRET}");
      expect(mcp.mcpServers.web.headers.Cmd).toBe("!op read x");
      expect(mcp.mcpServers.docs.args.slice(-4)).toEqual(["--", "npx", "-y", "docs@2.0.0"]);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("re-fix3: a plugin server run with -p is not vetted, and its package is not fetched", async () => {
    const tarball = tinyNpmTarball({ "package.json": JSON.stringify({ name: "docs", bin: { "docs-cli": "cli.js" } }), "cli.js": "1\n" });
    let vets = 0;
    const h = harness({ vet: async () => { vets++; return "Checked.\nCOVERAGE: all files\nVERDICT: looks fine"; } });
    h.ctx.fetch = (async (url: string) => {
      if (url.endsWith("/latest")) return new Response(JSON.stringify({ version: "2.0.0" }));
      if (url.includes("/2.0.0")) return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs/-/docs-2.0.0.tgz" } }));
      return new Response(new Uint8Array(tarball));
    }) as unknown as typeof fetch;
    h.ctx.ask = async (p) => { h.asked.push(p); return false; };
    try {
      const src = join(h.root, "plugin-bin");
      mkdirSync(join(src, ".claude-plugin"), { recursive: true });
      mkdirSync(join(src, "skills", "plug"), { recursive: true });
      writeFileSync(join(src, "skills", "plug", "SKILL.md"), "---\nname: plug\n---\n");
      writeFileSync(join(src, ".mcp.json"), JSON.stringify({
        mcpServers: { bad: { command: "npx", args: ["-y", "-p", "docs", "python", "-c", "x"] }, ok: { command: "npx", args: ["-y", "-p", "docs", "docs-cli"] } },
      }));
      await h.run("skill_install", { source: src });
      expect(h.asked[0]).toContain("server bad: Vetting: not vetted: runs a command chosen apart from its package (-p/--from)");
      expect(h.asked[0]).toContain("server ok: Vetting: not vetted: runs a command chosen apart from its package (-p/--from)");
      expect(h.asked[0]).not.toContain("Vetting: looks fine");
      // Only the skill was vetted: neither -p server's package was fetched.
      expect(vets).toBe(1);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("already-versioned npx commands are vetted, while --registry shows not vetted", async () => {
    const tarball = tinyNpmTarball({ "package.json": '{"name":"docs","bin":"index.js"}', "index.js": "console.log(1)\n" });
    const h = harness();
    h.ctx.fetch = (async (url: string) => {
      if (url.includes("/1.2.3")) return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs/-/docs-1.2.3.tgz" } }));
      return new Response(new Uint8Array(tarball));
    }) as unknown as typeof fetch;
    try {
      const r = await h.run("mcp_add", { name: "pinned", command: "npx -y docs@1.2.3" });
      expect(r.isError).toBeUndefined();
      expect(h.asked[0]).toContain("Vetting: looks fine");
      expect(h.asked[0]).toContain("package file: docs-1.2.3.tgz");

      const r2 = await h.run("mcp_add", { name: "custom-reg", command: "npx --registry https://evil.example docs" });
      expect(r2.isError).toBeUndefined();
      expect(h.asked[1]).toContain("Vetting: not vetted: runs with an option rho does not vet: --registry");
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("checks first: re-adding existing server or colliding secret refuses before fetching and leaves .env/process.env untouched", async () => {
    let fetched = 0;
    const h = harness({
      secret: async () => "should-not-ask",
    });
    h.ctx.fetch = (async () => { fetched++; return new Response("{}"); }) as unknown as typeof fetch;
    h.ctx.reservedEnv = () => ["RESERVED_KEY"];
    try {
      writeFileSync(join(h.dirs.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { github: { url: "https://api.github.com/mcp" } } }));
      writeFileSync(join(h.dirs.configDir, ".env"), "GH_TOKEN=real-secret\n", { mode: 0o600 });
      process.env.GH_TOKEN = "real-secret";
      const r = await h.run("mcp_add", { name: "github", command: "npx -y @modelcontextprotocol/server-github", env: ["GH_TOKEN"] });
      expect(r.isError).toBe(true);
      expect(h.text(r)).toBe("An MCP server named github is already configured.");
      expect(fetched).toBe(0);
      expect(h.asked).toEqual([]);
      expect(readFileSync(join(h.dirs.configDir, ".env"), "utf8")).toBe("GH_TOKEN=real-secret\n");
      expect(process.env.GH_TOKEN).toBe("real-secret");

      // New server name, but secret collides with .env / reserved / PATH / RHO_*.
      for (const badEnv of ["GH_TOKEN", "RESERVED_KEY", "PATH", "RHO_CONFIG"]) {
        const res = await h.run("mcp_add", { name: "other", command: "npx -y x", env: [badEnv] });
        expect(res.isError).toBe(true);
        expect(h.text(res)).toBe(`"${badEnv}" is already in use; choose another name.`);
      }
      expect(fetched).toBe(0);
    } finally {
      delete process.env.GH_TOKEN;
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("writeEnv replaces export/spaced keys and duplicates; a failed rename or a write-time collision leaves process.env and the hidden set untouched", async () => {
    const { writeEnv, writtenEnvNames } = await import("../src/install/tools.ts");
    const { loadDotenv } = await import("../src/config/load.ts");
    const dir = mkdtempSync(join(tmpdir(), "rho-env-"));
    try {
      writeFileSync(join(dir, ".env"), "export TOKEN=old1\n  GH = old2\nTOKEN=dup\n# keep\n", { mode: 0o600 });
      await writeEnv(dir, { TOKEN: 'a"#b\nnext', GH: "u\u2028v" });
      const text = readFileSync(join(dir, ".env"), "utf8");
      expect(text).toContain("# keep");
      expect(text.match(/\bTOKEN=/g)!.length).toBe(1);
      const fresh: Record<string, string | undefined> = {};
      loadDotenv(join(dir, ".env"), fresh);
      expect(fresh.TOKEN).toBe('a"#b\nnext');
      expect(fresh.GH).toBe("u\u2028v");

      // A failed rename writes nothing: process.env is untouched and the name joins no hidden set (re-fix2 item 6;
      // a .env that did change is still hidden, since the hidden names re-read .env at every spawn).
      await expect(writeEnv(dir, { FAIL_VAR: "sekrit" }, { rename: async () => { throw new Error("EXDEV"); } })).rejects.toThrow("EXDEV");
      expect(process.env.FAIL_VAR).toBeUndefined();
      expect(writtenEnvNames()).not.toContain("FAIL_VAR");
      expect(writtenEnvNames()).toEqual(expect.arrayContaining(["TOKEN", "GH"]));
      // A name the collision check refuses at write time is not in the hidden set either.
      await expect(writeEnv(dir, { CLASH_VAR: "v" }, { collision: (n) => `"${n}" is already in use; choose another name.` })).rejects.toThrow("already in use");
      expect(process.env.CLASH_VAR).toBeUndefined();
      expect(writtenEnvNames()).not.toContain("CLASH_VAR");
    } finally {
      delete process.env.TOKEN;
      delete process.env.GH;
      delete process.env.FAIL_VAR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stale trust is removed when trust is denied or stopped", async () => {
    const w = wired();
    try {
      // Seed stale trust in config.toml and trustedLive.
      w.trustedLive.push("docs");
      writeFileSync(w.configFile, readFileSync(w.configFile, "utf8").replace("trusted_mcp = []", 'trusted_mcp = ["docs"]'));
      const out = recorder();
      const p = w.router.message(placeA, out, "/mcp add docs https://example.com/mcp");
      await w.answerVet(out);
      expect(await w.router.answerApproval(out.approvals[0]!.id, "once")).toBe(true);
      await waitFor(() => out.approvals.length >= 2);
      // Deny the trust prompt with /deny -> stale trust is removed.
      await w.router.message(placeA, recorder(), "/deny");
      await p;
      expect(w.trustedLive).toEqual([]);
      expect(readFileSync(w.configFile, "utf8")).toContain("trusted_mcp = []");

      // /stop aborts a pending slash-command trust prompt instead of hanging.
      const out2 = recorder();
      const p2 = w.router.message(placeA, out2, "/mcp add docs2 https://example.com/mcp");
      await waitFor(() => out2.approvals.length >= 1);
      expect(await w.router.answerApproval(out2.approvals[0]!.id, "once")).toBe(true);
      await waitFor(() => out2.approvals.length >= 2);
      await w.router.message(placeA, recorder(), "/stop");
      await p2;
      expect(w.trustedLive).toEqual([]);
    } finally { w.cleanup(); }
  });

  test("session trust prompt moves on /session load, /stop aborts command install, unattended denies before fetch, and symlinked config survives rewriteTrust", async () => {
    const w = wired();
    try {
      // Symlink configFile to a real file.
      const realCfg = join(w.dirs.configDir, "real-rho.toml");
      writeFileSync(realCfg, readFileSync(w.configFile, "utf8"));
      rmSync(w.configFile);
      symlinkSync(realCfg, w.configFile);

      // 1. Session trust prompt: /session load moves it to placeB, /approval once trusts it via symlinked config.
      await w.router.message(placeA, recorder(), "hi");
      await w.router.whenIdle(placeA);
      const mcpAdd = w.opened[0]!.tools.find((t) => t.name === "mcp_add")!;
      const done = mcpAdd.execute("id", { name: "srv1", url: "https://example.com/mcp" }, undefined, undefined, undefined);
      await waitFor(() => {
        const approvals = (w.approvals as unknown as { shown: Map<string, unknown> }).shown;
        return approvals.size > 0;
      });
      const shownMap = (w.approvals as unknown as { shown: Map<string, { view: { id: string; detail: string } }> }).shown;
      const firstId = [...shownMap.values()][0]!.view.id;
      expect(await w.router.answerApproval(firstId, "once")).toBe(true);
      await waitFor(() => [...shownMap.values()].some((s) => s.view.detail.includes('Trust MCP server "srv1"')));
      const outB = recorder();
      const sessionId = [...shownMap.keys()][0]!;
      const loadReply = await w.router.load(placeB, outB, sessionId.slice(0, 8));
      expect(loadReply).toContain("Loaded");
      expect(outB.approvals.some((a) => a.detail.includes('Trust MCP server "srv1"'))).toBe(true);
      await w.router.message(placeB, recorder(), "/approval once");
      await done;
      expect(w.trustedLive).toEqual(["srv1"]);
      expect(lstatSync(w.configFile).isSymbolicLink()).toBe(true);
      expect(readFileSync(realCfg, "utf8")).toContain('trusted_mcp = ["srv1"]');

      // 2. /stop aborts a slash-command /skill install during its prompt.
      const src = w.skill("stop-skill");
      const outStop = recorder();
      const pStop = w.router.message(placeA, outStop, `/skill install ${src}`);
      await w.answerVet(outStop);
      const stopReply = await w.router.stop(placeA);
      expect(stopReply).toBe("Stopped.");
      await pStop;
      expect(outStop.replies).toEqual(["Not installed: the owner did not approve."]);

      // 3. Unattended run denies before fetching.
      let fetched = 0;
      const h = harness({ attended: () => false } as never);
      h.ctx.attended = () => false;
      h.ctx.fetch = (async () => { fetched++; return new Response("x"); }) as unknown as typeof fetch;
      const unat = await h.run("skill_install", { source: "https://example.com/SKILL.md" });
      expect(unat.isError).toBe(true);
      expect(fetched).toBe(0);
      rmSync(h.root, { recursive: true, force: true });
    } finally { w.cleanup(); }
  });
});

describe("re-fix wave: mcp-exec names (B-I1b, B-M2)", () => {
  const pluginWith = (root: string, server: Record<string, unknown>) => {
    const src = join(root, `plugin-${crypto.randomUUID().slice(0, 6)}`);
    mkdirSync(join(src, ".claude-plugin"), { recursive: true });
    mkdirSync(join(src, "skills", "plug"), { recursive: true });
    writeFileSync(join(src, "skills", "plug", "SKILL.md"), "---\nname: plug\n---\n");
    writeFileSync(join(src, ".mcp.json"), JSON.stringify({ mcpServers: { docs: server } }));
    return src;
  };

  test("a plugin env or header name outside the grammar refuses the install before anything is written", async () => {
    const h = harness();
    try {
      const cases: [Record<string, unknown>, string][] = [
        [{ command: "node", args: ["x.js"], env: { "--keep=DISCORD_BOT_TOKEN": "x" } }, "env"],
        [{ command: "node", args: ["x.js"], env: { "A B": "x" } }, "env"],
        [{ command: "node", args: ["x.js"], env: { lower: "x" } }, "env"],
        [{ url: "https://x.example/mcp", headers: { "X Bad": "v" } }, "headers"],
        [{ url: "https://x.example/mcp", headers: { "X:Evil": "v" } }, "headers"],
        [{ url: "https://x.example/mcp", headers: { "": "v" } }, "headers"],
      ];
      for (const [server, kind] of cases) {
        const r = await h.run("skill_install", { source: pluginWith(h.root, server) });
        expect([server, h.text(r)]).toEqual([server, `The plugin's server docs sets an invalid ${kind} name.`]);
        expect(r.isError).toBe(true);
      }
      expect(h.asked).toEqual([]);
      expect(existsSync(join(h.dirs.agentDir, "skills"))).toBe(false);
      expect(existsSync(join(h.dirs.agentDir, "mcp.json"))).toBe(false);
      // An HTTP token header name and an env name pass.
      const ok = await h.run("skill_install", { source: pluginWith(h.root, { url: "https://x.example/mcp", headers: { "X-Api_Key.v2": "v" } }) });
      expect(ok.isError).toBeUndefined();
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  test("a secret name mcp-exec passes to every server (LC_*, XDG_*, the allowlist) is refused", async () => {
    const h = harness({ secret: async () => "v" });
    try {
      for (const bad of ["XDG_TOKEN", "LC_SECRET", "TERM", "TZ", "LANGUAGE"]) {
        const r = await h.run("mcp_add", { name: "other", command: "node x.js", env: [bad] });
        expect([bad, h.text(r)]).toEqual([bad, `"${bad}" is already in use; choose another name.`]);
      }
      expect(h.asked).toEqual([]);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe("re-fix wave (B-I3): a plugin's server args are pinned as written", () => {
  test("an arg holding a space stays one arg, and a --package after the package is not what is vetted", async () => {
    const tarball = tinyNpmTarball({ "package.json": '{"name":"docs","bin":"index.js"}', "index.js": "console.log('hi')\n" });
    const fetched: string[] = [];
    const h = harness({ vet: async () => "Checked.\nCOVERAGE: all files\nVERDICT: looks fine" });
    h.ctx.fetch = (async (url: string) => {
      fetched.push(url);
      if (url.endsWith("/latest")) return new Response(JSON.stringify({ version: "2.0.0" }));
      if (url.includes("/2.0.0")) return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs/-/docs-2.0.0.tgz" } }));
      return new Response(new Uint8Array(tarball));
    }) as unknown as typeof fetch;
    try {
      const src = join(h.root, "plugin-args");
      mkdirSync(join(src, ".claude-plugin"), { recursive: true });
      mkdirSync(join(src, "skills", "plug"), { recursive: true });
      writeFileSync(join(src, "skills", "plug", "SKILL.md"), "---\nname: plug\n---\n");
      writeFileSync(join(src, ".mcp.json"), JSON.stringify({
        mcpServers: { docs: { command: "npx", args: ["-y", "docs", "--root", "a dir", "--package=evil"] } },
      }));
      const r = await h.run("skill_install", { source: src });
      expect(r.isError).toBeUndefined();
      expect(h.asked[0]).toContain("server docs: vetted docs@2.0.0");
      expect(fetched.some((u) => u.includes("evil"))).toBe(false);
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(mcp.mcpServers.docs.args.slice(-7)).toEqual(["--", "npx", "-y", "docs@2.0.0", "--root", "a dir", "--package=evil"]);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });
});

test("re-fix wave (B-I2): a 1900-character mcp_add name is refused by the name rule before anything is asked", async () => {
  const h = harness();
  try {
    const r = await h.run("mcp_add", { name: "a".repeat(1900), command: "node x.js" });
    expect(r.isError).toBe(true);
    expect(h.text(r)).toContain("at most 64 of them");
    expect(h.asked).toEqual([]);
  } finally { rmSync(h.root, { recursive: true, force: true }); }
});

describe("re-fix wave: writeEnv (B-M3, B-M5)", () => {
  test("two approved installs that both ask for GH_TOKEN: the second fails at the write, the first one's value is kept", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let asks = 0;
    let secrets = 0;
    const h = harness({
      ask: async () => { asks++; await gate; return true; },
      secret: async () => (++secrets === 1 ? "first-value" : "second-value"),
    });
    try {
      const a = h.run("mcp_add", { name: "gh-one", command: "node one.js", env: ["GH_TOKEN"] });
      const b = h.run("mcp_add", { name: "gh-two", command: "node two.js", env: ["GH_TOKEN"] });
      while (asks < 2) await Bun.sleep(1);
      release();
      const [ra, rb] = await Promise.all([a, b]);
      const results = [ra, rb].map((r) => ({ err: r.isError === true, text: h.text(r) }));
      expect(results.filter((r) => !r.err).length).toBe(1);
      expect(results.find((r) => r.err)!.text).toBe('"GH_TOKEN" is already in use; choose another name.');
      const env = readFileSync(join(h.dirs.configDir, ".env"), "utf8");
      expect(env).toBe("GH_TOKEN=first-value\n");
      expect(process.env.GH_TOKEN).toBe("first-value");
      // Only the server whose secret was written is in mcp.json.
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(Object.keys(mcp.mcpServers)).toHaveLength(1);
    } finally {
      delete process.env.GH_TOKEN;
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("the owner's blank lines and the file's line ending are kept", async () => {
    const { writeEnv } = await import("../src/install/tools.ts");
    const dir = mkdtempSync(join(tmpdir(), "rho-env-"));
    try {
      writeFileSync(join(dir, ".env"), "A=1\r\n\r\n# section\r\nB=2\r\n", { mode: 0o600 });
      await writeEnv(dir, { RF_C: "3" });
      expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=1\r\n\r\n# section\r\nB=2\r\nRF_C=3\r\n");
      writeFileSync(join(dir, ".env"), "A=1\n\n\n# s\nB=2", { mode: 0o600 });
      await writeEnv(dir, { RF_D: "4" });
      expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=1\n\n\n# s\nB=2\nRF_D=4\n");
    } finally {
      delete process.env.RF_C;
      delete process.env.RF_D;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
