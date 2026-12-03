import { maxCiWaitExpiries } from "./domain.ts";
import type { State } from "./domain.ts";
import { CiEvidenceError, pollCiEvidence } from "./ci-evidence.ts";
import type { CiEvidencePort, CiPollOptions } from "./ci-evidence.ts";
import {
  advanceImplementation,
  branchFor,
  ImplementationStoppedError,
} from "./implementation-run.ts";
import type {
  ImplementationContext,
  ImplementationDependencies,
} from "./implementation-run.ts";
import { AskPass } from "./implementation-git.ts";
import { acceptLine } from "./oracle.ts";
import {
  attemptInputs,
  closeOpenAttempt,
  escalateCredentialLeak,
  oracleBudgetExhausted,
  prepareReview,
  recordReview,
  runOracleAttempt,
} from "./oracle-run.ts";
import {
  publishEscalationNotice,
  publishLastReview,
  reviewUnpublishable,
} from "./review-publication.ts";
import {
  assertRunPullRequest,
  escalateRun,
  onGitHub,
  removeImplementerRoot,
  removeReviewRoot,
  reviewActor,
} from "./review-support.ts";
import { storeArtifact } from "./run-artifacts.ts";
import {
  auditRepositoryWorkflows,
  WorkflowAuditError,
} from "./workflow-audit.ts";
import type { RequiredCheck } from "./workflow-audit.ts";

/**
 * `review <run-id>` (SIP-004 item 5): from the run's draft PR, read CI,
 * run the independent Oracle, publish its review and, on REJECT, repair and
 * go round again, until the Oracle accepts, the run escalates or a step
 * stops. Every step works from the journal and reconciles external effects
 * before repeating them, so the command can always be run again.
 */

export type ReviewSettings = {
  required_checks: RequiredCheck[];
  ci_wait_ms: number;
  pause_on_ci_failure: boolean;
};

export type ReviewDependencies = ImplementationDependencies & {
  ci: CiEvidencePort;
  settings: ReviewSettings;
  /** Tests: the CI poll's clock and backoff. */
  ciPoll?: Omit<CiPollOptions, "wait_ms">;
  now?: () => Date;
};

export type ReviewOptions = {
  /** Re-read CI for the revision (`--reread-ci`): CI_RECORDED supersedes. */
  rereadCi?: boolean;
  /** Review despite failed CI (`--proceed`): records CI_PROCEED. */
  proceed?: boolean;
};

/** Required checks failed and the pause is configured: exit 5. */
export class ReviewPausedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewPausedError";
  }
}

export type ReviewOutcome = { state: State; next: string };

const ciNeverCompleted = "required CI never completed";

/** How long after a repair push GitHub may still report the previous head. */
export const headPropagationWindowMs = 10 * 60_000;

const stop = (message: string, transient = false) =>
  new ImplementationStoppedError(message, transient);

/** Refuse runs that cannot enter Slice 3 states, with a message. */
export function assertReviewable(state: State): void {
  const d = state.dispatch;
  if (!d)
    throw new Error(
      `Run is ${state.status} without a Foundry implementation; review needs a run implemented by Foundry`,
    );
  if (d.dispatch_version !== 2)
    throw new Error(
      "This run was implemented under SIP-003 (dispatch_version 1); review only works on runs started under SIP-004. Review it manually",
    );
  if (d.pull_request === undefined)
    throw new Error(
      `Run is ${state.status} without a draft PR yet; run implement first`,
    );
}

export async function runReview(
  ctx: ImplementationContext,
  deps: ReviewDependencies,
  options: ReviewOptions = {},
): Promise<ReviewOutcome> {
  await deps.git.assertNoUrlRewrites();
  const initial = await ctx.state();
  assertReviewable(initial);
  checkOptions(initial, options);
  let reread = options.rereadCi === true;
  let proceed = options.proceed === true;
  // The PR is checked before every CI read, Oracle attempt and push, and
  // at least once per command (item 6). A repair push is no exception:
  // REPAIR_SUBMITTED returns the run to REVIEW_PENDING, whose check runs
  // unconditionally before advanceImplementation pushes.
  let prChecked = false;
  const checkPr = (state: State) => {
    prChecked = true;
    return checkPullRequest(ctx, deps, state);
  };
  // A review copy left by an interrupted removal goes first.
  await removeReviewRoot(ctx, deps);
  const askpass = new AskPass();
  try {
    for (let step = 0; step < 256; step++) {
      const state = await ctx.state();
      const d = state.dispatch!;
      switch (state.status) {
        case "ESCALATED":
        case "HANDED_OFF": {
          // A review GitHub refused to take still gets a notice.
          const published = await publishLastReview(ctx, deps, state);
          await publishEscalationNotice(
            ctx,
            deps,
            await ctx.state(),
            published === "rejected",
          );
          await removeImplementerRoot(ctx, deps);
          await removeReviewRoot(ctx, deps);
          return finished(ctx, await ctx.state());
        }
        case "ACCEPTED":
          if (await publishedOrEscalated(ctx, deps, state)) continue;
          await removeImplementerRoot(ctx, deps);
          // A removal that failed after the attempt stops here, for retry.
          await removeReviewRoot(ctx, deps);
          {
            const next = await acceptedNext(ctx, deps, state);
            if (next) return next;
          }
          continue;
        case "REWORK":
          if (await publishedOrEscalated(ctx, deps, state)) continue;
          await removeReviewRoot(ctx, deps);
          if (!prChecked && !(await checkPr(state))) continue;
          await ctx.append(
            "REPAIR_STARTED",
            {
              implementation_id: state.implementation_id,
              review_id: state.last_review_id,
            },
            reviewActor,
          );
          continue;
        case "REPAIRING":
          if (!prChecked && !(await checkPr(state))) continue;
          await advanceImplementation(ctx, deps, state, askpass);
          continue;
        case "REVIEW_PENDING":
          if (!(await checkPr(state))) continue;
          if (d.pushed_head !== state.code_revision) {
            await advanceImplementation(ctx, deps, state, askpass);
            continue;
          }
          await removeImplementerRoot(ctx, deps);
          if (!d.ci) {
            // The last wait was journaled but the run not yet escalated (a
            // crash between the two): escalate before polling again.
            if (d.ci_wait_expired >= maxCiWaitExpiries) {
              await escalateRun(ctx, state, ciNeverCompleted);
              continue;
            }
            await recordCi(ctx, deps, state, false);
            continue;
          }
          if (reread) {
            reread = false;
            await recordCi(ctx, deps, state, true);
            continue;
          }
          if (!d.ci.passed && !d.ci_proceed) {
            if (!proceed && deps.settings.pause_on_ci_failure)
              throw new ReviewPausedError(
                `Required checks failed on ${state.code_revision}. Re-run a flaky workflow in GitHub and run review ${ctx.runId} --reread-ci, or run review ${ctx.runId} --proceed to let the Oracle review the failure`,
              );
            proceed = false;
            await ctx.append(
              "CI_PROCEED",
              {
                implementation_id: state.implementation_id,
                code_revision: state.code_revision,
              },
              reviewActor,
            );
            continue;
          }
          if (!d.review_digest) {
            await prepareReview(ctx, deps, state);
            continue;
          }
          // Outcome 1 is final even after a crash between the attempt's
          // FINISHED and ESCALATED: escalate before any budget check.
          if (d.oracle_last_failure === "credential") {
            await escalateCredentialLeak(ctx, state);
            continue;
          }
          if (d.oracle_attempt_open) {
            await closeOpenAttempt(ctx, deps, state);
            continue;
          }
          if (!d.oracle_output) {
            if (oracleBudgetExhausted(state)) {
              await escalateRun(
                ctx,
                state,
                `Oracle attempts exhausted for ${state.code_revision}`,
                "PROVIDER_FAILURE",
              );
              continue;
            }
            const inputs = await attemptInputs(ctx, deps, state);
            if (inputs) await runOracleAttempt(ctx, deps, state, inputs);
            continue;
          }
          await recordReview(ctx, state, deps.now ?? (() => new Date()));
          continue;
        default:
          throw new Error(`Run is ${state.status}; nothing to review`);
      }
    }
    throw new Error("Review did not settle");
  } finally {
    askpass.dispose();
  }
}

/**
 * Publish the last review if it is not yet published. A comment GitHub
 * refuses (422) cannot be posted by retrying, so the run escalates with a
 * notice instead. True when something was recorded.
 */
async function publishedOrEscalated(
  ctx: ImplementationContext,
  deps: ReviewDependencies,
  state: State,
): Promise<boolean> {
  const published = await publishLastReview(ctx, deps, state);
  if (published === "rejected") {
    await escalateRun(ctx, state, reviewUnpublishable);
    return true;
  }
  return published === "published";
}

function checkOptions(state: State, options: ReviewOptions): void {
  const d = state.dispatch!;
  if (options.rereadCi && options.proceed)
    throw new Error("Use either --reread-ci or --proceed, not both");
  if (options.rereadCi) {
    if (state.status !== "REVIEW_PENDING" || !d.ci)
      throw new Error(
        "--reread-ci needs CI evidence recorded for the revision under review",
      );
    if (d.oracle_attempt > 0)
      throw new Error(
        "--reread-ci is refused: an Oracle attempt has started, so the CI evidence for this revision is final",
      );
  }
  if (options.proceed) {
    if (state.status !== "REVIEW_PENDING" || d.ci?.passed !== false)
      throw new Error(
        "--proceed needs failed CI evidence for the revision under review",
      );
    if (d.ci_proceed)
      throw new Error("--proceed was already recorded for this revision");
  }
}

/**
 * SIP-004 item 6, before CI, the Oracle and a repair push. Returns false
 * when the run was escalated; stops (recording nothing) when the owner
 * must act first.
 */
async function checkPullRequest(
  ctx: ImplementationContext,
  deps: ReviewDependencies,
  state: State,
): Promise<boolean> {
  const d = state.dispatch!;
  const number = d.pull_request!;
  const pr = await onGitHub(`Reading PR #${number}`, () =>
    deps.github.pullRequest(ctx.repository, number),
  );
  assertRunPullRequest(ctx, deps, pr);
  if (pr.merged || pr.state !== "open") {
    await escalateRun(
      ctx,
      state,
      `Pull request #${number} was ${pr.merged ? "merged" : "closed"} outside Foundry before the owner's acceptance`,
    );
    return false;
  }
  if (pr.head_sha !== d.pushed_head && pr.head_sha !== state.code_revision) {
    const pushed = lastBranchPush(state);
    if (pushed !== undefined && pr.head_sha === pushed.payload.previous_head) {
      const now = (deps.now ?? (() => new Date()))().getTime();
      if (now - Date.parse(pushed.timestamp) <= headPropagationWindowMs)
        throw stop(
          `GitHub has not yet moved PR #${number} to the pushed head ${d.pushed_head}; run review again shortly`,
          true,
        );
      throw stop(
        `PR #${number} still shows the previous head ${pr.head_sha} more than ${headPropagationWindowMs / 60_000} minutes after Foundry pushed ${d.pushed_head}. Check the branch ${branchFor(ctx.runId)} and the PR in GitHub, then run review again, or close the PR to end the run`,
      );
    }
    throw stop(
      `PR #${number} head is ${pr.head_sha}, not Foundry's ${d.pushed_head}. Restore ${branchFor(ctx.runId)} to ${d.pushed_head} and run review again, or close the PR to end the run`,
    );
  }
  if (!pr.draft || pr.base_ref !== ctx.baseBranch)
    throw stop(
      `PR #${number} ${pr.draft ? `targets ${JSON.stringify(pr.base_ref)}` : "is no longer a draft"}; make it a draft against ${ctx.baseBranch} again and run review, or close it to end the run`,
    );
  // Conflicts matter only while waiting for CI: once CI is recorded, or
  // during the Oracle stage, the evidence for this head is already decided.
  if (
    pr.mergeable === false &&
    state.status === "REVIEW_PENDING" &&
    d.pushed_head === state.code_revision &&
    d.ci === undefined
  ) {
    await escalateRun(
      ctx,
      state,
      "PR has merge conflicts with the base branch",
    );
    return false;
  }
  return true;
}

/** The last BRANCH_PUSHED: GitHub may still briefly report the head it replaced. */
function lastBranchPush(state: State) {
  return [...state.history]
    .reverse()
    .find((e) => e.event_type === "BRANCH_PUSHED");
}

/**
 * SIP-004 item 2: audit the workflows, then wait for the required checks
 * on the exact head and record them once (or, re-reading, supersede them).
 */
async function recordCi(
  ctx: ImplementationContext,
  deps: ReviewDependencies,
  state: State,
  supersedes: boolean,
): Promise<void> {
  const d = state.dispatch!;
  // The audit runs before the CI read and again immediately before CI is
  // recorded: the base branch may move while CI is awaited, and the recorded
  // base_tip is the tip audited at record time.
  const audit = async (): Promise<string> => {
    try {
      const { base_tip } = await onGitHub("Auditing the workflows", () =>
        auditRepositoryWorkflows(deps.github, {
          repository: ctx.repository,
          base_branch: ctx.baseBranch,
          recorded_base: d.base_sha,
          required_checks: deps.settings.required_checks,
        }),
      );
      return base_tip;
    } catch (error) {
      if (error instanceof WorkflowAuditError) throw stop(error.message);
      throw error;
    }
  };
  const baseTip = await audit();
  let result;
  try {
    result = await onGitHub("Reading CI", () =>
      pollCiEvidence(
        deps.ci,
        {
          implementation_id: state.implementation_id!,
          run_id: ctx.runId,
          repository: ctx.repository,
          pr_number: d.pull_request!,
          code_revision: state.code_revision!,
          base_tip: baseTip,
          required_checks: deps.settings.required_checks,
        },
        { ...deps.ciPoll, wait_ms: deps.settings.ci_wait_ms },
      ),
    );
  } catch (error) {
    if (error instanceof CiEvidenceError) throw stop(error.message);
    throw error;
  }
  if (result.status === "conflict") {
    await escalateRun(
      ctx,
      state,
      "PR has merge conflicts with the base branch",
    );
    return;
  }
  if (result.status === "expired") {
    const pending = result.pending
      .map((p) => `${p.name} (${p.reason})`)
      .join(", ");
    if (supersedes)
      throw stop(
        `Required checks are still pending (${pending}); nothing was recorded, the earlier evidence stands`,
        true,
      );
    const after = await ctx.append(
      "CI_WAIT_EXPIRED",
      {
        implementation_id: state.implementation_id,
        code_revision: state.code_revision,
      },
      reviewActor,
    );
    const count = after.dispatch!.ci_wait_expired;
    if (count >= maxCiWaitExpiries) {
      await escalateRun(ctx, after, ciNeverCompleted);
      return;
    }
    throw stop(
      `Required checks still pending after ${deps.settings.ci_wait_ms} ms (wait ${count} of ${maxCiWaitExpiries}): ${pending}. Run review again later`,
      true,
    );
  }
  const recordTimeTip = await audit();
  for (const log of result.logs) {
    const stored = storeArtifact(ctx.runDir, "ci", log.content);
    if (stored !== log.sha256)
      throw new Error("A CI log tail does not match its digest");
  }
  await ctx.append(
    "CI_RECORDED",
    {
      ...result.evidence,
      base_tip: recordTimeTip,
      ...(supersedes ? { supersedes: true } : {}),
    },
    reviewActor,
  );
}

/**
 * In ACCEPTED, `review` only reconciles publication and reports the next
 * step. A PR closed without merging ends the run; a merged one is left to
 * `accept`. Returns undefined when the run was escalated.
 */
async function acceptedNext(
  ctx: ImplementationContext,
  deps: ReviewDependencies,
  state: State,
): Promise<ReviewOutcome | undefined> {
  const d = state.dispatch!;
  const number = d.pull_request!;
  const pr = await onGitHub(`Reading PR #${number}`, () =>
    deps.github.pullRequest(ctx.repository, number),
  );
  assertRunPullRequest(ctx, deps, pr);
  if (!pr.merged && pr.state !== "open") {
    await escalateRun(
      ctx,
      state,
      `Pull request #${number} was closed without merging after the Oracle's ACCEPT`,
    );
    return undefined;
  }
  const line = acceptLine(
    ctx.runId,
    state.accepted_revision!,
    state.last_review_id!,
  );
  if (pr.merged)
    return {
      state,
      next: `PR #${number} was merged. If you posted the ACCEPT comment before merging, run: accept ${ctx.runId} --comment-id <id>; otherwise run: accept ${ctx.runId} --merged-without-acceptance`,
    };
  return {
    state,
    next: [
      `The Oracle accepted ${state.accepted_revision} (review ${state.last_review_id}).`,
      `To accept it, post this exact comment on PR #${number}:`,
      `  ${line}`,
      `then run: accept ${ctx.runId} --comment-id <comment id>, and then merge the PR in GitHub.`,
    ].join("\n"),
  };
}

function finished(ctx: ImplementationContext, state: State): ReviewOutcome {
  if (state.status === "HANDED_OFF")
    return {
      state,
      next: "Handed off: the owner's acceptance is recorded. Merge the PR in GitHub if you have not yet.",
    };
  const escalation = [...state.history]
    .reverse()
    .find((e) => e.event_type === "ESCALATED");
  const detail = escalation
    ? `${String(escalation.payload.reason)}: ${String(escalation.payload.detail ?? "")}`
    : (state.escalation_reason ?? "see the last review");
  return {
    state,
    next: `Escalated to the owner (${detail}). Nothing more runs for ${ctx.runId}.`,
  };
}
