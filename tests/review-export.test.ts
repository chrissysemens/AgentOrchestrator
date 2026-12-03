import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  excludedFromReview,
  exportDigest,
  reviewDigest,
  reviewExportManifest,
  selectInstructionFiles,
} from "../src/review-export.ts";
import type { BaseEntry } from "../src/snapshot-policy.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A manifest whose blob IDs are the file contents, for readable tests. */
function manifest(files: Record<string, string>, mode = "100644"): BaseEntry[] {
  return Object.entries(files).map(([path, content]) => ({
    path,
    mode,
    blob: content,
  }));
}
const readBlob = async (blob: string) => Buffer.from(blob);
const none = new Set<string>();

describe("review export", () => {
  it("leaves out Git metadata and agent configuration at any depth", () => {
    for (const path of [
      ".claude/settings.json",
      "pkg/.claude/settings.json",
      "pkg/.CLAUDE/x",
      ".mcp.json",
      "sub/.mcp.json",
      "CLAUDE.local.md",
      "deep/claude.local.md",
      ".gitattributes",
      "a/.gitattributes",
      ".gitmodules",
      "a/.git/config",
    ])
      expect(excludedFromReview(path, none), path).toBe(true);
  });

  it("exports .github, sources and tests", () => {
    for (const path of [
      ".github/workflows/ci.yml",
      "src/a.py",
      "tests/test_a.py",
      "docs/claude.md",
    ])
      expect(excludedFromReview(path, none), path).toBe(false);
  });

  it("leaves out the instruction files the prompt carries as data", () => {
    const instructions = new Set(["AGENTS.md", "skills/x/SKILL.md"]);
    expect(excludedFromReview("AGENTS.md", instructions)).toBe(true);
    expect(excludedFromReview("skills/x/SKILL.md", instructions)).toBe(true);
    expect(excludedFromReview("docs/AGENTS.md", instructions)).toBe(false);
  });

  it("exports regular files only, never symlinks or gitlinks", () => {
    const entries: BaseEntry[] = [
      { path: "a.txt", mode: "100644", blob: "a" },
      { path: "run.sh", mode: "100755", blob: "b" },
      { path: "link", mode: "120000", blob: "c" },
      { path: "vendor/lib", mode: "160000", blob: "d" },
    ];
    expect(reviewExportManifest(entries, none).map((e) => e.path)).toEqual([
      "a.txt",
      "run.sh",
    ]);
  });
});

describe("instruction file selection", () => {
  it("selects root instructions and skills with front matter, from Git", async () => {
    const skill = "---\nname: x\ndescription: does x\n---\nbody";
    const selected = await selectInstructionFiles(
      manifest({
        "AGENTS.md": "rules",
        "CLAUDE.md": "@AGENTS.md",
        "docs/AGENTS.md": "not root",
        "skills/x/SKILL.md": skill,
        "skills/y/SKILL.md": "no front matter",
        "skills/z/deeper/SKILL.md": skill,
        ".github/skills/w/SKILL.md": skill,
      }),
      readBlob,
    );
    expect(selected.map((s) => s.path)).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      "skills/x/SKILL.md",
      ".github/skills/w/SKILL.md",
    ]);
  });

  it("skips oversized instruction files", async () => {
    const selected = await selectInstructionFiles(
      manifest({ "AGENTS.md": "x".repeat(32 * 1024 + 1) }),
      readBlob,
    );
    expect(selected).toEqual([]);
  });
});

describe("review digest", () => {
  it("hashes one record per file in UTF-8 byte order of the path", () => {
    const files = [
      { path: "b.txt", mode: "100644" as const, sha256: sha("b") },
      { path: "a/z.sh", mode: "100755" as const, sha256: sha("z") },
      { path: "é.txt", mode: "100644" as const, sha256: sha("e") },
      { path: "Z.txt", mode: "100644" as const, sha256: sha("Z") },
    ];
    const expected = createHash("sha256")
      .update(
        [
          `Z.txt\x00100644\x00${sha("Z")}\n`,
          `a/z.sh\x00100755\x00${sha("z")}\n`,
          `b.txt\x00100644\x00${sha("b")}\n`,
          `é.txt\x00100644\x00${sha("e")}\n`,
        ].join(""),
      )
      .digest("hex");
    expect(reviewDigest(files)).toBe(expected);
    expect(reviewDigest([...files].reverse())).toBe(expected);
  });

  it("is computed from Git blobs and modes for an export", async () => {
    const digest = await exportDigest(
      [
        { path: "a.txt", mode: "100644", blob: "hello" },
        { path: "run.sh", mode: "100755", blob: "#!/bin/sh" },
      ],
      readBlob,
    );
    expect(digest).toBe(
      reviewDigest([
        { path: "a.txt", mode: "100644", sha256: sha("hello") },
        { path: "run.sh", mode: "100755", sha256: sha("#!/bin/sh") },
      ]),
    );
  });

  it("changes when a mode, path or content changes", () => {
    const base = [{ path: "a", mode: "100644" as const, sha256: sha("x") }];
    const digest = reviewDigest(base);
    expect(reviewDigest([{ ...base[0]!, mode: "100755" }])).not.toBe(digest);
    expect(reviewDigest([{ ...base[0]!, path: "b" }])).not.toBe(digest);
    expect(reviewDigest([{ ...base[0]!, sha256: sha("y") }])).not.toBe(digest);
  });
});
