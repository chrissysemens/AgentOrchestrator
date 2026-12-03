import type { TarEntry } from "./sandbox-tar.ts";

/** SIP-003 D5 limits. */
export const maxChangedFiles = 50;
export const maxChangedBytes = 1024 * 1024;

/** One tracked path at the recorded base commit (`git ls-tree -r`). */
export type BaseEntry = {
  path: string;
  /** Git mode: 100644, 100755, 120000 (symlink) or 160000 (gitlink). */
  mode: string;
  blob: string;
};

export type FileChange =
  | {
      kind: "add" | "modify";
      path: string;
      /** Git mode to commit: the base mode when modified, 100644 when new. */
      mode: "100644" | "100755";
      content: Buffer;
    }
  | { kind: "delete"; path: string };

export class SnapshotPolicyError extends Error {}

const forbiddenDirectories = [".github", ".husky", ".githooks", ".claude"];
const forbiddenFiles = [
  ".gitattributes",
  ".gitmodules",
  "agents.md",
  "claude.md",
  "claude.local.md",
  ".mcp.json",
];

/** Code points some filesystems ignore or that render invisibly. */
const ignorableRanges: readonly [number, number][] = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
];

/** Control characters, replacement characters or invisible code points. */
function hasSuspiciousCharacters(path: string): boolean {
  for (const character of path) {
    const code = character.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || code === 0xfffd) return true;
    if (ignorableRanges.some(([low, high]) => code >= low && code <= high))
      return true;
  }
  return false;
}

/**
 * Compare names as case-insensitive filesystems (Windows, macOS) would:
 * lowercase, and without the trailing dots and spaces Windows drops.
 */
const comparable = (part: string) =>
  part
    .normalize("NFC")
    .toLowerCase()
    .replace(/[. ]+$/, "");

const keyOf = (path: string) => path.split("/").map(comparable).join("/");

/** Every proper ancestor of a key: "a/b/c" gives "a" and "a/b". */
function ancestors(key: string): string[] {
  const parts = key.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/**
 * True when a repository path may never be changed by an implementer:
 * any `.git` component (case-insensitive), the hook/workflow/agent
 * directories at any depth, Git and agent control files at any depth,
 * secrets-shaped files, and any configured extra prefix or name.
 */
export function isForbiddenPath(
  path: string,
  extra: readonly string[] = [],
): boolean {
  const parts = path.split("/");
  const lower = parts.map(comparable);
  if (lower.includes(".git")) return true;
  if (lower.slice(0, -1).some((part) => forbiddenDirectories.includes(part)))
    return true;
  const name = lower.at(-1)!;
  if (forbiddenDirectories.includes(name)) return true;
  if (forbiddenFiles.includes(name)) return true;
  if (name.startsWith(".env")) return true;
  if (name.endsWith(".pem") || name.endsWith(".key")) return true;
  for (const pattern of extra) {
    const p = pattern.replace(/\/+$/, "").toLowerCase();
    const joined = lower.join("/");
    if (joined === p || joined.startsWith(`${p}/`)) return true;
    if (!p.includes("/") && lower.includes(p)) return true;
  }
  return false;
}

/** Structural checks, applied to every snapshot path. */
function assertSafePath(path: string): void {
  if (
    path === "" ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new SnapshotPolicyError(`Unsafe path ${JSON.stringify(path)}`);
  }
}

/**
 * Character checks, applied to paths the implementer introduced (paths the
 * base already tracks are the owner's and pass unchanged).
 */
function assertSafeNewPath(path: string): void {
  if (hasSuspiciousCharacters(path)) {
    throw new SnapshotPolicyError(
      `Path contains control or invalid characters: ${JSON.stringify(path)}`,
    );
  }
  // NTFS alternate streams ("CLAUDE.md:x") and 8.3 short names
  // ("AGENTS~1.MD") can alias forbidden files on Windows checkouts.
  if (path.includes(":") || path.split("/").some((part) => /~\d/.test(part))) {
    throw new SnapshotPolicyError(
      `Path uses a Windows alias form: ${JSON.stringify(path)}`,
    );
  }
}

/** Paths that the base exposes as regular files (exported to the sandbox). */
export function exportedBaseFiles(base: readonly BaseEntry[]): BaseEntry[] {
  return base.filter(
    (entry) => entry.mode === "100644" || entry.mode === "100755",
  );
}

export type SnapshotDiff = {
  changes: FileChange[];
  changedBytes: number;
};

/**
 * Compare a snapshot archive with the base manifest and apply the SIP-003
 * change policy. `baseContent` returns a base blob's bytes. Throws
 * SnapshotPolicyError on any violation; nothing is written anywhere.
 */
export function diffSnapshot(
  entries: readonly TarEntry[],
  base: readonly BaseEntry[],
  baseContent: (blob: string) => Buffer,
  extraForbidden: readonly string[] = [],
): SnapshotDiff {
  // All comparisons use case-, Unicode- and trailing-dot-insensitive keys,
  // as a case-insensitive checkout would see the paths. Sets keep this
  // linear in the number of paths.
  const protectedKeys = new Set(
    base
      .filter((entry) => entry.mode === "120000" || entry.mode === "160000")
      .map((entry) => keyOf(entry.path)),
  );
  const baseByKey = new Map(
    base.map((entry) => [keyOf(entry.path), entry.path]),
  );
  const baseDirectories = new Map<string, string>();
  for (const [key, path] of baseByKey)
    for (const ancestor of ancestors(key))
      if (!baseDirectories.has(ancestor)) baseDirectories.set(ancestor, path);
  const baseFiles = new Map(
    exportedBaseFiles(base).map((entry) => [entry.path, entry]),
  );
  const seen = new Map<string, string>();
  const files = new Map<string, Extract<TarEntry, { type: "file" }>>();

  // Base paths, and base directories, exactly as the base spells them. A
  // file entry is tracked only at a base path; a directory entry only at a
  // base directory (so a file can never claim a directory's exemption).
  const basePaths = new Set(base.map((entry) => entry.path));
  const baseDirectoryPaths = new Set<string>();
  for (const entry of base)
    for (const directory of ancestors(entry.path))
      baseDirectoryPaths.add(directory);
  for (const entry of entries) {
    assertSafePath(entry.path);
    // A path the base already tracks, byte for byte. Collisions that exist
    // in the base itself are the owner's and are not held against the run.
    const tracked =
      entry.type === "file"
        ? basePaths.has(entry.path)
        : baseDirectoryPaths.has(entry.path);
    if (!tracked) assertSafeNewPath(entry.path);
    const key = keyOf(entry.path);
    if (key.split("/").includes(".git")) {
      throw new SnapshotPolicyError(`Forbidden path ${entry.path}`);
    }
    const above = ancestors(key);
    const protectedHit = [key, ...above].find((k) => protectedKeys.has(k));
    if (protectedHit !== undefined) {
      // On a case-insensitive checkout, LIB/x would be written through a
      // base symlink named lib.
      throw new SnapshotPolicyError(
        `Path ${entry.path} is at or under a base symlink or submodule (${protectedHit})`,
      );
    }
    if (entry.type === "file" && !tracked) {
      // A file where the base has a directory, or under a base file: Git
      // cannot hold both, and the change would need a hidden deletion.
      const directory = baseDirectories.get(key);
      if (directory !== undefined)
        throw new SnapshotPolicyError(
          `File ${entry.path} conflicts with base path ${directory}`,
        );
      const fileAbove = above.find((k) => baseByKey.has(k));
      if (fileAbove !== undefined)
        throw new SnapshotPolicyError(
          `File ${entry.path} conflicts with base path ${baseByKey.get(fileAbove)}`,
        );
    }
    const other = seen.get(key);
    if (
      other !== undefined &&
      !(tracked && (basePaths.has(other) || baseDirectoryPaths.has(other)))
    ) {
      throw new SnapshotPolicyError(
        `Case-colliding or duplicate paths: ${other} and ${entry.path}`,
      );
    }
    seen.set(key, entry.path);
    if (entry.type === "file") files.set(entry.path, entry);
  }

  const changes: FileChange[] = [];
  let changedBytes = 0;
  for (const [path, file] of files) {
    const executable = (file.mode & 0o111) !== 0;
    const previous = baseFiles.get(path);
    if (previous) {
      if (executable !== (previous.mode === "100755")) {
        throw new SnapshotPolicyError(`Executable bit changed on ${path}`);
      }
      if (baseContent(previous.blob).equals(file.content)) continue;
      if (isForbiddenPath(path, extraForbidden))
        throw new SnapshotPolicyError(`Forbidden path ${path}`);
      changes.push({
        kind: "modify",
        path,
        mode: previous.mode as "100644" | "100755",
        content: file.content,
      });
    } else {
      if (executable)
        throw new SnapshotPolicyError(`New file ${path} is executable`);
      if (isForbiddenPath(path, extraForbidden))
        throw new SnapshotPolicyError(`Forbidden path ${path}`);
      const sameKey = baseByKey.get(keyOf(path));
      if (sameKey !== undefined)
        throw new SnapshotPolicyError(
          `New path ${path} collides with ${sameKey} by case`,
        );
      changes.push({
        kind: "add",
        path,
        mode: "100644",
        content: file.content,
      });
    }
    changedBytes += file.content.length;
  }
  for (const path of baseFiles.keys()) {
    if (files.has(path)) continue;
    if (isForbiddenPath(path, extraForbidden))
      throw new SnapshotPolicyError(`Forbidden path ${path} was deleted`);
    changes.push({ kind: "delete", path });
  }
  if (changes.length > maxChangedFiles) {
    throw new SnapshotPolicyError(
      `${changes.length} changed files exceed the limit of ${maxChangedFiles}`,
    );
  }
  if (changedBytes > maxChangedBytes) {
    throw new SnapshotPolicyError(
      `${changedBytes} changed bytes exceed the limit of ${maxChangedBytes}`,
    );
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { changes, changedBytes };
}

/** Fixed secret patterns (SIP-003 step 4), each with a test fixture. */
export const secretPatterns: readonly { name: string; pattern: RegExp }[] = [
  { name: "GitHub token", pattern: /gh[pousr]_[A-Za-z0-9]{30,}/ },
  {
    name: "GitHub fine-grained token",
    pattern: /github_pat_[A-Za-z0-9_]{20,}/,
  },
  { name: "AWS access key", pattern: /AKIA[0-9A-Z]{16}/ },
  {
    name: "PEM private key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  },
  { name: "Anthropic API key", pattern: /sk-ant-[A-Za-z0-9_-]{20,}/ },
];

/**
 * Scan added and modified content for the runtime's own token values and the
 * fixed patterns. Returns the names of what matched, never the secret itself.
 */
export function scanForSecrets(
  changes: readonly FileChange[],
  ownSecrets: readonly string[],
): string[] {
  const found = new Set<string>();
  const secrets = ownSecrets.filter((secret) => secret.length >= 8);
  for (const change of changes) {
    if (change.kind === "delete") continue;
    const text = change.content.toString("latin1");
    for (const secret of secrets) {
      if (text.includes(secret)) found.add(`runtime token in ${change.path}`);
    }
    for (const { name, pattern } of secretPatterns) {
      if (pattern.test(text)) found.add(`${name} in ${change.path}`);
    }
  }
  return [...found];
}
