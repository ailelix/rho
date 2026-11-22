/**
 * The terminal screen: streamed markdown, a multi-line editor, a status line, inline approvals.
 * This is the only module that imports OpenTUI, and only `rho tui` ever imports it.
 */
import { SyntaxStyle } from "@opentui/core";
import { render, useKeyboard, useRenderer } from "@opentui/solid";
import { createSignal, For, onMount } from "solid-js";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ServerFrame } from "./protocol.ts";
import type { TuiView } from "./run.ts";

const HINT = "Enter send · Shift/Alt+Enter or Ctrl+J newline · Ctrl+C quit";
const APPROVAL_KEYS: Record<string, "once" | "session" | "always" | "deny"> = {
  a: "once", s: "session", w: "always", d: "deny",
};
const KEY_LABEL: Record<"once" | "session" | "always" | "deny", string> = {
  once: "a allow once", session: "s allow for session", always: "w always allow", deny: "d deny",
};
/** The approval keys answer only once the owner has paused typing this long (and the editor is empty). */
const TYPING_PAUSE_MS = 1000;

interface Line { role: "you" | "rho" | "system"; text: string; streaming: boolean }
interface Prompt { id: string; tool: string; detail: string; reasons: string[]; choices: string[]; session?: { short: string; title: string } }

export interface AppOptions {
  view: TuiView;
  frames: ServerFrame[];
}

function App(o: AppOptions) {
  const renderer = useRenderer();
  const syntax = SyntaxStyle.fromStyles(
    { keyword: { fg: "#c678dd" }, string: { fg: "#98c379" }, comment: { fg: "#7f848e" } },
    // OpenTUI 0.9 needs the native scene as the style owner; the renderer itself throws.
    renderer.nativeScene as never,
  );
  const [lines, setLines] = createSignal<Line[]>([]);
  const [status, setStatus] = createSignal(HINT);
  // Prompts wait in a queue, oldest first. The attached session's (unlabelled) are shown before other sessions'
  // (labelled), oldest first within each: a plain yes answers the attached session's prompt, so the one shown,
  // and the one a/s/w/d answers, is never a different call from the one a yes would approve.
  const [prompts, setPrompts] = createSignal<Prompt[]>([]);
  const prompt = () => prompts().find((p) => !p.session) ?? prompts()[0];
  // The first completion of the argument being typed, as the full text it would send.
  const [argHint, setArgHint] = createSignal<string | undefined>();
  const [title, setTitle] = createSignal("");
  const [typed, setTyped] = createSignal("");
  let editor: { plainText: string; clear(): void; setText(t: string): void } | undefined;

  const add = (line: Line) => setLines((ls) => [...ls, line]);
  const settle = (id: string, outcome: string) => {
    add({ role: "system", text: outcome, streaming: false });
    setPrompts((ps) => ps.filter((p) => p.id !== id));
    setStatus(HINT);
  };
  const onFrame = (f: ServerFrame) => {
    switch (f.t) {
      case "reply":
        add({ role: "rho", text: f.text, streaming: false });
        return;
      case "progress":
        setStatus(f.line);
        return;
      case "finishProgress":
        setStatus(HINT);
        return;
      case "ack":
        setStatus(f.kind === "steered" ? "↪️ Steered." : "⏳ Queued.");
        return;
      case "attach":
        add({ role: "system", text: `[file] ${f.path}${f.caption ? ` — ${f.caption}` : ""}`, streaming: false });
        return;
      case "approval":
        setPrompts((ps) => ps.some((p) => p.id === f.view.id) ? ps : [...ps, {
          id: f.view.id, tool: f.view.tool, detail: f.view.detail, reasons: f.view.reasons, choices: f.view.choices,
          ...(f.view.session ? { session: f.view.session } : {}),
        }]);
        return;
      case "settle":
        settle(f.id, f.outcome);
        return;
      case "status":
        setTitle(f.view.session?.title ?? "");
        return;
      case "refused":
        add({ role: "system", text: f.why, streaming: false });
        return;
    }
  };
  onMount(() => {
    // The frames received before the screen existed, then every one after it. Without the subscription a
    // reply and an approval prompt never reach the screen.
    for (const f of o.frames) onFrame(f);
    o.view.subscribe(onFrame);
  });

  /** When the owner last pressed a key that went to the editor. */
  let lastKeyAt = 0;
  useKeyboard((k) => {
    if (k.ctrl && k.name === "c") {
      o.view.quit();
      renderer.destroy();
      return;
    }
    const p = prompt();
    const choice = k.name && !k.ctrl && !k.shift && !k.meta ? APPROVAL_KEYS[k.name] : undefined;
    // The editor is always focused, and this handler runs before it: a/s/w/d answer the shown prompt only while
    // the owner is not typing (the editor is empty and no key was pressed for a moment), so a word typed while a
    // prompt arrives never answers it. Only keys for offered choices are live: a hard limit offers once and deny.
    const typing = (editor?.plainText ?? "") !== "" || Date.now() - lastKeyAt < TYPING_PAUSE_MS;
    if (p && choice && p.choices.includes(choice) && !typing) {
      // The answer key is not also typed into the editor.
      k.preventDefault();
      o.view.answer(p.id, choice);
      setStatus("answering…");
      return;
    }
    lastKeyAt = Date.now();
  });

  /**
   * Tab completion runs from the editor's own key press: a focused textarea consumes Tab, so a global handler
   * never sees it (a real run showed `/hel` + Tab doing nothing).
   */
  /**
   * Completion of a partly typed command. A focused textarea consumes Tab, so the hint is shown as the owner
   * types and accepted with Enter on the unique match: `/hel` + Enter runs `/help`, and the status line names
   * the command before that, so nothing is guessed silently.
   */
  const completion = (text: string): string | undefined => {
    if (!text.startsWith("/") || /\s/.test(text)) return undefined;
    const hits = o.view.commands.map((c) => c.name).filter((n) => `/${n}`.startsWith(text) && `/${n}` !== text);
    return hits.length === 1 ? hits[0] : undefined;
  };

  /**
   * `/<command> <partial>`: asks the gateway for completions of the argument and shows the first as the hint,
   * accepted with Enter. An answer that arrives after the owner typed on is ignored.
   */
  const completeArgs = (text: string) => {
    const m = /^\/(\S+)\s/.exec(text);
    if (!m) { setArgHint(undefined); return; }
    void o.view.complete(text).then((items) => {
      if ((editor?.plainText ?? "") !== text) return;
      const first = items.find((i) => `/${m[1]} ${i.value}` !== text.trim());
      setArgHint(first ? `/${m[1]} ${first.value}` : undefined);
      if (first) setStatus(`↵ to run ${first.label} · ${HINT}`);
      else if (status().startsWith("↵ to run")) setStatus(HINT);
    }).catch(() => {});
  };

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box paddingLeft={1}>
        <text fg="#888888">{title() ? title() : "rho"}</text>
      </box>
      <scrollbox flexGrow={1} stickyScroll stickyStart="bottom">
        <For each={lines()}>{(l) => (
          <box flexDirection="column" marginBottom={1}>
            <text fg={l.role === "you" ? "#61afef" : l.role === "rho" ? "#e5c07b" : "#888888"}>{l.role}</text>
            <markdown content={l.text} streaming={l.streaming} syntaxStyle={syntax} />
          </box>
        )}</For>
      </scrollbox>
      <box flexDirection="column" borderStyle="single">
        {(() => {
          const p = prompt();
          return p ? (
            <box flexDirection="column">
              {p.session ? <text fg="#61afef">{`${p.session.title} (${p.session.short})`}</text> : null}
              <text fg="#e5c07b">{`🔐 approval needed: ${p.tool}`}</text>
              <text>{p.detail}</text>
              <text fg="#888888">{`why: ${p.reasons.join("; ")}`}</text>
              <text>{p.choices.map((c) => KEY_LABEL[c as keyof typeof KEY_LABEL] ?? c).join("  ") + (typed() ? "  (empty the editor to answer)" : "")}</text>
              {prompts().length > 1 ? <text fg="#888888">{`+${prompts().length - 1} more waiting`}</text> : null}
            </box>
          ) : null;
        })()}
        <textarea
          ref={(el) => { editor = el as typeof editor; }}
          height={4}
          focused
          placeholder="message rho…"
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
            { name: "return", meta: true, action: "newline" },
            { name: "linefeed", action: "newline" },
          ]}
          onContentChange={() => {
            const t = editor?.plainText ?? "";
            setTyped(t);
            // The unique match a Tab press would complete to, named before the owner commits to it.
            const done = completion(t);
            setArgHint(undefined);
            if (done) setStatus(`↵ to run /${done} · ${HINT}`);
            else if (status() !== HINT && status().startsWith("↵ to run")) setStatus(HINT);
            completeArgs(t);
          }}
          onSubmit={() => {
            let text = (editor?.plainText ?? "").trim();
            if (!text) return;
            // A unique command prefix runs the command it names.
            const done = completion(text);
            if (done) text = `/${done}`;
            else if (argHint()) text = argHint()!;
            setArgHint(undefined);
            editor?.clear();
            setTyped("");
            add({ role: "you", text, streaming: false });
            o.view.send(text as string, undefined as ImageContent[] | undefined);
          }}
        />
      </box>
      <text fg="#888888">{status()}</text>
    </box>
  );
}

/**
 * Renders until the owner quits; `frames` already received are replayed so a late render misses nothing.
 * OpenTUI's render() only mounts: it resolves as soon as the tree is up, so this waits for the renderer's
 * destroy instead. Without that the caller tears its gateway or socket down while the screen is still visible.
 */
export async function runApp(o: AppOptions): Promise<void> {
  const done = Promise.withResolvers<void>();
  await render(() => <App {...o} />, { exitOnCtrlC: false, onDestroy: () => done.resolve() });
  await done.promise;
}
