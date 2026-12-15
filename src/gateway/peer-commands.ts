/** Commands an external A2A peer may not use at its place. */
export const PEER_COMMAND_DENIED = "Not available to A2A agents.";

/** Whether a peer may run `name` with `args`; the blocked set is about reaching beyond its session or the install. */
export function peerCommandAllowed(name: string, args: string): boolean {
  const first = args.trim().split(/\s+/)[0] ?? "";
  const sub = first.toLowerCase();
  switch (name) {
    case "install":
    case "approval":
    case "deny":
    case "cron":
    case "resume":
    case "undo":
    case "learn":
      return false;
    case "skill":
      return first === "" || first === "list";
    case "mcp":
      return sub !== "remove";
    case "session":
      return sub === "offload";
    case "stop":
      return args.trim() === "";
    default:
      return true;
  }
}

/** Whether `/help` shows the command at all to a peer (session is shown because `offload` is allowed). */
export function peerCommandVisible(name: string): boolean {
  return name !== "install" && name !== "approval" && name !== "deny" && name !== "cron" && name !== "resume" && name !== "undo" && name !== "learn";
}
