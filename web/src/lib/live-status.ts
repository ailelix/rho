/** The running run's status block: its first line, then the lines below it. */
export interface LiveStatus {
  head: string;
  /** Tool lines left out above the first one shown. */
  hidden: number;
  lines: string[];
}

/**
 * With tool lines (`[runs] progress = "detailed"`) the first line stays "…" and everything grows below it, the
 * progress line last, as on the messaging platforms. Without them the progress line is the only line, so it is the first.
 */
export function liveStatus(progress: string | undefined, details: string[], max: number): LiveStatus {
  if (!details.length) return { head: progress || "…", hidden: 0, lines: [] };
  return {
    head: "…",
    hidden: Math.max(0, details.length - max),
    lines: [...details.slice(-max), ...(progress ? [progress] : [])],
  };
}
