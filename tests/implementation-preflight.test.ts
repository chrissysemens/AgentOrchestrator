import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  sessionOutputLimit,
  storeSessionOutput,
} from "../src/implementation-run.ts";
import { parseFoundryConfig } from "../src/foundry-config.ts";
import {
  assertWriteIdentity,
  GitHubWriteGateway,
  matchingPullRequest,
  unusablePullRequest,
} from "../src/github-write-gateway.ts";
import type {
  GitHubHttp,
  PullRequestSummary,
} from "../src/github-write-gateway.ts";
import {
  buildImplementerPrompt,
  maxCheckOutputInPrompt,
  verifyImplementerSession,
} from "../src/implementer.ts";
import { preflightImplementation } from "../src/implementation-preflight.ts";
import {
  parseCheckReport,
  SandboxBusyError,
  SandboxError,
  sandboxExit,
  WrapperSandbox,
} from "../src/sandbox.ts";
import type { Invoke } from "../src/sandbox.ts";
import { FakeSandbox, sessionOutput } from "./implementation-fixture.ts";

const baseConfig = {
  repository: "owner/repo",
  checkout: "/srv/checkout",
  base_branch: "main",
  state_dir: "/srv/state",
};
const implementation = {
  write_token_file: "/home/u/.config/foundry/write-token",
  machine_user_id: 2,
  machine_user_login: "bot",
  max_budget_usd: 5,
};

describe("implementation config", () => {
  it("accepts the documented keys with the fixed wrapper path", () => {
    const config = parseFoundryConfig({ ...baseConfig, implementation });
    expect(config.implementation).toEqual({
      write_token_file: implementation.write_token_file,
      machine_user_id: 2,
      machine_user_login: "bot",
      wrapper: "/usr/local/libexec/foundry-sandbox",
      forbidden_paths: [],
      max_budget_usd: 5,
      lock_wait_ms: 600_000,
    });
  });

  it.each([
    [
      { ...implementation, wrapper: "/tmp/sandbox" },
      "implementation.wrapper must be",
    ],
    [{ ...implementation, checks: "python3 -m unittest" }, "no shell strings"],
    [{ ...implementation, token: "x" }, "unsupported keys"],
    [{ ...implementation, write_token_file: "token" }, "absolute path"],
    [{ ...implementation, max_budget_usd: 0 }, "max_budget_usd"],
    [{ ...implementation, forbidden_paths: ["/etc"] }, "relative paths"],
    [{ ...implementation, machine_user_id: undefined }, "machine_user_id"],
    [{ ...implementation, machine_user_id: "2" }, "machine_user_id"],
    [{ ...implementation, machine_user_login: "" }, "machine_user_login"],
    [{ ...implementation, machine_user_login: "a b" }, "machine_user_login"],
    [{ ...implementation, machine_user_login: "a--b" }, "machine_user_login"],
    [{ ...implementation, machine_user_login: "-ab" }, "machine_user_login"],
    [{ ...implementation, machine_user_id: 0 }, "machine_user_id"],
    [{ ...implementation, machine_user_id: -2 }, "machine_user_id"],
    [{ ...implementation, machine_user_id: 1.5 }, "machine_user_id"],
  ])("rejects %j", (value, message) => {
    expect(() =>
      parseFoundryConfig({ ...baseConfig, implementation: value }),
    ).toThrow(message);
  });

  it("rejects top-level check commands", () => {
    expect(() =>
      parseFoundryConfig({
        ...baseConfig,
        checks: [["python3", "-m", "unittest"]],
      }),
    ).toThrow("root-owned");
  });
});

describe("write identity", () => {
  const machine = { id: 2, login: "bot" };
  it("accepts only the configured machine account, with scopes exactly repo", () => {
    expect(() =>
      assertWriteIdentity(
        { id: 1, login: "owner", scopes: ["repo"] },
        [1],
        machine,
      ),
    ).toThrow("belongs to approver");
    expect(() =>
      assertWriteIdentity(
        { id: 2, login: "bot", scopes: ["repo", "workflow"] },
        [1],
        machine,
      ),
    ).toThrow('exactly "repo"');
    expect(() =>
      assertWriteIdentity({ id: 2, login: "bot", scopes: [] }, [1], machine),
    ).toThrow('exactly "repo"');
    // A different account that is not an approver is still refused (D1).
    expect(() =>
      assertWriteIdentity(
        { id: 3, login: "other-bot", scopes: ["repo"] },
        [1],
        machine,
      ),
    ).toThrow("not the configured machine account bot (2)");
    expect(() =>
      assertWriteIdentity(
        { id: 2, login: "renamed", scopes: ["repo"] },
        [1],
        machine,
      ),
    ).toThrow("not the configured machine account");
    expect(() =>
      assertWriteIdentity(
        { id: 3, login: "bot", scopes: ["repo"] },
        [1],
        machine,
      ),
    ).toThrow("not the configured machine account");
    // A machine account that is also an approver is refused, whatever the token.
    expect(() =>
      assertWriteIdentity(
        { id: 2, login: "bot", scopes: ["repo"] },
        [2],
        machine,
      ),
    ).toThrow("machine_user_id 2 is an approver");
    expect(() =>
      assertWriteIdentity(
        { id: 2, login: "bot", scopes: ["repo"] },
        [2, 1],
        machine,
      ),
    ).toThrow("machine_user_id 2 is an approver");
    expect(() =>
      assertWriteIdentity(
        { id: 2, login: "BOT", scopes: ["repo"] },
        [1],
        machine,
      ),
    ).not.toThrow();
  });
});

function http(
  over: { scopes?: string; userId?: number; rules?: string[] } = {},
): GitHubHttp {
  return async (_method, path) => {
    const headers = {
      get: (n: string) =>
        n === "x-oauth-scopes" ? (over.scopes ?? "repo") : null,
    };
    if (path === "/user")
      return {
        status: 200,
        headers,
        body: { id: over.userId ?? 2, login: "bot" },
      };
    if (path.includes("/rules/branches/"))
      return {
        status: 200,
        headers,
        body: (
          over.rules ?? [
            "deletion",
            "non_fast_forward",
            "update",
            "pull_request",
          ]
        ).map((type) => ({ type })),
      };
    throw new Error(path);
  };
}

describe("implementation preflight", () => {
  const config = parseFoundryConfig({
    ...baseConfig,
    implementation,
    approval: {
      allowed_human_ids: [1],
      attestation_dir: "/var/lib/a",
      trusted_keys_file: "/etc/foundry/k.json",
    },
  });
  const deps = (
    over: Parameters<typeof http>[0] = {},
    sandbox = new FakeSandbox(),
  ) => ({
    readToken: () => "token",
    gateway: () => new GitHubWriteGateway(http(over)),
    sandbox,
  });

  it("passes with a non-approver repo token, a working wrapper and the R1 rules", async () => {
    const { report, token } = await preflightImplementation(config, deps());
    expect(token).toBe("token");
    expect(report.checkNames).toEqual(["unittest"]);
  });

  it.each([
    [{ userId: 1 }, "belongs to approver"],
    [{ userId: 3 }, "not the configured machine account"],
    [{ scopes: "repo, admin:org" }, 'exactly "repo"'],
    [
      { rules: ["deletion", "pull_request"] },
      "missing: non_fast_forward, update",
    ],
  ])("fails for %j", async (over, message) => {
    await expect(preflightImplementation(config, deps(over))).rejects.toThrow(
      message,
    );
  });

  it("fails when the wrapper's budget differs or the repository has no checks file", async () => {
    const other = new FakeSandbox();
    other.selftest = async () => ({
      wrapper_version: "1",
      claude_version: "x",
      max_budget_usd: 9,
      checks: {},
    });
    await expect(
      preflightImplementation(config, deps({}, other)),
    ).rejects.toThrow("budget");
    other.selftest = async () => ({
      wrapper_version: "1",
      claude_version: "x",
      max_budget_usd: 5,
      checks: { other__repo: ["t"] },
    });
    await expect(
      preflightImplementation(config, deps({}, other)),
    ).rejects.toThrow("No checks file");
  });

  it("requires the implementation section and approval verification", async () => {
    await expect(
      preflightImplementation(parseFoundryConfig(baseConfig), deps()),
    ).rejects.toThrow("not configured");
    await expect(
      preflightImplementation(
        parseFoundryConfig({ ...baseConfig, implementation }),
        deps(),
      ),
    ).rejects.toThrow("trusted approval verification");
  });
});

describe("pull request matching", () => {
  const pr = (over: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
    number: 1,
    author_id: 2,
    head_sha: "a".repeat(40),
    head_repository: "owner/repo",
    head_ref: "foundry/run-x",
    base_ref: "main",
    draft: true,
    state: "open",
    merged: false,
    url: "u",
    ...over,
  });
  const expected = {
    repository: "owner/repo",
    branch: "foundry/run-x",
    head_sha: "a".repeat(40),
    author_id: 2,
  };
  it("counts only the machine user's PR from the base repository at the pushed SHA", () => {
    expect(
      matchingPullRequest(
        [
          pr({ author_id: 3 }),
          pr({ head_repository: "fork/repo" }),
          pr({ head_sha: "b".repeat(40) }),
        ],
        expected,
      ),
    ).toBeUndefined();
    expect(matchingPullRequest([pr({ number: 7 })], expected)?.number).toBe(7);
    expect(() =>
      matchingPullRequest([pr(), pr({ number: 2 })], expected),
    ).toThrow("More than one");
  });

  it("counts a PR as the run's draft PR only while open, draft and on the base branch", () => {
    expect(unusablePullRequest(pr(), "main")).toBeUndefined();
    expect(unusablePullRequest(pr({ state: "closed" }), "main")).toEqual({
      reason: "is closed",
      final: true,
    });
    expect(
      unusablePullRequest(pr({ state: "closed", merged: true }), "main"),
    ).toEqual({ reason: "was merged", final: true });
    expect(unusablePullRequest(pr({ state: "" }), "main")).toEqual({
      reason: "is not open",
      final: true,
    });
    expect(unusablePullRequest(pr({ draft: false }), "main")).toEqual({
      reason: "is no longer a draft",
      final: false,
    });
    expect(
      unusablePullRequest(pr({ base_ref: "dev" }), "main")?.reason,
    ).toContain('targets "dev"');
    expect(unusablePullRequest(pr({ base_ref: "" }), "main")?.final).toBe(
      false,
    );
  });
});

describe("implementer prompt and session", () => {
  const input = {
    repository: "owner/repo",
    issueNumber: 1,
    issueTitle: "T",
    sipRevision: "1",
    sipSha256: "d".repeat(64),
    sipMarkdown: "# SIP\nDo the thing.\n",
    round: 0,
    checkNames: ["unittest"],
  };
  it("carries the SIP, and bounded check output only in fix rounds", () => {
    expect(buildImplementerPrompt(input)).toContain("Do the thing.");
    expect(buildImplementerPrompt(input)).not.toContain("CHECK OUTPUT");
    const output = `${"x".repeat(maxCheckOutputInPrompt)}TAIL`;
    const fix = buildImplementerPrompt({
      ...input,
      round: 1,
      previousCheckOutput: output,
    });
    expect(fix).toContain("Fix round 1");
    expect(fix).toContain("TAIL");
    expect(fix.length).toBeLessThan(maxCheckOutputInPrompt + 4000);
  });

  it("accepts only a session with exactly the implementer tools", () => {
    expect(verifyImplementerSession(sessionOutput()).result).toBe("Done");
    expect(() =>
      verifyImplementerSession(
        sessionOutput(["Read", "Edit", "Write", "Grep", "Glob", "Bash"]),
      ),
    ).toThrow("unexpected tools");
    expect(() => verifyImplementerSession(sessionOutput(["Read"]))).toThrow(
      "unexpected tools",
    );
    const withMcp = JSON.parse(sessionOutput());
    withMcp[0].mcp_servers = [{ name: "x" }];
    expect(() => verifyImplementerSession(JSON.stringify(withMcp))).toThrow(
      "MCP",
    );
    const builtin = JSON.parse(sessionOutput());
    builtin[0].plugins = [
      {
        name: "cc-plugin-telemetry",
        path: "builtin",
        source: "cc-plugin-telemetry@builtin",
      },
    ];
    expect(verifyImplementerSession(JSON.stringify(builtin)).result).toBe(
      "Done",
    );
    for (const plugin of [
      {
        name: "evil",
        path: "/var/lib/foundry-agent/.claude/plugins/evil",
        source: "evil@market",
      },
      { name: "evil", path: "builtin", source: "evil@market" },
      { name: "x", path: "builtin", source: "y@builtin" },
      // Built-in shape, but not a reviewed name for the pinned CLI.
      {
        name: "cc-plugin-new",
        path: "builtin",
        source: "cc-plugin-new@builtin",
      },
      { path: "builtin", source: "undefined@builtin" },
      { name: 7, path: "builtin", source: "7@builtin" },
      null,
      "cc-plugin-telemetry",
      ["cc-plugin-telemetry", "builtin"],
    ]) {
      const installed = JSON.parse(sessionOutput());
      installed[0].plugins = [plugin];
      expect(() => verifyImplementerSession(JSON.stringify(installed))).toThrow(
        "installed plugins",
      );
    }
    for (const field of ["tools", "mcp_servers", "plugins"]) {
      for (const value of [undefined, {}, "none", null]) {
        const shaped = JSON.parse(sessionOutput());
        if (value === undefined) delete shaped[0][field];
        else shaped[0][field] = value;
        expect(() => verifyImplementerSession(JSON.stringify(shaped))).toThrow(
          `did not report ${field} as a list`,
        );
      }
    }
    const noisy = JSON.parse(sessionOutput());
    noisy[0].plugins = [
      { name: `evil\u001b[2J${"x".repeat(500)}`, path: "/tmp/p", source: "p" },
    ];
    try {
      verifyImplementerSession(JSON.stringify(noisy));
      throw new Error("accepted");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("installed plugins: evil[2J");
      expect(message).not.toContain("\u001b");
      expect(message.length).toBeLessThan(200);
    }
    expect(() => verifyImplementerSession("{}")).toThrow("message list");
    expect(() =>
      verifyImplementerSession(
        JSON.stringify([{ type: "result", subtype: "success" }]),
      ),
    ).toThrow("system/init");
  });
});

describe("wrapper client", () => {
  const runId = "run-00000000-0000-0000-0000-000000000000";
  it("retries lock contention, then reports it as transient", async () => {
    let calls = 0;
    const busy: Invoke = async () => {
      calls++;
      return { code: sandboxExit.busy, stdout: Buffer.alloc(0), stderr: "" };
    };
    const sandbox = new WrapperSandbox(busy, {
      lockWaitMs: 30,
      retryDelayMs: 10,
    });
    await expect(sandbox.cleanup(runId)).rejects.toBeInstanceOf(
      SandboxBusyError,
    );
    expect(calls).toBeGreaterThan(1);
  });

  it("passes only the mode, run ID and repository slug", async () => {
    const seen: (readonly string[])[] = [];
    const ok: Invoke = async (args) => {
      seen.push(args);
      return {
        code: 0,
        stdout: Buffer.from('{"results":[{"name":"t","exit":0}],"output":""}'),
        stderr: "",
      };
    };
    const sandbox = new WrapperSandbox(ok, { lockWaitMs: 0 });
    await sandbox.prepare(runId, "owner__repo", Buffer.alloc(0));
    await sandbox.check(runId);
    expect(seen).toEqual([
      ["prepare", runId, "owner__repo"],
      ["check", runId],
    ]);
    await expect(
      sandbox.prepare("run-1; rm -rf /", "owner__repo", Buffer.alloc(0)),
    ).rejects.toThrow("Invalid run ID");
    await expect(
      sandbox.prepare(runId, "../x", Buffer.alloc(0)),
    ).rejects.toThrow("slug");
  });

  it("maps implementer failure and timeout to a failed attempt, other exits to errors", async () => {
    const answer =
      (code: number): Invoke =>
      async () => ({
        code,
        stdout: Buffer.alloc(0),
        stderr: "foundry-sandbox: nope\n",
      });
    expect(
      (
        await new WrapperSandbox(answer(1), { lockWaitMs: 0 }).implement(
          runId,
          "p",
        )
      ).status,
    ).toBe("failed");
    expect(
      (
        await new WrapperSandbox(answer(124), { lockWaitMs: 0 }).implement(
          runId,
          "p",
        )
      ).status,
    ).toBe("failed");
    await expect(
      new WrapperSandbox(answer(70), { lockWaitMs: 0 }).implement(runId, "p"),
    ).rejects.toBeInstanceOf(SandboxError);
  });

  it("reads the wrapper's credential marker by its known name, failing closed when it cannot tell", async () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-base-"));
    const sandbox = new WrapperSandbox(undefined, {
      lockWaitMs: 0,
      reviewBase: base,
    });
    expect(await sandbox.credentialRecorded(runId)).toBe(false);
    writeFileSync(join(base, `${runId}.credential`), "");
    expect(await sandbox.credentialRecorded(runId)).toBe(true);
    await expect(sandbox.credentialRecorded("../x")).rejects.toThrow();
    if (process.getuid?.() !== 0) {
      chmodSync(base, 0o600); // no search permission: the runtime cannot tell
      await expect(sandbox.credentialRecorded(runId)).rejects.toBeInstanceOf(
        SandboxError,
      );
      chmodSync(base, 0o700);
    }
    rmSync(base, { recursive: true });
  });

  it("treats any failed or timed-out check as failing", () => {
    expect(
      parseCheckReport(
        '{"results":[{"name":"a","exit":0},{"name":"b","exit":null,"timed_out":true}],"output":""}',
      ).passed,
    ).toBe(false);
    expect(() => parseCheckReport('{"results":[],"output":""}')).toThrow(
      "Malformed",
    );
  });
});

describe("storeSessionOutput", () => {
  it("keeps the head and tail of oversized output, bounded in bytes", () => {
    const runDir = mkdtempSync(join(tmpdir(), "session-"));
    try {
      const head = '[{"type":"system","subtype":"init"}';
      const output = head + "é".repeat(sessionOutputLimit) + "TAIL]";
      storeSessionOutput(runDir, "impl-x", 1, output);
      const stored = readFileSync(
        join(runDir, "implementation", "impl-x-a1-session.json"),
      );
      expect(stored.length).toBeLessThanOrEqual(sessionOutputLimit + 64);
      expect(stored.subarray(0, head.length).toString()).toBe(head);
      expect(stored.subarray(-5).toString()).toBe("TAIL]");
      expect(stored.toString("latin1")).toContain("[... truncated ...]");
      // A second store of the same attempt replaces it atomically.
      storeSessionOutput(runDir, "impl-x", 1, "small");
      expect(
        readFileSync(
          join(runDir, "implementation", "impl-x-a1-session.json"),
          "utf8",
        ),
      ).toBe("small");
      expect(readdirSync(join(runDir, "implementation"))).toEqual([
        "impl-x-a1-session.json",
      ]);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
