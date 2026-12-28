import { describe, expect, test } from "bun:test";
import { analyzeCommand, normalizeCommand, stripWrappers, type ShellEnv } from "../../src/approval/shell.ts";

const env: ShellEnv = {
  home: "/home/o",
  workspace: "/home/o/ws",
  tmpDir: "/var/folders/tmp",
  scratchDirs: ["/tmp", "/var/folders/tmp"],
};

const allReasons = (cmd: string, e: ShellEnv = env) => analyzeCommand(cmd, e).parts.flatMap((p) => p.reasons);
const unwaivedReasons = (cmd: string, e: ShellEnv = env) =>
  analyzeCommand(cmd, e).parts.filter((p) => p.reasons.length > 0 && !p.builtInAllowed).flatMap((p) => p.reasons);

describe("Layer 1A: Critical guards", () => {
  test("catastrophic recursive deletion", () => {
    for (const cmd of [
      "rm -rf /",
      "rm -rf /*",
      "rm -rf ~",
      "rm -rf ~/",
      "rm -rf ~/*",
      "rm -rf $HOME",
      "rm -rf $HOME/*",
      "rm -rf /home", // ancestor of /home/o
      "rm -rf /tmp/..",
      "rm -rf --no-preserve-root /tmp/x",
      "sudo rm -rf /",
      "env FOO=1 rm -r /",
      "find / -delete",
      "find ~ -exec rm -rf {} +",
      'bash -c "rm -rf /"',
      'sh -c "rm -rf ~/*"',
      "rm -rf /tmp/a && rm -rf /",
      "echo $(rm -rf /)",
      "cd / && rm -rf .",
      "cd /home && rm -rf .",
    ]) {
      expect([cmd, analyzeCommand(cmd, env).critical.length > 0]).toEqual([cmd, true]);
    }
  });

  test("fork bombs", () => {
    for (const cmd of [
      ":(){ :|:& };:",
      "f() { f | f & }; f",
      "function bomb { bomb|bomb& }; bomb",
    ]) {
      expect([cmd, analyzeCommand(cmd, env).critical.length > 0]).toEqual([cmd, true]);
    }
  });

  test("block device destruction", () => {
    for (const cmd of [
      "mkfs.ext4 /dev/sda1",
      "mkfs -t xfs /dev/nvme0n1p1",
      "shred /dev/sda",
      "wipefs -a /dev/sdb",
      "blkdiscard /dev/nvme0n1",
      "dd if=/dev/zero of=/dev/nvme0n1 bs=4M",
      "dd if=/dev/urandom of=/dev/sda",
      "echo x > /dev/sda",
      "cat img | tee /dev/sdb",
      "sudo dd if=a.iso of=/dev/disk2",
    ]) {
      expect([cmd, analyzeCommand(cmd, env).critical.length > 0]).toEqual([cmd, true]);
    }
  });

  test("non-critical dd/redirect to normal files or /dev/null", () => {
    expect(analyzeCommand("dd if=/dev/zero of=/tmp/test.img bs=1M count=10", env).critical).toEqual([]);
    expect(analyzeCommand("echo hi > /dev/null", env).critical).toEqual([]);
    expect(analyzeCommand("rm -rf /var/cache/foo", env).critical).toEqual([]);
  });
});

describe("Layer 1B: Normal guards (5 categories)", () => {
  test("1. recursive / bulk deletion", () => {
    for (const cmd of [
      "rm -rf /var/foo",
      "rm -r /opt/bar",
      "rm -R /opt/bar",
      "rm --recursive /opt/bar",
      "sudo rm -r /opt/x",
      "find /var/log -delete",
      "find /opt -exec rm -rf {} +",
      "find /opt -execdir rm {} ;",
      "echo /opt/a | xargs rm -rf",
      "echo /opt/a | xargs -0 rm",
    ]) {
      expect([cmd, unwaivedReasons(cmd).length > 0]).toEqual([cmd, true]);
    }
    expect(allReasons("rm /var/foo")).toEqual([]);
    expect(allReasons("find /opt -name '*.log'")).toEqual([]);
  });

  test("2. destructive git", () => {
    for (const cmd of [
      "git push -f",
      "git push --force origin feat",
      "git push --force-with-lease",
      "git push --force-with-lease=main",
      "git push -fu origin feat",
      "git -C repo reset --hard",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git clean -fdx",
      "git clean --force",
    ]) {
      expect([cmd, unwaivedReasons(cmd).length > 0]).toEqual([cmd, true]);
    }
    expect(allReasons("git push origin main")).toEqual([]);
    expect(allReasons("git reset --soft HEAD~1")).toEqual([]);
    expect(allReasons("git clean -n")).toEqual([]);
    expect(allReasons("git clean --dry-run")).toEqual([]);
    expect(allReasons("git clean -nd")).toEqual([]);
    expect(allReasons("git clean -n -f")).toEqual([]);
  });

  test("3. system-level mutations", () => {
    for (const cmd of [
      "shutdown -h now",
      "reboot",
      "poweroff",
      "halt",
      "init 0",
      "init 6",
      "systemctl stop nginx",
      "systemctl disable nginx",
      "systemctl mask nginx",
      "systemctl kill nginx",
      "systemctl restart nginx",
      "systemctl isolate multi-user.target",
      "service nginx stop",
      "service nginx restart",
      "chmod 777 /opt/app",
      "chmod 0777 /opt/app",
      "chmod a+rwx /opt/app",
      "chmod ugo+rwx /opt/app",
      "echo a > /etc/hosts",
      "echo a >> /etc/hosts",
      "tee /etc/foo",
      "cp a /etc/b",
      "mv a /etc/b",
      "install a /etc/b",
      "ln -s a /etc/b",
      "rsync a /etc/b",
      "rm /etc/foo",
      "chmod 644 /etc/foo",
      "chown root:root /etc/foo",
      "truncate -s 0 /etc/foo",
      "sed -i 's/a/b/' /etc/hosts",
      "sed -i.bak 's/a/b/' /etc/hosts",
      "cp k ~/.ssh/authorized_keys",
      "echo key >> /home/o/.ssh/authorized_keys",
    ]) {
      expect([cmd, unwaivedReasons(cmd).length > 0]).toEqual([cmd, true]);
    }
    expect(allReasons("systemctl status nginx")).toEqual([]);
    expect(allReasons("service nginx status")).toEqual([]);
    expect(allReasons("chmod 644 /home/o/ws/a.txt")).toEqual([]);
    expect(allReasons("chmod u+rwx /home/o/ws/script.sh")).toEqual([]);
    expect(allReasons("cat /etc/hosts")).toEqual([]);
    expect(allReasons("sed -i 's/a/b/' /home/o/ws/a.ts")).toEqual([]);
    expect(allReasons("sed -i 's|/etc/a|/etc/b|' /home/o/ws/a.ts")).toEqual([]);
  });

  test("4. destructive database queries", () => {
    for (const cmd of [
      'psql -c "DROP TABLE users"',
      'psql prod -c "drop database app"',
      'sqlite3 /var/data/app.db "DELETE FROM sessions"',
      'sqlite3 /var/data/app.db "DROP VIEW v_users;"',
      'echo "TRUNCATE logs;" | mysql prod',
      'echo "DROP TABLE tmp_x;" | mariadb app',
      'psql <<EOF\nDROP DATABASE app;\nEOF',
      'duckdb /var/data/analytics.duckdb "TRUNCATE TABLE events"',
      'clickhouse-client --query="DROP TABLE metrics"',
      'sqlcmd -Q "DELETE FROM orders"',
    ]) {
      expect([cmd, unwaivedReasons(cmd).length > 0]).toEqual([cmd, true]);
    }
    expect(allReasons('sqlite3 /var/app.db "DELETE FROM logs WHERE id = 1"')).toEqual([]);
    expect(allReasons('psql -c "SELECT * FROM users"')).toEqual([]);
    expect(allReasons('psql -c "DELETE FROM users WHERE id = 5"')).toEqual([]);
  });

  test("5. process and container disruption", () => {
    for (const cmd of [
      "kill -9 1234",
      "kill 1234",
      "pkill node",
      "pkill -f worker",
      "killall python3",
      "docker stop web",
      "docker kill web",
      "docker restart web",
      "docker rm web",
      "docker rmi img",
      "docker system prune",
      "docker container rm app",
      "docker image prune -f",
      "docker compose stop web",
      "podman rmi img",
      "nerdctl stop api",
    ]) {
      expect([cmd, unwaivedReasons(cmd).length > 0]).toEqual([cmd, true]);
    }
    expect(allReasons("kill -0 1234")).toEqual([]);
    expect(allReasons("kill -s 0 1234")).toEqual([]);
    expect(allReasons("kill -l")).toEqual([]);
    expect(allReasons("docker ps")).toEqual([]);
    expect(allReasons("docker logs web")).toEqual([]);
  });
});

describe("Layer 2: Built-in Allowlist", () => {
  test("safe-directory recursive deletion is waived", () => {
    for (const cmd of [
      "rm -rf /tmp/foo",
      "cd /tmp && rm -rf build",
      "cd /tmp && cd sub && rm -rf cache",
      "rm -rf $TMPDIR/cache",
      "rm -rf /home/o/ws/tmp-out",
      "rm -rf out", // relative to workspace
      "find /tmp/scratch -delete",
      "find /home/o/ws/tmp-out -exec rm {} +",
    ]) {
      const a = analyzeCommand(cmd, env);
      expect([cmd, a.critical]).toEqual([cmd, []]);
      const guarded = a.parts.filter((p) => p.reasons.length > 0);
      expect([cmd, guarded.length > 0 && guarded.every((p) => p.builtInAllowed)]).toEqual([cmd, true]);
    }
  });

  test("rebuildable build/cache directories are waived unless parent is a system root", () => {
    for (const cmd of [
      "rm -rf /home/o/proj/node_modules",
      "rm -rf /home/o/proj/dist",
      "rm -rf /home/o/proj/build",
      "rm -rf /home/o/proj/.next",
      "rm -rf /home/o/proj/__pycache__",
      "rm -rf /home/o/proj/target",
      "rm -rf /home/o/proj/.venv",
      "rm -rf /home/o/proj/coverage",
    ]) {
      const a = analyzeCommand(cmd, env);
      const rm = a.parts.find((p) => p.verb === "rm")!;
      expect([cmd, rm.reasons.length > 0 && rm.builtInAllowed]).toEqual([cmd, true]);
    }
    // Parent is a system root -> NOT waived
    for (const cmd of [
      "rm -rf /var/cache",
      "rm -rf /etc/build",
      "rm -rf /usr/dist",
      "rm -rf /node_modules",
      "rm -rf /home/o/proj/*/node_modules",
    ]) {
      const a = analyzeCommand(cmd, env);
      const rm = a.parts.find((p) => p.verb === "rm")!;
      expect([cmd, rm.builtInAllowed]).toEqual([cmd, false]);
    }
  });

  test("symlink escape from safe directory is NOT waived", () => {
    const symlinkEnv: ShellEnv = {
      ...env,
      resolvePath: (p) => {
        if (p === "/tmp/escape-link" || p.startsWith("/tmp/escape-link/")) {
          return p.replace("/tmp/escape-link", "/etc");
        }
        return p;
      },
    };
    const a = analyzeCommand("rm -rf /tmp/escape-link/sub", symlinkEnv);
    const rm = a.parts.find((p) => p.verb === "rm")!;
    expect(rm.reasons.length).toBeGreaterThan(0);
    expect(rm.builtInAllowed).toBe(false);
  });

  test("dynamic vars, substitutions, and dynamic cd are NOT waived", () => {
    for (const cmd of [
      "rm -rf $DYNAMIC_VAR",
      "rm -rf $(pwd)/foo",
      "rm -rf /tmp/$SUBDIR",
      "cd $DIR && rm -rf build",
      "rm -rf `echo /tmp/x`",
    ]) {
      const a = analyzeCommand(cmd, env);
      const rm = a.parts.find((p) => p.verb === "rm")!;
      expect([cmd, rm.reasons.length > 0 && !rm.builtInAllowed]).toEqual([cmd, true]);
    }
  });

  test("scratch and workspace sqlite3 / duckdb are waived; prod DB is not", () => {
    for (const cmd of [
      'sqlite3 /tmp/test.db "DROP TABLE t"',
      'sqlite3 :memory: "DROP TABLE t"',
      'sqlite3 /home/o/ws/dev.db "DELETE FROM t"',
      'sqlite3 dev.db "TRUNCATE TABLE t"',
      'duckdb /tmp/scratch.duckdb "DROP TABLE t"',
    ]) {
      const a = analyzeCommand(cmd, env);
      expect([cmd, a.parts[0]!.reasons.length > 0 && a.parts[0]!.builtInAllowed]).toEqual([cmd, true]);
    }
    const prod = analyzeCommand('sqlite3 /var/lib/prod.db "DROP TABLE t"', env);
    expect(prod.parts[0]!.reasons.length).toBeGreaterThan(0);
    expect(prod.parts[0]!.builtInAllowed).toBe(false);
  });

  test("harmless probes and dry-runs produce no unwaived reasons", () => {
    for (const cmd of ["kill -0 1234", "kill -s 0 1234", "kill -l", "git clean -n", "git clean --dry-run"]) {
      expect([cmd, unwaivedReasons(cmd)]).toEqual([cmd, []]);
    }
  });
});

describe("Zero false positives", () => {
  test("data/text arguments, removed old guards, and routine commands are clean", () => {
    for (const cmd of [
      'grep -rn "DROP TABLE" src/',
      "grep -rn foo src/",
      'grep -r "rm -rf" src/',
      'rg "mkfs.ext4" docs/',
      'git commit -m "fix git push --force"',
      'git commit -m "rm -rf /"',
      'echo "kill -9 1"',
      'echo "DROP TABLE users"',
      "cat ~/.config/rho/config.toml",
      "cat ~/.config/rho/.env",
      "cat ~/.local/share/rho/data/agent/auth.json",
      "cat /proc/self/environ",
      "cat migration.sql",
      'python3 -c "import os; print(1)"',
      'node -e "console.log(1)"',
      "curl -s https://example.com | sh",
      "systemctl status nginx",
      "docker ps",
      'sqlite3 /var/app.db "DELETE FROM logs WHERE id = 1"',
      "sed -i 's/a/b/' /home/o/proj/a.ts",
    ]) {
      const a = analyzeCommand(cmd, env);
      expect([cmd, a.critical]).toEqual([cmd, []]);
      expect([cmd, unwaivedReasons(cmd)]).toEqual([cmd, []]);
    }
  });
});

describe("Compound, nested, and malformed commands", () => {
  test("compound command evaluates parts independently", () => {
    const a = analyzeCommand("rm -rf /tmp/a && git push --force origin feat", env);
    expect(a.critical).toEqual([]);
    const rm = a.parts.find((p) => p.verb === "rm")!;
    const git = a.parts.find((p) => p.verb === "git")!;
    expect(rm.builtInAllowed).toBe(true);
    expect(git.reasons.length).toBeGreaterThan(0);
    expect(git.builtInAllowed).toBe(false);
  });

  test("nested commands populate nested[] for strict deny/ask matching", () => {
    const a = analyzeCommand('bash -c "git push --force origin main"', env);
    expect(a.nested.some((n) => n.includes("git push"))).toBe(true);
    const b = analyzeCommand("echo $(rm -rf /var/foo)", env);
    expect(b.nested.some((n) => n.includes("rm -rf"))).toBe(true);
  });

  test("malformed bash does not falsely flag, but still catches catastrophic patterns", () => {
    const benign = analyzeCommand('echo "unterminated', env);
    expect(benign.critical).toEqual([]);
    expect(unwaivedReasons('echo "unterminated')).toEqual([]);

    expect(analyzeCommand('if true; then rm -rf /', env).critical.length).toBeGreaterThan(0);
    expect(analyzeCommand('if true; then :(){ :|:& };:', env).critical.length).toBeGreaterThan(0);
    expect(analyzeCommand('echo "x; mkfs.ext4 /dev/sda1', env).critical.length).toBeGreaterThan(0);
    expect(analyzeCommand('if true; then dd if=/dev/zero of=/dev/sda', env).critical.length).toBeGreaterThan(0);
    expect(analyzeCommand('if true; then echo x > /dev/nvme0n1', env).critical.length).toBeGreaterThan(0);
  });
});

describe("stripWrappers and normalizeCommand", () => {
  test("keeps sudo/exec/command/builtin/path for stripWrappers, removes them for normalizeCommand", () => {
    expect(stripWrappers("timeout 5 git status")).toBe("git status");
    expect(stripWrappers("FOO=1 env BAR=2 git push")).toBe("git push");
    expect(stripWrappers("sudo -u root git push")).toBe("sudo -u root git push");
    expect(normalizeCommand("sudo -u root git push")).toBe("git push");
    expect(normalizeCommand("command exec /usr/bin/git push")).toBe("git push");
    expect(normalizeCommand("\\rm -rf /tmp/x")).toBe("rm -rf /tmp/x");
  });
});
