/**
 * The terminal screen, on pi-tui's main-screen renderer so the terminal's own scrollback, selection and copying
 * work. Top to bottom: the messages, a progress line, the approval popup, the status line, and the editor; the
 * status line is the editor's top edge and the only divider. Only `rho tui` loads this module.
 */
import {
  type Component,
  Container,
  Editor,
  type EditorTheme,
  getTerminalColorMode,
  isKeyRelease,
  KeybindingsManager,
  Loader,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  parseColor,
  ProcessTerminal,
  setKeybindings,
  Spacer,
  styleText,
  type Terminal,
  Text,
  type TextStyle,
  TUI_KEYBINDINGS,
  type TUI,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ApprovalChoice, StatusView } from "../../gateway/platform.ts";
import { log } from "../../log.ts";
import type { ServerFrame } from "../protocol.ts";
import type { TuiView } from "../run.ts";
import { commandProvider } from "./commands.ts";
import { ARM_MS, classifyKey, type KeyContext, MIN_WIDTH, PopupModel, popupDetailOverflows, popupLines, type PopupStyle, SEND_ARM_MS } from "./popup.ts";
import { type StatusStyle, statusLine, visible } from "./status-line.ts";

export interface ScreenOptions {
  view: TuiView;
  /** Frames received before the screen existed; drawn first, then the screen subscribes. */
  frames: ServerFrame[];
  /** pi-tui's terminal; default the process's own. */
  terminal?: Terminal;
  /** The clock and the popup's arm delay; default the real time. */
  now?: () => Date;
}

export interface Screen {
  /** Resolves when the screen stops: the owner quit (Ctrl+C), or stop() was called. */
  readonly done: Promise<void>;
  /** The lines the TUI would draw at this width; for tests. */
  render(width: number): string[];
  stop(): void;
}

/** An ack stays this long unless a progress frame replaces it. */
const ACK_MS = 3000;
const ACK: Record<"steered" | "queued", string> = { steered: "↪️ Steered.", queued: "⏳ Queued." };

const mode = getTerminalColorMode();
const paint = (style: TextStyle) => (s: string) => styleText(s, style, mode);
const BLUE = parseColor("#61afef");
const YELLOW = parseColor("#e5c07b");
const GREEN = parseColor("#98c379");
const GRAY = parseColor("#888888");
const RULE = parseColor("#5c6370");
const gray = paint({ fg: GRAY });

const LABEL = { you: paint({ fg: BLUE }), rho: paint({ fg: YELLOW }), system: gray };
const STATUS: StatusStyle = { rule: paint({ fg: RULE }), session: paint({ fg: BLUE }), dim: gray };
const POPUP: PopupStyle = {
  border: paint({ fg: YELLOW }),
  title: paint({ bold: true }),
  dim: gray,
  selected: paint({ inverse: true, bold: true }),
};
const MARKDOWN: MarkdownTheme = {
  heading: paint({ fg: YELLOW, bold: true }),
  link: paint({ fg: BLUE, underline: true }),
  linkUrl: gray,
  code: paint({ fg: GREEN }),
  codeBlock: paint({ fg: GREEN }),
  codeBlockBorder: gray,
  quote: paint({ italic: true }),
  quoteBorder: gray,
  hr: gray,
  listBullet: paint({ fg: BLUE }),
  bold: paint({ bold: true }),
  italic: paint({ italic: true }),
  strikethrough: paint({ strikethrough: true }),
  underline: paint({ underline: true }),
};
const EDITOR: EditorTheme = {
  borderColor: STATUS.rule,
  selectList: {
    selectedPrefix: paint({ fg: BLUE }),
    selectedText: paint({ fg: BLUE, bold: true }),
    description: gray,
    scrollInfo: gray,
    noMatch: gray,
  },
};

/**
 * `/approval [scope]` or `/deny` with no id: it answers the prompt on screen, by its id, and only one the owner saw
 * when the draft began and has had on screen for the arm delay. Otherwise it answers nothing and says why.
 */
const BARE_ANSWER = /^\/(?:approval(?:\s+(once|session|always))?|(deny))$/i;
const NOTHING_WAITING = "Nothing is waiting for approval.";
const NOT_SHOWN = "The prompt is not shown; widen the terminal to answer.";
const CHANGED = "The prompt changed while you typed; nothing was answered.";

/** A zero-width APC string no editor line can equal: the bottom edge the editor does not draw. */
const NO_EDGE = "\x1b_rho:no-edge\x07";

/** The parts of pi-tui's Editor (1.5.2, private there) that can give back text after it is gone from the editor. */
interface Recall { undoStack: { clear(): void }; killRing: { ring: string[] } }
/** pi-tui's Editor's own layout (1.5.2, private there): the visual lines its render draws, and which of them are shown. */
interface Layout { layoutText(width: number): { text: string }[]; scrollOffset: number; renderedVisibleLineCount: number }

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemeCount = (s: string) => [...GRAPHEMES.segment(s)].length;

/** pi-tui's editor with the status line as its top edge and no bottom edge. */
class InputEditor extends Editor {
  /** While a secret is being typed, the value draws as bullets, never as itself. */
  masked = false;
  /** Whether pi-tui's layout can be read; if not, the mask covers every line after its padding. */
  private readonly layoutReachable: boolean;
  constructor(tui: TUI, private readonly edge: (width: number) => string) {
    super(tui, EDITOR, { paddingX: 1 });
    // forget() reaches into pi-tui; fail at startup, not at a secret's end, if that ever changes.
    const r = this as unknown as Partial<Recall>;
    if (typeof r.undoStack?.clear !== "function" || !Array.isArray(r.killRing?.ring)) throw new Error("pi-tui's Editor no longer has the undo stack and kill ring rho clears");
    const l = this as unknown as Partial<Layout>;
    this.layoutReachable = typeof l.layoutText === "function" && typeof l.scrollOffset === "number" && typeof l.renderedVisibleLineCount === "number";
  }
  /** Drops everything the editor could bring back: the undo history and the kill ring (Ctrl+Y yanks a killed word). */
  forget(): void {
    const r = this as unknown as Recall;
    r.undoStack.clear();
    r.killRing.ring.length = 0;
  }
  /** Opens the completion dropdown cleanly (`explicitTab: true, force: false`), so 1-item `/resume ` still opens the list. */
  openDropdown(): void {
    const e = this as unknown as { tryTriggerAutocomplete?(explicitTab?: boolean): void };
    e.tryTriggerAutocomplete?.(true);
  }
  protected override renderTopBorder(width: number): string {
    return this.edge(width);
  }
  protected override renderBottomBorder(): string {
    return NO_EDGE;
  }
  override render(width: number): string[] {
    const lines = super.render(width).filter((l) => l !== NO_EDGE);
    if (!this.masked) return lines;
    // The first line is the status line (the editor's top border); the rest is the text. pi-tui's own SGR colours
    // and cursor markers stay whole, and each masked grapheme becomes one bullet per column, so no line widens.
    const padding = Math.min(1, Math.floor((width - 1) / 2));
    // An empty field has nothing to hide.
    if (this.getText() === "") return lines;
    // Masked by the editor's own layout: on each visual line, exactly the graphemes pi-tui placed there (a paste is
    // drawn as its marker; a wrap drops the spaces it breaks at). The width is the one render laid out with.
    const shown = this.layoutReachable ? this.shownLayout(width, padding) : undefined;
    return lines.map((l, i) => {
      if (i === 0) return l;
      const on = shown?.[i - 1];
      return maskVisible(l, on === undefined ? Infinity : graphemeCount(on), padding);
    });
  }
  /** The text of each visual line render drew, top to bottom, as pi-tui 1.5.2 lays it out. */
  private shownLayout(width: number, padding: number): string[] {
    const l = this as unknown as Layout;
    const contentWidth = Math.max(1, width - padding * 2);
    const layoutWidth = Math.max(1, contentWidth - (padding ? 0 : 1));
    return l.layoutText(layoutWidth).slice(l.scrollOffset, l.scrollOffset + l.renderedVisibleLineCount).map((v) => v.text);
  }
}

/** pi-tui's own sequences in a rendered line: SGR colours and the APC cursor markers. */
const KEEP_SEQUENCE = /^(?:\x1b\[[0-9;]*m|\x1b_pi:[^\x07]*\x07)/;

/**
 * The first `budget` graphemes after the left padding become bullets, one per column each takes (pi-tui's
 * visibleWidth), so a wide, combined or joined character keeps its width; pi-tui's sequences and the padding
 * pass through. An infinite budget masks the whole line after its padding, the right padding included.
 */
function maskVisible(line: string, budget: number, padding: number): string {
  let out = "";
  let masked = 0;
  let skip = padding;
  for (let i = 0; i < line.length;) {
    if (line[i] === "\x1b") {
      const m = KEEP_SEQUENCE.exec(line.slice(i));
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    // The plain text up to the next sequence, grapheme by grapheme.
    const next = line.indexOf("\x1b", i + 1);
    const end = next === -1 ? line.length : next;
    for (const { segment: g } of GRAPHEMES.segment(line.slice(i, end))) {
      if (skip > 0) { out += g; skip--; continue; }
      if (masked < budget) { out += "•".repeat(visibleWidth(g)); masked++; } else out += g;
    }
    i = end;
  }
  return out;
}

/** The spinner and its text; the message above already ends in a blank line, so Loader's own is dropped. */
class ProgressLine extends Loader {
  override render(width: number): string[] {
    return super.render(width).slice(1);
  }
}

/** Model-written text must not drive the terminal: control characters are drawn, line breaks kept. */
const clean = (s: string) => visible(s.replace(/\r\n?/g, "\n"), true);

/** One message: its role, its text as markdown, and a blank line. */
function message(role: keyof typeof LABEL, text: string): Component {
  const c = new Container();
  c.addChild(new Text(LABEL[role](role), 1, 0));
  c.addChild(new Markdown(clean(text), 1, 0, MARKDOWN));
  c.addChild(new Spacer(1));
  return c;
}

/** Plain text message (no markdown reformatting), used for full prompt details in scrollback. */
function plainMessage(role: keyof typeof LABEL, text: string): Component {
  const c = new Container();
  c.addChild(new Text(LABEL[role](role), 1, 0));
  c.addChild(new Text(clean(text), 1, 0));
  c.addChild(new Spacer(1));
  return c;
}

export function startScreen(o: ScreenOptions): Screen {
  const terminal = o.terminal ?? new ProcessTerminal();
  const now = o.now ?? (() => new Date());
  // Alt+Enter is what Alacritty sends for Shift+Enter (ESC CR).
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.input.newLine": ["shift+enter", "alt+enter", "ctrl+j"] }));

  const tui = new TuiMainScreen(terminal);
  const model = new PopupModel(() => now().getTime());
  let status: StatusView | undefined;
  const editor = new InputEditor(tui, (width) => statusLine(status, width, now(), STATUS));
  editor.setAutocompleteProvider(commandProvider(() => o.view.commands, (text) => o.view.complete(text), () => model.shown?.session?.short, () => pendingSecret !== undefined));
  // A draft the Router would run as a command (it trims the text) counts as one, so Tab stays the editor's there.
  // While a secret is asked the editor's Enter is the secret's (an empty one skips it): the popup is reachable
  // only through Tab, and the masked value is never a command.
  let pendingSecret: { id: string; name: string } | undefined;
  // The prompt on screen when the draft began (its first key), kept for the submit: the editor reports itself
  // empty just before it hands the text over.
  let draft: { prompt: string | undefined } | undefined;
  let submitted: { prompt: string | undefined } | undefined;
  const editorCtx = (): KeyContext => {
    const text = editor.getText();
    const secret = pendingSecret !== undefined;
    return { editorEmpty: text === "" && !secret, slashDraft: !secret && text.trimStart().startsWith("/"), menuOpen: editor.capturesViewportInput };
  };

  /**
   * Whether all of the popup is on screen: it is drawn (not too narrow), and it, the status line and the editor
   * fit the terminal's rows, so its top is not scrolled away. A prompt is never answered unseen.
   */
  const fits = (width: number): boolean => {
    const lines = popupLines(model, width, editorCtx()).length;
    return lines > 0 && lines + editor.render(width).length <= terminal.rows;
  };
  // Enter waits again whenever the gate turns from off to on: a popup the owner could not reach comes back (a
  // resize, a shorter draft) at an unknown moment, and a key already in flight must not answer it. Sampled wherever
  // the answer can change, so no key finds a stale value.
  let reachable = false;
  // The prompt on screen (drawn: the terminal is at least MIN_WIDTH wide) and since when, for a typed answer.
  let seen: { id: string | undefined; since: number } = { id: undefined, since: 0 };
  const syncGate = (width = terminal.columns) => {
    maybeDumpShown(width);
    const id = width >= MIN_WIDTH ? model.shown?.id : undefined;
    if (id !== seen.id) seen = { id, since: now().getTime() };
    const fit = fits(width);
    if (fit && !reachable) model.rearm();
    reachable = fit;
    return fit;
  };

  const messages = new Container();
  const progressSlot = new Container();
  const popup: Component = {
    render: (width) => {
      syncGate(width);
      return popupLines(model, width, { ...editorCtx(), fits: reachable }, POPUP);
    },
    invalidate() {},
  };
  tui.addChild(messages);
  tui.addChild(progressSlot);
  tui.addChild(popup);
  tui.addChild(editor);
  tui.setFocus(editor);

  let hasDetails = false;
  const add = (role: keyof typeof LABEL, text: string) => {
    if (hasDetails) { messages.addChild(new Spacer(1)); hasDetails = false; }
    messages.addChild(message(role, text));
    tui.requestRender();
  };
  const addPlain = (role: keyof typeof LABEL, text: string) => {
    if (hasDetails) { messages.addChild(new Spacer(1)); hasDetails = false; }
    messages.addChild(plainMessage(role, text));
    tui.requestRender();
  };
  const addDetail = (line: string) => {
    messages.addChild(new Text(gray(visible(line, false)), 1, 0));
    hasDetails = true;
    tui.requestRender();
  };
  const dumped = new Set<string>();
  const maybeDumpShown = (width = terminal.columns) => {
    const v = model.shown;
    if (!v || dumped.has(v.id)) return;
    if (v.fullDetail !== undefined) {
      dumped.add(v.id);
      addPlain("system", v.fullDetail);
    } else if (width >= MIN_WIDTH && popupDetailOverflows(v, width)) {
      dumped.add(v.id);
      addPlain("system", v.detail);
    }
  };

  // The progress line shows an ack over the latest progress text; with neither it is not drawn at all.
  let progress: string | undefined;
  let ack: string | undefined;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let loader: ProgressLine | undefined;
  const drawProgress = () => {
    const text = ack ?? progress;
    if (text === undefined) {
      loader?.stop();
      loader = undefined;
      progressSlot.clear();
    } else if (loader) {
      loader.setMessage(text);
    } else {
      loader = new ProgressLine(tui, paint({ fg: YELLOW }), (s) => s, text);
      progressSlot.addChild(loader);
    }
    tui.requestRender();
  };
  const clearAck = () => {
    clearTimeout(ackTimer);
    ack = undefined;
  };

  let stopped = false;
  let secretTimer: ReturnType<typeof setTimeout> | undefined;
  // A draft being typed when a secret is asked waits here, with the prompt its typing began on.
  let stash: { text: string; draft: typeof draft } | undefined;
  const beginSecret = (ask: { id: string; name: string }) => {
    // Close any open command dropdown before stashing/masking so `/` secrets never interact with it.
    if (editor.capturesViewportInput) editor.handleInput("\x1b");
    if (pendingSecret === undefined) {
      // The expanded text: a paste drawn as its `[paste #1 …]` marker comes back as its content, since setText("")
      // below clears pi-tui's paste map.
      const text = editor.getExpandedText();
      stash = text === "" ? undefined : { text, draft };
    }
    // The masked field starts empty: neither the draft nor a value half-typed for an earlier ask is part of it.
    editor.masked = true;
    editor.setText("");
    editor.forget();
    pendingSecret = ask;
  };
  // However the ask ends, the value dies with it: nothing to undo or yank back, then the draft returns.
  const endSecret = () => {
    pendingSecret = undefined;
    if (secretTimer !== undefined) { clearTimeout(secretTimer); secretTimer = undefined; }
    editor.setText("");
    editor.masked = false;
    if (stash !== undefined) {
      editor.setText(stash.text);
      draft = stash.draft;
      stash = undefined;
    }
    editor.forget();
  };
  const onFrame = (f: ServerFrame) => {
    // A frame after the screen stopped must not start a spinner that keeps the process alive.
    if (stopped) return;
    switch (f.t) {
      case "reply":
        add("rho", f.text);
        return;
      case "progress":
        progress = clean(f.line);
        clearAck();
        drawProgress();
        return;
      case "detail":
        addDetail(f.line);
        return;
      case "finishProgress":
        progress = undefined;
        clearAck();
        drawProgress();
        return;
      case "ack":
        clearAck();
        ack = ACK[f.kind];
        ackTimer = setTimeout(() => {
          ack = undefined;
          drawProgress();
        }, ACK_MS);
        drawProgress();
        return;
      case "attach":
        add("system", `[file] ${f.path}${f.caption ? ` — ${f.caption}` : ""}`);
        return;
      case "refused":
        add("system", f.why);
        return;
      case "approval":
        model.add(f.view);
        maybeDumpShown();
        syncGate();
        tui.requestRender();
        return;
      case "settle":
        dumped.delete(f.id);
        model.settle(f.id);
        maybeDumpShown();
        syncGate();
        add("system", f.outcome);
        return;
      case "secret":
        if (secretTimer !== undefined) clearTimeout(secretTimer);
        beginSecret({ id: f.id, name: f.name });
        // The server stops waiting at its own timeout; the field must stop asking too, or the next
        // message would be swallowed as an answer to an ask nobody holds.
        secretTimer = f.timeoutMs === undefined ? undefined : setTimeout(() => {
          if (pendingSecret?.id !== f.id) return;
          // The half-typed value dies with the ask; unmasking it would draw it on screen.
          endSecret();
          add("system", `A secret for ${f.name} was not entered in time; nothing was written.`);
          tui.requestRender();
        }, f.timeoutMs);
        add("system", `🔑 ${f.name}: type the value and press Enter (empty to skip) — it is not shown or echoed`);
        tui.requestRender();
        return;
      case "status":
        status = f.view;
        tui.requestRender();
        return;
      case "hello":
      case "completions":
        // The handshake is the client's; a completions answer belongs to the request that asked for it.
        return;
    }
  };

  // A draft that ends up empty (deleted, sent) hands the editor's keys to the popup: Enter waits again, longer
  // than a keyboard's repeat delay, so the held Enter that sent the draft cannot answer.
  editor.onChange = (text) => {
    if (text === "") {
      model.rearm(SEND_ARM_MS);
      submitted = draft;
      draft = undefined;
    } else if (draft === undefined) draft = { prompt: seen.id };
    if (!pendingSecret && text === "/resume " && !editor.capturesViewportInput) {
      editor.openDropdown();
    }
  };

  // The editor has already cleared itself when this runs.
  editor.onSubmit = (text) => {
    model.rearm(SEND_ARM_MS);
    // A pending secret takes the next line as its value (masked: not added to the transcript or history,
    // and never sent as a message). Empty leaves it unanswered.
    if (pendingSecret) {
      const ask = pendingSecret;
      endSecret();
      o.view.answerSecret(ask.id, text === "" ? null : text);
      add("system", text === "" ? `🔑 ${ask.name}: left empty` : `🔑 ${ask.name}: set`);
      tui.requestRender();
      return;
    }
    const typed = text.trim();
    if (!typed) return;
    // Bare /resume in the TUI opens the session completion dropdown and never loads by itself.
    if (typed === "/resume") {
      void o.view.complete("/resume ").then(
        (items) => {
          if (stopped || pendingSecret !== undefined) return;
          if (items.length > 0 && editor.getText() === "") {
            // setText triggers onChange("/resume "), which opens the dropdown once.
            editor.setText("/resume ");
            tui.requestRender();
          } else if (items.length === 0 && editor.getText() === "") {
            add("you", "/resume");
            editor.addToHistory("/resume");
            o.view.send("/resume");
            tui.requestRender();
          }
        },
        () => {
          if (stopped || pendingSecret !== undefined || editor.getText() !== "") return;
          add("you", "/resume");
          editor.addToHistory("/resume");
          o.view.send("/resume");
          tui.requestRender();
        },
      );
      return;
    }
    add("you", typed);
    editor.addToHistory(typed);
    // A bare answer goes to the prompt the owner sees, by its id: as text it would answer the attached
    // session's prompt, which may be another one. It has an arm of its own: the prompt must be the one on screen
    // when the draft began, on screen for ARM_MS, so a prompt that appears or changes while it is typed is never
    // the one it answers.
    const bare = BARE_ANSWER.exec(typed);
    if (bare) {
      const shown = model.shown;
      const began = submitted;
      submitted = undefined;
      if (!shown) add("system", NOTHING_WAITING);
      else if (terminal.columns < MIN_WIDTH) add("system", NOT_SHOWN);
      else if (began?.prompt !== shown.id || seen.id !== shown.id || now().getTime() - seen.since < ARM_MS) add("system", CHANGED);
      else {
        const word = bare[1] ?? bare[2] ?? "once";
        const choice = word.toLowerCase() as ApprovalChoice;
        if (shown.choices.includes(choice)) o.view.answer(shown.id, choice);
        else add("system", `${word} is not offered for this prompt.`);
      }
      tui.requestRender();
      return;
    }
    o.view.send(typed);
  };

  // The clock is redrawn at each minute boundary.
  let clockTimer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    const d = now();
    clockTimer = setTimeout(() => {
      tui.requestRender();
      tick();
    }, 60_000 - (d.getSeconds() * 1000 + d.getMilliseconds()));
  };

  const done = Promise.withResolvers<void>();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(clockTimer);
    clearAck();
    loader?.stop();
    // Main-screen mode leaves every line drawn where it is and puts the shell's prompt below them. A terminal
    // that fails to stop must not keep rho tui from ending.
    try {
      tui.stop();
    } finally {
      done.resolve();
    }
  };
  let quitting = false;
  const quit = () => {
    if (quitting) return;
    quitting = true;
    o.view.quit();
    // Key releases still in flight (Kitty protocol) are swallowed instead of reaching the shell; a drain that
    // fails only skips that.
    void terminal
      .drainInput(1000)
      .catch(() => {})
      .then(stop)
      .catch((e) => log.warn(`the screen did not stop cleanly: ${e instanceof Error ? e.message : String(e)}`, "tui"));
  };

  tui.addInputListener((data) => {
    if (matchesKey(data, "ctrl+c") && !isKeyRelease(data)) {
      quit();
      return { consume: true };
    }
    const ctx = editorCtx();
    // The popup takes keys only while all of it is on screen.
    if (!syncGate()) return undefined;
    const action = model.key(classifyKey(data), ctx);
    if (action.kind === "pass") return undefined;
    if (action.kind === "answer") o.view.answer(action.id, action.choice);
    tui.requestRender();
    return { consume: true };
  });

  for (const f of o.frames) onFrame(f);
  syncGate();
  o.view.subscribe(onFrame);
  tui.start();
  tick();

  return { done: done.promise, render: (width) => tui.render(width), stop };
}

/** Draws until the owner quits; the frames already received are drawn first, so a late start misses nothing. */
export async function runApp(o: ScreenOptions): Promise<void> {
  await startScreen(o).done;
}
