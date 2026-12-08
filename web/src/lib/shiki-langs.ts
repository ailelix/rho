/// <reference types="vite/client" />
import type { LanguageRegistration } from "shiki/core";
import { langLoaderMap } from "./shiki-lang-map.ts";

export const precompiledLangs = langLoaderMap(
  import.meta.glob<{ default: LanguageRegistration[] }>(
    "../../../node_modules/@shikijs/langs-precompiled/dist/*.mjs",
  ),
);
