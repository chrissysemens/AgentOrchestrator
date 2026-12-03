import { describe, expect, it, vi } from "vitest";
import { parseFoundryConfig } from "../src/foundry-config.ts";
import { acceptanceDependencies } from "../src/implementation-preflight.ts";
import { ImplementationStoppedError } from "../src/implementation-run.ts";
import { runImplementation } from "../src/implementation-run.ts";
import type { ImplementationContext } from "../src/implementation-run.ts";
import { acceptLine, escalationMarker, reviewMarker } from "../src/oracle.ts";
import type { RunRecord } from "../src/planning-store.ts";
import {
  acceptOutput,
  harness,
  machineUser,
  ownerId,
  plainGit,
} from "./implementation-fixture.ts";
import {
  payloads,
  rejectOutput,
  reviewHarness,
  verdicts,
} from "./review-fixture.ts";
import type { ReviewHarness } from "./review-fixture.ts";

// Each test drives real Git through several commands.
vi.setConfig({ testTimeout: 60_000 });

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the command to stop");
    },
    (error: unknown) => error,
  );

const branch = (h: ReviewHarness) => `foundry/${h.runId}`;
const notices = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-escalation: "));

/** A run the Oracle accepted, with its review published. */
async function accepted() {
  const h = await reviewHarness();
  const result = await h.review();
  expect(result.status.state).toBe("ACCEPTED");
  const review = result.status.implementation!.review!;
  return {
    h,
    revision: review.accepted_revision!,
    reviewId: review.last_review_id!,
  };
}

/** accept must refuse (exit 1) and record nothing. */
async function expectRefused(
  h: ReviewHarness,
  commentId: number,
  text: string,
) {
  const before = h.events().length;
  const error = await failure(h.accept({ commentId }));
  expect(error).toBeInstanceOf(ImplementationStoppedError);
  expect((error as ImplementationStoppedError).transient).toBe(false);
  expect((error as Error).message).toContain(text);
  expect(h.events()).toHaveLength(before);
}

describe("SIP-004 accept", () => {
  for (const [label, suffix] of [
    ["a trailing newline", "\n"],
    ["a CRLF from the web UI", "\r\n"],
  ] as const) {
    it(`records HUMAN_ACCEPTED from the exact O5 line with ${label}`, async () => {
      const { h, revision, reviewId } = await accepted();
      const comment = h.github.addComment(
        `${acceptLine(h.runId, revision, reviewId)}${suffix}`,
      );
      const result = await h.accept({ commentId: comment.id });
      expect(result.status.state).toBe("HANDED_OFF");
      expect(payloads(h, "HUMAN_ACCEPTED")[0]).toMatchObject({
        approver_id: String(ownerId),
        review_id: reviewId,
        code_revision: revision,
        pr_state: "open",
      });
      h.runs.close();
    });
  }

  it("refuses every malformed or unauthorised ACCEPT, recording nothing", async () => {
    const { h, revision, reviewId } = await accepted();
    const line = acceptLine(h.runId, revision, reviewId);
    await expectRefused(h, 777_777, "does not exist");
    await expectRefused(
      h,
      h.github.addComment(line, { pr: 101 }).id,
      "is not on PR #100",
    );
    await expectRefused(
      h,
      h.github.addComment(line, { user: { type: "Bot" } }).id,
      "not written by a user account",
    );
    await expectRefused(
      h,
      h.github.addComment(line, { user: { id: 12345 } }).id,
      "is not an approver",
    );
    const edited = h.github.addComment(line);
    edited.updated_at = "2026-12-03T00:00:00Z";
    await expectRefused(h, edited.id, "has been edited");
    await expectRefused(
      h,
      h.github.addComment(`${line} please`).id,
      "is not exactly the line",
    );
    await expectRefused(
      h,
      h.github.addComment(acceptLine(h.runId, "f".repeat(40), reviewId)).id,
      "is not exactly the line",
    );
    await expectRefused(
      h,
      h.github.addComment(acceptLine(h.runId, revision, "review-other")).id,
      "is not exactly the line",
    );
    await expectRefused(
      h,
      h.github.addComment(line, { created_at: "2026-12-01T00:00:00Z" }).id,
      "older than the review",
    );
    expect((await h.runs.status(h.runId)).state).toBe("ACCEPTED");
    h.runs.close();
  });

  it("accepts the owner's ACCEPT when the runtime read token belongs to the owner", async () => {
    // Deployed, GITHUB_TOKEN is the owner's read-only token. accept must only
    // exclude the write token's account (the machine user), never the owner.
    const { h } = await accepted();
    const config = parseFoundryConfig({
      repository: "owner/repo",
      checkout: h.config.checkout,
      base_branch: "main",
      state_dir: h.config.state_dir,
      implementation: {
        write_token_file: "/home/u/.config/foundry/write-token",
        machine_user_id: machineUser.id,
        machine_user_login: machineUser.login,
        max_budget_usd: 5,
      },
      approval: {
        allowed_human_ids: [ownerId],
        attestation_dir: "/var/lib/a",
        trusted_keys_file: "/etc/foundry/k.json",
      },
    });
    const deps = await acceptanceDependencies(config, {
      readToken: () => "write-token",
      gateway: () => h.deps.github,
      sandbox: h.sandbox,
    });
    expect(deps.runtimeTokenId).toBe(machineUser.id);
    const comment = await h.postAccept();
    const result = await h.runs.accept(h.runId, deps, {
      commentId: comment.id,
    });
    expect(result.status.state).toBe("HANDED_OFF");
    expect(payloads(h, "HUMAN_ACCEPTED")[0]).toMatchObject({
      approver_id: String(ownerId),
    });
    h.runs.close();
  });

  it("refuses the machine user and the runtime write token's account even when misconfigured as approvers", async () => {
    const { h, revision, reviewId } = await accepted();
    const line = acceptLine(h.runId, revision, reviewId);
    const machine = h.github.addComment(line, {
      user: { id: machineUser.id },
    });
    const runtime = h.github.addComment(line, { user: { id: 999 } });
    const misconfigured = {
      ...h.acceptDeps(),
      runtimeTokenId: 999,
      allowedHumanIds: [ownerId, machineUser.id, 999],
    };
    for (const id of [machine.id, runtime.id]) {
      const error = await failure(
        h.runs.accept(h.runId, misconfigured, { commentId: id }),
      );
      expect((error as Error).message).toContain("Foundry's own account");
    }
    expect(payloads(h, "HUMAN_ACCEPTED")).toHaveLength(0);
    h.runs.close();
  });

  it("refuses when the review comment was edited or deleted", async () => {
    const { h } = await accepted();
    const review = h.github.comments.find((c) =>
      c.body.startsWith("foundry-review: "),
    )!;
    const comment = await h.postAccept();
    review.updated_at = "2026-12-02T12:00:00Z";
    await expectRefused(h, comment.id, "was edited or deleted");
    review.updated_at = review.created_at;
    review.body = `${review.body}\nedited`;
    review.updated_at = review.created_at;
    await expectRefused(h, comment.id, "was edited or deleted");
    h.github.comments.splice(h.github.comments.indexOf(review), 1);
    await expectRefused(h, comment.id, "was edited or deleted");
    h.runs.close();
  });

  it("refuses a moved head and a retargeted PR, but allows a ready one", async () => {
    const { h } = await accepted();
    const comment = await h.postAccept();
    h.pr().head_override = "e".repeat(40);
    await expectRefused(h, comment.id, "not the accepted");
    delete h.pr().head_override;
    h.pr().base = { ref: "release" };
    await expectRefused(h, comment.id, 'targets "release"');
    h.pr().base = { ref: "main" };
    h.pr().draft = false;
    expect((await h.accept({ commentId: comment.id })).status.state).toBe(
      "HANDED_OFF",
    );
    h.runs.close();
  });

  it("status warns, recording nothing, when a handed-off PR is merged at another head", async () => {
    const { h, revision } = await accepted();
    await h.accept({ commentId: (await h.postAccept()).id });
    Object.assign(h.pr(), {
      state: "closed",
      merged_at: h.github.timestamp(),
      head_override: "e".repeat(40),
    });
    const before = h.events().length;
    const status = await h.runs.status(h.runId, h.deps.github);
    expect(status.state).toBe("HANDED_OFF");
    expect(status.implementation!.review!.warnings).toEqual([
      `PR #100 was merged at ${"e".repeat(40)}, not the accepted revision ${revision}`,
    ]);
    expect(h.events()).toHaveLength(before);
    h.runs.close();
  });

  it("records nothing on a transient GitHub error (exit 4)", async () => {
    const { h } = await accepted();
    const comment = await h.postAccept();
    h.github.failures.push({ match: "/issues/comments/", status: 502 });
    const error = await failure(h.accept({ commentId: comment.id }));
    expect((error as ImplementationStoppedError).transient).toBe(true);
    expect(payloads(h, "HUMAN_ACCEPTED")).toHaveLength(0);
    expect((await h.accept({ commentId: comment.id })).status.state).toBe(
      "HANDED_OFF",
    );
    h.runs.close();
  });

  it("accepts after a merge when the ACCEPT came first and the merged head is the accepted one", async () => {
    const { h } = await accepted();
    const comment = await h.postAccept();
    Object.assign(h.pr(), {
      state: "closed",
      draft: false,
      merged_at: h.github.timestamp(),
    });
    // review in ACCEPTED reports a merged PR and never escalates.
    const report = await h.review();
    expect(report.status.state).toBe("ACCEPTED");
    expect(report.next).toContain("was merged");
    const result = await h.accept({ commentId: comment.id });
    expect(result.status.state).toBe("HANDED_OFF");
    expect(payloads(h, "HUMAN_ACCEPTED")[0]!.pr_state).toBe("merged");
    expect(result.status.implementation!.review!.pull_request!.state).toBe(
      "merged",
    );
    expect(result.status.implementation!.review!.warnings).toEqual([]);
    h.runs.close();
  });

  it("escalates a well-formed ACCEPT posted after the merge, or a merge of another head", async () => {
    const late = await accepted();
    Object.assign(late.h.pr(), {
      state: "closed",
      merged_at: late.h.github.timestamp(),
    });
    const comment = await late.h.postAccept();
    const result = await late.h.accept({ commentId: comment.id });
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(late.h, "ESCALATED")[0]!.detail)).toContain(
      "posted after the merge",
    );
    expect(notices(late.h)).toHaveLength(1);
    late.h.runs.close();

    const other = await accepted();
    const first = await other.h.postAccept();
    Object.assign(other.h.pr(), {
      state: "closed",
      merged_at: other.h.github.timestamp(),
      head_override: "e".repeat(40),
    });
    const escalated = await other.h.accept({ commentId: first.id });
    expect(escalated.status.state).toBe("ESCALATED");
    expect(String(payloads(other.h, "ESCALATED")[0]!.detail)).toContain(
      "not the accepted",
    );
    other.h.runs.close();
  });

  it("--merged-without-acceptance escalates a merged run, and refuses an unmerged PR", async () => {
    const { h } = await accepted();
    await expect(h.accept({ mergedWithoutAcceptance: true })).rejects.toThrow(
      "is not merged",
    );
    Object.assign(h.pr(), { state: "closed", merged_at: h.github.timestamp() });
    const result = await h.accept({ mergedWithoutAcceptance: true });
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "ESCALATED")[0]!.detail).toBe(
      "merged without recorded acceptance",
    );
    expect(payloads(h, "NOTICE_PUBLISHED")).toHaveLength(1);
    h.runs.close();
  });

  it("refuses when the review was not published", async () => {
    const h = await reviewHarness();
    // Publishing stops on an outage; the run is ACCEPTED, unpublished.
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "GET",
      status: 502,
    });
    await failure(h.review());
    const status = await h.runs.status(h.runId);
    expect(status.state).toBe("ACCEPTED");
    const comment = h.github.addComment(
      acceptLine(
        h.runId,
        status.implementation!.review!.accepted_revision!,
        status.implementation!.review!.last_review_id!,
      ),
    );
    await expectRefused(h, comment.id, "has not been published");
    h.runs.close();
  });
});

describe("SIP-004 head drift and PR state", () => {
  it("stops on a foreign PR head (exit 1, nothing recorded); closing the PR then escalates", async () => {
    const h = await reviewHarness();
    h.pr().head_override = "e".repeat(40);
    const error = await failure(h.review());
    expect((error as ImplementationStoppedError).transient).toBe(false);
    expect((error as Error).message).toContain(`head is ${"e".repeat(40)}`);
    expect(h.types().at(-1)).toBe("PR_OPENED");
    h.pr().state = "closed";
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("reconciles the crash window: a repair push that landed before BRANCH_PUSHED", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    h.breakGit("push");
    const error = await failure(h.review());
    expect((error as ImplementationStoppedError).transient).toBe(true);
    expect(h.types().at(-1)).toBe("REPAIR_SUBMITTED");
    const revision = String(payloads(h, "REPAIR_SUBMITTED")[0]!.code_revision);
    // The push landed after all: the PR now shows code_revision.
    plainGit(
      h.repos.checkout,
      "push",
      "-q",
      "--no-verify",
      h.repos.remote,
      `${revision}:refs/heads/${branch(h)}`,
    );
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    expect(payloads(h, "BRANCH_PUSHED")).toHaveLength(2);
    h.runs.close();
  });

  for (const [label, change] of [
    ["closed", { state: "closed" }],
    ["merged", { state: "closed", merged_at: "2026-12-02T09:00:00Z" }],
  ] as const) {
    it(`escalates from REVIEW_PENDING when the PR was ${label}`, async () => {
      const h = await reviewHarness();
      Object.assign(h.pr(), change);
      const result = await h.review();
      expect(result.status.state).toBe("ESCALATED");
      expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
        `was ${label}`,
      );
      expect(notices(h)).toHaveLength(1);
      h.runs.close();
    });
  }

  it("escalates from REPAIRING when the PR was closed during a repair", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    h.sandbox.failNext.implement = new Error("killed");
    await failure(h.review());
    expect((await h.runs.status(h.runId)).state).toBe("REPAIRING");
    h.pr().state = "closed";
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "was closed outside Foundry",
    );
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("escalates from ACCEPTED when the PR was closed without merging", async () => {
    const { h } = await accepted();
    h.pr().state = "closed";
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  for (const [label, change, text] of [
    ["marked ready", { draft: false }, "is no longer a draft"],
    ["retargeted", { base: { ref: "release" } }, 'targets "release"'],
  ] as const) {
    it(`stops review before the Oracle's ACCEPT when the PR was ${label}, until restored`, async () => {
      const h = await reviewHarness();
      Object.assign(h.pr(), change);
      const error = await failure(h.review());
      expect((error as ImplementationStoppedError).transient).toBe(false);
      expect((error as Error).message).toContain(text);
      expect(h.types().at(-1)).toBe("PR_OPENED");
      Object.assign(h.pr(), { draft: true, base: { ref: "main" } });
      expect((await h.review()).status.state).toBe("ACCEPTED");
      h.runs.close();
    });
  }

  it("allows a ready PR once the run is ACCEPTED", async () => {
    const { h } = await accepted();
    h.pr().draft = false;
    expect((await h.review()).status.state).toBe("ACCEPTED");
    h.runs.close();
  });

  it("refuses review on a dispatch_version 1 (SIP-003) run, which implement still resumes as before", async () => {
    const h = await harness();
    const run = (await h.runs.status(h.runId)).run;
    const ctx = (
      h.runs as unknown as {
        dispatchContext(run: RunRecord): ImplementationContext;
      }
    ).dispatchContext(run);
    const v1: ImplementationContext = {
      ...ctx,
      append: (type, payload, actor) => {
        if (type !== "IMPLEMENTATION_STARTED")
          return ctx.append(type, payload, actor);
        const { dispatch_version: _version, ...rest } = payload;
        return ctx.append(type, rest, actor);
      },
    };
    const state = await runImplementation(v1, h.deps);
    expect(state.dispatch).toMatchObject({ dispatch_version: 1 });
    expect(state.dispatch!.pull_request).toBe(100);
    // Version 1 implementer events carry neither repair_index nor session_id.
    for (const e of state.history.filter((event) =>
      event.event_type.startsWith("IMPLEMENTER_"),
    )) {
      expect(e.payload).not.toHaveProperty("session_id");
      expect(e.payload).not.toHaveProperty("repair_index");
    }
    const fixture = await reviewHarness();
    await expect(h.runs.review(h.runId, fixture.reviewDeps())).rejects.toThrow(
      "dispatch_version 1",
    );
    fixture.runs.close();
    // SIP-003 behaviour is unchanged for it: implement removes the sandbox.
    h.sandbox.calls = [];
    expect((await h.runs.implement(h.runId, h.deps)).state).toBe(
      "REVIEW_PENDING",
    );
    expect(h.sandbox.calls).toEqual(["cleanup"]);
    h.runs.close();
  });
});

describe("SIP-004 publishing", () => {
  it("ignores forged review markers and never posts a review twice on resume", async () => {
    const h = await reviewHarness();
    // The next post's response will be lost.
    h.github.loseNextComment = true;
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "GET",
      status: 502,
    });
    // First the pre-post listing fails: nothing posted.
    await failure(h.review());
    const status = await h.runs.status(h.runId);
    const reviewId = status.implementation!.review!.last_review_id!;
    // Forgeries: the marker by the owner, and the marker below the first line.
    h.github.addComment(`${reviewMarker(reviewId)}\nforged`);
    h.github.addComment(`hello\n${reviewMarker(reviewId)}`, {
      user: { id: machineUser.id },
    });
    // Now the post lands but its response is lost; the relisting finds it.
    const result = await h.review();
    expect(result.status.state).toBe("ACCEPTED");
    const genuine = h.github.comments.filter(
      (c) =>
        c.user.id === machineUser.id &&
        c.body.startsWith(`${reviewMarker(reviewId)}\n`),
    );
    expect(genuine).toHaveLength(1);
    expect(payloads(h, "REVIEW_PUBLISHED")[0]!.comment_id).toBe(genuine[0]!.id);
    // Running review again never reposts.
    await h.review();
    expect(
      h.github.comments.filter((c) =>
        c.body.startsWith(reviewMarker(reviewId)),
      ),
    ).toHaveLength(2); // the genuine one and the owner's forgery
    h.runs.close();
  });

  it("posts the escalation notice once, ignoring a forged notice marker", async () => {
    const h = await reviewHarness();
    const status = await h.runs.status(h.runId);
    const marker = escalationMarker(
      h.runId,
      status.implementation!.code_revision!,
    );
    h.github.addComment(`${marker}\nforged by someone else`);
    h.pr().mergeable = false;
    expect((await h.review()).status.state).toBe("ESCALATED");
    expect((await h.review()).status.state).toBe("ESCALATED");
    const ours = h.github.comments.filter(
      (c) => c.user.id === machineUser.id && c.body.startsWith(`${marker}\n`),
    );
    expect(ours).toHaveLength(1);
    expect(payloads(h, "NOTICE_PUBLISHED")).toEqual([
      expect.objectContaining({ comment_id: ours[0]!.id }),
    ]);
    h.runs.close();
  });
});
