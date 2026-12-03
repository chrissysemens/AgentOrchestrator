import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const doc = (name: string) => readFileSync(join(root, "docs", name), "utf8");

describe("Oracle runbook", () => {
  it("publishes the wrapper's current SHA-256", () => {
    const wrapper = readFileSync(join(root, "ops", "foundry-sandbox"));
    const sha = createHash("sha256").update(wrapper).digest("hex");
    expect(doc("ORACLE-OPERATIONS.md")).toContain(
      `${sha}  ops/foundry-sandbox`,
    );
  });

  it("no longer says that Foundry never runs the Oracle", () => {
    for (const name of ["PLANNING-CLI.md", "IMPLEMENTATION-OPERATIONS.md"]) {
      expect(doc(name)).not.toContain("No Oracle run or merge is ever started");
      expect(doc(name)).not.toContain(
        "The Oracle review and the merge stay with humans",
      );
      expect(doc(name)).toContain("ORACLE-OPERATIONS.md");
    }
  });
});
