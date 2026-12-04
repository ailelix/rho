/**
 * `/undo`: the owner's revert of one recorded write. The agent gets no tool for this, and a peer place
 * cannot run it (ADR 0008); the command reuses the store's hash check, so a later change is never overwritten
 * without `force`.
 */
import type { UndoStore } from "./store.ts";

export interface UndoCommandContext {
  store: UndoStore;
  args: string;
  /** The session bare `/undo` reverts; undefined when the place has none. */
  sessionId?: string;
  /** A session's title for the list. */
  titleOf(id: string | undefined): string | undefined;
}

const USAGE = "Usage: /undo [list | <id> [force]]";

const time = (at: number): string => new Date(at).toISOString().replace("T", " ").slice(0, 16);

function revert(store: UndoStore, id: string, force: boolean): string {
  const result = store.revert(id, force);
  if (result.ok) return result.deleted ? `↩️ Deleted ${result.path}; it did not exist before that write.` : `↩️ Restored ${result.path}.`;
  return `↩️ Not reverted: ${result.why}. Run /undo ${id} force to override.`;
}

/** Runs `/undo` for a place and returns its reply. */
export function undoCommand(c: UndoCommandContext): string {
  const words = c.args.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    if (c.sessionId === undefined) return "No session.";
    const latest = c.store.latest(c.sessionId);
    return latest === undefined ? "Nothing to undo in this session." : revert(c.store, latest.id, false);
  }
  if (words[0] === "list") {
    if (words.length > 1) return USAGE;
    const records = c.store.list().slice(0, 20);
    if (records.length === 0) return "No undo records.";
    const lines = records.map((r) => {
      const title = r.sessionId === undefined ? undefined : (c.titleOf(r.sessionId) ?? "(untitled)");
      return `- ${r.id.slice(0, 8)}  ${time(r.at)}  ${r.path}${title === undefined ? "" : `  (${title})`}`;
    });
    return `Undo records:\n${lines.join("\n")}`;
  }
  const [id, ...rest] = words;
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "force")) return USAGE;
  const found = c.store.find(id!);
  if ("error" in found) return found.error;
  return revert(c.store, found.record.id, rest[0] === "force");
}
