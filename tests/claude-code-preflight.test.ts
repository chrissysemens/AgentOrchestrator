import { describe, expect, it } from "vitest";
import { preflightClaudeCode } from "../src/claude-code-preflight.ts";
import type { RunCommand } from "../src/claude-code-preflight.ts";

const runner =
  (version: string, auth: unknown): RunCommand =>
  async (_executable, args) =>
    args[0] === "--version"
      ? { code: 0, stdout: `${version} (Claude Code)\n` }
      : { code: 0, stdout: JSON.stringify(auth) };

describe("Claude Code preflight", () => {
  it("reports only the version and the configured auth method", async () => {
    const report = await preflightClaudeCode(
      "claude",
      "claude.ai",
      runner("2.1.332", {
        loggedIn: true,
        authMethod: "claude.ai",
        email: "owner@example.com",
        orgId: "secret-org",
      }),
    );
    expect(report).toEqual({
      executable: "claude",
      version: "2.1.332",
      auth_method: "claude.ai",
    });
    expect(JSON.stringify(report)).not.toContain("example.com");
  });

  it("refuses old versions, logged-out sessions and a different auth method", async () => {
    await expect(
      preflightClaudeCode(
        "claude",
        "claude.ai",
        runner("1.9.0", { loggedIn: true, authMethod: "claude.ai" }),
      ),
    ).rejects.toThrow("or later");
    await expect(
      preflightClaudeCode(
        "claude",
        "claude.ai",
        runner("2.1.332", { loggedIn: false }),
      ),
    ).rejects.toThrow("not logged in");
    await expect(
      preflightClaudeCode(
        "claude",
        "claude.ai",
        runner("2.1.332", { loggedIn: true, authMethod: "api-key" }),
      ),
    ).rejects.toThrow("refusing to switch");
  });

  it("fails when the authentication status is unreadable", async () => {
    const broken: RunCommand = async (_e, args) =>
      args[0] === "--version"
        ? { code: 0, stdout: "2.2.0" }
        : { code: 1, stdout: "oops" };
    await expect(
      preflightClaudeCode("claude", "claude.ai", broken),
    ).rejects.toThrow("could not be read");
  });
});
