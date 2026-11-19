/**
 * The view a reflector sees of one run: what the owner asked, what the agent said, and each tool call with
 * the start of its result. It is bounded, and what does not fit is dropped oldest-first so the request and the
 * reply always survive.
 */

export interface RunItem { tool: string; args: unknown; result?: string }

export interface RunView {
  ownerText: string;
  reply: string;
  tools: { tool: string; args: string; result?: string }[];
  turns: number;
  /** How many tool entries the budget left out. */
  dropped: number;
  /** Set when the owner's text or the reply itself was cut to fit. */
  cut?: boolean;
}

/** The smallest a view can be and still be judged: below this the budget cannot be honoured meaningfully. */
const MIN_BUDGET = 400;

const ARGS_MAX = 200;
const RESULT_MAX = 800;
const WITHHELD = "[result withheld]";

/**
 * At most `max` characters. `max <= 0` yields nothing: `slice(0, max - 1)` with max 0 is `slice(0, -1)`, which
 * keeps the whole string — the opposite of a cut, and a real bug when the budget clamps to 0.
 */
const cut = (s: string, max: number): string => {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
};

/** A tool result is text on the real path (pi's toolResultText), but the view is exported: never assume it. */
const asText = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : (() => {
  try { return JSON.stringify(v) ?? String(v); } catch { return String(v); }
})());

const argText = (args: unknown): string => {
  try {
    return cut(typeof args === "string" ? args : JSON.stringify(args ?? {}), ARGS_MAX);
  } catch {
    return "[unprintable arguments]";
  }
};

export function buildView(o: {
  ownerText: string;
  reply: string;
  items: RunItem[];
  turns: number;
  maxChars: number;
  withheld?: readonly string[];
}): RunView {
  const withheld = new Set(o.withheld ?? []);
  // Each entry is measured once; the budget then decides, newest first, which survive.
  const entries = o.items.map((it) => ({
    tool: it.tool,
    args: argText(it.args),
    ...(it.result === undefined ? {} : { result: withheld.has(it.tool) ? WITHHELD : cut(asText(it.result), RESULT_MAX) }),
  }));
  const size = (e: { tool: string; args: string; result?: string }) => e.tool.length + e.args.length + (e.result?.length ?? 0) + 8;

  // The owner's text and the reply keep most of the room; they are cut only as a last resort.
  // A tiny budget still leaves the request and the reply readable: the floor is what makes the view bounded.
  let budget = Math.max(MIN_BUDGET, o.maxChars - 200);
  const ownerText = cut(o.ownerText, Math.min(2000, Math.max(1, Math.floor(budget * 0.3))));
  budget -= ownerText.length;
  const reply = cut(o.reply, Math.min(4000, Math.max(1, Math.floor(budget * 0.5))));
  budget -= reply.length;
  const cutSomething = ownerText !== o.ownerText || reply !== o.reply;

  const kept: typeof entries = [];
  let dropped = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (size(e) <= budget) {
      kept.unshift(e);
      budget -= size(e);
    } else {
      dropped++;
    }
  }
  const view: RunView = { ownerText, reply, tools: kept, turns: o.turns, dropped };
  if (cutSomething) view.cut = true;
  return view;
}

export function viewPrompt(v: RunView): string {
  const lines = [
    "What the owner asked:",
    v.ownerText || "(empty)",
    "",
    `What the agent did (${v.turns} turn${v.turns === 1 ? "" : "s"}${v.dropped ? `, ${v.dropped} earlier tool call(s) left out to fit` : ""}):`,
  ];
  if (!v.tools.length) lines.push("(no tool calls)");
  for (const t of v.tools) {
    lines.push(`- ${t.tool} ${t.args}`);
    if (t.result !== undefined) lines.push(`  ${t.result.split("\n").join("\n  ")}`);
  }
  lines.push("", "What the agent is about to say:", v.reply || "(nothing)");
  if (v.cut) lines.push("", "(the request or the reply was shortened to fit)");
  return lines.join("\n");
}
