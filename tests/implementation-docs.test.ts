import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

describe("implementation runbook", () => {
  it("publishes the wrapper's current SHA-256", () => {
    const wrapper = readFileSync(join(root, "ops", "foundry-sandbox"));
    const sha = createHash("sha256").update(wrapper).digest("hex");
    const runbook = readFileSync(
      join(root, "docs", "IMPLEMENTATION-OPERATIONS.md"),
      "utf8",
    );
    expect(runbook).toContain(`${sha}  ops/foundry-sandbox`);
  });
});
