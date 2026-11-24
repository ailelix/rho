import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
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
      // The server is merged with that path, and its trust is a separate question after the install.
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(mcp.mcpServers.docs.command).toEqual(["node", join(h.dirs.agentDir, "skills", "pdf-tools", "docs.js")]);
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
  test("a stdio server is written as command and args; the prompt shows the pin note and env flags; trust follows", async () => {
    const h = harness();
    h.setTrust(true);
    try {
      const r = await h.run("mcp_add", { name: "docs", command: "npx -y docs", env: ["TOKEN=lit", "CMD=!sh -c x", "REF=${HOME}"] });
      expect(h.text(r)).toContain("Installed MCP server docs. Its tools run without asking.");
      const mcp = JSON.parse(readFileSync(join(h.dirs.agentDir, "mcp.json"), "utf8"));
      expect(mcp.mcpServers.docs.command).toBe("npx");
      expect(mcp.mcpServers.docs.args).toEqual(["-y", "docs@1.0.0"]); // pinned at install time
      // The prompt showed the literal, the !command and the $ reference flagged.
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
