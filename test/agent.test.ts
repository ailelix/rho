import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoModelError, openAgent } from "../src/engine/agent.ts";
import { createModelRuntime } from "../src/models/runtime.ts";
import { parseModelRef } from "../src/models/ref.ts";

// Run with PI_OFFLINE=1 and an env without provider keys.
test("openAgent refuses a model with no credentials", async () => {
  const home = mkdtempSync(join(tmpdir(), "rho-agent-"));
  const agentDir = join(home, "agent");
  const runtime = await createModelRuntime(agentDir);
  const model = parseModelRef("anthropic/claude-haiku-5-5");
  const p = openAgent({
    agentDir, workspace: home, sessionDir: join(home, "sessions"), timezone: "UTC",
    runtime, model, compactModel: model, ephemeral: true,
  });
  await expect(p).rejects.toBeInstanceOf(NoModelError);
  await expect(p).rejects.toThrow("rho setup");
});
