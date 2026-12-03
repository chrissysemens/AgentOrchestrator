import type { State } from "./domain.ts";
import type {
  GitHubWriteGateway,
  IssueComment,
} from "./github-write-gateway.ts";
import { ImplementationStoppedError } from "./implementation-run.ts";
import type { ImplementationContext } from "./implementation-run.ts";
import { acceptLine, isAcceptBody } from "./oracle.ts";
import { publishEscalationNotice } from "./review-publication.ts";
import {
  assertRunPullRequest,
  escalateRun,
  onGitHub,
} from "./review-support.ts";
import { sha256Hex } from "./run-artifacts.ts";

/**
 * `accept` (SIP-004 item 5 and O5): record the owner's manual acceptance of
 * the Oracle-accepted head from an exact, unedited comment on the run's PR,
 * or end a run whose PR was merged without one. A record and a handoff;
 * Foundry never merges and never takes the PR out of draft.
 */

export type AcceptanceDependencies = {
  github: Pick<
    GitHubWriteGateway,
    "issueComment" | "pullRequest" | "issueComments" | "createIssueComment"
  >;
  machineUser: { id: number; login: string };
  /** The numeric ID of the token the runtime writes with. */
  runtimeTokenId: number;
  allowedHumanIds: readonly number[];
};

export type AcceptInput =
  { commentId: number } | { mergedWithoutAcceptance: true };

/** Refused: nothing recorded (exit 1). */
const refuse = (message: string) =>
  new ImplementationStoppedError(`accept refused: ${message}`, false);

export async function acceptRun(
  ctx: ImplementationContext,
  deps: AcceptanceDependencies,
  input: AcceptInput,
): Promise<string> {
  const state = await ctx.state();
  const d = state.dispatch;
  if (!d || d.dispatch_version !== 2 || d.pull_request === undefined)
    throw refuse(
      "this run has no SIP-004 draft PR (accept needs a run reviewed by Foundry)",
    );
  if ("mergedWithoutAcceptance" in input)
    return mergedWithoutAcceptance(ctx, deps, state);
  if (state.status !== "ACCEPTED")
    throw refuse(
      state.status === "HANDED_OFF"
        ? "the acceptance is already recorded"
        : `the run is ${state.status}; accept needs the Oracle's ACCEPT first`,
    );
  if (!Number.isSafeInteger(input.commentId) || input.commentId <= 0)
    throw refuse("--comment-id must be a positive integer");
  const comment = await checkAcceptComment(ctx, deps, state, input.commentId);
  await checkReviewComment(ctx, deps, state, comment);
  const prState = await checkPullRequestForAcceptance(
    ctx,
    deps,
    state,
    comment,
  );
  if (prState.escalate) {
    await escalateRun(ctx, state, prState.escalate);
    await publishEscalationNotice(ctx, deps, await ctx.state());
    return `Escalated: ${prState.escalate}`;
  }
  await ctx.append(
    "HUMAN_ACCEPTED",
    {
      implementation_id: state.implementation_id,
      code_revision: state.accepted_revision,
      review_id: state.last_review_id,
      comment_id: comment.id,
      approver_id: String(comment.author_id),
      comment_created_at: comment.created_at,
      body_sha256: sha256Hex(comment.body),
      pr_state: prState.state,
    },
    `human:${comment.author_id}`,
  );
  return prState.state === "merged"
    ? "Acceptance recorded for the merged PR. The run is handed off."
    : `Acceptance recorded. The run is handed off: mark PR #${d.pull_request} ready and merge it in GitHub.`;
}

/** The comment itself: this PR, an approver, unedited, the exact O5 line. */
async function checkAcceptComment(
  ctx: ImplementationContext,
  deps: AcceptanceDependencies,
  state: State,
  commentId: number,
): Promise<IssueComment> {
  const d = state.dispatch!;
  const comment = await onGitHub(`Reading comment ${commentId}`, () =>
    deps.github.issueComment(ctx.repository, commentId),
  );
  if (!comment) throw refuse(`comment ${commentId} does not exist`);
  const issueUrl = `https://api.github.com/repos/${ctx.repository}/issues/${d.pull_request}`;
  if (comment.issue_url.toLowerCase() !== issueUrl.toLowerCase())
    throw refuse(`comment ${commentId} is not on PR #${d.pull_request}`);
  if (comment.author_type !== "User")
    throw refuse(`comment ${commentId} was not written by a user account`);
  if (
    comment.author_id === deps.machineUser.id ||
    comment.author_id === deps.runtimeTokenId
  )
    throw refuse(
      `comment ${commentId} was written by Foundry's own account, which can never accept`,
    );
  if (!deps.allowedHumanIds.includes(comment.author_id))
    throw refuse(
      `comment ${commentId}'s author ${comment.author_id} is not an approver`,
    );
  if (comment.created_at !== comment.updated_at)
    throw refuse(`comment ${commentId} has been edited`);
  const expected = acceptLine(
    ctx.runId,
    state.accepted_revision!,
    state.last_review_id!,
  );
  if (!isAcceptBody(comment.body, expected))
    throw refuse(`comment ${commentId} is not exactly the line: ${expected}`);
  return comment;
}

/** The review it accepts is still published as recorded, and older. */
async function checkReviewComment(
  ctx: ImplementationContext,
  deps: AcceptanceDependencies,
  state: State,
  accept: IssueComment,
): Promise<void> {
  const published = state.dispatch!.published_reviews[state.last_review_id!];
  if (!published) throw refuse("the review has not been published");
  const review = await onGitHub("Reading the review comment", () =>
    deps.github.issueComment(ctx.repository, published.comment_id),
  );
  if (
    !review ||
    review.created_at !== review.updated_at ||
    sha256Hex(review.body) !== published.body_sha256
  )
    throw refuse(
      `the review comment ${published.comment_id} was edited or deleted; the review it records no longer stands`,
    );
  if (
    !(Date.parse(accept.created_at) > Date.parse(published.comment_created_at))
  )
    throw refuse("the ACCEPT comment is older than the review it names");
}

/**
 * The PR targets the base branch and is either open at the accepted head
 * or merged at it, after the ACCEPT comment. A well-formed ACCEPT that a
 * merge contradicts escalates.
 */
async function checkPullRequestForAcceptance(
  ctx: ImplementationContext,
  deps: AcceptanceDependencies,
  state: State,
  accept: IssueComment,
): Promise<{ state: "open" | "merged"; escalate?: string }> {
  const number = state.dispatch!.pull_request!;
  const pr = await onGitHub(`Reading PR #${number}`, () =>
    deps.github.pullRequest(ctx.repository, number),
  );
  assertRunPullRequest(ctx, deps, pr);
  if (pr.base_ref !== ctx.baseBranch)
    throw refuse(
      `PR #${number} targets ${JSON.stringify(pr.base_ref)}, not ${ctx.baseBranch}`,
    );
  const accepted = state.accepted_revision!;
  if (pr.merged) {
    if (pr.head_sha !== accepted)
      return {
        state: "merged",
        escalate: `PR #${number} was merged at ${pr.head_sha}, not the accepted ${accepted}`,
      };
    if (
      !pr.merged_at ||
      !(Date.parse(accept.created_at) < Date.parse(pr.merged_at))
    )
      return {
        state: "merged",
        escalate: `the ACCEPT comment on PR #${number} was posted after the merge`,
      };
    return { state: "merged" };
  }
  if (pr.state !== "open")
    return {
      state: "open",
      escalate: `PR #${number} was closed without merging after the Oracle's ACCEPT`,
    };
  if (pr.head_sha !== accepted)
    throw refuse(
      `PR #${number} head is ${pr.head_sha}, not the accepted ${accepted}`,
    );
  return { state: "open" };
}

async function mergedWithoutAcceptance(
  ctx: ImplementationContext,
  deps: AcceptanceDependencies,
  state: State,
): Promise<string> {
  if (
    !["REVIEW_PENDING", "REWORK", "REPAIRING", "ACCEPTED"].includes(
      state.status,
    )
  )
    throw refuse(`the run is ${state.status}`);
  const number = state.dispatch!.pull_request!;
  const pr = await onGitHub(`Reading PR #${number}`, () =>
    deps.github.pullRequest(ctx.repository, number),
  );
  assertRunPullRequest(ctx, deps, pr);
  if (!pr.merged) throw refuse(`PR #${number} is not merged`);
  const detail = "merged without recorded acceptance";
  await escalateRun(ctx, state, detail);
  await publishEscalationNotice(ctx, deps, await ctx.state());
  return `Escalated: ${detail}`;
}
