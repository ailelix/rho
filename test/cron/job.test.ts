import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkScript, resolveScript, runJob, STDOUT_MAX } from "../../src/cron/job.ts";

let dir: string;
let scripts: string;
let ws: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-job-"));
  scripts = join(dir, "cron", "scripts");
  ws = join(dir, "ws");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(ws, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, body: string): string {
  const p = join(scripts, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}

const run = (p: string, timeoutSeconds = 10) =>
  runJob({ script: p, workspace: ws, timeoutSeconds, env: { ...process.env } });

describe("resolveScript", () => {
  test("a name is under cron/scripts; an absolute path is as given", () => {
    expect(resolveScript("watch.sh", dir)).toBe(join(scripts, "watch.sh"));
    expect(resolveScript("/opt/x.sh", dir)).toBe("/opt/x.sh");
  });
  test("a relative name cannot climb out", () => {
    expect(resolveScript("../../etc/passwd", dir)).toBe(scripts);
    expect(resolveScript("a/../../../x", dir)).toBe(scripts);
  });
});

describe("checkScript", () => {
  test("a missing file and a directory both say what is wrong", () => {
    expect(checkScript(join(scripts, "nope.sh"))).toContain("script not found");
    expect(checkScript(scripts)).toContain("not a file");
  });
});

describe("runJob", () => {
  test("empty stdout posts nothing", async () => {
    expect(await run(script("quiet.sh", "true"))).toEqual({ kind: "silent" });
  });

  test("whitespace-only stdout is silent too", async () => {
    expect(await run(script("blank.sh", "echo '   '"))).toEqual({ kind: "silent" });
  });

  test("stdout is the output", async () => {
    expect(await run(script("say.sh", "echo hello from the job"))).toEqual({ kind: "output", text: "hello from the job" });
  });

  test("a non-zero exit carries the tail of stderr", async () => {
    const r = await run(script("bad.sh", "echo 'it broke' >&2; exit 3"));
    expect(r.kind).toBe("failed");
    expect(r.kind === "failed" && r.text).toContain("job exited 3");
    expect(r.kind === "failed" && r.text).toContain("it broke");
  });

  test("a slow script times out and leaves no process behind", async () => {
    const started = Date.now();
    const r = await run(script("slow.sh", "sleep 30"), 0.3);
    expect(r).toEqual({ kind: "timeout", seconds: 0.3 });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a missing script is a failure to report, not a throw", async () => {
    const r = await run(join(scripts, "nope.sh"));
    expect(r.kind).toBe("failed");
    expect(r.kind === "failed" && r.text).toContain("script not found");
  });

  test("a huge stdout is cut, and says so", async () => {
    const r = await run(script("loud.sh", "head -c 200000 /dev/zero | tr '\\0' 'x'"));
    expect(r.kind).toBe("output");
    if (r.kind !== "output") return;
    expect(r.text.length).toBeLessThanOrEqual(STDOUT_MAX);
    expect(r.text).toContain("cut after");
  });

  test("the script runs in the workspace", async () => {
    script("where.sh", "pwd");
    const r = await run(join(scripts, "where.sh"));
    expect(r.kind === "output" && r.text.trim()).toBe(ws);
  });

  test("an aborted signal stops the run", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const r = await runJob({ script: script("long.sh", "sleep 30"), workspace: ws, timeoutSeconds: 10, env: { ...process.env }, signal: ac.signal });
    expect(r.kind).toBe("failed");
    expect(r.kind === "failed" && r.text).toContain("stopped");
  });
});

describe("a script whose child escapes the process group", () => {
  test("the timeout still fires instead of waiting on the escaped pipe", async () => {
    // setsid inside setsid: a grandchild in its own session, still holding the write end.
    script("escape.sh", "setsid bash -c 'sleep 30' &\necho started\nexit 0");
    const started = Date.now();
    const r = await run(join(scripts, "escape.sh"), 1);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(["timeout", "output"]).toContain(r.kind);
  }, 30_000);
});

describe("hiddenEnv", () => {
  test("a job script does not see .env, api_key_env or Discord token variables; ordinary ones stay", async () => {
    const out = script("env.sh", 'echo "d=[$T_DOTENV] k=[$T_APIKEY] t=[$T_DISCORD] h=[$HOME] p=[${PATH:+set}]"');
    const env = { ...process.env, HOME: "/home/x", T_DOTENV: "s1", T_APIKEY: "s2", T_DISCORD: "s3" };
    const r = await runJob({ script: out, workspace: ws, timeoutSeconds: 10, env, hiddenEnv: ["T_DOTENV", "T_APIKEY", "T_DISCORD"] });
    expect(r).toEqual({ kind: "output", text: "d=[] k=[] t=[] h=[/home/x] p=[set]" });
  });
});

describe("stdin for webhook jobs", () => {
  test("job reads payload on stdin and sees RHO_TRIGGER", async () => {
    const p = script("echo-stdin.sh", 'cat\necho "$RHO_TRIGGER"');
    const r = await runJob({
      script: p,
      workspace: ws,
      timeoutSeconds: 10,
      env: { ...process.env, RHO_TRIGGER: "webhook" },
      stdin: "hello payload\n",
    });
    expect(r).toEqual({ kind: "output", text: "hello payload\nwebhook" });
  });

  test("job that ignores stdin still finishes with a 64 KB payload", async () => {
    const p = script("ignore-stdin.sh", "true");
    const r = await runJob({
      script: p,
      workspace: ws,
      timeoutSeconds: 10,
      env: { ...process.env },
      stdin: "x".repeat(65536),
    });
    expect(r).toEqual({ kind: "silent" });
  });
});
