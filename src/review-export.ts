import { createHash } from "node:crypto";

import { parseSkillFrontMatter } from "./instruction-discovery.ts";
import type { BaseEntry } from "./snapshot-policy.ts";

/**
 * What the Oracle sees (SIP-004 "Review export" and "Review digest"): the
 * candidate commit's regular files from the object database, minus Git
 * metadata, agent configuration and the instruction files the prompt
 * carries as data. `.github/` is exported so the Oracle can read the
 * workflows behind the checks.
 */

/** Path segments never exported, at any depth (compared case-insensitively). */
const excludedSegments = new Set([".claude", ".git"]);
/** File names never exported, at any depth (compared case-insensitively). */
const excludedNames = new Set([
  ".mcp.json",
  "claude.local.md",
  ".gitattributes",
  ".gitmodules",
]);

const instructionFiles = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/copilot-instructions.md",
];
const skillRoots = ["skills", ".claude/skills", ".github/skills"];
const maxInstructionBytes = 32 * 1024;
const maxSkillBytes = 64 * 1024;
const maxSkills = 50;

export type InstructionFile = { path: string; content: string };

function isRegular(entry: BaseEntry): boolean {
  return entry.mode === "100644" || entry.mode === "100755";
}

/**
 * The base commit's instruction files, selected as instruction-discovery
 * selects them for planning (AGENTS.md, CLAUDE.md, Copilot instructions and
 * skills with valid front matter), but read from Git rather than a checkout.
 */
export async function selectInstructionFiles(
  manifest: readonly BaseEntry[],
  readBlob: (blob: string) => Promise<Buffer>,
): Promise<InstructionFile[]> {
  const byPath = new Map(
    manifest.filter(isRegular).map((entry) => [entry.path, entry]),
  );
  const selected: InstructionFile[] = [];
  for (const path of instructionFiles) {
    const entry = byPath.get(path);
    if (!entry) continue;
    const content = await readBlob(entry.blob);
    if (content.length <= maxInstructionBytes)
      selected.push({ path, content: content.toString("utf8") });
  }
  let skills = 0;
  for (const root of skillRoots) {
    const candidates = [...byPath.keys()]
      .filter((path) => {
        if (!path.startsWith(`${root}/`)) return false;
        const rest = path.slice(root.length + 1).split("/");
        return rest.length === 2 && rest[1] === "SKILL.md";
      })
      .sort();
    for (const path of candidates) {
      if (skills >= maxSkills) break;
      const content = await readBlob(byPath.get(path)!.blob);
      if (content.length > maxSkillBytes) continue;
      const text = content.toString("utf8");
      if (!parseSkillFrontMatter(text)) continue;
      selected.push({ path, content: text });
      skills++;
    }
  }
  return selected;
}

/** True when a path is left out of the Oracle's working copy. */
export function excludedFromReview(
  path: string,
  instructionPaths: ReadonlySet<string>,
): boolean {
  if (instructionPaths.has(path)) return true;
  const segments = path.split("/").map((s) => s.toLowerCase());
  if (segments.some((s) => excludedSegments.has(s))) return true;
  return excludedNames.has(segments[segments.length - 1]!);
}

/** The candidate's files that are exported for review: regular files only. */
export function reviewExportManifest(
  manifest: readonly BaseEntry[],
  instructionPaths: ReadonlySet<string>,
): BaseEntry[] {
  return manifest.filter(
    (entry) =>
      isRegular(entry) && !excludedFromReview(entry.path, instructionPaths),
  );
}

export type DigestFile = {
  path: string;
  /** "100755" when any execute bit is set, otherwise "100644". */
  mode: "100644" | "100755";
  sha256: string;
};

/**
 * The review digest: SHA-256 over `<path>\0<mode>\0<sha256 hex>\n` per
 * regular file, in byte order of the UTF-8 path. Directories contribute
 * nothing. The wrapper computes the same value over the extracted tree.
 */
export function reviewDigest(files: readonly DigestFile[]): string {
  const sorted = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")),
  );
  const hash = createHash("sha256");
  for (const file of sorted) {
    if (!/^[a-f0-9]{64}$/.test(file.sha256))
      throw new Error(`Invalid content digest for ${file.path}`);
    hash.update(Buffer.from(`${file.path}\0${file.mode}\0${file.sha256}\n`));
  }
  return hash.digest("hex");
}

/** The digest of an export, from Git blob contents and modes. */
export async function exportDigest(
  files: readonly BaseEntry[],
  readBlob: (blob: string) => Promise<Buffer>,
): Promise<string> {
  const digestFiles: DigestFile[] = [];
  for (const file of files)
    digestFiles.push({
      path: file.path,
      mode: file.mode === "100755" ? "100755" : "100644",
      sha256: createHash("sha256")
        .update(await readBlob(file.blob))
        .digest("hex"),
    });
  return reviewDigest(digestFiles);
}
