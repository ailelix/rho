import { expect, test } from "bun:test";
import { commandProvider } from "../../src/tui/screen/commands.ts";

const commands = [
  { name: "help", description: "List commands", usage: "" },
  { name: "session", description: "Manage sessions", usage: "<load|list>" },
  { name: "new", description: "Start a new session", usage: "" },
];
const complete = async (text: string) => (text === "/session load a" ? [{ value: "load a3f2", label: "a3f2  Fix TUI" }] : []);
const opts = () => ({ signal: new AbortController().signal });
const ask = (line: string) => commandProvider(commands, complete).getSuggestions([line], 0, line.length, opts());

test("typing / lists every command with its description", async () => {
  const r = await ask("/");
  expect(r?.prefix).toBe("/");
  expect(r?.items).toEqual(commands.map((c) => ({ value: `/${c.name}`, label: `/${c.name}`, description: c.description })));
});

test("a prefix narrows the list", async () => {
  const r = await ask("/se");
  expect(r?.items.map((i) => i.value)).toEqual(["/session"]);
  expect(r?.prefix).toBe("/se");
});

test("after a command and a space, the gateway's completions are offered", async () => {
  const p = commandProvider(commands, complete);
  const line = "/session load a";
  const r = await p.getSuggestions([line], 0, line.length, opts());
  expect(r?.prefix).toBe("load a");
  expect(r?.items).toEqual([{ value: "load a3f2", label: "a3f2  Fix TUI" }]);
  const done = p.applyCompletion([line], 0, line.length, r!.items[0]!, r!.prefix);
  expect(done.lines).toEqual(["/session load a3f2"]);
  expect(done.cursorCol).toBe("/session load a3f2".length);
});

test("text that is not a command gets no suggestions", async () => {
  expect(await ask("hello /x")).toBeNull();
  expect(await ask("/zzz")).toBeNull();
  const p = commandProvider(commands, complete);
  expect(await p.getSuggestions(["a", "/se"], 1, 3, opts())).toBeNull();
});

test("an aborted signal gives null", async () => {
  const ac = new AbortController();
  ac.abort();
  const p = commandProvider(commands, complete);
  expect(await p.getSuggestions(["/session load a"], 0, 15, { signal: ac.signal })).toBeNull();
});

test("a rejecting complete gives null and later requests still work", async () => {
  let fail = true;
  const p = commandProvider(commands, async (t) => {
    if (fail) throw new Error("gateway down");
    return complete(t);
  });
  const line = "/session load a";
  expect(await p.getSuggestions([line], 0, line.length, opts())).toBeNull();
  fail = false;
  expect((await p.getSuggestions([line], 0, line.length, opts()))?.items).toHaveLength(1);
});

test("an abort ends the wait for a complete that never settles", async () => {
  const ac = new AbortController();
  const p = commandProvider(commands, () => new Promise(() => {}));
  const pending = p.getSuggestions(["/session load a"], 0, 15, { signal: ac.signal });
  ac.abort();
  expect(await pending).toBeNull();
});

test("escape codes in completion labels and descriptions come out visible", async () => {
  const evil = [{ name: "help", description: "List\x1b[8m commands", usage: "" }];
  const p = commandProvider(evil, async () => [{ value: "load a3f2", label: "a3f2  \x1b]52;c;ZXZpbA==\x07Fix" }]);
  const cmds = await p.getSuggestions(["/"], 0, 1, opts());
  expect(cmds?.items[0]?.description).not.toContain("\x1b");
  expect(cmds?.items[0]?.description).toContain("commands");
  const args = await p.getSuggestions(["/session load a"], 0, 15, opts());
  expect(args?.items[0]?.label).not.toContain("\x1b");
  expect(args?.items[0]?.label).not.toContain("\x07");
  expect(args?.items[0]?.label).toContain("Fix");
  // The value is what the editor inserts, and stays as the gateway gave it.
  expect(args?.items[0]?.value).toBe("load a3f2");
});

test("the dropdown lists the shown prompt's session first for /deny and /approval", async () => {
  const choices = async () => [
    { value: "a3f2", label: "a3f2  Fix TUI" },
    { value: "b7c1", label: "b7c1  Other" },
  ];
  const p = commandProvider(commands, choices, () => "b7c1");
  const deny = await p.getSuggestions(["/deny "], 0, 6, opts());
  expect(deny?.items.map((i) => i.value)).toEqual(["b7c1", "a3f2"]);
  const approve = await p.getSuggestions(["/approval session "], 0, 18, opts());
  expect(approve?.items.map((i) => i.value)).toEqual(["b7c1", "a3f2"]);
  // Other commands keep the gateway's order, and with no prompt shown so does /deny.
  expect((await p.getSuggestions(["/session load "], 0, 14, opts()))?.items.map((i) => i.value)).toEqual(["a3f2", "b7c1"]);
  const none = commandProvider(commands, choices, () => undefined);
  expect((await none.getSuggestions(["/deny "], 0, 6, opts()))?.items.map((i) => i.value)).toEqual(["a3f2", "b7c1"]);
});
