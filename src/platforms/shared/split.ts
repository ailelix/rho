export type LongReply = { messages: string[]; file?: { name: "reply.md"; content: string } };

export interface PlanReplyOptions {
  limit?: number;
  maxMessages?: number;
}

const SUFFIX = "\n…(full reply attached)";
const FENCE = /^```/;

/** Fence-opening line still open after `body`, given the one open before it. */
function fenceAfter(body: string, open: string | null): string | null {
  let cur = open;
  for (const line of body.split("\n")) {
    if (FENCE.test(line)) cur = cur === null ? line : null;
  }
  return cur;
}

function chunk(text: string, limit: number): string[] {
  const window = limit - 16;
  const out: string[] = [];
  let rest = text;
  let open: string | null = null;
  for (;;) {
    const prefix = open !== null && open.length < window / 2 ? `${open}\n` : "";
    if (prefix.length + rest.length <= limit) {
      out.push(prefix + rest);
      return out;
    }
    const avail = window - prefix.length;
    const head = rest.slice(0, avail);
    let cut = head.lastIndexOf("\n");
    let skip = 1;
    if (cut <= avail / 2) {
      cut = head.lastIndexOf(" ");
      if (cut <= avail / 2) {
        cut = avail;
        skip = 0;
      }
    }
    const body = rest.slice(0, cut);
    const stillOpen = fenceAfter(body, prefix ? open : null);
    out.push(prefix + body + (stillOpen !== null ? "\n```" : ""));
    open = stillOpen;
    rest = rest.slice(cut + skip);
  }
}

export function planReply(text: string, options: PlanReplyOptions = {}): LongReply {
  const limit = options.limit ?? 2000;
  const maxMessages = options.maxMessages ?? 4;
  const chunks = chunk(text, limit);
  if (chunks.length <= maxMessages) return { messages: chunks };
  const first = chunk(text, limit - SUFFIX.length)[0]!;
  return { messages: [first + SUFFIX], file: { name: "reply.md", content: text } };
}
