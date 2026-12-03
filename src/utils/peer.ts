/** A message from an external A2A peer: input from outside rho, never the owner's own words. */
export interface PeerRequest {
  /** Who sent it, e.g. `a2a:<contextId>`. */
  from: string;
  text: string;
}

/**
 * A single-line label for a peer's `from`: newlines and control characters could otherwise forge
 * headings in an approval prompt, and a contextId can be chosen by the peer.
 */
export function peerLabel(from: string): string {
  const clean = from
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean || "unknown";
}
