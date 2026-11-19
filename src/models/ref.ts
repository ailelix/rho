import { ConfigError } from "../config/load.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export interface ModelRef { provider: string; model: string; level?: ThinkingLevel }

export function parseModelRef(s: string): ModelRef {
  const slash = s.indexOf("/");
  if (slash <= 0 || slash === s.length - 1) throw new ConfigError(`model ref "${s}" needs a provider: <provider>/<model>`);
  const provider = s.slice(0, slash);
  let model = s.slice(slash + 1);
  const colon = model.lastIndexOf(":");
  if (colon > 0) {
    const suffix = model.slice(colon + 1) as ThinkingLevel;
    if ((THINKING_LEVELS as readonly string[]).includes(suffix)) {
      model = model.slice(0, colon);
      return { provider, model, level: suffix };
    }
  }
  return { provider, model };
}
