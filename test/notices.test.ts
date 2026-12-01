import { expect, test } from "bun:test";
import { join } from "node:path";
import { renderNotices } from "../scripts/notices.ts";

const notices = renderNotices(join(import.meta.dir, ".."), "1.2.3");

test("notices cover runtime and WebUI packages, with the Bun runtime named", () => {
  expect(notices).toContain("contains the Bun 1.2.3 runtime");
  expect(notices).toContain("https://github.com/oven-sh/WebKit");
  expect(notices).toMatch(/^- @earendil-works\/pi-coding-agent@[\d.]+: MIT$/m);
  expect(notices).toMatch(/^- discord\.js@[\d.]+: Apache-2\.0$/m);
  expect(notices).toMatch(/^- elkjs@[\d.]+: EPL-2\.0 OR GPL-3\.0-or-later$/m);
});

test("every package states a license, and each shared text is written once", () => {
  expect(notices).not.toMatch(/^- License: UNKNOWN$/m);
  const texts = [...notices.matchAll(/^### T\d+\n\n```text\n([\s\S]*?)\n```$/gm)].map((m) => m[1]);
  expect(texts.length).toBeGreaterThan(0);
  expect(new Set(texts).size).toBe(texts.length);
});
