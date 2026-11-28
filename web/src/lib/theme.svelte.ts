export type ThemeMode = "system" | "dark" | "light";

const STORAGE_KEY = "rho_theme";

function loadTheme(): ThemeMode {
  const v = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
  return v === "dark" || v === "light" || v === "system" ? v : "system";
}

function applyTheme(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  if (mode === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
}

const initialMode = loadTheme();
let current = $state<ThemeMode>(initialMode);
applyTheme(initialMode);

export function isDarkActive(): boolean {
  if (current === "dark") return true;
  if (current === "light") return false;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export const theme = {
  get mode(): ThemeMode {
    return current;
  },
  setMode(mode: ThemeMode): void {
    current = mode;
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, mode);
    applyTheme(mode);
  },
};
