import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverContext,
  parseSkillFrontMatter,
} from "../src/instruction-discovery.ts";

describe("instruction and skill discovery", () => {
  it("includes repository instructions and lists skills by name only", () => {
    const root = mkdtempSync(join(tmpdir(), "foundry-discovery-"));
    writeFileSync(join(root, "AGENTS.md"), "# Rules\nUse tabs.");
    mkdirSync(join(root, "skills", "testing"), { recursive: true });
    writeFileSync(
      join(root, "skills", "testing", "SKILL.md"),
      "---\nname: testing\ndescription: How to run tests\n---\nLong body that should not be copied.",
    );
    mkdirSync(join(root, "skills", "broken"), { recursive: true });
    writeFileSync(
      join(root, "skills", "broken", "SKILL.md"),
      "no front matter",
    );
    symlinkSync("/etc/passwd", join(root, "CLAUDE.md"));
    const context = discoverContext(root);
    expect(context.instructions).toEqual([
      { path: "AGENTS.md", content: "# Rules\nUse tabs." },
    ]);
    expect(context.skills).toEqual([
      {
        path: "skills/testing/SKILL.md",
        name: "testing",
        description: "How to run tests",
      },
    ]);
    expect(JSON.stringify(context)).not.toContain("Long body");
  });

  it("parses skill front matter", () => {
    expect(
      parseSkillFrontMatter(
        '---\nname: "grill-me"\ndescription: Clarify first\n---\n',
      ),
    ).toEqual({ name: "grill-me", description: "Clarify first" });
    expect(parseSkillFrontMatter("---\nname: x\n---\n")).toBeUndefined();
  });
});
