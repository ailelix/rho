import type { Language } from "../../../src/i18n/index.ts";

const loaded = new Set<string>();

function addStylesheet(id: string, href: string): void {
  if (typeof document === "undefined" || loaded.has(id)) return;
  loaded.add(id);
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.dataset.rhoFont = id;
  document.head.appendChild(link);
}

const SCRIPT_FONTS: { id: string; test: RegExp; family: string }[] = [
  { id: "sc", test: /[\u4E00-\u9FFF]/, family: "Noto+Sans+SC:wght@400;500;600;700" },
  { id: "jp", test: /[\u3040-\u30FF]/, family: "Noto+Sans+JP:wght@400;500;600;700" },
  { id: "kr", test: /[\uAC00-\uD7AF\u1100-\u11FF]/, family: "Noto+Sans+KR:wght@400;500;600;700" },
  { id: "ar", test: /[\u0600-\u06FF]/, family: "Noto+Sans+Arabic:wght@400;500;600;700" },
  { id: "he", test: /[\u0590-\u05FF]/, family: "Noto+Sans+Hebrew:wght@400;500;600;700" },
  { id: "dev", test: /[\u0900-\u097F]/, family: "Noto+Sans+Devanagari:wght@400;500;600;700" },
  { id: "th", test: /[\u0E00-\u0E7F]/, family: "Noto+Sans+Thai:wght@400;500;600;700" },
];

/** Loads Noto Sans (Latin), Google Sans Code (with ligatures), and the active UI language font at startup. */
export function initFonts(lang: Language): void {
  addStylesheet(
    "base",
    "https://fonts.googleapis.com/css2?family=Google+Sans+Code:wght@400;500;600&family=Noto+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400&display=swap",
  );
  if (lang === "zh-CN") {
    addStylesheet("sc", "https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;500;600;700&display=swap");
  }
}

/** Lazily adds a script's Google Font stylesheet the first time newly streamed text contains that script. */
export function observeTextScripts(text: string): void {
  for (const s of SCRIPT_FONTS) {
    if (loaded.has(s.id)) continue;
    if (s.test.test(text)) {
      addStylesheet(s.id, `https://fonts.googleapis.com/css2?family=${s.family}&display=swap`);
    }
  }
}
