import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig, type RhoConfig } from "../../src/config/load.ts";
import { createNoteIndex, noteMarkers, recaller } from "../../src/memory/notes.ts";
import { parseModelRef } from "../../src/models/ref.ts";
import { RoleReflector } from "../../src/reflect/reflect.ts";
import { buildView } from "../../src/reflect/view.ts";
import { applyLiveConfig, type LiveTarget } from "../../src/app/live-config.ts";
import type { Logger } from "../../src/log.ts";

const EXAMPLE_TOML = readFileSync(join(import.meta.dir, "../../example.toml"), "utf8");

function makeConfig(): RhoConfig {
  return parseConfig(EXAMPLE_TOML, { DISCORD_BOT_TOKEN: "tok" }, "/tmp/rho/config.toml");
}

function makeTarget(cfg: RhoConfig, hooks: LiveTarget["hooks"] = {}) {
  const levels: string[] = [];
  const ruleCalls: RhoConfig["approval"][] = [];
  const log = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    setLevel: (l: string) => levels.push(l),
  } as unknown as Logger;
  const target: LiveTarget = {
    cfg,
    log,
    approvals: { setConfigRules: (c) => ruleCalls.push(c) },
    hooks,
  };
  return { target, levels, ruleCalls };
}

describe("applyLiveConfig", () => {
  test("writes shared values into target.cfg and leaves other fields untouched", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.runs.maxTurns = 77;
    next.approval.mode = "auto";
    next.memory.nudgeEveryTurns = 9;
    next.runs.maxMinutes = 999; // not listed in `live`, so must stay untouched

    const { target } = makeTarget(cfg);
    const res = await applyLiveConfig(
      target,
      next,
      [
        { key: "runs.max_turns", how: "shared" },
        { key: "approval.mode", how: "shared" },
        { key: "memory.nudge_every_turns", how: "shared" },
      ],
      {},
    );

    expect(res.failed).toEqual([]);
    expect(cfg.runs.maxTurns).toBe(77);
    expect(cfg.approval.mode).toBe("auto");
    expect(cfg.memory.nudgeEveryTurns).toBe(9);
    expect(cfg.runs.maxMinutes).toBe(20);
  });

  test("log.level calls target.log.setLevel and updates cfg.log.level", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.log.level = "debug";
    const { target, levels } = makeTarget(cfg);

    const res = await applyLiveConfig(target, next, [{ key: "log.level", how: "log" }], {});
    expect(res.failed).toEqual([]);
    expect(levels).toEqual(["debug"]);
    expect(cfg.log.level).toBe("debug");
  });

  test("approval.deny calls setConfigRules with the new lists and updates cfg.approval", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.approval.deny = ["Bash(rm -rf*)"];
    const { target, ruleCalls } = makeTarget(cfg);

    const res = await applyLiveConfig(target, next, [{ key: "approval.deny", how: "approvalRules" }], {});
    expect(res.failed).toEqual([]);
    expect(ruleCalls).toHaveLength(1);
    expect(ruleCalls[0]!.deny).toEqual(["Bash(rm -rf*)"]);
    expect(cfg.approval.deny).toEqual(["Bash(rm -rf*)"]);
  });

  test("a hook that throws reports failed keys while other keys still apply", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.runs.maxTurns = 33;
    next.roles.default = { model: "openai/gpt-4o", fallback: [] };
    const { target } = makeTarget(cfg, {
      roles: async () => {
        throw new Error("unknown model openai/gpt-4o");
      },
    });

    const res = await applyLiveConfig(
      target,
      next,
      [
        { key: "runs.max_turns", how: "shared" },
        { key: "roles.default", how: "roles" },
      ],
      {},
    );
    expect(cfg.runs.maxTurns).toBe(33);
    expect(res.failed).toEqual([{ key: "roles.default", error: "unknown model openai/gpt-4o" }]);
  });

  test("missing roles/models/providerKey hook reports not live in this process", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    const { target } = makeTarget(cfg);
    const res = await applyLiveConfig(target, next, [{ key: "roles.default", how: "roles" }], {});
    expect(res.failed).toEqual([{ key: "roles.default", error: "not live in this process" }]);
  });
});

describe("live readers with cfg getters", () => {
  test("recall follows cfg.memory.injectMaxNotes live", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-live-recall-"));
    try {
      for (const slug of ["n1", "n2", "n3"]) {
        writeFileSync(join(dir, `${slug}.md`), `---\nkeywords: [topic]\n---\n# ${slug}\nbody\n`);
      }
      const cfg = makeConfig();
      cfg.memory.injectMaxNotes = 3;
      cfg.memory.genericShare = 1;
      const index = createNoteIndex(dir);
      const recall = recaller(index, {
        get maxNotes() { return cfg.memory.injectMaxNotes; },
        get maxBytes() { return cfg.memory.injectMaxBytes; },
        get genericShare() { return cfg.memory.genericShare; },
      });

      expect(noteMarkers(recall("topic") ?? "")).toHaveLength(3);

      const next = makeConfig();
      next.memory.injectMaxNotes = 1;
      const { target } = makeTarget(cfg);
      await applyLiveConfig(target, next, [{ key: "memory.inject_max_notes", how: "recall" }], {});

      expect(noteMarkers(recall("topic") ?? "")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("RoleReflector timeout follows cfg.reflect.timeoutSeconds live", async () => {
    const cfg = makeConfig();
    cfg.reflect.timeoutSeconds = 10;
    const runtime = {
      getModel: () => ({ provider: "r", id: "m", name: "m", reasoning: false, input: ["text"] }),
    } as unknown as ModelRuntime;
    const reflector = new RoleReflector(
      runtime,
      parseModelRef("r/m"),
      () => new Promise<AssistantMessage>(() => {}),
      () => cfg.reflect.timeoutSeconds * 1000,
    );

    const next = makeConfig();
    next.reflect.timeoutSeconds = 0.02;
    const { target } = makeTarget(cfg);
    await applyLiveConfig(target, next, [{ key: "reflect.timeout_seconds", how: "reflect" }], {});

    const t0 = Date.now();
    const verdict = await reflector.review(buildView({ ownerText: "hi", reply: "hello", items: [], turns: 1, maxChars: 8000 }));
    expect(verdict).toEqual({ kind: "ok" });
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
