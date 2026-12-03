import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

/** The documents a user reads: every Markdown file the docs link between. */
const documents = [
  "README.md",
  "AGENTS.md",
  "CHANGELOG.md",
  ".github/agents/oracle.agent.md",
  ...readdirSync(join(root, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
];

const read = (path: string) => readFileSync(join(root, path), "utf8");

/** Markdown without fenced code blocks or inline code, where links are not links. */
function prose(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");
}

/** GitHub's heading anchors for a document, including -1, -2 for repeats. */
function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const result = new Set<string>();
  const withoutCode = markdown.replace(/^```[\s\S]*?^```/gm, "");
  for (const match of withoutCode.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = match[1]!
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    result.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return result;
}

type Link = { from: string; target: string };

function relativeLinks(): Link[] {
  const links: Link[] = [];
  for (const from of documents) {
    for (const match of prose(read(from)).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1]!;
      if (/^[a-z]+:/i.test(target)) continue;
      links.push({ from, target });
    }
  }
  return links;
}

describe("documentation links", () => {
  it("finds the documents and their links", () => {
    expect(documents).toContain("docs/OPERATOR-GUIDE.md");
    expect(relativeLinks().length).toBeGreaterThan(50);
  });

  it("resolves every relative link and anchor in the documents", () => {
    const broken: string[] = [];
    for (const { from, target } of relativeLinks()) {
      const [path, anchor] = target.split("#", 2);
      const file = path
        ? relative(root, join(root, dirname(from), path))
        : from;
      if (!existsSync(join(root, file))) {
        broken.push(`${from}: ${target} (no such file)`);
        continue;
      }
      if (anchor && file.endsWith(".md") && !anchors(read(file)).has(anchor))
        broken.push(`${from}: ${target} (no such heading)`);
    }
    expect(broken).toEqual([]);
  });
});

/** Every file under `dir`, relative to the repository root. */
function filesUnder(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(
    (entry) =>
      entry.isDirectory()
        ? filesUnder(join(dir, entry.name))
        : [join(dir, entry.name)],
  );
}

describe("documentation the code points to", () => {
  const sources = ["src", "ops", ".github"].flatMap(filesUnder);

  it("names only documents that exist", () => {
    const cited = new Set<string>();
    for (const file of sources)
      for (const match of read(file).matchAll(/docs\/[A-Z][A-Z0-9-]*\.md/g))
        cited.add(match[0]);
    expect(cited.size).toBeGreaterThan(3);
    for (const doc of cited)
      expect(existsSync(join(root, doc)), doc).toBe(true);
  });

  it("keeps the sections that runtime messages cite", () => {
    // src/checkout-base.ts cites ONBOARDING B5 and B7 and the operator
    // guide's step 1; src/implementation-preflight.ts cites R1.
    expect(read("docs/ONBOARDING.md")).toMatch(/\*\*B5 \(/);
    expect(read("docs/ONBOARDING.md")).toMatch(/\*\*B7 \(/);
    expect(read("docs/OPERATOR-GUIDE.md")).toMatch(/^### 1\. Plan$/m);
    expect(read("docs/IMPLEMENTATION-OPERATIONS.md")).toMatch(
      /^## 1\. R1: base-branch rulesets/m,
    );
  });
});
