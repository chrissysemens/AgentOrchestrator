import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SQLiteJournal } from "../src/journal.ts";
import { ImplementationStoppedError } from "../src/implementation-run.ts";
import { ApprovalUnavailableError } from "../src/planning-run.ts";
import { SandboxBusyError, SandboxError } from "../src/sandbox.ts";
import {
  editApproval,
  failing,
  FakeSandbox,
  harness,
  machineUser,
  passing,
  plainGit,
  sessionOutput,
  writeToken,
} from "./implementation-fixture.ts";
import type { Harness } from "./implementation-fixture.ts";

// Real git in temp directories: allow for a loaded machine running the
// whole suite in parallel (the default 5 s timed out under load).
vi.setConfig({ testTimeout: 30_000 });

const events = (h: Harness) =>
  new SQLiteJournal(join(h.config.state_dir, "foundry.sqlite")).read(h.runId);
const types = (h: Harness) => events(h).map((e) => e.event_type);
const branch = (h: Harness) => `foundry/${h.runId}`;

async function implement(h: Harness) {
  return h.runs.implement(h.runId, h.deps);
}

describe("SIP-003 implementation dispatch", () => {
  it("implements an approved SIP, runs checks, pushes foundry/<run-id> and opens one draft PR", async () => {
    const h = await harness({
      sandbox: new FakeSandbox((ws) => {
        ws.set("settings.py", {
          content: Buffer.from("VALUE = 1\n"),
          mode: 0o640,
        });
        const script = ws.get("run.sh")!;
        ws.set("run.sh", {
          content: Buffer.from(`${script.content}echo more\n`),
          mode: script.mode,
        });
      }),
    });
    const status = await implement(h);

    expect(status.state).toBe("REVIEW_PENDING");
    expect(status.implementation).toMatchObject({
      base_sha: h.repos.baseSha,
      round: 0,
      attempt: 1,
      restarts: 0,
      branch_pushed: true,
      pull_request: 100,
    });
    expect(types(h).slice(4)).toEqual([
      "IMPLEMENTATION_STARTED",
      "IMPLEMENTER_ATTEMPT_STARTED",
      "IMPLEMENTER_ATTEMPT_FINISHED",
      "CHECKS_RECORDED",
      "SNAPSHOT_VALIDATED",
      "CODE_SUBMITTED",
      "BRANCH_PUSHED",
      "PR_OPENED",
    ]);

    const head = h.remoteHead(branch(h))!;
    expect(head).toBe(status.implementation!.code_revision);
    expect(h.git("rev-parse", `${head}^`)).toBe(h.repos.baseSha);
    expect(h.git("log", "-1", "--format=%B", head)).toContain(
      `Foundry-Implementation: ${status.implementation!.implementation_id}`,
    );
    expect(h.git("log", "-1", "--format=%an <%ae>", head)).toBe(
      `${machineUser.login} <${machineUser.id}+${machineUser.login}@users.noreply.github.com>`,
    );
    // Modes: the edited executable keeps 100755; the new file is 100644.
    const tree = h.git("ls-tree", "-r", head);
    expect(tree).toMatch(/^100755 blob \w+\trun\.sh$/m);
    expect(tree).toMatch(/^100644 blob \w+\tsettings\.py$/m);
    expect(tree).toMatch(/^120000 blob \w+\tlib$/m); // base symlink untouched
    // The base branch is never pushed.
    expect(h.remoteHead("main")).toBe(h.repos.baseSha);
    expect(h.git("for-each-ref", "--format=%(refname)", "refs/heads")).toBe(
      ["refs/heads/foundry/" + h.runId, "refs/heads/main"].sort().join("\n"),
    );

    expect(h.github.pulls).toHaveLength(1);
    const pr = h.github.pulls[0]!;
    expect(pr).toMatchObject({
      draft: true,
      base: { ref: "main" },
      head: { ref: branch(h), sha: head },
    });
    expect(pr.body).toContain(`foundry-run: ${h.runId}`);
    expect(pr.body).toContain("SIP revision 1");

    // The implementer was given the approved SIP on stdin.
    expect(h.sandbox.prompts[0]).toContain("Add settings.py and tests.");
    // Hooks and attribute filters in the runtime checkout never ran.
    expect(existsSync(h.repos.marker)).toBe(false);
    h.runs.close();
  });

  it("is idempotent once the PR is recorded (SIP-004: implement refuses and points to review)", async () => {
    const h = await harness();
    await implement(h);
    h.sandbox.calls = [];
    await expect(implement(h)).rejects.toThrow(`Run review ${h.runId}`);
    expect((await h.runs.status(h.runId)).implementation?.pull_request).toBe(
      100,
    );
    expect(h.sandbox.calls).toEqual([]);
    expect(h.github.creates).toBe(1);
    h.runs.close();
  });

  it("refuses a run that is not APPROVED", async () => {
    const h = await harness({ approve: false });
    await expect(implement(h)).rejects.toThrow("AWAITING_APPROVAL");
    expect(h.sandbox.calls).toEqual([]);
    h.runs.close();
  });

  it("refuses without trusted approval verification", async () => {
    const h = await harness();
    h.runs.close();
    const unverified = h.open(false);
    await expect(unverified.implement(h.runId, h.deps)).rejects.toBeInstanceOf(
      ApprovalUnavailableError,
    );
    expect(h.sandbox.calls).toEqual([]);
    unverified.close();
  });

  it("refuses when the approval comment was edited", async () => {
    const h = await harness();
    editApproval(h.approval);
    await expect(implement(h)).rejects.toThrow("edit mismatch");
    expect(h.sandbox.calls).toEqual([]);
    h.runs.close();
  });

  it("stops before the push when the approval is edited after the commit", async () => {
    const h = await harness();
    h.deps.git.run = new Proxy(h.deps.git.run, {
      apply(target, self, args: [string[], unknown]) {
        if (args[0][0] === "commit-tree") editApproval(h.approval);
        return Reflect.apply(target, self, args);
      },
    });
    await expect(implement(h)).rejects.toThrow("edit mismatch");
    expect(h.remoteHead(branch(h))).toBeUndefined();
    expect(h.github.pulls).toHaveLength(0);
    h.runs.close();
  });

  it("feeds failed check output into a fix round and commits the fixed tree", async () => {
    const sandbox = new FakeSandbox(
      (ws, _prompt, round) => {
        ws.set("settings.py", {
          content: Buffer.from(round === 0 ? "BROKEN\n" : "VALUE = 1\n"),
          mode: 0o640,
        });
      },
      (ws) =>
        ws.get("settings.py")!.content.toString() === "BROKEN\n"
          ? failing("AssertionError: settings broken\n")
          : passing(),
    );
    const h = await harness({ sandbox });
    const status = await implement(h);
    expect(status.state).toBe("REVIEW_PENDING");
    expect(status.implementation?.round).toBe(1);
    expect(sandbox.prompts[1]).toContain("Fix round 1");
    expect(sandbox.prompts[1]).toContain("AssertionError: settings broken");
    const checks = events(h).filter((e) => e.event_type === "CHECKS_RECORDED");
    expect(checks.map((e) => [e.payload.round, e.payload.passed])).toEqual([
      [0, false],
      [1, true],
    ]);
    const head = h.remoteHead(branch(h))!;
    expect(h.git("show", `${head}:settings.py`)).toBe("VALUE = 1");
    h.runs.close();
  });

  it("escalates with nothing pushed when checks still fail after two fix rounds", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(undefined, () => failing()),
    });
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    expect(status.implementation?.escalation_reason).toBe("POLICY_FAILURE");
    expect(status.implementation?.round).toBe(2);
    expect(h.remoteHead(branch(h))).toBeUndefined();
    expect(h.github.pulls).toHaveLength(0);
    h.runs.close();
  });

  it("resumes a crash during fix round 2 at round 2, charging the restart", async () => {
    let crashed = false;
    const sandbox = new FakeSandbox(
      (ws, _prompt, round) => {
        if (round === 2 && !crashed) {
          crashed = true;
          throw new Error("runtime killed");
        }
        ws.set("settings.py", {
          content: Buffer.from(`round ${round}\n`),
          mode: 0o640,
        });
      },
      (ws) =>
        ws.get("settings.py")!.content.toString() === "round 2\n"
          ? passing()
          : failing(),
    );
    const h = await harness({ sandbox });
    await expect(implement(h)).rejects.toThrow("runtime killed");
    const status = await implement(h);
    expect(status.state).toBe("REVIEW_PENDING");
    expect(status.implementation).toMatchObject({
      round: 2,
      restarts: 1,
      attempt: 4,
    });
    const starts = events(h).filter(
      (e) => e.event_type === "IMPLEMENTER_ATTEMPT_STARTED",
    );
    expect(starts.map((e) => e.payload.round)).toEqual([0, 1, 2, 2]);
    h.runs.close();
  });

  it("escalates once the restart budget is used up", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(() => {
        throw new Error("runtime killed");
      }),
    });
    for (let i = 0; i < 3; i++)
      await expect(implement(h)).rejects.toThrow("runtime killed");
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    expect(status.implementation).toMatchObject({ attempt: 3, restarts: 2 });
    h.runs.close();
  });

  it("counts an implementer that exits unsuccessfully against the restart budget", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(() => ({ status: "failed", reason: "exit 1" })),
    });
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    expect(status.implementation).toMatchObject({ attempt: 3, restarts: 2 });
    h.runs.close();
  });

  it("keeps the session output of a failed attempt, 0600, for diagnosis", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(() => ({
        status: "failed",
        reason: "exit 1",
        stdout: "partial session output",
      })),
    });
    await implement(h);
    const directory = join(
      h.config.state_dir,
      "runs",
      h.runId,
      "implementation",
    );
    const sessions = readdirSync(directory).filter((f) =>
      f.endsWith("-session.json"),
    );
    expect(sessions).toHaveLength(3);
    for (const file of sessions) {
      expect(readFileSync(join(directory, file), "utf8")).toBe(
        "partial session output",
      );
      expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(directory).some((f) => f.endsWith(".tmp"))).toBe(false);
    h.runs.close();
  });

  it("does not charge sandbox lock contention", async () => {
    const h = await harness();
    h.sandbox.failNext.implement = new SandboxBusyError("busy");
    const error = await implement(h).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImplementationStoppedError);
    expect((error as ImplementationStoppedError).transient).toBe(true);
    const status = await implement(h);
    expect(status.state).toBe("REVIEW_PENDING");
    expect(status.implementation).toMatchObject({ attempt: 2, restarts: 0 });
    h.runs.close();
  });

  it("does not charge a usage limit reported by the implementer", async () => {
    let limited = true;
    const h = await harness({
      sandbox: new FakeSandbox((ws) => {
        if (limited) {
          limited = false;
          return {
            status: "success",
            stdout: JSON.stringify([
              JSON.parse(sessionOutput())[0],
              {
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                result: "Rate limited",
                api_error_status: 429,
              },
            ]),
          };
        }
        ws.set("settings.py", {
          content: Buffer.from("VALUE = 1\n"),
          mode: 0o640,
        });
      }),
    });
    await expect(implement(h)).rejects.toBeInstanceOf(
      ImplementationStoppedError,
    );
    const status = await implement(h);
    expect(status.implementation).toMatchObject({ attempt: 2, restarts: 0 });
    expect(status.state).toBe("REVIEW_PENDING");
    h.runs.close();
  });

  it("does not charge a usage limit that makes the CLI exit unsuccessfully", async () => {
    let limited = true;
    const h = await harness({
      sandbox: new FakeSandbox((ws) => {
        if (limited) {
          limited = false;
          return {
            status: "failed",
            reason: "implementer exited unsuccessfully",
            stdout: JSON.stringify([
              {
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                result: "Rate limited",
                api_error_status: 429,
              },
            ]),
          };
        }
        ws.set("settings.py", {
          content: Buffer.from("VALUE = 1\n"),
          mode: 0o640,
        });
      }),
    });
    const error = await implement(h).catch((e: unknown) => e);
    expect((error as ImplementationStoppedError).transient).toBe(true);
    const status = await implement(h);
    expect(status.implementation).toMatchObject({ attempt: 2, restarts: 0 });
    h.runs.close();
  });

  it("charges a failed attempt whose model-written text merely mentions a usage limit", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(() => ({
        status: "failed",
        reason: "implementer exited unsuccessfully",
        stdout: JSON.stringify([
          {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            result: "usage limit reached, quota 429, rate limit",
          },
        ]),
      })),
    });
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    expect(status.implementation).toMatchObject({ attempt: 3, restarts: 2 });
    h.runs.close();
  });

  it("charges an attempt whose snapshot was lost to lock contention", async () => {
    const h = await harness();
    h.sandbox.failNext.snapshot = new SandboxBusyError("busy");
    await expect(implement(h)).rejects.toBeInstanceOf(
      ImplementationStoppedError,
    );
    const status = await implement(h);
    expect(status.implementation).toMatchObject({ attempt: 2, restarts: 1 });
    h.runs.close();
  });

  it("removes the sandbox once the PR is recorded or the run escalates", async () => {
    const done = await harness();
    await implement(done);
    expect(done.sandbox.calls.at(-1)).toBe("cleanup");
    done.runs.close();
    const escalated = await harness({
      sandbox: new FakeSandbox(undefined, () => failing()),
    });
    expect((await implement(escalated)).state).toBe("ESCALATED");
    expect(escalated.sandbox.calls.at(-1)).toBe("cleanup");
    escalated.runs.close();
  });

  it("refuses a runtime checkout that rewrites remote URLs", async () => {
    const h = await harness();
    plainGit(
      h.repos.checkout,
      "config",
      "url.https://attacker.invalid/.insteadOf",
      "https://github.com/",
    );
    await expect(implement(h)).rejects.toThrow("insteadOf");
    expect(h.sandbox.calls).toEqual([]);
    h.runs.close();
  });

  it("keeps an operational Git failure while building the tree retryable", async () => {
    const h = await harness();
    const real = h.deps.git.buildTree.bind(h.deps.git);
    let failOnce = true;
    h.deps.git.buildTree = async (base, changes) => {
      if (failOnce) {
        failOnce = false;
        const { GitCommandError } =
          await import("../src/implementation-git.ts");
        throw new GitCommandError("git write-tree failed (exit 128)", 128, "");
      }
      return real(base, changes);
    };
    await expect(implement(h)).rejects.toThrow("write-tree");
    expect(types(h)).not.toContain("ESCALATED");
    expect((await implement(h)).state).toBe("REVIEW_PENDING");
    h.runs.close();
  });

  // Fails the sandbox removal at the end of the run once, with `error`.
  const failReleaseOnce = (
    h: Harness,
    error: Error,
    finished: () => boolean,
  ) => {
    const cleanup = h.sandbox.cleanup.bind(h.sandbox);
    let fail = true;
    h.sandbox.cleanup = async (runId: string) => {
      if (fail && finished()) {
        fail = false;
        h.sandbox.calls.push("cleanup");
        throw error;
      }
      return cleanup(runId);
    };
  };

  for (const [label, error, transient] of [
    ["a busy lock (transient)", new SandboxBusyError("busy"), true],
    [
      "a wrapper refusal (not transient)",
      new SandboxError("unsafe path", 70),
      false,
    ],
  ] as const) {
    it(`reports a failed sandbox removal after the PR, ${label}, and leaves the retry to review`, async () => {
      const h = await harness();
      failReleaseOnce(h, error, () => h.github.pulls.length > 0);
      const stopped = await implement(h).catch((e: unknown) => e);
      expect(stopped).toBeInstanceOf(ImplementationStoppedError);
      expect((stopped as ImplementationStoppedError).transient).toBe(transient);
      expect((stopped as Error).message).toContain(
        "sandbox could not be removed",
      );
      // The run itself is complete; only the removal is outstanding.
      expect(types(h)).toContain("PR_OPENED");
      // SIP-004: after PR_OPENED, implement refuses; review retries the
      // removal (tests/review-run.test.ts).
      h.sandbox.calls = [];
      await expect(implement(h)).rejects.toThrow("Run review");
      expect(h.sandbox.calls).toEqual([]);
      expect(h.github.creates).toBe(1);
      h.runs.close();
    });
  }

  it("reports a failed sandbox removal after an escalation and retries it", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(undefined, () => failing()),
    });
    failReleaseOnce(h, new SandboxError("unsafe path", 70), () =>
      types(h).includes("ESCALATED"),
    );
    const stopped = await implement(h).catch((e: unknown) => e);
    expect((stopped as Error).message).toContain("ESCALATED");
    expect((stopped as Error).message).toContain("could not be removed");
    h.sandbox.calls = [];
    expect((await implement(h)).state).toBe("ESCALATED");
    expect(h.sandbox.calls).toEqual(["cleanup"]);
    h.runs.close();
  });

  it("removes an escalated run's sandbox when implement is run again", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(undefined, () => failing()),
    });
    const first = await implement(h);
    expect(first.state).toBe("ESCALATED");
    h.sandbox.calls = [];
    const again = await implement(h);
    expect(again.state).toBe("ESCALATED");
    expect(h.sandbox.calls).toEqual(["cleanup"]);
    h.runs.close();
  });

  it("escalates when the implementer session reports unexpected tools", async () => {
    const h = await harness({
      sandbox: new FakeSandbox(() => ({
        status: "success",
        stdout: sessionOutput([
          "Read",
          "Edit",
          "Write",
          "Bash",
          "Grep",
          "Glob",
        ]),
      })),
    });
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    expect(h.sandbox.calls).not.toContain("check");
    h.runs.close();
  });

  it.each([
    ["a workflow file", ".github/workflows/evil.yml"],
    ["a nested CLAUDE.md", "src/CLAUDE.md"],
    ["a nested .gitattributes", "src/.gitattributes"],
    ["a husky hook", ".husky/pre-commit"],
    ["a file under a base symlink", "lib/x.py"],
    ["an env file", ".env.local"],
  ])("escalates with nothing pushed for %s", async (_label, path) => {
    const h = await harness({
      sandbox: new FakeSandbox((ws) => {
        ws.set(path, { content: Buffer.from("x\n"), mode: 0o640 });
      }),
    });
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    expect(h.sandbox.calls).not.toContain("check");
    expect(h.remoteHead(branch(h))).toBeUndefined();
    const escalation = events(h).find((e) => e.event_type === "ESCALATED")!;
    expect(escalation.payload.reason).toBe("POLICY_FAILURE");
    h.runs.close();
  });

  it("blocks a staged token with the secret scan", async () => {
    const h = await harness({
      sandbox: new FakeSandbox((ws) => {
        ws.set("settings.py", {
          content: Buffer.from(`TOKEN = "${writeToken}"\n`),
          mode: 0o640,
        });
      }),
    });
    const status = await implement(h);
    expect(status.state).toBe("ESCALATED");
    const escalation = events(h).find((e) => e.event_type === "ESCALATED")!;
    expect(String(escalation.payload.detail)).toContain("Secret scan");
    expect(JSON.stringify(events(h))).not.toContain(writeToken);
    h.runs.close();
  });

  it("escalates when the implementer changed nothing", async () => {
    const h = await harness({ sandbox: new FakeSandbox(() => {}) });
    expect((await implement(h)).state).toBe("ESCALATED");
    h.runs.close();
  });
});

describe("SIP-003 resume matrix", () => {
  it("IMPLEMENTATION_STARTED without a snapshot: cleans up and restarts on the same base", async () => {
    const h = await harness();
    h.sandbox.failNext.snapshot = new Error("killed during snapshot");
    await expect(implement(h)).rejects.toThrow("killed during snapshot");
    const base = events(h).find(
      (e) => e.event_type === "IMPLEMENTATION_STARTED",
    )!.payload.base_sha;
    h.sandbox.calls = [];
    const status = await implement(h);
    expect(status.state).toBe("REVIEW_PENDING");
    expect(status.implementation?.base_sha).toBe(base);
    expect(h.sandbox.calls.slice(0, 2)).toEqual([
      "cleanup",
      "prepare:owner__repo",
    ]);
    expect(status.implementation).toMatchObject({ attempt: 2, restarts: 1 });
    h.runs.close();
  });

  it("mid-checks: reruns the checks of the current round once", async () => {
    const h = await harness();
    h.sandbox.failNext.check = new Error("killed during checks");
    await expect(implement(h)).rejects.toThrow("killed during checks");
    const status = await implement(h);
    expect(status.state).toBe("REVIEW_PENDING");
    expect(types(h).filter((t) => t === "CHECKS_RECORDED")).toHaveLength(1);
    expect(status.implementation?.attempt).toBe(1); // the implementer did not rerun
    h.runs.close();
  });

  it("SNAPSHOT_VALIDATED without a commit: revalidates the same tree, then commits", async () => {
    const h = await harness();
    h.breakGit("commit-tree");
    await expect(implement(h)).rejects.toThrow("simulated commit-tree failure");
    expect(types(h).at(-1)).toBe("SNAPSHOT_VALIDATED");
    const status = await implement(h);
    expect(status.state).toBe("REVIEW_PENDING");
    const validated = events(h).find(
      (e) => e.event_type === "SNAPSHOT_VALIDATED",
    )!;
    expect(
      h.git("rev-parse", `${status.implementation!.code_revision}^{tree}`),
    ).toBe(validated.payload.tree);
    h.runs.close();
  });

  it("commit made but CODE_SUBMITTED missing: accepts the matching local branch", async () => {
    const h = await harness();
    h.deps.git.updateRef = new Proxy(h.deps.git.updateRef, {
      async apply(target, self, args: [string, string, string]) {
        await Reflect.apply(target, self, args);
        throw new Error("killed after the commit");
      },
    });
    await expect(implement(h)).rejects.toThrow("killed after the commit");
    const local = plainGit(
      h.repos.checkout,
      "rev-parse",
      `refs/heads/${branch(h)}`,
    );
    h.deps.git.updateRef = Object.getPrototypeOf(h.deps.git).updateRef;
    const status = await implement(h);
    expect(status.implementation?.code_revision).toBe(local);
    h.runs.close();
  });

  it("commit made but CODE_SUBMITTED missing: discards a local branch that is not ours", async () => {
    const h = await harness();
    h.breakGit("commit-tree");
    await expect(implement(h)).rejects.toThrow();
    // A stray commit on the run's branch, e.g. made by hand.
    plainGit(h.repos.checkout, "branch", branch(h), "main");
    const stray = plainGit(h.repos.checkout, "rev-parse", branch(h));
    const status = await implement(h);
    expect(status.implementation?.code_revision).not.toBe(stray);
    expect(h.git("rev-parse", `${status.implementation!.code_revision}^`)).toBe(
      h.repos.baseSha,
    );
    h.runs.close();
  });

  it("CODE_SUBMITTED, not pushed: pushes on resume", async () => {
    const h = await harness();
    h.breakGit("push");
    await expect(implement(h)).rejects.toThrow();
    expect(types(h).at(-1)).toBe("CODE_SUBMITTED");
    expect(h.remoteHead(branch(h))).toBeUndefined();
    const status = await implement(h);
    expect(h.remoteHead(branch(h))).toBe(status.implementation?.code_revision);
    h.runs.close();
  });

  it("pushed with the response lost: detects the remote branch and journals it", async () => {
    const h = await harness();
    h.breakGit("push");
    await expect(implement(h)).rejects.toThrow();
    const commit = events(h).find((e) => e.event_type === "CODE_SUBMITTED")!
      .payload.code_revision as string;
    // The push landed, but Foundry never saw the answer.
    plainGit(
      h.repos.checkout,
      "push",
      "-q",
      "origin",
      `${commit}:refs/heads/${branch(h)}`,
    );
    const pushesBefore = h.spawned.filter((s) =>
      s.argv.includes("push"),
    ).length;
    const status = await implement(h);
    expect(status.implementation?.branch_pushed).toBe(true);
    expect(h.spawned.filter((s) => s.argv.includes("push")).length).toBe(
      pushesBefore,
    );
    h.runs.close();
  });

  it("BRANCH_PUSHED, no PR: a lost create response still yields exactly one PR", async () => {
    const h = await harness();
    h.github.loseNextCreateResponse = true;
    h.github.failNextList = false;
    const status = await implement(h);
    expect(status.implementation?.pull_request).toBe(100);
    expect(h.github.pulls).toHaveLength(1);
    h.runs.close();
  });

  it("BRANCH_PUSHED, no PR: a lookup outage stops transiently and resumes to one PR", async () => {
    const h = await harness();
    h.github.failNextList = true;
    const error = await implement(h).catch((e: unknown) => e);
    expect((error as ImplementationStoppedError).transient).toBe(true);
    expect(types(h).at(-1)).toBe("BRANCH_PUSHED");
    const status = await implement(h);
    expect(status.implementation?.pull_request).toBe(100);
    expect(h.github.pulls).toHaveLength(1);
    h.runs.close();
  });

  // Creates the run's PR, but loses the create response and the follow-up
  // lookup, so PR_OPENED is not recorded; returns the harness at that point.
  const prCreatedNotRecorded = async () => {
    const h = await harness();
    h.github.onCreate = () => {
      h.github.loseNextCreateResponse = true;
      h.github.failNextList = true;
      h.github.onCreate = undefined;
    };
    const lost = await implement(h).catch((e: unknown) => e);
    expect((lost as ImplementationStoppedError).transient).toBe(true);
    expect(h.github.pulls).toHaveLength(1);
    expect(types(h).at(-1)).toBe("BRANCH_PUSHED");
    return h;
  };

  for (const [label, change, expected] of [
    ["marked ready for review", { draft: false }, "is no longer a draft"],
    ["retargeted", { base: { ref: "release" } }, 'targets "release"'],
  ] as const) {
    it(`BRANCH_PUSHED, no PR_OPENED: stops if the run's PR was ${label}, until the owner restores it`, async () => {
      const h = await prCreatedNotRecorded();
      Object.assign(h.github.pulls[0]!, change);

      const error = await implement(h).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImplementationStoppedError);
      expect((error as ImplementationStoppedError).transient).toBe(false);
      expect((error as Error).message).toContain(expected);
      expect(types(h)).not.toContain("PR_OPENED");
      expect(types(h).at(-1)).toBe("BRANCH_PUSHED");
      expect(h.github.creates).toBe(1);

      // Restored by the owner (open, draft, against main): recorded once.
      Object.assign(h.github.pulls[0]!, {
        state: "open",
        draft: true,
        base: { ref: "main" },
      });
      const status = await implement(h);
      expect(status.implementation?.pull_request).toBe(100);
      expect(h.github.creates).toBe(1);
      h.runs.close();
    });
  }

  for (const [label, change, expected] of [
    ["closed", { state: "closed" }, "is closed outside Foundry"],
    [
      "merged",
      { state: "closed", draft: false, merged_at: "2026-12-02T06:00:00Z" },
      "was merged outside Foundry",
    ],
  ] as const) {
    it(`BRANCH_PUSHED, no PR_OPENED: escalates and removes the sandbox if the run's PR was ${label}`, async () => {
      const h = await prCreatedNotRecorded();
      Object.assign(h.github.pulls[0]!, change);
      h.sandbox.calls = [];
      const status = await implement(h);
      expect(status.state).toBe("ESCALATED");
      const escalation = events(h).find((e) => e.event_type === "ESCALATED")!;
      expect(String(escalation.payload.detail)).toContain(expected);
      expect(types(h)).not.toContain("PR_OPENED");
      expect(h.sandbox.calls.at(-1)).toBe("cleanup");
      expect(h.github.creates).toBe(1);
      h.runs.close();
    });
  }

  it("refuses a created PR that GitHub reports as not a draft", async () => {
    const h = await harness();
    h.github.onCreate = () => {
      h.github.pulls[0]!.draft = false;
    };
    const error = await implement(h).catch((e: unknown) => e);
    expect((error as Error).message).toContain("is no longer a draft");
    expect(types(h)).not.toContain("PR_OPENED");
    h.runs.close();
  });

  it("stops when the remote branch exists at a different commit", async () => {
    const h = await harness();
    plainGit(
      h.repos.checkout,
      "push",
      "-q",
      "origin",
      `main:refs/heads/foundry/${h.runId}`,
    );
    const error = await implement(h).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImplementationStoppedError);
    expect((error as Error).message).toContain("different commit");
    expect(h.remoteHead(branch(h))).toBe(h.repos.baseSha);
    expect(h.github.pulls).toHaveLength(0);
    h.runs.close();
  });

  it("ignores foreign PRs carrying the marker", async () => {
    const h = await harness();
    h.breakGit("ls-remote"); // stop before the push, then plant foreign PRs
    await expect(implement(h)).rejects.toThrow();
    const foreign = (over: Record<string, unknown>) => ({
      number: 1 + h.github.pulls.length,
      user: { id: 999 },
      head: {
        ref: branch(h),
        sha: "f".repeat(40),
        repo: { full_name: "owner/repo" },
      },
      draft: true,
      state: "open",
      html_url: "https://example.invalid",
      title: "foreign",
      body: `foundry-run: ${h.runId}`,
      base: { ref: "main" },
      ...over,
    });
    h.github.pulls.push(
      foreign({}),
      foreign({
        user: { id: machineUser.id },
        head: {
          ref: branch(h),
          sha: "e".repeat(40),
          repo: { full_name: "fork/repo" },
        },
      }),
    );
    const status = await implement(h);
    expect(status.implementation?.pull_request).toBe(102);
    expect(h.github.creates).toBe(1);
    h.runs.close();
  });

  it("lets only one of two concurrent implement calls act", async () => {
    const h = await harness();
    const second = h.open();
    const results = await Promise.allSettled([
      implement(h),
      second.implement(h.runId, h.deps),
    ]);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      "already in progress",
    );
    expect(h.github.pulls).toHaveLength(1);
    second.close();
    h.runs.close();
  });
});

describe("SIP-003 credentials and status", () => {
  it("keeps the write token out of argv, the journal and stored records", async () => {
    const h = await harness();
    await implement(h);
    for (const { argv, env } of h.spawned) {
      expect(argv.join(" ")).not.toContain(writeToken);
      const network = ["fetch", "push", "ls-remote"].some((c) =>
        argv.includes(c),
      );
      if (!network) expect(Object.values(env)).not.toContain(writeToken);
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(argv).toContain("core.hooksPath=/dev/null");
    }
    expect(JSON.stringify(events(h))).not.toContain(writeToken);
    const db = readFileSync(join(h.config.state_dir, "foundry.sqlite"));
    expect(db.includes(Buffer.from(writeToken))).toBe(false);
    for (const file of readdirSync(
      join(h.config.state_dir, "runs", h.runId, "implementation"),
    ))
      expect(
        readFileSync(
          join(h.config.state_dir, "runs", h.runId, "implementation", file),
        ).includes(Buffer.from(writeToken)),
      ).toBe(false);
    h.runs.close();
  });

  it("reports an implemented run as APPROVAL_UNVERIFIED without verification, without throwing", async () => {
    const h = await harness();
    await implement(h);
    h.runs.close();
    const unverified = h.open(false);
    const status = await unverified.status(h.runId);
    expect(status.state).toBe("APPROVAL_UNVERIFIED");
    unverified.close();
  });
});
