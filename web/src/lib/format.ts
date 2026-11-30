const TOKEN_UNITS = ["", "K", "M", "B", "T"] as const;

/**
 * A token count with a unit: 999, 1.2K, 45.6K, 123M, 1.5B, 2T. Three significant digits at most, trailing zeros
 * dropped; a value that rounds up to 1000 of one unit moves to the next (999,999 shows as 1M, not 1000K).
 */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "?";
  const sign = n < 0 ? "-" : "";
  let v = Math.abs(n);
  if (v < 1000) return `${sign}${Math.round(v)}`;
  let unit = 0;
  while (unit < TOKEN_UNITS.length - 1) {
    v /= 1000;
    unit++;
    const digits = v < 10 ? 2 : v < 100 ? 1 : 0;
    const rounded = Number(v.toFixed(digits));
    if (rounded < 1000 || unit === TOKEN_UNITS.length - 1) return `${sign}${rounded}${TOKEN_UNITS[unit]}`;
  }
  return `${sign}${Math.round(v)}${TOKEN_UNITS[unit]}`;
}
