import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type DiscoveredInstruction = { path: string; content: string };
export type DiscoveredSkill = {
  path: string;
  name: string;
  description: string;
};
export type DiscoveredContext = {
  instructions: DiscoveredInstruction[];
  skills: DiscoveredSkill[];
};

const instructionFiles = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/copilot-instructions.md",
];
const skillRoots = ["skills", ".claude/skills", ".github/skills"];
const maxInstructionBytes = 32 * 1024;
const maxSkills = 50;

/** Read a regular file inside the checkout; symlinks are ignored. */
function readRegular(
  root: string,
  relative: string,
  limit: number,
): string | undefined {
  const path = join(root, relative);
  if (!existsSync(path)) return undefined;
  const info = lstatSync(path);
  if (!info.isFile() || info.size > limit) return undefined;
  return readFileSync(path, "utf8");
}

/** Extract `name` and `description` from simple YAML front matter. */
export function parseSkillFrontMatter(
  content: string,
): { name: string; description: string } | undefined {
  const match = /^---\n([\s\S]*?)\n---/.exec(content);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const field = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]!] = field[2]!.trim().replace(/^["']|["']$/g, "");
  }
  if (!fields.name || !fields.description) return undefined;
  return {
    name: fields.name.slice(0, 100),
    description: fields.description.slice(0, 500),
  };
}

/**
 * Discover repository instructions and the skills available to the planner.
 * Instruction files are included in full (bounded). Skills are listed by name
 * and description only; the planner reads the relevant ones itself rather
 * than receiving every skill indiscriminately.
 */
export function discoverContext(checkout: string): DiscoveredContext {
  const instructions: DiscoveredInstruction[] = [];
  for (const relative of instructionFiles) {
    const content = readRegular(checkout, relative, maxInstructionBytes);
    if (content !== undefined) instructions.push({ path: relative, content });
  }
  const skills: DiscoveredSkill[] = [];
  for (const root of skillRoots) {
    const directory = join(checkout, root);
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory() || skills.length >= maxSkills) continue;
      const relative = `${root}/${entry.name}/SKILL.md`;
      const content = readRegular(checkout, relative, 64 * 1024);
      const meta = content && parseSkillFrontMatter(content);
      if (meta) skills.push({ path: relative, ...meta });
    }
  }
  return { instructions, skills };
}
