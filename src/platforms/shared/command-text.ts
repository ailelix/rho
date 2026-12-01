export interface NormalizeCommandOptions {
  /** Accepted command prefixes, e.g. `["/"]` or `["!", "/"]`. */
  prefixes: readonly string[];
  /** Optional bot username for stripping `@botName` in `/cmd@botName` (Telegram groups). */
  botName?: string;
  /** When true (Slack `/rho <payload>`), bare text like `new` becomes `/new` and empty text becomes `/help`. */
  bare?: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalizes platform command text to rho's canonical `/command [args]` form:
 * - `!new` -> `/new` (Matrix)
 * - `/new@rho_bot` -> `/new` (Telegram groups)
 * - `new` (with `bare: true`) -> `/new`, `""` -> `/help` (Slack `/rho`)
 */
export function normalizeCommand(text: string, options: NormalizeCommandOptions): string {
  const trimmed = text.trim();
  if (options.bare) {
    if (!trimmed) return "/help";
    if (trimmed.startsWith("/")) return trimmed;
    for (const p of options.prefixes) {
      if (p && trimmed.startsWith(p)) return `/${trimmed.slice(p.length)}`;
    }
    return `/${trimmed}`;
  }

  let normalized = text;
  const leading = text.trimStart();
  for (const p of options.prefixes) {
    if (!p) continue;
    if (leading.startsWith(p) && leading.length > p.length && !/\s/.test(leading[p.length]!)) {
      normalized = `/${leading.slice(p.length)}`;
      break;
    }
  }

  if (options.botName && normalized.startsWith("/")) {
    const re = new RegExp(`^(\\/[A-Za-z0-9_-]+)@${escapeRegExp(options.botName)}(?=\\s|$)`, "i");
    normalized = normalized.replace(re, "$1");
  }

  return normalized;
}
