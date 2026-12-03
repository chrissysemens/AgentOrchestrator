import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkRefs } from "../src/ci-evidence.ts";
import type { CiEvidencePort } from "../src/ci-evidence.ts";
import { ImplementationStoppedError } from "../src/implementation-run.ts";
import { reviewMarker, validateOracleOutput } from "../src/oracle.ts";
import { ReviewPausedError } from "../src/review-run.ts";
import { parseTar } from "../src/sandbox-tar.ts";
import { SandboxBusyError } from "../src/sandbox.ts";
import {
  acceptOutput,
  FakeSandbox,
  harness,
  machineUser,
  oracleSession,
  writeToken,
} from "./implementation-fixture.ts";
import {
  inconclusiveOutput,
  payloads,
  rejectOutput,
  reviewHarness,
  verdicts,
} from "./review-fixture.ts";
import type { ReviewHarness } from "./review-fixture.ts";

// Each test drives real Git through several commands.
vi.setConfig({ testTimeout: 60_000 });

const root = join(import.meta.dirname, "..");
const realSession = JSON.parse(
  readFileSync(
    join(root, "tests/fixtures/claude-2.1.333-oracle-session.json"),
    "utf8",
  ),
) as { messages: Record<string, unknown>[] };

/** The real 2.1.333 Oracle session (StructuredOutput included), with an output. */
const realOracleSession = (output: unknown) => {
  const messages = structuredClone(realSession.messages);
  messages[1]!.structured_output = output;
  return JSON.stringify(messages);
};

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the command to stop");
    },
    (error: unknown) => error,
  );

/** Events after the SIP-003 part of the run (up to PR_OPENED). */
const reviewEvents = (h: ReviewHarness) => {
  const types = h.types();
  return types.slice(types.indexOf("PR_OPENED") + 1);
};

const oracleFiles = (h: ReviewHarness) => {
  const directory = join(h.config.state_dir, "runs", h.runId, "oracle");
  return existsSync(directory) ? readdirSync(directory) : [];
};

const reviewComments = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-review: "));
const notices = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-escalation: "));

describe("SIP-004 review: the accept path", () => {
  it("records CI, prepares the review, runs the Oracle (real 2.1.333 tool set), publishes the ACCEPT and hands off on the owner's comment", async () => {
    const h = await reviewHarness({
      review: () => ({
        status: "success",
        stdout: realOracleSession(acceptOutput),
      }),
    });
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(reviewEvents(h)).toEqual([
      "CI_RECORDED",
      "REVIEW_PREPARED",
      "ORACLE_ATTEMPT_STARTED",
      "ORACLE_ATTEMPT_FINISHED",
      "ORACLE_REVIEWED",
      "REVIEW_PUBLISHED",
    ]);
    const reviewed = h
      .events()
      .find((e) => e.event_type === "ORACLE_REVIEWED")!;
    expect(reviewed.actor).toBe("oracle:claude-code:foundry-oracle");
    expect(reviewed.payload.session_id).toBe(
      "2a3249cb-41dd-416f-9710-cfd48804b3f8",
    );
    for (const event of h.events().slice(-6))
      if (event.event_type !== "ORACLE_REVIEWED")
        expect(event.actor).toMatch(/^agent:/);
    // The wrapper lifecycle: cleanup-review, prepare-review, review, cleanup-review.
    expect(h.sandbox.calls.slice(-4)).toEqual([
      "cleanup-review",
      "prepare-review:owner__repo",
      "review",
      "cleanup-review",
    ]);
    expect(h.sandbox.hasReviewCopy(h.runId)).toBe(false);
    // Published once, by the machine user, marker first, SHA second.
    const [comment] = reviewComments(h);
    expect(comment!.user.id).toBe(machineUser.id);
    const review = reviewed.payload.review as { review_id: string };
    expect(comment!.body.split("\n")[0]).toBe(reviewMarker(review.review_id));
    expect(comment!.body.split("\n")[1]).toBe(
      `Commit: ${result.status.implementation!.code_revision}`,
    );
    expect(result.next).toContain(
      `ACCEPT run ${h.runId} commit ${result.status.implementation!.code_revision} review ${review.review_id}`,
    );
    expect(result.status.implementation!.review).toMatchObject({
      ci: "passed",
      latest_verdict: "ACCEPT",
      repairs_used: 0,
      pull_request: { state: "open", draft: true },
    });

    const accept = await h.postAccept();
    const accepted = await h.accept({ commentId: accept.id });
    expect(accepted.status.state).toBe("HANDED_OFF");
    const human = h.events().find((e) => e.event_type === "HUMAN_ACCEPTED")!;
    expect(human.actor).toBe(`human:${accept.user.id}`);
    expect(human.payload).toMatchObject({
      comment_id: accept.id,
      pr_state: "open",
      code_revision: result.status.implementation!.code_revision,
    });
    // Foundry never merges or takes the PR out of draft.
    expect(h.pr().draft).toBe(true);
    expect(h.github.calls.filter((c) => c.startsWith("POST"))).toEqual([
      "POST /repos/owner/repo/pulls",
      "POST /repos/owner/repo/issues/100/comments",
    ]);
    // review after handoff only reports.
    const again = await h.review();
    expect(again.status.state).toBe("HANDED_OFF");
    h.runs.close();
  });

  it("escalates an INCONCLUSIVE verdict with the review published and no notice", async () => {
    const h = await reviewHarness({ review: verdicts(inconclusiveOutput) });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(reviewComments(h)).toHaveLength(1);
    expect(notices(h)).toHaveLength(0);
    h.runs.close();
  });
});

describe("SIP-004 review: CI evidence", () => {
  it("records CI_WAIT_EXPIRED and stops with a transient error while checks are pending, then escalates on the 6th", async () => {
    const h = await reviewHarness();
    h.github.ciDefault = "pending";
    for (let wait = 1; wait <= 5; wait++) {
      const error = await failure(h.review());
      expect(error).toBeInstanceOf(ImplementationStoppedError);
      expect((error as ImplementationStoppedError).transient).toBe(true);
      expect((error as Error).message).toContain(`wait ${wait} of 6`);
    }
    expect(payloads(h, "CI_WAIT_EXPIRED")).toHaveLength(5);
    expect(payloads(h, "CI_RECORDED")).toHaveLength(0);
    const sixth = await h.review();
    expect(sixth.status.state).toBe("ESCALATED");
    expect(payloads(h, "ESCALATED")[0]!.detail).toBe(
      "required CI never completed",
    );
    expect(notices(h)).toHaveLength(1);
    expect(payloads(h, "NOTICE_PUBLISHED")).toHaveLength(1);
    h.runs.close();
  });

  it("treats mergeable: null as pending and escalates on mergeable: false", async () => {
    const pending = await reviewHarness();
    pending.pr().mergeable = null;
    const error = await failure(pending.review());
    expect((error as ImplementationStoppedError).transient).toBe(true);
    expect(payloads(pending, "CI_WAIT_EXPIRED")).toHaveLength(1);
    pending.pr().mergeable = true;
    expect((await pending.review()).status.state).toBe("ACCEPTED");
    pending.runs.close();

    const conflicted = await reviewHarness();
    conflicted.pr().mergeable = false;
    const result = await conflicted.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(conflicted, "ESCALATED")[0]!.detail).toBe(
      "PR has merge conflicts with the base branch",
    );
    expect(notices(conflicted)).toHaveLength(1);
    expect(payloads(conflicted, "CI_RECORDED")).toHaveLength(0);
    conflicted.runs.close();
  });

  it("refuses to read CI when a workflow fails the audit, recording nothing", async () => {
    const h = await reviewHarness();
    h.github.workflows[".github/workflows/deploy.yml"] =
      "on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n";
    const error = await failure(h.review());
    expect((error as ImplementationStoppedError).transient).toBe(false);
    expect((error as Error).message).toContain("Workflow audit refused");
    expect(reviewEvents(h)).toEqual([]);
    h.runs.close();
  });

  it("goes on to the Oracle with failed CI by default (CI_PROCEED by the runtime), with the failed steps and stored log tail in the prompt", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    h.github.ciDefault = "failure";
    h.github.failedLog = "Run npm test\nFAIL test_settings: VALUE missing\n";
    h.sandbox.reviewScript = (_ws, _prompt, call) => {
      if (call === 0) h.github.ciDefault = "success";
      return {
        status: "success",
        stdout: oracleSession(call === 0 ? rejectOutput : acceptOutput),
      };
    };
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    const ci = payloads(h, "CI_RECORDED")[0]!;
    expect(ci.passed).toBe(false);
    const results = ci.results as {
      failed_steps: string[];
      log_tail_sha256: string;
    }[];
    expect(results[0]!.failed_steps).toEqual(["npm test"]);
    // Stored immutably by digest, 0600.
    const log = join(
      h.config.state_dir,
      "runs",
      h.runId,
      "ci",
      `${results[0]!.log_tail_sha256}.log`,
    );
    expect(readFileSync(log, "utf8")).toContain("VALUE missing");
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(payloads(h, "CI_PROCEED")).toHaveLength(1);
    expect(h.sandbox.reviewPrompts[0]).toContain("VALUE missing");
    // The repair implementer gets the same evidence as task data.
    const repairPrompt = h.sandbox.prompts.find((p) =>
      p.includes("Repair 1 of"),
    )!;
    expect(repairPrompt).toContain("VALUE missing");
    expect(repairPrompt).toContain("Document VALUE in settings.py.");
    h.runs.close();
  });

  it("escalates a model ACCEPT while CI failed, without a review record", async () => {
    const h = await reviewHarness({ review: verdicts(acceptOutput) });
    h.github.ciDefault = "failure";
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "ORACLE_REVIEWED")).toHaveLength(0);
    const detail = String(payloads(h, "ESCALATED")[0]!.detail);
    expect(detail).toContain(
      "Oracle accepted while required checks were not passing",
    );
    expect(detail).toContain(
      String(payloads(h, "ORACLE_ATTEMPT_FINISHED")[0]!.output_sha256),
    );
    expect(reviewComments(h)).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
    expect(notices(h)[0]!.body).not.toContain(acceptOutput.summary);
    h.runs.close();
  });

  it("pauses on failed CI with exit 5 when configured; --reread-ci supersedes, --proceed continues", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
      settings: { pause_on_ci_failure: true },
    });
    h.github.ciDefault = "failure";
    expect(await failure(h.review())).toBeInstanceOf(ReviewPausedError);
    expect(payloads(h, "ORACLE_ATTEMPT_STARTED")).toHaveLength(0);
    // Still failing: re-read records a superseding CI_RECORDED and pauses again.
    expect(await failure(h.review({ rereadCi: true }))).toBeInstanceOf(
      ReviewPausedError,
    );
    expect(payloads(h, "CI_RECORDED").map((p) => p.supersedes)).toEqual([
      undefined,
      true,
    ]);
    // --proceed records CI_PROCEED and lets the Oracle review the failure.
    h.sandbox.reviewScript = (_ws, _prompt, call) => {
      if (call === 0) h.github.ciDefault = "success";
      return {
        status: "success",
        stdout: oracleSession(call === 0 ? rejectOutput : acceptOutput),
      };
    };
    const result = await h.review({ proceed: true });
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "CI_PROCEED")).toHaveLength(1);
    // --reread-ci is refused once an Oracle attempt has started.
    await expect(h.review({ rereadCi: true })).rejects.toThrow(
      "--reread-ci needs CI evidence",
    );
    h.runs.close();
  });

  it("re-reads flaky CI that has since passed, and refuses --reread-ci after an Oracle attempt", async () => {
    const h = await reviewHarness({ settings: { pause_on_ci_failure: true } });
    h.github.ciDefault = "failure";
    await failure(h.review());
    h.github.ciDefault = "success"; // the owner re-ran the flaky workflow
    const result = await h.review({ rereadCi: true });
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "CI_RECORDED").map((p) => p.passed)).toEqual([
      false,
      true,
    ]);
    expect(payloads(h, "CI_PROCEED")).toHaveLength(0);
    h.runs.close();

    const started = await reviewHarness({
      review: verdicts(rejectOutput),
      settings: { pause_on_ci_failure: true },
    });
    started.github.ciDefault = "failure";
    await failure(started.review());
    // A busy lock at the review call stops after ORACLE_ATTEMPT_STARTED.
    started.sandbox.failNext.review = new SandboxBusyError("busy");
    await failure(started.review({ proceed: true }));
    expect(payloads(started, "ORACLE_ATTEMPT_STARTED")).toHaveLength(1);
    await expect(started.review({ rereadCi: true })).rejects.toThrow(
      "an Oracle attempt has started",
    );
    started.runs.close();
  });
});

describe("SIP-004 review: Oracle outcomes, in order", () => {
  it("1. a credential in the output: the attempt fails, nothing is stored or retried, and the run escalates with a notice", async () => {
    const h = await reviewHarness({ review: () => ({ status: "credential" }) });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")).toEqual([
      expect.objectContaining({ exit_status: "failed" }),
    ]);
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")[0]!.output_sha256).toBe(
      undefined,
    );
    expect(h.sandbox.reviewPrompts).toHaveLength(1);
    expect(oracleFiles(h)).toEqual([]);
    expect(payloads(h, "ESCALATED")[0]).toMatchObject({
      reason: "POLICY_FAILURE",
    });
    expect(notices(h)).toHaveLength(1);
    expect(h.sandbox.hasReviewCopy(h.runId)).toBe(false);
    h.runs.close();
  });

  it("2-3. stores the raw output first, then charges a session with the wrong tools or invalid output", async () => {
    const outputs = [
      oracleSession(acceptOutput, undefined, ["Glob", "Grep", "Read", "Bash"]),
      oracleSession({ verdict: "REJECT", findings: [], summary: "No." }),
      oracleSession(acceptOutput),
    ];
    const h = await reviewHarness({
      review: (_ws, _prompt, call) => ({
        status: "success",
        stdout: outputs[call]!,
      }),
    });
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    const finished = payloads(h, "ORACLE_ATTEMPT_FINISHED");
    expect(finished.map((p) => p.exit_status)).toEqual([
      "failed",
      "failed",
      "success",
    ]);
    // Every output is kept, 0600, under its digest.
    for (const p of finished) {
      const file = join(
        h.config.state_dir,
        "runs",
        h.runId,
        "oracle",
        `${String(p.output_sha256)}.json`,
      );
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(oracleFiles(h)).toHaveLength(3);
    expect(finished[2]!.session_id).toMatch(/^0{8}-/);
    h.runs.close();
  });

  it("charges output whose comment, with the real CI references of many long check names, would not fit", async () => {
    // 60 more checks with 200-character names, none of which has a job:
    // each reference carries its percent-encoded name, so the references
    // alone exceed what the model-only budget leaves free.
    const longNames = Array.from(
      { length: 60 },
      (_, i) => `${String(i).padStart(2, "0")} ${"é".repeat(197)}`,
    );
    const h = await reviewHarness({ review: verdicts(rejectOutput) });
    const real = h.reviewDeps().ci;
    const wrappedCi: CiEvidencePort = {
      read: async (input) => {
        const result = await real.read(input);
        if (result.status !== "decided") return result;
        const runUrl = result.evidence.results[0]!.html_url;
        const missing = longNames.map((name) => ({
          ...result.evidence.results[0]!,
          name,
          check_run_id: null,
          conclusion: "missing_job",
          html_url: runUrl,
        }));
        const results = [...result.evidence.results, ...missing];
        return {
          ...result,
          evidence: {
            ...result.evidence,
            passed: false,
            results,
            refs: checkRefs(results),
          },
        };
      },
    };
    const result = await h.runs.review(h.runId, {
      ...h.reviewDeps(),
      ci: wrappedCi,
    });
    const recorded = payloads(h, "CI_RECORDED")[0]!;
    expect(recorded.passed).toBe(false);
    expect((recorded.refs as string[]).join("").length).toBeGreaterThan(65_000);
    // The model output is small: it passes the model-only budget.
    validateOracleOutput(rejectOutput);
    expect(
      payloads(h, "ORACLE_ATTEMPT_FINISHED").map((p) => p.exit_status),
    ).toEqual(["failed", "failed", "failed"]);
    expect(payloads(h, "ORACLE_REVIEWED")).toHaveLength(0);
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "ESCALATED")[0]).toMatchObject({
      reason: "PROVIDER_FAILURE",
    });
    expect(
      h.github.comments.filter((c) => c.body.startsWith("foundry-review: ")),
    ).toHaveLength(0);
    h.runs.close();
  });

  it("escalates PROVIDER_FAILURE once the attempt budget is spent, counting crashed attempts", async () => {
    const h = await reviewHarness({
      review: () => ({
        status: "success",
        stdout: oracleSession({
          verdict: "ACCEPT",
          findings: [],
          summary: " ",
        }),
      }),
    });
    // The first attempt crashes inside the review call (left open).
    h.sandbox.failNext.review = new Error("killed");
    await expect(h.review()).rejects.toThrow("killed");
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")).toHaveLength(0);
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(
      payloads(h, "ORACLE_ATTEMPT_FINISHED").map((p) => p.exit_status),
    ).toEqual(["failed", "failed", "failed"]);
    expect(payloads(h, "ESCALATED")[0]).toMatchObject({
      reason: "PROVIDER_FAILURE",
    });
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("does not charge a usage limit: exit 4, then the next attempt runs with the full budget", async () => {
    const limited = JSON.stringify([
      {
        type: "result",
        subtype: "error",
        is_error: true,
        api_error_status: 429,
      },
    ]);
    const h = await reviewHarness({
      review: (_ws, _prompt, call) =>
        call === 0
          ? { status: "failed", reason: "exit 1", stdout: limited }
          : { status: "success", stdout: oracleSession(acceptOutput) },
    });
    const error = await failure(h.review());
    expect((error as ImplementationStoppedError).transient).toBe(true);
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")[0]!.exit_status).toBe(
      "transient",
    );
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    h.runs.close();
  });

  it("rebuilds the review from the stored output after a crash, without a new attempt", async () => {
    const h = await reviewHarness();
    let crash = true;
    const deps = h.reviewDeps();
    deps.now = () => {
      if (crash) {
        crash = false;
        throw new Error("crashed after the attempt");
      }
      return new Date();
    };
    await expect(h.runs.review(h.runId, deps)).rejects.toThrow("crashed");
    expect(reviewEvents(h).at(-1)).toBe("ORACLE_ATTEMPT_FINISHED");
    const reviews = h.sandbox.reviewPrompts.length;
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(h.sandbox.reviewPrompts).toHaveLength(reviews);
    expect(payloads(h, "ORACLE_ATTEMPT_STARTED")).toHaveLength(1);
    h.runs.close();
  });

  it("escalates a diff over 400 KB without any Oracle attempt or review", async () => {
    const h = await reviewHarness({
      implement: (ws) => {
        ws.set("data.py", {
          content: Buffer.from("x = 1\n".repeat(80_000)),
          mode: 0o644,
        });
      },
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "diff too large for automated review",
    );
    expect(payloads(h, "ORACLE_ATTEMPT_STARTED")).toHaveLength(0);
    expect(payloads(h, "ORACLE_REVIEWED")).toHaveLength(0);
    expect(h.sandbox.reviewPrompts).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("fails the attempt when prepare-review reports a digest other than REVIEW_PREPARED's", async () => {
    const h = await reviewHarness();
    h.sandbox.corruptNextDigest = true;
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(
      payloads(h, "ORACLE_ATTEMPT_FINISHED").map((p) => p.exit_status),
    ).toEqual(["failed", "success"]);
    expect(h.sandbox.reviewPrompts).toHaveLength(1);
    h.runs.close();
  });

  it("charges an Oracle session that reuses an implementer session", async () => {
    let implementerSession = "";
    const h = await reviewHarness();
    implementerSession = String(
      payloads(h, "IMPLEMENTER_ATTEMPT_FINISHED")[0]!.session_id,
    );
    h.sandbox.reviewScript = (_ws, _prompt, call) => ({
      status: "success",
      stdout: oracleSession(
        acceptOutput,
        call === 0 ? implementerSession : undefined,
      ),
    });
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")[0]!.exit_status).toBe(
      "failed",
    );
    h.runs.close();
  });
});

describe("SIP-004 review: credentials", () => {
  it("keeps every token out of the Oracle's prompt, argv, export, stored output and the journal", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    // A failed job's log that leaks the token is withheld by the scan.
    h.github.ciDefault = "failure";
    h.github.failedLog = `token=${writeToken}\nFAIL\n`;
    const exports: Buffer[] = [];
    const prepare = h.sandbox.prepareReview.bind(h.sandbox);
    h.sandbox.prepareReview = async (runId, slug, archive) => {
      exports.push(archive);
      return prepare(runId, slug, archive);
    };
    h.sandbox.reviewScript = (_ws, _prompt, call) => {
      if (call === 0) h.github.ciDefault = "success";
      return {
        status: "success",
        stdout: oracleSession(call === 0 ? rejectOutput : acceptOutput),
      };
    };
    expect((await h.review()).status.state).toBe("ACCEPTED");
    for (const prompt of [...h.sandbox.reviewPrompts, ...h.sandbox.prompts])
      expect(prompt).not.toContain(writeToken);
    expect(h.sandbox.reviewPrompts[0]).toContain("log tail withheld");
    for (const archive of exports)
      for (const entry of parseTar(archive))
        if (entry.type === "file")
          expect(entry.content.toString("utf8")).not.toContain(writeToken);
    for (const spawned of h.spawned) {
      expect(spawned.argv.join(" ")).not.toContain(writeToken);
    }
    expect(JSON.stringify(h.events())).not.toContain(writeToken);
    const ciDir = join(h.config.state_dir, "runs", h.runId, "ci");
    for (const file of readdirSync(ciDir))
      expect(readFileSync(join(ciDir, file), "utf8")).not.toContain(writeToken);
    h.runs.close();
  });
});

describe("SIP-004 implementer sessions (dispatch_version 2)", () => {
  it("starts new runs at dispatch_version 2 and records each implementer session_id", async () => {
    const h = await reviewHarness();
    expect(payloads(h, "IMPLEMENTATION_STARTED")[0]!.dispatch_version).toBe(2);
    const finished = payloads(h, "IMPLEMENTER_ATTEMPT_FINISHED")[0]!;
    expect(finished).toMatchObject({ exit_status: "success", repair_index: 0 });
    expect(finished.session_id).toMatch(/^0{8}-/);
    h.runs.close();
  });

  it("escalates a successful implementer attempt that reports no session_id", async () => {
    const noSession = JSON.stringify([
      {
        type: "system",
        subtype: "init",
        tools: ["Read", "Grep", "Glob", "Edit", "Write"],
        mcp_servers: [],
        plugins: [],
      },
      { type: "result", subtype: "success", is_error: false, result: "Done" },
    ]);
    const h = await harness({
      sandbox: new FakeSandbox((ws) => {
        ws.set("settings.py", { content: Buffer.from("V = 1\n"), mode: 0o644 });
        return { status: "success", stdout: noSession };
      }),
    });
    const status = await h.runs.implement(h.runId, h.deps);
    expect(status.state).toBe("ESCALATED");
    h.runs.close();
  });
});
