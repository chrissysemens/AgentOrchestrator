import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Event, Review, State } from "./domain.ts";
import {
  GitHubPageLimitError,
  GitHubTransientError,
  GitHubWriteError,
} from "./github-write-gateway.ts";
import type {
  GitHubWriteGateway,
  IssueComment,
} from "./github-write-gateway.ts";
import { ImplementationStoppedError } from "./implementation-run.ts";
import type { ImplementationContext } from "./implementation-run.ts";
import {
  escalationMarker,
  firstLine,
  markedComments,
  renderEscalationNotice,
  renderReviewComment,
  reviewMarker,
} from "./oracle.ts";
import type { CommentSummary, NoticeReview } from "./oracle.ts";
import { loadOracleOutput } from "./oracle-run.ts";
import { sha256Hex } from "./run-artifacts.ts";
import { onGitHub, reviewActor } from "./review-support.ts";

/**
 * SIP-004 item 7: every Oracle review is posted once on the run's PR, and
 * every escalation without a review gets a short notice. Both are reconciled
 * before anything is posted, so a resume never posts twice: first from the
 * comment ID recorded right after a post, then by their exact first-line
 * marker among the machine user's recent comments.
 */

export type PublicationDependencies = {
  github: Pick<
    GitHubWriteGateway,
    "issueComments" | "createIssueComment" | "issueComment"
  >;
  machineUser: { id: number; login: string };
};

/** How far before the relevant journal event the comment listing starts. */
export const commentListingMarginMs = 5 * 60_000;

/** GitHub refused the comment itself (HTTP 422, for example too long). */
export class CommentRejectedError extends Error {}

const summaryOf = (comment: IssueComment): CommentSummary => ({
  id: comment.id,
  user_id: comment.author_id,
  user_type: comment.author_type,
  body: comment.body,
  created_at: comment.created_at,
  updated_at: comment.updated_at,
});

/** The `since` value for a listing: `at` minus the margin, to the second. */
export function listingSince(at: string): string {
  return new Date(Date.parse(at) - commentListingMarginMs)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

/**
 * Comment IDs recorded locally right after a post succeeds, before the
 * journal event that records the publication: `<runDir>/comments.json`,
 * marker to comment ID. A comment GitHub refused (HTTP 422) is recorded
 * there too, under `rejected:<marker>`, so it is never posted again.
 * Written to a temporary file, fsynced and renamed.
 */
const postedPath = (runDir: string) => join(runDir, "comments.json");
const rejectedKey = (marker: string) => `rejected:${marker}`;

function readPosted(runDir: string): Record<string, number> {
  try {
    const parsed = JSON.parse(
      readFileSync(postedPath(runDir), "utf8"),
    ) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, number>)
      : {};
  } catch {
    return {};
  }
}

function recordPosted(runDir: string, key: string, value: number): void {
  const posted = { ...readPosted(runDir), [key]: value };
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const temporary = `${postedPath(runDir)}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(posted));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, postedPath(runDir));
}

/**
 * Find the machine user's comment carrying `marker`, or post `body`. The
 * locally recorded ID is tried first; then the machine user's comments
 * updated since `since` are listed (a bounded window, so an old, busy PR
 * cannot exhaust the page cap). A lost create response is reconciled by
 * listing again. GitHub refusing the comment itself (422) is recorded
 * locally and reported as CommentRejectedError, then and on every later
 * call, without posting again.
 */
async function postOnce(
  ctx: ImplementationContext,
  deps: PublicationDependencies,
  pr: number,
  marker: string,
  since: string,
  body: () => string,
): Promise<IssueComment> {
  const ours = (comment: IssueComment | undefined) =>
    comment !== undefined &&
    comment.author_id === deps.machineUser.id &&
    firstLine(comment.body) === marker &&
    comment.issue_url
      .toLowerCase()
      .endsWith(`/repos/${ctx.repository.toLowerCase()}/issues/${pr}`);
  const recorded = readPosted(ctx.runDir)[marker];
  if (
    recorded !== undefined &&
    Number.isSafeInteger(recorded) &&
    recorded > 0
  ) {
    const comment = await onGitHub("Reading the posted comment", () =>
      deps.github.issueComment(ctx.repository, recorded),
    );
    if (ours(comment)) return comment!;
  }
  if (readPosted(ctx.runDir)[rejectedKey(marker)] !== undefined)
    throw new CommentRejectedError(
      "GitHub refused this comment earlier (HTTP 422); it is not posted again",
    );
  const find = async () => {
    const comments = await onGitHub("Reading the PR's comments", async () => {
      try {
        return await deps.github.issueComments(ctx.repository, pr, { since });
      } catch (error) {
        // Not transient: the comments stay, so a later run would stop the
        // same way. The owner must act.
        if (error instanceof GitHubPageLimitError)
          throw new ImplementationStoppedError(
            `PR #${pr} has more comments since ${since} than Foundry pages through (${error.message}), so it cannot tell whether it already posted; nothing was posted. Delete the comments on PR #${pr} that are not needed (for example spam) until fewer than 1,000 remain since then, and run the command again`,
            false,
          );
        throw error;
      }
    });
    const ids = new Set(
      markedComments(comments.map(summaryOf), deps.machineUser.id, marker).map(
        (c) => c.id,
      ),
    );
    return comments.filter((c) => ids.has(c.id)).sort((a, b) => a.id - b.id);
  };
  const existing = await find();
  if (existing.length > 0) return existing[0]!;
  let created: IssueComment;
  try {
    created = await deps.github.createIssueComment(ctx.repository, pr, body());
  } catch (error) {
    if (error instanceof GitHubWriteError && error.status === 422) {
      recordPosted(ctx.runDir, rejectedKey(marker), 422);
      throw new CommentRejectedError(
        `GitHub refused the comment (HTTP 422): ${error.message}`,
      );
    }
    if (!(error instanceof GitHubTransientError))
      return onGitHub("Posting the comment", () => Promise.reject(error));
    const again = await find(); // the response may have been lost
    if (again.length > 0) return again[0]!;
    throw new ImplementationStoppedError(
      `Posting the comment: ${error.message}`,
      true,
    );
  }
  recordPosted(ctx.runDir, marker, created.id);
  return created;
}

/** The ORACLE_REVIEWED event of a review, with its stored output. */
export function reviewedEvent(state: State, reviewId: string) {
  const event = [...state.history]
    .reverse()
    .find(
      (e) =>
        e.event_type === "ORACLE_REVIEWED" &&
        (e.payload.review as Review | undefined)?.review_id === reviewId,
    );
  if (!event) throw new Error(`Review ${reviewId} is not in the journal`);
  return {
    review: event.payload.review as Review,
    outputSha256: event.payload.output_sha256 as string,
    sessionId: event.payload.session_id as string,
    timestamp: event.timestamp,
  };
}

/** The fixed category of an unpublishable review (S3). */
export const reviewUnpublishable =
  "the Oracle's review could not be posted on the PR (GitHub refused the comment)";

/**
 * Post the last review on the PR, once, and record REVIEW_PUBLISHED.
 * Returns "published" after recording it, "rejected" when GitHub refused
 * the comment itself (the caller escalates), or false when there is
 * nothing to publish.
 */
export async function publishLastReview(
  ctx: ImplementationContext,
  deps: PublicationDependencies,
  state: State,
): Promise<"published" | "rejected" | false> {
  const d = state.dispatch!;
  const reviewId = state.last_review_id;
  if (!reviewId || d.published_reviews[reviewId] || !d.pull_request)
    return false;
  // GitHub refused this review's comment and the run escalated for it: a
  // retry would be refused again, so it is not posted.
  if (state.status === "ESCALATED") {
    const escalation = [...state.history]
      .reverse()
      .find((e) => e.event_type === "ESCALATED");
    if (escalation?.payload.detail === reviewUnpublishable) return "rejected";
  }
  const recorded = reviewedEvent(state, reviewId);
  let comment: IssueComment;
  try {
    comment = await postOnce(
      ctx,
      deps,
      d.pull_request,
      reviewMarker(reviewId),
      listingSince(recorded.timestamp),
      () => {
        const output = loadOracleOutput(
          ctx.runDir,
          recorded.outputSha256,
          recorded.sessionId,
        );
        return renderReviewComment({
          review: recorded.review,
          runId: ctx.runId,
          summary: output.summary,
          repairCount: state.repair_count,
        });
      },
    );
  } catch (error) {
    if (error instanceof CommentRejectedError) return "rejected";
    throw error;
  }
  await ctx.append(
    "REVIEW_PUBLISHED",
    {
      review_id: reviewId,
      comment_id: comment.id,
      comment_created_at: comment.created_at,
      body_sha256: sha256Hex(comment.body),
    },
    reviewActor,
  );
  return "published";
}

/**
 * The ESCALATED event that ended the run when it ended without a review
 * record (SIP-004 item 3.7), or undefined when a review ended it.
 */
export function escalationWithoutReview(state: State) {
  if (state.status !== "ESCALATED") return undefined;
  const last = [...state.history]
    .reverse()
    .find(
      (e) => e.event_type === "ESCALATED" || e.event_type === "ORACLE_REVIEWED",
    );
  return last?.event_type === "ESCALATED" ? last : undefined;
}

/**
 * Fixed, runtime-authored categories for the escalation details this slice
 * writes, matched by their runtime-written start. A notice carries only
 * these: never the detail itself, which can hold implementer-, model- or
 * owner-controlled text (a snapshot path, a branch name).
 */
const escalationCategories: readonly [RegExp, string][] = [
  [
    /^credential in Oracle output/,
    "a credential was found in the Oracle's output and withheld",
  ],
  [
    /^Oracle accepted while required checks were not passing/,
    "the Oracle accepted while required checks were not passing",
  ],
  [
    /^diff too large for automated review/,
    "the diff is too large for automated review; review it manually",
  ],
  [
    /^PR has merge conflicts with the base branch/,
    "the PR has merge conflicts with the base branch",
  ],
  [/^required CI never completed/, "required CI never completed"],
  [/^Oracle attempts exhausted/, "the Oracle attempt budget is spent"],
  [/^runtime defect/, "a runtime defect: the review record failed validation"],
  [/^the Oracle's review could not be posted/, reviewUnpublishable],
  [
    /^Pull request #\d+ was (merged|closed) outside Foundry before the owner's acceptance/,
    "the PR was closed or merged outside Foundry before the owner's acceptance",
  ],
  [
    /^Pull request #\d+ was closed without merging after the Oracle's ACCEPT/,
    "the PR was closed without merging after the Oracle's ACCEPT",
  ],
  [
    /^Pull request #\d+ for \S+ .* outside Foundry$/,
    "the PR was closed or merged outside Foundry",
  ],
  [
    /^PR #\d+ was merged at [0-9a-f]{40}, not the accepted/,
    "the PR was merged at a head other than the accepted revision",
  ],
  [
    /^the ACCEPT comment on PR #\d+ was posted after the merge/,
    "the ACCEPT comment was posted after the merge",
  ],
  [
    /^merged without recorded acceptance/,
    "the PR was merged without recorded acceptance",
  ],
  [
    /^Snapshot rejected/,
    "snapshot rejected by the change policy (see the run's status)",
  ],
  [
    /^Snapshot tree differs from the checked tree/,
    "the snapshot differs from the checked tree",
  ],
  [
    /^Checks still fail after the fix rounds/,
    "local checks still fail after the fix rounds",
  ],
  [
    /^Implementer restart budget exhausted/,
    "the implementer restart budget is spent",
  ],
  [/^Repair \d+ changed nothing/, "the repair changed nothing"],
];

/** The notice's category for an escalation detail; unknown details are not shown. */
export function escalationCategory(detail: string): string {
  for (const [pattern, category] of escalationCategories)
    if (pattern.test(detail)) return category;
  return "see the run's status";
}

/** The Oracle review of `codeRevision`, if the run has one. */
function reviewOf(
  state: State,
  codeRevision: string,
): NoticeReview | undefined {
  const event = [...state.history]
    .reverse()
    .find(
      (e: Event) =>
        e.event_type === "ORACLE_REVIEWED" &&
        (e.payload.review as Review | undefined)?.code_revision ===
          codeRevision,
    );
  if (!event) return undefined;
  const review = event.payload.review as Review;
  return { reviewId: review.review_id, verdict: review.verdict };
}

/** Post the escalation notice on the PR, once, and record NOTICE_PUBLISHED. */
export async function publishEscalationNotice(
  ctx: ImplementationContext,
  deps: PublicationDependencies,
  state: State,
  /** Post even though a review ended the run: its comment was refused. */
  unpublishableReview = false,
): Promise<boolean> {
  const d = state.dispatch;
  const escalation = escalationWithoutReview(state);
  if (
    !d ||
    d.dispatch_version !== 2 ||
    state.status !== "ESCALATED" ||
    (!escalation && !unpublishableReview) ||
    d.notice ||
    !d.pull_request ||
    !state.code_revision
  )
    return false;
  const codeRevision = state.code_revision;
  const lastEscalation = [...state.history]
    .reverse()
    .find((e) => e.event_type === "ESCALATED");
  const anchor = escalation ?? lastEscalation ?? state.history.at(-1)!;
  // A run already escalated for another reason keeps that category; the
  // notice then also says that the review could not be posted.
  const category = escalation
    ? escalationCategory(String(escalation.payload.detail ?? ""))
    : reviewUnpublishable;
  const reviewUnposted =
    unpublishableReview && category !== reviewUnpublishable;
  const reason = String(
    escalation?.payload.reason ?? state.escalation_reason ?? "POLICY_FAILURE",
  );
  let comment: IssueComment;
  try {
    comment = await postOnce(
      ctx,
      deps,
      d.pull_request,
      escalationMarker(ctx.runId, codeRevision),
      listingSince(anchor.timestamp),
      () =>
        renderEscalationNotice({
          runId: ctx.runId,
          codeRevision,
          reason,
          category,
          review: reviewOf(state, codeRevision),
          reviewUnposted,
        }),
    );
  } catch (error) {
    if (error instanceof CommentRejectedError)
      throw new ImplementationStoppedError(
        `The escalation notice could not be posted: ${error.message}`,
        false,
      );
    throw error;
  }
  await ctx.append(
    "NOTICE_PUBLISHED",
    {
      implementation_id: state.implementation_id,
      code_revision: codeRevision,
      comment_id: comment.id,
      comment_created_at: comment.created_at,
      ...(reviewUnposted ? { review_unposted: true } : {}),
    },
    reviewActor,
  );
  return true;
}
