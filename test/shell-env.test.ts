import { describe, expect, test } from "bun:test";
import { agentBashTool, hiddenEnvNames } from "../src/engine/shell.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

const runtime = (envLabels: string[]) => ({
  getProviders: () => envLabels.map((_, i) => ({ id: `p${i}` })),
  getProviderAuthStatus: (id: string) => ({ configured: true, source: "environment" as const, label: envLabels[Number(id.slice(1))] }),
}) as unknown as ModelRuntime;

describe("hiddenEnvNames", () => {
  test("names .env variables, api_key_env, the provider key pi uses, and the Discord token variable", () => {
    const names = hiddenEnvNames(
      {
        dotenvNames: ["FROM_DOTENV"],
        providers: { x: { apiKeyEnv: "X_KEY" }, y: {} },
        discord: { tokenEnv: "DISC_TOK", token: "t", ownerId: "1", channels: [] },
      },
      runtime(["ANTHROPIC_API_KEY", "not a name"]),
    );
    expect(names.sort()).toEqual(["ANTHROPIC_API_KEY", "DISC_TOK", "FROM_DOTENV", "X_KEY"]);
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
