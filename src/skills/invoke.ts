import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadSkillsFromDir, stripFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import { stripControls } from "../utils/tool-format.ts";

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

export function skillLabel(skill: Skill, descriptionChars: number): string {
  const description = stripControls(skill.description);
  return `${skill.name} — ${description.length > descriptionChars ? `${description.slice(0, descriptionChars - 1)}…` : description}`;
}

/** The same listing for the owner command and the model's skill_list tool. */
export function skillListText(agentDir: string): string {
  const { skills, unloadable } = loadInvocable(agentDir);
  const lines = skills.map((skill) => skillLabel(skill, 80));
  if (unloadable.length) lines.push(`Not loadable (no description): ${unloadable.join(", ")}`);
  return lines.length ? lines.join("\n") : "No skills installed.";
}

export function skillPrompt(skill: Skill, task: string): { ok: true; text: string } | { ok: false; error: string } {
  const bytes = statSync(skill.filePath).size;
  if (bytes > SKILL_MAX_BYTES) {
    return { ok: false, error: `Skill ${skill.name} is too large to send (${Math.ceil(bytes / 1024)} KB; the limit is 64 KB).` };
  }
  const body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
  const block = skillBlock(skill.name, skill.filePath, skill.baseDir, body);
  return { ok: true, text: `${block}${task ? `\n\n${task}` : ""}` };
}

export function closeMatches(name: string, names: readonly string[]): string[] {
  const needle = name.toLowerCase();
  return names.filter((candidate) => candidate.toLowerCase().includes(needle)).slice(0, 3);
}

/** The `<skill>` envelope as pi's `_expandSkillCommand` builds it. */
function skillBlock(name: string, filePath: string, baseDir: string, body: string): string {
  return `<skill name="${name}" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
}

/**
 * A stored user message that is a `/skill` invocation: it starts with the envelope of a real skill file under
 * `skillsRoot`, and the envelope matches that file's current body exactly. Anything else (a block forged in cron or
 * watch output, a peer's message, an edited skill's old invocation) is not one, so history shows it as written.
 */
export function parseSkillBlock(text: string, skillsRoot: string): { name: string; rest: string } | undefined {
  const head = /^<skill name="([^"\r\n]+)" location="([^"\r\n]+)">\n/.exec(text);
  if (!head) return undefined;
  const [, name, location] = head as unknown as [string, string, string];
  const file = resolve(location);
  if (basename(file) !== "SKILL.md" || dirname(dirname(file)) !== resolve(skillsRoot)) return undefined;
  let content: string;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > SKILL_MAX_BYTES) return undefined;
    content = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const expected = skillBlock(name, location, dirname(location), stripFrontmatter(content).trim());
  if (text === expected) return { name, rest: "" };
  if (text.startsWith(`${expected}\n\n`)) return { name, rest: text.slice(expected.length + 2) };
  return undefined;
}
