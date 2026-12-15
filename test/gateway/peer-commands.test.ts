import { describe, expect, test } from "bun:test";
import { CommandRegistry, helpCommand } from "../../src/gateway/commands.ts";
import { peerCommandAllowed, peerCommandVisible } from "../../src/gateway/peer-commands.ts";

describe("peer command gate", () => {
  test("each blocked command is refused", () => {
    for (const [name, args] of [
      ["install", ""],
      ["skill", "remove foo"],
      ["skill", "alpha go"],
      ["skill", "List do X"],
      ["mcp", "remove foo"],
      ["approval", "once"],
      ["deny", ""],
      ["cron", "list"],
      ["resume", ""],
      ["undo", ""],
      ["undo", "list"],
      ["learn", ""],
      ["learn", "canvas"],
      ["session", "list"],
      ["session", "load a3f9"],
      ["stop", "a3f9"],
    ] as const) {
      expect(peerCommandAllowed(name, args)).toBe(false);
    }
  });

  test("the peer's own harmless commands stay allowed", () => {
    for (const [name, args] of [
      ["session", "offload"],
      ["stop", ""],
      ["goal", "fix the tests"],
      ["model", ""],
      ["bg", "work"],
      ["new", ""],
      ["btw", "why?"],
      ["context", ""],
      ["status", ""],
      ["compact", ""],
      ["refresh", ""],
      ["help", ""],
      ["skill", ""],
      ["skill", "list"],
      ["mcp", "list"],
    ] as const) {
      expect(peerCommandAllowed(name, args)).toBe(true);
    }
  });

  test("help shows only commands a peer can use", async () => {
    const registry = new CommandRegistry();
    const command = (name: string) => ({ name, aliases: [], usage: "", description: name, run: async () => "" });
    for (const name of ["install", "approval", "deny", "cron", "resume", "undo", "learn", "session", "model"]) registry.register(command(name));
    registry.register(helpCommand(registry));
    const help = await registry.list().find((c) => c.name === "help")!.run({
      place: { platform: "a2a", key: "ctx", title: "A2A ctx" },
      out: {} as never,
      args: "",
      router: { isPeerPlace: () => true } as never,
    });
    expect(help).not.toContain("/install");
    expect(help).not.toContain("/approval");
    expect(help).not.toContain("/deny");
    expect(help).not.toContain("/cron");
    expect(help).not.toContain("/resume");
    expect(help).not.toContain("/undo");
    expect(help).not.toContain("/learn");
    expect(peerCommandVisible("learn")).toBe(false);
    expect(help).toContain("/session");
    expect(help).toContain("/model");
    expect(peerCommandVisible("offload")).toBe(true);
  });
});
