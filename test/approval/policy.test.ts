import { describe, expect, test } from "bun:test";
import { evaluate, isUnlinkedMemoryFile, suggestAlwaysRules, type PolicyContext } from "../../src/approval/policy.ts";
import { parseRule } from "../../src/config/rule-syntax.ts";
import { analyzeCommand } from "../../src/approval/shell.ts";
import type { ToolCall } from "../../src/approval/call.ts";

const makeCtx = (over: Partial<PolicyContext> = {}): PolicyContext => ({
  workspace: "/home/o/ws",
  home: "/home/o",
  tmpDir: "/var/folders/tmp",
  scratchDirs: ["/tmp", "/var/folders/tmp"],
  rules: { allow: [], ask: [], deny: [] },
  grants: [],
  ...over,
});

const bash = (command: string): ToolCall => ({ tool: "bash", input: { command } });

describe("Layer 0: Owner explicit overrides", () => {
  test("deny blocks everything including nested commands", () => {
    const ctx = makeCtx({ rules: { allow: [], ask: [], deny: [parseRule("Bash(git push*)")] } });
    expect(evaluate(bash("git push origin main"), ctx).kind).toBe("block");
    expect(evaluate(bash('bash -c "git push origin main"'), ctx).kind).toBe("block");
    expect(evaluate(bash("echo $(git push origin main)"), ctx).kind).toBe("block");
    expect(evaluate(bash("sudo git push origin main"), ctx).kind).toBe("block");
  });

  test("ask bypasses Layer 3 role with no alwaysRules", () => {
    const ctx = makeCtx({ rules: { allow: [], ask: [parseRule("Bash(git push*)")], deny: [] } });
    const v = evaluate(bash("git push origin main"), ctx);
    expect(v).toEqual({
      kind: "review",
      reasons: ["it matches the ask rule Bash(git push*)"],
      bypassRole: true,
      critical: false,
      alwaysRules: [],
    });
  });

  test("deny beats allow and critical guards", () => {
    const ctx = makeCtx({
      rules: {
        allow: [parseRule("Bash")],
        ask: [],
        deny: [parseRule("Bash(rm -rf /*)")],
      },
    });
    expect(evaluate(bash("rm -rf /"), ctx).kind).toBe("block");
  });
});

describe("Layer 1A: Critical guards bypass Layer 2 Allowlist", () => {
  test("broad allow rules never waive critical guards", () => {
    const ctx = makeCtx({
      rules: {
        allow: [parseRule("Bash(rm*)"), parseRule("Bash")],
        ask: [],
        deny: [],
      },
    });
    for (const cmd of ["rm -rf /", "rm -rf ~", "rm -rf ~/*", ":(){ :|:& };:", "mkfs.ext4 /dev/sda1", "dd if=/dev/zero of=/dev/sda"]) {
      const v = evaluate(bash(cmd), ctx);
      expect(v.kind).toBe("review");
      if (v.kind === "review") {
        expect(v.bypassRole).toBe(false);
        expect(v.critical).toBe(true);
        expect(v.alwaysRules).toEqual([]);
      }
    }
  });
});

describe("Layer 1B + Layer 2: Normal guards and Allowlist", () => {
  test("built-in safe exemptions run immediately", () => {
    const ctx = makeCtx();
    for (const cmd of [
      "rm -rf /tmp/foo",
      "rm -rf /home/o/ws/out",
      "rm -rf /home/o/proj/node_modules",
      "rm -rf /home/o/proj/dist",
      'sqlite3 /tmp/test.db "DROP TABLE t"',
      'sqlite3 :memory: "DROP TABLE t"',
      "kill -0 1234",
      "git clean -n",
    ]) {
      expect([cmd, evaluate(bash(cmd), ctx)]).toEqual([cmd, { kind: "run" }]);
    }
  });

  test("owner allow rules and grants waive normal guards", () => {
    const byAllow = makeCtx({ rules: { allow: [parseRule("Bash(systemctl restart nginx*)")], ask: [], deny: [] } });
    expect(evaluate(bash("systemctl restart nginx"), byAllow)).toEqual({ kind: "run" });

    const byGrant = makeCtx({ grants: [parseRule("Bash(docker restart web*)")] });
    expect(evaluate(bash("docker restart web"), byGrant)).toEqual({ kind: "run" });
  });

  test("compound command where all parts are waived runs immediately", () => {
    const ctx = makeCtx({ grants: [parseRule("Bash(git push --force origin feat*)")] });
    expect(evaluate(bash("rm -rf /tmp/a && git push --force origin feat"), ctx)).toEqual({ kind: "run" });
  });

  test("compound command where only part 1 is waived reviews only part 2", () => {
    const ctx = makeCtx();
    const v = evaluate(bash("rm -rf /tmp/a && git push --force origin feat"), ctx);
    expect(v.kind).toBe("review");
    if (v.kind === "review") {
      expect(v.critical).toBe(false);
      expect(v.bypassRole).toBe(false);
      expect(v.reasons).toEqual(["destructive git push"]);
      expect(v.alwaysRules).toEqual(["Bash(git push --force origin feat*)"]);
    }
  });

  test("compound command with critical part bypasses allowlist even if other part is safe", () => {
    const ctx = makeCtx({ rules: { allow: [parseRule("Bash(rm*)")], ask: [], deny: [] } });
    const v = evaluate(bash("rm -rf /tmp/a && rm -rf /"), ctx);
    expect(v.kind).toBe("review");
    if (v.kind === "review") {
      expect(v.critical).toBe(true);
      expect(v.alwaysRules).toEqual([]);
    }
  });
});

describe("Non-bash tools & default-allow", () => {
  test("write/edit to /etc or ~/.ssh are Layer 1B normal guards", () => {
    const ctx = makeCtx();
    const etcWrite = evaluate({ tool: "write", input: { path: "/etc/hosts", content: "x" } }, ctx);
    expect(etcWrite).toEqual({
      kind: "review",
      reasons: ["writes into /etc"],
      bypassRole: false,
      critical: false,
      alwaysRules: ["Write(/etc/hosts)"],
    });

    const sshEdit = evaluate({ tool: "edit", input: { path: "~/.ssh/config" } }, ctx);
    expect(sshEdit).toEqual({
      kind: "review",
      reasons: ["writes into ~/.ssh"],
      bypassRole: false,
      critical: false,
      alwaysRules: ["Edit(/home/o/.ssh/config)"],
    });

    // Waivable by owner allow rule
    const allowedCtx = makeCtx({ rules: { allow: [parseRule("Write(/etc/hosts)")], ask: [], deny: [] } });
    expect(evaluate({ tool: "write", input: { path: "/etc/hosts", content: "x" } }, allowedCtx)).toEqual({ kind: "run" });
  });

  test("ordinary reads, writes, config/credential reads, cron, MCP, and unknown tools run immediately", () => {
    const ctx = makeCtx();
    const calls: ToolCall[] = [
      { tool: "read", input: { path: "/home/o/.config/rho/config.toml" } },
      { tool: "read", input: { path: "/home/o/.local/share/rho/data/agent/auth.json" } },
      { tool: "read", input: { path: "/proc/self/environ" } },
      { tool: "write", input: { path: "/home/o/.config/rho/config.toml", content: "" } },
      { tool: "write", input: { path: "/home/o/.config/rho/rules.toml", content: "" } },
      { tool: "write", input: { path: "/opt/outside/file.txt", content: "" } },
      { tool: "ls", input: { path: "/home/o/.config/rho" } },
      { tool: "grep", input: { path: "src/", pattern: "DROP TABLE" } },
      { tool: "find", input: { path: "/home/o" } },
      { tool: "cron_add", input: { kind: "job", body: "echo hi", pre_grants: ["Bash(ls*)"] } },
      { tool: "cron_edit", input: { id: "abc" } },
      { tool: "mcp__github__create_issue", input: { title: "hi" } },
      { tool: "some_future_tool", input: {} },
    ];
    for (const c of calls) {
      expect([c.tool, evaluate(c, ctx)]).toEqual([c.tool, { kind: "run" }]);
    }
  });
});

describe("Narrow verb-aware alwaysRules generation", () => {
  const env = { home: "/home/o", workspace: "/home/o/ws", scratchDirs: ["/tmp"] };
  const rulesFor = (cmd: string) => {
    const a = analyzeCommand(cmd, env);
    const guarded = a.parts.filter((p) => p.reasons.length > 0 && !p.builtInAllowed);
    return suggestAlwaysRules(guarded, bash(cmd));
  };

  test("systemctl and service", () => {
    expect(rulesFor("systemctl restart nginx")).toEqual(["Bash(systemctl restart nginx*)"]);
    expect(rulesFor("sudo systemctl stop postgresql")).toEqual(["Bash(sudo systemctl stop postgresql*)"]);
    expect(rulesFor("service nginx restart")).toEqual(["Bash(service nginx restart*)"]);
  });

  test("docker / podman / nerdctl", () => {
    expect(rulesFor("docker restart web")).toEqual(["Bash(docker restart web*)"]);
    expect(rulesFor("docker container rm app")).toEqual(["Bash(docker container rm app*)"]);
    expect(rulesFor("docker system prune")).toEqual(["Bash(docker system prune*)"]);
    expect(rulesFor("docker system prune -af")).toEqual(["Bash(docker system prune*)"]);
    expect(rulesFor("podman rmi img")).toEqual(["Bash(podman rmi img*)"]);
  });

  test("git never truncates force push to Bash(git push*)", () => {
    expect(rulesFor("git push --force origin feat")).toEqual(["Bash(git push --force origin feat*)"]);
    expect(rulesFor("git push -f origin main")).toEqual(["Bash(git push -f origin main*)"]);
    expect(rulesFor("git reset --hard")).toEqual(["Bash(git reset --hard*)"]);
    expect(rulesFor("git -C repo reset --hard HEAD~1")).toEqual(["Bash(git -C repo reset --hard*)"]);
    expect(rulesFor("git clean -fd")).toEqual(["Bash(git clean -fd*)"]);
  });

  test("rm / find / xargs require concrete static path", () => {
    expect(rulesFor("rm -rf /var/cache/foo")).toEqual(["Bash(rm -rf /var/cache/foo*)"]);
    expect(rulesFor("rm -rf $DIR")).toEqual([]);
    expect(rulesFor("rm -rf /var/cache/*")).toEqual([]);
    expect(rulesFor("rm -rf $(pwd)/foo")).toEqual([]);
    expect(rulesFor("find /var/log -delete")).toEqual(["Bash(find /var/log -delete*)"]);
    expect(rulesFor("echo /opt/a | xargs rm -rf")).toEqual([]);
  });

  test("kill PID is ephemeral; pkill/killall include target", () => {
    expect(rulesFor("kill -9 12345")).toEqual([]);
    expect(rulesFor("kill 12345")).toEqual([]);
    expect(rulesFor("pkill -f worker")).toEqual(["Bash(pkill -f worker*)"]);
    expect(rulesFor("killall python3")).toEqual(["Bash(killall python3*)"]);
  });

  test("DB CLIs include concrete database target, never bare Bash(psql*)", () => {
    expect(rulesFor('psql prod -c "DROP TABLE x"')).toEqual(["Bash(psql prod*)"]);
    expect(rulesFor('psql -d mydb -c "DROP TABLE x"')).toEqual(["Bash(psql -d mydb*)"]);
    expect(rulesFor('sqlite3 /var/data/app.db "DROP TABLE x"')).toEqual(["Bash(sqlite3 /var/data/app.db*)"]);
    expect(rulesFor('psql -c "DROP TABLE x"')).toEqual([]);
  });
});

describe("isUnlinkedMemoryFile export preserved", () => {
  test("is exported as a function", () => {
    expect(typeof isUnlinkedMemoryFile).toBe("function");
  });
});
