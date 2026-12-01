export interface PlaceRuleInput {
  fromOwner: boolean;
  fromBot: boolean;
  direct: boolean;
  /** Mentioned, or (on platforms like Telegram) a reply to one of rho's messages, or a command. */
  addressed: boolean;
  /** The place or its parent is in the platform's configured list (`channels`, `chats`, `rooms`). */
  listed: boolean;
}

/**
 * Shared place rule across messaging platforms:
 * - ignore bots and anyone other than the owner;
 * - direct conversations handle every message;
 * - group conversations handle messages addressed to rho or in a listed place.
 */
export function shouldHandle(input: PlaceRuleInput): boolean {
  if (input.fromBot || !input.fromOwner) return false;
  if (input.direct || input.addressed) return true;
  return input.listed;
}
