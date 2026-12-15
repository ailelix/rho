/** Display names of the platforms whose place titles need one ("DM" alone does not say which app). */
const PLATFORM_NAMES: Record<string, string> = {
  discord: "Discord",
  telegram: "Telegram",
  slack: "Slack",
  matrix: "Matrix",
  qq: "QQ",
  tui: "TUI",
  a2a: "A2A",
  cron: "Cron",
};

/** A place title with its platform in front ("Discord DM"); the WebUI's own place, detached and unknown ones are left as they are. */
export function placeLabel(placeId: string | null, title: string): string {
  if (!placeId) return title;
  const name = PLATFORM_NAMES[placeId.slice(0, placeId.indexOf(":"))];
  return name ? `${name} ${title}` : title;
}
