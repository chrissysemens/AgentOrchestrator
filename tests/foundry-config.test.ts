import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSameOrInside,
  parseFoundryConfig,
  remoteMatchesRepository,
  validateCheckout,
} from "../src/foundry-config.ts";

const base = {
  repository: "owner/repo",
  checkout: "/srv/repo",
  base_branch: "main",
  state_dir: "/srv/foundry-state",
};

describe("Foundry target repository config", () => {
  it("applies Claude Code defaults and leaves approval unconfigured", () => {
    const config = parseFoundryConfig(base);
    expect(config.planner).toMatchObject({
      provider: "claude-code",
      executable: "claude",
      auth_method: "claude.ai",
    });
    expect(config.approval).toBeUndefined();
  });

  it.each([
    [{ ...base, repository: "not-a-repo" }, "owner/name"],
    [{ ...base, checkout: "relative/path" }, "absolute"],
    [
      { ...base, state_dir: "/srv/repo/.foundry" },
      "outside the target checkout",
    ],
    [{ ...base, base_branch: "../main" }, "safe branch"],
    [{ ...base, planner: { provider: "other-ai" } }, "only supported backend"],
    [
      {
        ...base,
        approval: {
          allowed_human_ids: ["me"],
          attestation_dir: "/a",
          trusted_keys_file: "/k",
        },
      },
      "numeric GitHub user IDs",
    ],
  ])("rejects invalid configuration %#", (raw, message) => {
    expect(() => parseFoundryConfig(raw)).toThrow(message);
  });

  it("treats children whose names start with two dots as inside the checkout", () => {
    expect(isSameOrInside("/srv/repo/..foundry", "/srv/repo")).toBe(true);
    expect(isSameOrInside("/srv/repo/...", "/srv/repo")).toBe(true);
    expect(isSameOrInside("/srv/repo", "/srv/repo")).toBe(true);
    expect(isSameOrInside("/srv", "/srv/repo")).toBe(false);
    expect(isSameOrInside("/srv/repo-state", "/srv/repo")).toBe(false);
    expect(() =>
      parseFoundryConfig({ ...base, state_dir: "/srv/repo/..foundry" }),
    ).toThrow("outside the target checkout");
  });

  it("normalises paths and allows sibling directories with a shared prefix", () => {
    const config = parseFoundryConfig({
      ...base,
      checkout: "/srv/repo/",
      state_dir: "/srv/repo-state/./",
    });
    expect(config.checkout).toBe("/srv/repo");
    expect(config.state_dir).toBe("/srv/repo-state");
  });

  it("rejects a state directory reached through a symlink into the checkout", () => {
    const checkout = mkdtempSync(join(tmpdir(), "foundry-alias-"));
    execFileSync("git", ["-C", checkout, "init", "-q", "-b", "main"], {
      stdio: "ignore",
    });
    execFileSync(
      "git",
      [
        "-C",
        checkout,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "i",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      [
        "-C",
        checkout,
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
      ],
      { stdio: "ignore" },
    );
    const alias = join(
      mkdtempSync(join(tmpdir(), "foundry-link-")),
      "into-checkout",
    );
    symlinkSync(checkout, alias);
    const config = parseFoundryConfig({
      ...base,
      checkout,
      state_dir: join(alias, "state"),
    });
    expect(() => validateCheckout(config)).toThrow(
      "outside the target checkout",
    );
  });

  it("matches HTTPS and SSH remotes for the configured repository only", () => {
    expect(
      remoteMatchesRepository(
        "https://github.com/Owner/Repo.git",
        "owner/repo",
      ),
    ).toBe(true);
    expect(
      remoteMatchesRepository("git@github.com:owner/repo.git", "owner/repo"),
    ).toBe(true);
    expect(
      remoteMatchesRepository("https://github.com/owner/other", "owner/repo"),
    ).toBe(false);
    expect(
      remoteMatchesRepository("https://evil.example/owner/repo", "owner/repo"),
    ).toBe(false);
  });

  it("validates the checkout identity and base branch", () => {
    const checkout = mkdtempSync(join(tmpdir(), "foundry-checkout-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", checkout, ...args], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    );
    const config = parseFoundryConfig({ ...base, checkout });
    expect(() => validateCheckout(config)).toThrow("no origin remote");
    git("remote", "add", "origin", "https://github.com/owner/other.git");
    expect(() => validateCheckout(config)).toThrow("does not match");
    git("remote", "set-url", "origin", "https://github.com/owner/repo.git");
    expect(() => validateCheckout(config)).not.toThrow();
    expect(() =>
      validateCheckout(
        parseFoundryConfig({ ...base, checkout, base_branch: "develop" }),
      ),
    ).toThrow("base branch");
  });
});
