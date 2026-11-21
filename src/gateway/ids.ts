const MIN = 4;

export function newSessionId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 16);
}

/** Each id's shortest prefix of at least 4 characters that no other id shares. */
export function shortIds(ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of ids) {
    let n = MIN;
    while (n < id.length && ids.some((o) => o !== id && o.startsWith(id.slice(0, n)))) n++;
    out.set(id, id.slice(0, n));
  }
  return out;
}

export function resolveId(arg: string, ids: string[]): { id: string } | { error: string } {
  if (arg.length < MIN) return { error: `Give at least ${MIN} characters of the session id.` };
  const hits = ids.filter((i) => i.startsWith(arg));
  if (hits.length === 0) return { error: `No session ${arg}.` };
  if (hits.length === 1) return { id: hits[0]! };
  const shorts = shortIds(ids);
  return { error: `${arg} matches several sessions: ${hits.map((h) => shorts.get(h)).join(", ")}.` };
}
