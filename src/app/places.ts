/**
 * Where cron output can go, for the WebUI's place picker: each platform's home channel, then every place a
 * session has lived in, most recent first, then the WebUI itself. A2A peer places are never a target.
 */

export interface KnownPlace { id: string; title: string; home: boolean }

export function knownPlaces(o: {
  /** Home channels as Router place ids, with the platform's display name for a home that has no session yet. */
  homes: readonly { id: string; platform: string }[];
  /** From `SessionStore.places()`, most recent first. */
  sessions: readonly { id: string; title: string }[];
  peerPlatforms: ReadonlySet<string>;
  /** Whether the WebUI is running, so `web:web` is a place output can reach. */
  web: boolean;
}): KnownPlace[] {
  const isPeer = (id: string) => o.peerPlatforms.has(id.slice(0, Math.max(0, id.indexOf(":"))));
  const titles = new Map(o.sessions.map((s) => [s.id, s.title]));
  const out: KnownPlace[] = [];
  const seen = new Set<string>();
  const add = (p: KnownPlace) => {
    if (seen.has(p.id) || isPeer(p.id)) return;
    seen.add(p.id);
    out.push(p);
  };
  for (const h of o.homes) add({ id: h.id, title: titles.get(h.id) ?? h.platform, home: true });
  // The WebUI place goes last whatever its recency: it is always there, so it should not crowd the list.
  for (const s of o.sessions) if (s.id !== "web:web") add({ id: s.id, title: s.title, home: false });
  if (o.web) add({ id: "web:web", title: "WebUI", home: false });
  return out;
}
