import { describe, expect, it, vi } from "vitest";
import {
  ImplementationStoppedError,
  runImplementation,
} from "../src/implementation-run.ts";
import type { ImplementationContext } from "../src/implementation-run.ts";
import { listingSince } from "../src/review-publication.ts";
import { headPropagationWindowMs, runReview } from "../src/review-run.ts";
import type { ReviewDependencies } from "../src/review-run.ts";
import type { RunRecord } from "../src/planning-store.ts";
import { acceptOutput, harness, plainGit } from "./implementation-fixture.ts";
import {
  payloads,
  rejectOutput,
  reviewHarness,
  verdicts,
} from "./review-fixture.ts";
import type { ReviewHarness } from "./review-fixture.ts";

// Each test drives real Git through several commands.
vi.setConfig({ testTimeout: 60_000 });

/**
 * Review findings on SIP-004 r1's implementation: crash windows between two
 * journal appends, head propagation, conflicts after CI, the record-time
 * audit, comment publication limits and notice wording, and SIP-003
 * (dispatch_version 1) resume behaviour.
 */

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the command to stop");
    },
    (error: unknown) => error,
  );

const notices = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-escalation: "));
const reviewComments = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-review: "));

/** The run's dispatch context, as `review` builds it. */
async function dispatchContext(
  h: Pick<ReviewHarness, "runs" | "runId">,
): Promise<ImplementationContext> {
  const run = (await h.runs.status(h.runId)).run;
  return (
    h.runs as unknown as {
      dispatchContext(run: RunRecord): ImplementationContext;
    }
  ).dispatchContext(run);
}

/**
 * A context that "crashes" once: right after appending `after`, or right
 * before appending `before` (the event is then not written).
 */
async function crashingContext(
  h: ReviewHarness,
  crash: { after?: string; before?: string },
): Promise<ImplementationContext> {
  const ctx = await dispatchContext(h);
  let fired = false;
  return {
    ...ctx,
    append: async (type, payload, actor) => {
      if (!fired && type === crash.before) {
        fired = true;
        throw new Error(`crashed before ${type}`);
      }
      const state = await ctx.append(type, payload, actor);
      if (!fired && type === crash.after) {
        fired = true;
        throw new Error(`crashed after ${type}`);
      }
      return state;
    },
  };
}

describe("crash windows between two journal appends", () => {
  it("P1: escalates without polling again after a crash between the 6th CI_WAIT_EXPIRED and ESCALATED", async () => {
    const h = await reviewHarness();
    h.github.ciDefault = "pending";
    for (let wait = 1; wait <= 5; wait++) await failure(h.review());
    const ctx = await crashingContext(h, { after: "CI_WAIT_EXPIRED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed after CI_WAIT_EXPIRED",
    );
    expect(payloads(h, "CI_WAIT_EXPIRED")).toHaveLength(6);
    expect(h.types().at(-1)).toBe("CI_WAIT_EXPIRED");
    const reads = h.github.calls.length;
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "ESCALATED")[0]!.detail).toBe(
      "required CI never completed",
    );
    expect(payloads(h, "CI_WAIT_EXPIRED")).toHaveLength(6);
    // No CI read after the crash: only the PR check and the notice.
    expect(
      h.github.calls.slice(reads).filter((c) => c.includes("/actions/runs")),
    ).toEqual([]);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("P2: escalates, never retries, after a crash between a credential failure and ESCALATED", async () => {
    const h = await reviewHarness({
      review: () => ({ status: "credential" }),
    });
    const ctx = await crashingContext(h, { after: "ORACLE_ATTEMPT_FINISHED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed after ORACLE_ATTEMPT_FINISHED",
    );
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")).toEqual([
      expect.objectContaining({ exit_status: "failed", failure: "credential" }),
    ]);
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    // One attempt only: the Oracle never ran again.
    expect(payloads(h, "ORACLE_ATTEMPT_STARTED")).toHaveLength(1);
    expect(h.sandbox.reviewPrompts).toHaveLength(1);
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "credential in Oracle output",
    );
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("P2: escalates as a credential leak after a crash between the wrapper's exit 66 and ORACLE_ATTEMPT_FINISHED", async () => {
    // The wrapper records the match durably and answers every later review
    // of the run with exit 66 without starting a session; the fake does the
    // same.
    const h = await reviewHarness({
      review: () => ({ status: "credential" }),
    });
    const ctx = await crashingContext(h, {
      before: "ORACLE_ATTEMPT_FINISHED",
    });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed before ORACLE_ATTEMPT_FINISHED",
    );
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")).toEqual([]);
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "credential in Oracle output",
    );
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED").at(-1)).toEqual(
      expect.objectContaining({ exit_status: "failed", failure: "credential" }),
    );
    expect(payloads(h, "ORACLE_REVIEWED")).toEqual([]);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });
});

describe("a crash after a credential match on the last charged attempt", () => {
  it("escalates as a credential leak (POLICY_FAILURE), not as attempts exhausted, and never starts another session", async () => {
    // Two ordinary failures use the restarts; the third attempt matches.
    const h = await reviewHarness({
      review: (_copy, _prompt, call) =>
        call < 2
          ? { status: "failed", reason: "Oracle exited unsuccessfully" }
          : { status: "credential" },
    });
    let finished = 0;
    const ctx = await dispatchContext(h);
    const crashing: ImplementationContext = {
      ...ctx,
      append: async (type, payload, actor) => {
        if (type === "ORACLE_ATTEMPT_FINISHED" && ++finished === 3)
          throw new Error("crashed before the third ORACLE_ATTEMPT_FINISHED");
        return ctx.append(type, payload, actor);
      },
    };
    await expect(runReview(crashing, h.reviewDeps())).rejects.toThrow(
      "crashed before the third ORACLE_ATTEMPT_FINISHED",
    );
    expect(payloads(h, "ORACLE_ATTEMPT_STARTED")).toHaveLength(3);
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")).toHaveLength(2);
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "ESCALATED")).toEqual([
      expect.objectContaining({
        reason: "POLICY_FAILURE",
        detail: expect.stringContaining("credential in Oracle output"),
      }),
    ]);
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED").at(-1)).toEqual(
      expect.objectContaining({ exit_status: "failed", failure: "credential" }),
    );
    // No attempt after the crash, so no session.
    expect(payloads(h, "ORACLE_ATTEMPT_STARTED")).toHaveLength(3);
    expect(h.sandbox.reviewPrompts).toHaveLength(3);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("stops without closing the attempt when it cannot tell whether a match was recorded", async () => {
    const h = await reviewHarness();
    const ctx = await crashingContext(h, { after: "ORACLE_ATTEMPT_STARTED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed after ORACLE_ATTEMPT_STARTED",
    );
    h.sandbox.failNext["credential-recorded"] = new Error("EACCES");
    await expect(h.review()).rejects.toThrow("EACCES");
    expect(payloads(h, "ORACLE_ATTEMPT_FINISHED")).toEqual([]);
    expect((await h.review()).status.state).toBe("ACCEPTED");
    h.runs.close();
  });
});

describe("mergeable: false only while waiting for CI", () => {
  it("P3: does not escalate a conflict once CI is recorded for the head", async () => {
    const h = await reviewHarness();
    const ctx = await crashingContext(h, { after: "CI_RECORDED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed after CI_RECORDED",
    );
    h.pr().mergeable = false;
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "ESCALATED")).toHaveLength(0);
    h.runs.close();
  });

  it("P3: does not escalate a conflict during the Oracle stage", async () => {
    const h = await reviewHarness();
    const ctx = await crashingContext(h, { after: "ORACLE_ATTEMPT_STARTED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed after ORACLE_ATTEMPT_STARTED",
    );
    h.pr().mergeable = false;
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "ESCALATED")).toHaveLength(0);
    h.runs.close();
  });
});

describe("GitHub still showing the previous head after a repair push", () => {
  it("P6: is transient (exit 4) within 10 minutes of BRANCH_PUSHED, then stops for the owner (exit 1)", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    const ctx = await crashingContext(h, { after: "BRANCH_PUSHED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed after BRANCH_PUSHED",
    );
    const pushed = h.events().filter((e) => e.event_type === "BRANCH_PUSHED");
    const repairPush = pushed.at(-1)!;
    h.pr().head_override = String(repairPush.payload.previous_head);
    const pushedAt = Date.parse(repairPush.timestamp);
    const at = (ms: number): ReviewDependencies => ({
      ...h.reviewDeps(),
      now: () => new Date(pushedAt + ms),
    });
    const early = await failure(h.runs.review(h.runId, at(5 * 60_000)));
    expect((early as ImplementationStoppedError).transient).toBe(true);
    expect((early as Error).message).toContain("run review again shortly");
    const late = await failure(
      h.runs.review(h.runId, at(headPropagationWindowMs + 60_000)),
    );
    expect(late).toBeInstanceOf(ImplementationStoppedError);
    expect((late as ImplementationStoppedError).transient).toBe(false);
    expect((late as Error).message).toContain("more than 10 minutes");
    expect(h.types().at(-1)).toBe("BRANCH_PUSHED");
    // Once GitHub shows the pushed head, review carries on.
    delete h.pr().head_override;
    expect((await h.review()).status.state).toBe("ACCEPTED");
    h.runs.close();
  });
});

describe("the workflow audit at record time", () => {
  /** Dependencies whose CI wait moves the base tip, then lets CI pass. */
  function movingTip(h: ReviewHarness, onWait: () => void): ReviewDependencies {
    let clock = 0;
    return {
      ...h.reviewDeps(),
      ciPoll: {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          onWait();
        },
      },
    };
  }

  it("C4: audits a base tip that moved during the wait and records it as the tip audited at record time", async () => {
    const h = await reviewHarness();
    h.github.ciDefault = "pending";
    const status = await h.runs.status(h.runId);
    const candidate = status.implementation!.code_revision!;
    const deps = movingTip(h, () => {
      // main moves (fast-forward to another commit) while CI runs.
      plainGit(
        h.repos.checkout,
        "push",
        "-q",
        "--no-verify",
        h.repos.remote,
        `${candidate}:refs/heads/main`,
      );
      h.github.ciDefault = "success";
    });
    const result = await h.runs.review(h.runId, deps);
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "CI_RECORDED")[0]!.base_tip).toBe(candidate);
    expect(
      h.github.calls.some((c) =>
        c.includes(`/contents/.github/workflows?ref=${candidate}`),
      ),
    ).toBe(true);
    h.runs.close();
  });

  it("C4: refuses to record CI when the moved base tip fails the audit", async () => {
    const h = await reviewHarness();
    h.github.ciDefault = "pending";
    const deps = movingTip(h, () => {
      h.github.workflows[".github/workflows/deploy.yml"] =
        "on: push\njobs: {}\n";
      h.github.ciDefault = "success";
    });
    const error = await failure(h.runs.review(h.runId, deps));
    expect((error as ImplementationStoppedError).transient).toBe(false);
    expect((error as Error).message).toContain("Workflow audit refused");
    expect(payloads(h, "CI_RECORDED")).toHaveLength(0);
    h.runs.close();
  });
});

describe("publishing reviews and notices", () => {
  it("S3: escalates with a notice when GitHub refuses the review comment (422), instead of failing on every run", async () => {
    const h = await reviewHarness();
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "POST",
      status: 422,
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "REVIEW_PUBLISHED")).toHaveLength(0);
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "could not be posted",
    );
    const [notice] = notices(h);
    expect(notice!.body).toContain("after the Oracle accepted commit");
    expect(notice!.body).toContain("could not be posted on the PR");
    // A later run neither posts the review again nor a second notice.
    const posts = h.github.calls.filter((c) => c.startsWith("POST")).length;
    expect((await h.review()).status.state).toBe("ESCALATED");
    expect(h.github.calls.filter((c) => c.startsWith("POST"))).toHaveLength(
      posts,
    );
    h.runs.close();
  });

  it("N4: stops with exit 1 and tells the owner what to do when the PR's recent comments exceed the page cap", async () => {
    const h = await reviewHarness();
    // Publishing stops on an outage: the run is ACCEPTED, its review unposted.
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "GET",
      status: 502,
    });
    await failure(h.review());
    for (let i = 0; i < 1001; i++) h.github.addComment(`comment ${i}`);
    const posts = h.github.calls.filter((c) => c.startsWith("POST")).length;
    const error = await failure(h.review());
    expect(error).toBeInstanceOf(ImplementationStoppedError);
    expect((error as ImplementationStoppedError).transient).toBe(false);
    expect((error as Error).message).toContain("nothing was posted");
    expect((error as Error).message).toContain(
      "Delete the comments on PR #100 that are not needed",
    );
    expect(h.github.calls.filter((c) => c.startsWith("POST"))).toHaveLength(
      posts,
    );
    expect(payloads(h, "REVIEW_PUBLISHED")).toHaveLength(0);
    h.runs.close();
  });

  it("N5: keeps the original escalation category when the review of an already escalated run gets a 422, and never posts it again", async () => {
    const h = await reviewHarness();
    // Publishing stops on an outage: the run is ACCEPTED, its review unposted.
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "GET",
      status: 502,
    });
    await failure(h.review());
    expect((await h.runs.status(h.runId)).state).toBe("ACCEPTED");
    // The owner merges without an ACCEPT; the notice cannot be posted yet.
    Object.assign(h.pr(), { state: "closed", merged_at: h.github.timestamp() });
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "GET",
      status: 502,
    });
    await failure(h.accept({ mergedWithoutAcceptance: true }));
    expect(payloads(h, "ESCALATED")[0]!.detail).toBe(
      "merged without recorded acceptance",
    );
    expect(payloads(h, "NOTICE_PUBLISHED")).toHaveLength(0);
    // GitHub refuses the review comment itself.
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "POST",
      status: 422,
    });
    expect((await h.review()).status.state).toBe("ESCALATED");
    expect(reviewComments(h)).toHaveLength(0);
    expect(payloads(h, "ESCALATED")).toHaveLength(1);
    const [notice] = notices(h);
    expect(notice!.body).toContain(
      "the PR was merged without recorded acceptance",
    );
    expect(notice!.body).toContain(
      "The Oracle's review could not be posted on the PR",
    );
    expect(payloads(h, "NOTICE_PUBLISHED")[0]).toMatchObject({
      review_unposted: true,
    });
    // Later runs never post the review again (GitHub would now take it).
    const posts = h.github.calls.filter((c) => c.startsWith("POST")).length;
    expect((await h.review()).status.state).toBe("ESCALATED");
    expect((await h.review()).status.state).toBe("ESCALATED");
    expect(h.github.calls.filter((c) => c.startsWith("POST"))).toHaveLength(
      posts,
    );
    expect(reviewComments(h)).toHaveLength(0);
    h.runs.close();
  });

  it("S4: lists only comments since the review (minus a margin), and reconciles from the recorded comment ID first", async () => {
    const h = await reviewHarness();
    const ctx = await crashingContext(h, { before: "REVIEW_PUBLISHED" });
    await expect(runReview(ctx, h.reviewDeps())).rejects.toThrow(
      "crashed before REVIEW_PUBLISHED",
    );
    const reviewed = h
      .events()
      .find((e) => e.event_type === "ORACLE_REVIEWED")!;
    const listings = h.github.calls.filter(
      (c) => c.startsWith("GET") && c.includes("/issues/100/comments?"),
    );
    expect(listings).toEqual([
      `GET /repos/owner/repo/issues/100/comments?since=${listingSince(reviewed.timestamp)}&per_page=100&page=1`,
    ]);
    expect(
      Date.parse(reviewed.timestamp) -
        Date.parse(listingSince(reviewed.timestamp)),
    ).toBeGreaterThanOrEqual(5 * 60_000);
    const posted = reviewComments(h);
    expect(posted).toHaveLength(1);
    const before = h.github.calls.length;
    expect((await h.review()).status.state).toBe("ACCEPTED");
    const resumed = h.github.calls.slice(before);
    expect(resumed).toContain(
      `GET /repos/owner/repo/issues/comments/${posted[0]!.id}`,
    );
    expect(resumed.filter((c) => c.includes("/issues/100/comments?"))).toEqual(
      [],
    );
    expect(reviewComments(h)).toHaveLength(1);
    expect(payloads(h, "REVIEW_PUBLISHED")[0]!.comment_id).toBe(posted[0]!.id);
    h.runs.close();
  });

  it("P5: a repair escalation's notice says the commit was reviewed, and never carries an implementer-chosen path", async () => {
    const secretPath = "pwned-by-implementer-7f3a.yml";
    let attempt = 0;
    const h = await reviewHarness({
      review: verdicts(rejectOutput),
      implement: (ws) => {
        attempt++;
        ws.set("settings.py", {
          content: Buffer.from(`VALUE = ${attempt}\n`),
          mode: 0o644,
        });
        if (attempt > 1)
          ws.set(`.github/workflows/${secretPath}`, {
            content: Buffer.from("on: push\n"),
            mode: 0o644,
          });
      },
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    const detail = String(payloads(h, "ESCALATED")[0]!.detail);
    expect(detail).toContain("Snapshot rejected");
    expect(detail).toContain(secretPath);
    const [notice] = notices(h);
    expect(notice!.body).not.toContain(secretPath);
    expect(notice!.body).not.toContain(".github/workflows/");
    expect(notice!.body).toContain(
      "snapshot rejected by the change policy (see the run's status)",
    );
    const reviewId = String(
      (payloads(h, "ORACLE_REVIEWED")[0]!.review as { review_id: string })
        .review_id,
    );
    expect(notice!.body).toContain(`review ${reviewId}, REJECT`);
    expect(notice!.body).not.toContain("No automated review was recorded");
    h.runs.close();
  });
});

describe("SIP-003 runs (dispatch_version 1)", () => {
  it("replays and resumes a version 1 run after a crash exactly as SIP-003 did; new runs are version 2", async () => {
    const h = await harness();
    const ctx = await dispatchContext(h);
    const v1: ImplementationContext = {
      ...ctx,
      append: (type, payload, actor) => {
        if (type !== "IMPLEMENTATION_STARTED")
          return ctx.append(type, payload, actor);
        const { dispatch_version: _version, ...rest } = payload;
        return ctx.append(type, rest, actor);
      },
    };
    h.sandbox.failNext.implement = new Error("killed");
    await expect(runImplementation(v1, h.deps)).rejects.toThrow("killed");
    const crashed = await h.runs.status(h.runId);
    expect(crashed.state).toBe("IMPLEMENTING");
    // Resume, as SIP-003's implement does.
    const state = await runImplementation(v1, h.deps);
    expect(state.status).toBe("REVIEW_PENDING");
    expect(state.dispatch).toMatchObject({
      dispatch_version: 1,
      pull_request: 100,
      restarts: 1,
    });
    const started = state.history.filter(
      (e) => e.event_type === "IMPLEMENTATION_STARTED",
    );
    expect(started[0]!.payload).not.toHaveProperty("dispatch_version");
    for (const e of state.history.filter((event) =>
      event.event_type.startsWith("IMPLEMENTER_"),
    )) {
      expect(e.payload).not.toHaveProperty("session_id");
      expect(e.payload).not.toHaveProperty("repair_index");
    }
    // A fresh replay of the journal reaches the same state.
    const replayed = await h.runs.status(h.runId);
    expect(replayed.state).toBe("REVIEW_PENDING");
    expect(replayed.implementation).toMatchObject({ pull_request: 100 });
    h.runs.close();

    // New runs are version 2.
    const fresh = await reviewHarness();
    const v2 = fresh
      .events()
      .find((e) => e.event_type === "IMPLEMENTATION_STARTED")!;
    expect(v2.payload.dispatch_version).toBe(2);
    fresh.runs.close();
  });
});
