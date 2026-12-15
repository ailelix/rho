import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadSkillsFromDir, stripFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";

export const SKILL_MAX_BYTES = 65536;

/** Load on every call so newly installed or learned skills are immediately available. */
export function loadInvocable(agentDir: string): { skills: Skill[]; unloadable: string[] } {
  const root = join(agentDir, "skills");
  const { skills } = loadSkillsFromDir({ dir: root, source: "rho" });
  const loadedDirs = new Set(skills.map((skill) => skill.baseDir));
  const directories = existsSync(root)
    ? readdirSync(root).filter((name) => existsSync(join(root, name, "SKILL.md"))).sort()
    : [];
  return {
    skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
    unloadable: directories.filter((name) => !loadedDirs.has(join(root, name))),
  };
}

export function skillPrompt(skill: Skill, task: string): { ok: true; text: string } | { ok: false; error: string } {
  const bytes = statSync(skill.filePath).size;
  if (bytes > SKILL_MAX_BYTES) {
    return { ok: false, error: `Skill ${skill.name} is too large to send (${Math.ceil(bytes / 1024)} KB; the limit is 64 KB).` };
  }
  const body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
  const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
  return { ok: true, text: `${block}${task ? `\n\n${task}` : ""}` };
}

export function closeMatches(name: string, names: readonly string[]): string[] {
  const needle = name.toLowerCase();
  return names.filter((candidate) => candidate.toLowerCase().includes(needle)).slice(0, 3);
}

/** Recognise rho/pi's stored <skill> envelope without exposing its body in owner history. */
export function parseSkillBlock(text: string): { name: string; rest: string } | undefined {
  const head = /^<skill name="([^"\r\n]+)" location="[^"\r\n]+">\n/.exec(text);
  if (!head) return undefined;
  const close = text.lastIndexOf("</skill>");
  if (close < head[0].length) return undefined;
  const trailing = text.slice(close + "</skill>".length);
  if (trailing && !trailing.startsWith("\n\n")) return undefined;
  return { name: head[1]!, rest: trailing ? trailing.slice(2) : "" };
}
