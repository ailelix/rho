const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYYMMDD-HHMMSS-<name>` in local time, with path separators and control characters replaced by `_`. */
export function inboxName(now: Date, original: string): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  // eslint-disable-next-line no-control-regex
  const safe = original.replace(/[/\\\u0000-\u001f\u007f]/g, "_");
  return `${stamp}-${safe}`;
}
