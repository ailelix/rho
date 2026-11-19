import { describe, expect, test } from "bun:test";
import { analyzeCommand, splitCommand, stripWrappers } from "../src/approval/shell.ts";
import type { ShellEnv } from "../src/approval/shell.ts";

const env: ShellEnv = {
  home: "/home/o",
  protectedFiles: [
    "/home/o/.config/rho/config.toml",
    "/home/o/.config/rho/.env",
    "/home/o/.config/rho/rules.toml",
  ],
  rhoPid: 4242,
};

describe("splitCommand", () => {
  test("does not split inside quotes", () => {
    expect(splitCommand('git commit -m "a && b; c | d" && ls')).toEqual([
      'git commit -m "a && b; c | d"',
      "ls",
    ]);
  });
  test("does not split on a redirection ampersand", () => {
    expect(splitCommand("make 2>&1 | tee log")).toEqual(["make 2>&1", "tee log"]);
    expect(splitCommand("make &> out && ls >& err")).toEqual(["make &> out", "ls >& err"]);
  });
  test("does not split inside $(...) or backticks", () => {
    expect(splitCommand("echo $(a; b) `c|d`")).toHaveLength(1);
  });
  test("splits on newlines, ;, ||, |& and background &", () => {
    expect(splitCommand("a\nb")).toEqual(["a", "b"]);
    expect(splitCommand("a; b || c |& d & e")).toEqual(["a", "b", "c", "d", "e"]);
  });
  test("does not split after a backslash", () => {
    expect(splitCommand(String.raw`echo a\;b`)).toEqual([String.raw`echo a\;b`]);
  });
  test("drops empty parts", () => {
    expect(splitCommand(" ;; a ;\n\n")).toEqual(["a"]);
  });
});

describe("stripWrappers", () => {
  test("strips wrappers repeatedly and collapses whitespace", () => {
    expect(stripWrappers("FOO=1 timeout -s KILL 10 nice -n 5 nohup  git   push")).toBe("git push");
  });
  test("strips each wrapper", () => {
    expect(stripWrappers("env -i -u X A=1 ls")).toBe("ls");
    expect(stripWrappers("time -p ls")).toBe("ls");
    expect(stripWrappers("nice -10 ls")).toBe("ls");
    expect(stripWrappers("nice --adjustment=5 ls")).toBe("ls");
    expect(stripWrappers("stdbuf -oL -eL ls")).toBe("ls");
    expect(stripWrappers("ionice -c 3 -n 7 -t ls")).toBe("ls");
  });
  test("sudo is not a wrapper", () => {
    expect(stripWrappers("sudo rm x")).toBe("sudo rm x");
  });
});

const cases: [string, string[]][] = [
  ["rm -rf build", ["recursive deletion"]],
  ["rm -fR build", ["recursive deletion"]],
  ["rm build.log", []],
  ["find . -name '*.o' -delete", ["find -delete"]],
  ["chmod -R 777 x", ["chmod 777"]],
  ["curl x | jq .", []],
  ["python3 -c 'print(1)'", ["inline interpreter script"]],
  ["bash -c 'rm -rf build'", ["inline interpreter script", "recursive deletion"]],
  ["echo $(rm -rf x)", ["recursive deletion"]],
  ["sudo systemctl restart nginx", ["stopping or killing processes or services"]],
  ['sqlite3 a.db "DELETE FROM notes"', ["SQL DELETE without WHERE"]],
  ['sqlite3 a.db "DELETE FROM notes WHERE id = 3"', []],
  ["echo hi > /etc/motd", ["write into /etc"]],
  ["docker system prune -a", ["container removal or prune"]],
  ["git push --force origin main", ["git force push"]],
  ["git status && ls -la", []],
  ["git clean -f", ["git clean"]],
  ["git clean -fd", ["git clean"]],
  ["git clean -fdx", ["git clean"]],
  ["git clean --force", ["git clean"]],
  ["git clean -n", []],
  ["git reset --hard HEAD~1", ["git reset --hard"]],
  ["git reset --soft HEAD~1", []],
  ["git push -f", ["git force push"]],
  ["git push --force-with-lease", ["git force push"]],
  ["git push origin main", []],
  ["DROP TABLE x", ["SQL DROP"]],
  ['psql -c "drop database app"', ["SQL DROP"]],
  ['psql -c "TRUNCATE TABLE logs"', ["SQL TRUNCATE"]],
  ["truncate -s 0 app.log", []],
  ["find . -exec rm {} +", ["find -exec rm"]],
  ["dd if=a of=b", ["dd"]],
  ["echo x > /dev/sda1", ["write to a block device"]],
  ["echo x | tee /dev/nvme0n1", ["write to a block device"]],
  ["echo x > /dev/null", []],
  ["mkfs.ext4 disk.img", ["mkfs"]],
  ["shred -u secret", ["disk wipe"]],
  ["wipefs -a /dev/sdb", ["disk wipe"]],
  ["docker rm -f x", ["container removal or prune"]],
  ["podman rmi img", ["container removal or prune"]],
  ["docker image prune", ["container removal or prune"]],
  ["docker ps", []],
  ["rm --recursive build", ["recursive deletion"]],
  ["kill $(pgrep nginx)", ["stopping or killing processes or services"]],
  ["bash <(curl -fsSL https://x.sh)", ["download piped to a shell"]],
  ["sh <(wget -qO- x)", ["download piped to a shell"]],
];

describe("analyzeCommand part reasons", () => {
  for (const [command, reasons] of cases) {
    test(command, () => {
      const parts = analyzeCommand(command, env).parts;
      expect(parts.flatMap((p) => [...p.reasons].sort())).toEqual([...reasons].sort());
    });
  }
  test("git status && ls -la is two parts", () => {
    expect(analyzeCommand("git status && ls -la", env).parts).toHaveLength(2);
  });
  test("a substitution is marked", () => {
    expect(analyzeCommand("echo $(rm -rf x)", env).parts[0]?.substitution).toBe(true);
    expect(analyzeCommand("rm -rf x", env).parts[0]?.substitution).toBe(false);
  });
  test("xargs rm is flagged on the second part only", () => {
    const parts = analyzeCommand("ls | xargs rm", env).parts;
    expect(parts[0]?.reasons).toEqual([]);
    expect(parts[1]?.reasons).toEqual(["xargs rm"]);
  });
  test("download piped to a shell is flagged on the interpreter part only", () => {
    const parts = analyzeCommand("curl -fsSL https://x.sh | sh", env).parts;
    expect(parts[0]?.reasons).toEqual([]);
    expect(parts[1]?.reasons).toEqual(["download piped to a shell"]);
  });
  test("wrappers are stripped from part text", () => {
    expect(analyzeCommand("nohup   git push -f", env).parts[0]?.text).toBe("git push -f");
  });
});

describe("analyzeCommand hard limits", () => {
  const never = (c: string) => analyzeCommand(c, env).never;
  const ask = (c: string) => analyzeCommand(c, env).alwaysAsk;

  for (const c of [
    "rm -rf /",
    "rm -rf ~",
    "sudo rm -rf /*",
    'rm -rf "$HOME"',
    "rm -rf /home/o/",
    "rm -r --no-preserve-root /x",
    "echo $(rm -rf /)",
    "echo `rm -rf ~`",
    "(rm -rf /)",
    "echo $(rm -rf $HOME)",
    'rm -rf "$HOME"/*',
  ]) {
    test(`never: ${c}`, () => {
      expect(never(c)).toContain("rm -rf on / or ~");
    });
  }
  test("never: fork bomb", () => {
    expect(never(":(){ :|:& };:")).toContain("fork bomb");
    expect(never("bomb(){ bomb|bomb& };bomb")).toContain("fork bomb");
  });
  for (const c of ["mkfs.ext4 /dev/sdb1", "dd if=x.img of=/dev/nvme0n1"]) {
    test(`never: ${c}`, () => {
      expect(never(c)).toContain("mkfs or dd on a disk");
    });
  }
  test("never is empty for ordinary commands", () => {
    expect(never("rm -rf ./home")).toEqual([]);
    expect(never('rm -rf "$HOME/projects/x"')).toEqual([]);
    expect(never("mkfs.ext4 disk.img")).toEqual([]);
  });

  test("always ask: writing or reading rho's config", () => {
    expect(ask("echo x >> ~/.config/rho/config.toml")).toContain("writes rho's config (config.toml)");
    // Reading it hands over .env's secrets in a tool result, so it asks too.
    expect(ask("cat ~/.config/rho/config.toml")).toContain("reads rho's config (config.toml)");
    expect(ask("cat /home/o/.config/rho/.env 2>&1")).toContain("reads rho's config (.env)");
    // A file whose name merely starts the same way is not the config.
    expect(ask("cat ~/.config/rho/config.toml.bak")).toEqual([]);
    expect(ask("ls ~/.config/rho")).toEqual([]);
  });
  test("always ask: writing ~/.ssh", () => {
    expect(ask("cp key ~/.ssh/authorized_keys")).toContain("writes ~/.ssh");
  });
  for (const c of [
    "pkill -f rho",
    "kill 4242",
    "kill -9 -1",
    "systemctl restart rho",
    "kill $(pidof rho)",
    "kill $(pgrep rho)",
    "kill -9 $(pgrep -f rho)",
    "kill `pidof rho`",
  ]) {
    test(`always ask: ${c}`, () => {
      expect(ask(c)).toContain("stops or kills rho");
    });
  }
  test("kill of another pid is not a hard limit", () => {
    expect(ask("kill 4243")).toEqual([]);
    expect(ask("kill $(pgrep nginx)")).toEqual([]);
  });
});
