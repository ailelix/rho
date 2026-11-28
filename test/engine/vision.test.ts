import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { ConfigError } from "../../src/config/load.ts";
import { makeImageDescriber } from "../../src/engine/vision.ts";
import { createModelRuntime } from "../../src/models/runtime.ts";
import { parseModelRef } from "../../src/models/ref.ts";

const img = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }) as unknown as AssistantMessage;

async function runtime() {
  return createModelRuntime(mkdtempSync(join(tmpdir(), "rho-vision-")));
}

describe("makeImageDescriber", () => {
  test("labels one description per image", async () => {
    const rt = await runtime();
    const seen: unknown[] = [];
    const describe = makeImageDescriber(rt, parseModelRef("anthropic/claude-sonnet-4-5"), async (_m, ctx) => {
      seen.push(ctx);
      return reply(`desc ${seen.length}`);
    });
    expect(await describe([img("a"), img("b")])).toBe("[Image 1: desc 1]\n[Image 2: desc 2]");
    const ctx = seen[0] as { systemPrompt: string; messages: { content: { type: string }[] }[] };
    expect(ctx.systemPrompt).toBe("Describe each image in detail for someone who cannot see it.");
    expect(ctx.messages[0]!.content.some((c) => c.type === "image")).toBe(true);
  });

  test("a vision model without image input is a ConfigError", async () => {
    const rt = await runtime();
    const ref = parseModelRef("openrouter/nvidia/nemotron-3-ultra-550b-a55b:free");
    expect(() => makeImageDescriber(rt, ref)).toThrow(ConfigError);
    expect(() => makeImageDescriber(rt, ref)).toThrow("vision role model openrouter/nvidia/nemotron-3-ultra-550b-a55b:free cannot see images");
  });

  test("retries transient errors and falls back to the role fallback model", async () => {
    const rt = await runtime();
    const primary = parseModelRef("anthropic/claude-sonnet-4-5");
    const fallback = parseModelRef("openai/gpt-4o");
    const seen: string[] = [];
    const delays: number[] = [];
    const describe = makeImageDescriber(
      rt,
      { primary, fallback: [fallback] },
      async (m) => {
        seen.push(`${m.provider}/${m.id}`);
        if (m.provider === "anthropic") throw new Error("503 overloaded");
        return reply("from fallback");
      },
      { sleep: async (ms) => { delays.push(ms); } },
    );
    expect(await describe([img("a")])).toBe("[Image 1: from fallback]");
    expect(seen).toEqual([
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-4o",
    ]);
    expect(delays).toEqual([2000, 4000, 8000]);
  });

  test("records usage for every attempt including retries and fallback", async () => {
    const rt = await runtime();
    const primary = parseModelRef("anthropic/claude-sonnet-4-5");
    const fallback = parseModelRef("openai/gpt-4o");
    const recorded: unknown[] = [];
    const usage = { input: 12, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 16, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const describe = makeImageDescriber(
      rt,
      { primary, fallback: [fallback] },
      async (m) => {
        if (m.provider === "anthropic") return { ...reply(""), stopReason: "error", errorMessage: "429 rate limit", usage } as unknown as AssistantMessage;
        return { ...reply("from fallback"), usage } as unknown as AssistantMessage;
      },
      { sleep: async () => {} },
      (ev) => recorded.push(ev),
    );
    await describe([img("a")], { sessionId: "sess-v" });
    expect(recorded).toHaveLength(5);
    expect(recorded[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-5", source: "vision", role: "vision", sessionId: "sess-v" });
    expect(recorded[4]).toMatchObject({ provider: "openai", model: "gpt-4o", source: "vision", role: "vision", sessionId: "sess-v" });
  });
});
