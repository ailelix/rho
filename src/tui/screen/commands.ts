import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import type { CommandInfo } from "../run.ts";
import { visible } from "./status-line.ts";

/**
 * rho's own provider for the editor: slash commands only, no file paths. Before the first space it lists
 * commands; after `/<name> ` it asks the gateway, whose `value` is the full argument text the command would
 * receive. No debounce here: the editor debounces its autocomplete requests itself. Labels and descriptions are
 * drawn with their control characters made visible: a label carries a session title, which a model wrote.
 */
export function commandProvider(
  commands: CommandInfo[],
  complete: (text: string) => Promise<{ value: string; label: string }[]>,
): AutocompleteProvider {
  return {
    async getSuggestions(lines, cursorLine, cursorCol, { signal }) {
      // Commands live on the first line only.
      if (cursorLine !== 0 || signal.aborted) return null;
      const before = (lines[0] ?? "").slice(0, cursorCol);
      if (!before.startsWith("/")) return null;

      const space = before.indexOf(" ");
      if (space === -1) {
        const items: AutocompleteItem[] = commands
          .filter((c) => `/${c.name}`.startsWith(before))
          .map((c) => ({ value: `/${c.name}`, label: visible(`/${c.name}`), description: visible(c.description) }));
        return items.length > 0 ? { items, prefix: before } : null;
      }

      // The editor chains requests, so a rejection or a never-answered `complete` would stall autocomplete for
      // good: a failure gives null, and an abort ends the wait even while the gateway has not replied.
      let onAbort!: () => void;
      const aborted = new Promise<null>((resolve) => {
        onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const hits = await Promise.race([complete(before).catch(() => null), aborted]);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted || !hits || hits.length === 0) return null;
      return { items: hits.map(({ value, label }) => ({ value, label: visible(label) })), prefix: before.slice(space + 1) };
    },

    // Replace the typed prefix with the value: `/se` -> `/session`, `/session load a` -> `/session load a3f2`.
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const line = lines[cursorLine] ?? "";
      const head = line.slice(0, cursorCol - prefix.length) + item.value;
      const out = [...lines];
      out[cursorLine] = head + line.slice(cursorCol);
      return { lines: out, cursorLine, cursorCol: head.length };
    },
  };
}
