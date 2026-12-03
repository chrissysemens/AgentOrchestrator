import { describe, expect, it } from "vitest";
import {
  defaultCiWaitMs,
  parseFoundryConfig,
  reviewSettings,
} from "../src/foundry-config.ts";

const base = {
  repository: "owner/repo",
  checkout: "/srv/repo",
  base_branch: "main",
  state_dir: "/srv/foundry-state",
};
const implementation = {
  write_token_file: "/home/u/.config/foundry/write-token",
  machine_user_id: 2,
  machine_user_login: "bot",
  max_budget_usd: 5,
};
const requiredChecks = [{ name: "test", workflow: ".github/workflows/ci.yml" }];

function parse(extra: Record<string, unknown>) {
  return parseFoundryConfig({
    ...base,
    implementation: { ...implementation, ...extra },
  });
}

describe("SIP-004 review configuration", () => {
  it("leaves SIP-003 configurations unchanged, and review refuses them", () => {
    const config = parse({});
    expect(config.implementation).not.toHaveProperty("required_checks");
    expect(config.implementation).not.toHaveProperty("ci_wait_ms");
    expect(config.implementation).not.toHaveProperty("pause_on_ci_failure");
    expect(config.implementation).not.toHaveProperty("oracle");
    expect(() => reviewSettings(config.implementation)).toThrow(
      "implementation.required_checks",
    );
    expect(() => reviewSettings(undefined)).toThrow("implementation");
  });

  it("parses the review keys and applies the defaults", () => {
    const config = parse({
      required_checks: requiredChecks,
      oracle: { enabled: true },
    });
    expect(config.implementation).toMatchObject({
      required_checks: requiredChecks,
      oracle: { enabled: true },
    });
    expect(reviewSettings(config.implementation)).toEqual({
      required_checks: requiredChecks,
      ci_wait_ms: 15 * 60_000,
      pause_on_ci_failure: false,
    });
    expect(defaultCiWaitMs).toBe(900_000);
  });

  it("keeps explicit values", () => {
    const config = parse({
      required_checks: [
        ...requiredChecks,
        { name: "lint (docstrings)", workflow: ".github/workflows/lint.yaml" },
      ],
      ci_wait_ms: 60_000,
      pause_on_ci_failure: true,
      oracle: { enabled: true },
    });
    expect(reviewSettings(config.implementation)).toMatchObject({
      ci_wait_ms: 60_000,
      pause_on_ci_failure: true,
    });
  });

  it("refuses review while the Oracle is disabled", () => {
    const config = parse({
      required_checks: requiredChecks,
      oracle: { enabled: false },
    });
    expect(() => reviewSettings(config.implementation)).toThrow(
      "implementation.oracle",
    );
  });

  it.each([
    [{ required_checks: [] }, "non-empty list"],
    [{ required_checks: "test" }, "non-empty list"],
    [{ required_checks: [{ name: "test" }] }, "workflows must be"],
    [
      { required_checks: [{ ...requiredChecks[0], extra: 1 }] },
      "entries must be",
    ],
    [
      { required_checks: [{ name: "", workflow: ".github/workflows/ci.yml" }] },
      "names must be",
    ],
    [
      {
        required_checks: [
          { name: " test", workflow: ".github/workflows/ci.yml" },
        ],
      },
      "names must be",
    ],
    [
      {
        required_checks: [
          { name: "a\nb", workflow: ".github/workflows/ci.yml" },
        ],
      },
      "names must be",
    ],
    [
      { required_checks: [{ name: "test", workflow: "ci.yml" }] },
      "workflows must be",
    ],
    [
      {
        required_checks: [
          { name: "test", workflow: ".github/workflows/../x.yml" },
        ],
      },
      "workflows must be",
    ],
    [
      {
        required_checks: [
          { name: "test", workflow: ".github/workflows/sub/ci.yml" },
        ],
      },
      "workflows must be",
    ],
    [
      {
        required_checks: [
          { name: "test", workflow: ".github/workflows/ci.json" },
        ],
      },
      "workflows must be",
    ],
    [{ required_checks: [...requiredChecks, ...requiredChecks] }, "unique"],
    [{ ci_wait_ms: 0 }, "ci_wait_ms"],
    [{ ci_wait_ms: "15m" }, "ci_wait_ms"],
    [{ ci_wait_ms: 25 * 60 * 60_000 }, "at most 24 hours"],
    [{ pause_on_ci_failure: "yes" }, "pause_on_ci_failure"],
    [{ oracle: true }, "implementation.oracle"],
    [{ oracle: { enabled: "true" } }, "implementation.oracle"],
    [{ oracle: { enabled: true, model: "x" } }, "implementation.oracle"],
    [{ oracle_enabled: true }, "unsupported keys"],
  ])("refuses invalid review configuration %#", (extra, message) => {
    expect(() => parse(extra)).toThrow(message);
  });
});
