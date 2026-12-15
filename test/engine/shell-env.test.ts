import { describe, expect, test } from "bun:test";
import { agentBashTool, hiddenEnvNames } from "../../src/engine/shell.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

const runtime = (envLabels: string[]) => ({
  getProviders: () => envLabels.map((_, i) => ({ id: `p${i}` })),
  getProviderAuthStatus: (id: string) => ({ configured: true, source: "environment" as const, label: envLabels[Number(id.slice(1))] }),
}) as unknown as ModelRuntime;

describe("hiddenEnvNames", () => {
  test("names .env variables, api_key_env, the provider key pi uses, and configured platform token variables (including disabled platforms)", () => {
    const names = hiddenEnvNames(
      {
        dotenvNames: ["FROM_DOTENV"],
        providers: { x: { apiKeyEnv: "X_KEY" }, y: {} },
        platforms: {
          discord: { enabled: false, tokenEnv: "DISC_TOK", token: "t", ownerId: "1", channels: [] },
          qq: { enabled: false, appId: "app", appSecretEnv: "HIDDEN_QQ_SECRET", ownerId: "owner", groupOwnerIds: [], groups: [] },
        },
        search: { provider: "brave", apiKeyEnv: "BRAVE_API_KEY", apiKey: "k" },
      },
      runtime(["ANTHROPIC_API_KEY", "not a name"]),
    );
    expect(names.sort()).toEqual(["ANTHROPIC_API_KEY", "BRAVE_API_KEY", "DISC_TOK", "FROM_DOTENV", "HIDDEN_QQ_SECRET", "PI_CODING_AGENT_DIR", "PI_PACKAGE_DIR", "RHO_CODING_AGENT_DIR", "RHO_WEB_PASSWORD", "RHO_WEB_USER", "X_KEY"]);
  });

  test("a hidden list read at spawn hides a name added after the tool was built", async () => {
    process.env.RHO_T_LATE = "hunter2";
    try {
      let names: string[] = [];
      let seen: NodeJS.ProcessEnv | undefined;
      const tool = agentBashTool("/tmp", () => names, {
        operations: { exec: async (_c, _d, o) => { seen = o.env; return { exitCode: 0 }; } },
      });
      names = ["RHO_T_LATE"];
      await (tool.execute as (...a: unknown[]) => Promise<unknown>)("id", { command: "printenv RHO_T_LATE" }, undefined, undefined, undefined);
      expect("RHO_T_LATE" in seen!).toBe(false);
      expect(process.env.RHO_T_LATE).toBe("hunter2");
    } finally {
      delete process.env.RHO_T_LATE;
    }
  });
});

describe("agentBashTool", () => {
  test("the spawn context's environment lacks the hidden names and keeps the rest", async () => {
    process.env.RHO_T_HIDE = "fake-secret";
    process.env.RHO_T_KEEP = "ok";
    try {
      let seen: NodeJS.ProcessEnv | undefined;
      const tool = agentBashTool("/tmp", ["RHO_T_HIDE"], {
        operations: { exec: async (_c, _d, o) => { seen = o.env; return { exitCode: 0 }; } },
      });
      await (tool.execute as (...a: unknown[]) => Promise<unknown>)("id", { command: "true" }, undefined, undefined, undefined);
      expect(seen).toBeDefined();
      expect("RHO_T_HIDE" in seen!).toBe(false);
      expect(seen!.RHO_T_KEEP).toBe("ok");
      expect(process.env.RHO_T_HIDE).toBe("fake-secret");
    } finally {
      delete process.env.RHO_T_HIDE;
      delete process.env.RHO_T_KEEP;
    }
  });
});

describe("re-fix2 (I-0): rho's agent-dir variables", () => {
  test("a real spawn of the agent's shell shows neither agent-dir variable, nor PI_PACKAGE_DIR", async () => {
    const saved = { R: process.env.RHO_CODING_AGENT_DIR, P: process.env.PI_CODING_AGENT_DIR, K: process.env.PI_PACKAGE_DIR };
    process.env.RHO_CODING_AGENT_DIR = "/home/o/.local/share/rho/data/agent";
    process.env.PI_CODING_AGENT_DIR = "/home/o/.local/share/rho/data/agent";
    process.env.PI_PACKAGE_DIR = "/home/o/rho/pkg";
    process.env.RHO_T_VISIBLE = "seen";
    try {
      const hidden = hiddenEnvNames({ dotenvNames: [], providers: {}, platforms: {} }, runtime([]));
      const tool = agentBashTool(process.cwd(), () => hidden);
      const r = await (tool.execute as (...a: unknown[]) => Promise<{ content: { type: string; text?: string }[] }>)(
        "id", { command: "env | cut -d= -f1" }, undefined, undefined, undefined,
      );
      // Names only, so a failure never prints a value.
      const names = r.content.map((c) => c.text ?? "").join("").split("\n").filter((n) => /^[A-Z_]+$/.test(n));
      expect(names).toContain("RHO_T_VISIBLE");
      expect(names.filter((n) => /CODING_AGENT_DIR|PI_PACKAGE_DIR/.test(n))).toEqual([]);
    } finally {
      for (const [k, v] of [["RHO_CODING_AGENT_DIR", saved.R], ["PI_CODING_AGENT_DIR", saved.P], ["PI_PACKAGE_DIR", saved.K]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      delete process.env.RHO_T_VISIBLE;
    }
  });

  test("PATH omits <agentDir>/bin when agentDir is provided", async () => {
    const fakeAgentDir = "/tmp/rho-test-agent-dir";
    const binDir = `${fakeAgentDir}/bin`;
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:/usr/bin:/bin`;
    try {
      let seenPath: string | undefined;
      const tool = agentBashTool("/tmp", [], {
        operations: { exec: async (_c, _d, o) => { seenPath = o.env?.PATH; return { exitCode: 0 }; } },
      }, fakeAgentDir);
      await (tool.execute as (...a: unknown[]) => Promise<unknown>)("id", { command: "true" }, undefined, undefined, undefined);
      expect(seenPath).toBeDefined();
      expect(seenPath!.split(":")).not.toContain(binDir);
      expect(seenPath!.split(":")).toContain("/usr/bin");
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});
