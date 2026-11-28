import en from "./en.json";
import zhCN from "./zh-CN.json";

export const LANGUAGES = ["en", "zh-CN"] as const;
export type Language = (typeof LANGUAGES)[number];

export type Messages = typeof en;

export const catalogs: Record<Language, Messages> = {
  en,
  "zh-CN": zhCN,
};

/** Picks `zh-CN` or `en` from a saved browser preference, falling back to `Accept-Language`. */
export function pickLanguage(acceptLanguage: string | null | undefined, saved?: string | null): Language {
  if (saved === "en" || saved === "zh-CN") return saved;
  if (!acceptLanguage) return "en";
  for (const part of acceptLanguage.split(",")) {
    const tag = part.split(";")[0]?.trim().toLowerCase();
    if (!tag) continue;
    if (tag === "zh" || tag.startsWith("zh-")) return "zh-CN";
    if (tag === "en" || tag.startsWith("en-")) return "en";
  }
  return "en";
}

/** Looks up a dot-separated key in a catalog and substitutes `{var}` placeholders. */
export function t(messages: Messages, key: string, vars?: Record<string, string | number>): string {
  let cur: unknown = messages;
  for (const part of key.split(".")) {
    if (typeof cur !== "object" || cur === null) return key;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (typeof cur !== "string") return key;
  if (!vars) return cur;
  return cur.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
}
