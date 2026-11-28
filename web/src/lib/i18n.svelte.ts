import { catalogs, pickLanguage, t, type Language, type Messages } from "../../../src/i18n/index.ts";

const STORAGE_KEY = "rho_lang";

function initialLanguage(): Language {
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
  const navLang = typeof navigator !== "undefined" ? navigator.languages?.join(",") || navigator.language : null;
  return pickLanguage(navLang, saved);
}

const initialLang = initialLanguage();
let current = $state<Language>(initialLang);

export const i18n = {
  get lang(): Language {
    return current;
  },
  get messages(): Messages {
    return catalogs[current];
  },
  setLang(lang: Language): void {
    current = lang;
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, lang);
    if (typeof document !== "undefined") document.documentElement.lang = lang;
  },
  t(key: string, vars?: Record<string, string | number>): string {
    const out = t(catalogs[current], key, vars);
    if (out !== key || key.startsWith("app.")) return out;
    const prefixed = t(catalogs[current], `app.${key}`, vars);
    return prefixed === `app.${key}` ? key : prefixed;
  },
};

if (typeof document !== "undefined") document.documentElement.lang = initialLang;
