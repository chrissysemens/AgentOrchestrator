import { randomUUID } from "node:crypto";
import { maxOracleRestarts, validateReview } from "./domain.ts";
import type { Review, State } from "./domain.ts";
import {
  ImplementationStoppedError,
  markSandbox,
  sandboxFlag,
} from "./implementation-run.ts";
import type {
  ImplementationContext,
  ImplementationDependencies,
} from "./implementation-run.ts";
import { reportsUsageLimit } from "./implementer.ts";
import {
  assertReviewCommentFits,
  buildOraclePrompt,
  buildReviewRecord,
  maxReviewDiffBytes,
  OracleOutputError,
  oracleReviewer,
  OracleSessionPolicyError,
  validateOracleOutput,
  verifyOracleSession,
} from "./oracle.ts";
import type {
  OracleOutput,
  PriorReview,
  RecordedCheck,
  RecordedCi,
} from "./oracle.ts";
import { PlanningProviderError } from "./planning-provider.ts";
import {
  exportDigest,
  reviewExportManifest,
  selectInstructionFiles,
} from "./review-export.ts";
import type { InstructionFile } from "./review-export.ts";
import {
  escalateRun,
  removeReviewRoot,
  reviewActor,
} from "./review-support.ts";
import { loadArtifact, storeArtifact } from "./run-artifacts.ts";
import { buildTar } from "./sandbox-tar.ts";
import { repoSlug, SandboxBusyError } from "./sandbox.ts";

/**
 * SIP-004 item 3: one Oracle review of the current revision. The export the
 * Oracle sees is built from Git and bound by its digest (REVIEW_PREPARED);
 * each attempt is journaled before the sandbox is touched; the raw output is
 * stored before anything parses it; and the review record is built only
 * from validated model output plus the runtime's own facts.
 */

/** What the Oracle reviews: the candidate's files and the base's instructions. */
export type ReviewExport = {
  archive: Buffer;
  digest: string;
  instructions: InstructionFile[];
};

export async function buildReviewExport(
  deps: Pick<ImplementationDependencies, "git">,
  baseSha: string,
  codeRevision: string,
): Promise<ReviewExport> {
  const blob = (sha: string) => deps.git.blob(sha);
  const instructions = await selectInstructionFiles(
    await deps.git.baseManifest(baseSha),
    blob,
  );
  const files = reviewExportManifest(
    await deps.git.baseManifest(codeRevision),
    new Set(instructions.map((file) => file.path)),
  );
  return {
    archive: buildTar(await deps.git.baseArchiveEntries(files)),
    digest: await exportDigest(files, blob),
    instructions,
  };
}

/** `git diff --stat` and the full diff, never through external tools. */
export async function reviewDiff(
  deps: Pick<ImplementationDependencies, "git">,
  baseSha: string,
  codeRevision: string,
): Promise<{ stat: string; diff: Buffer }> {
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color"];
  const stat = await deps.git.text([
    "diff",
    ...flags,
    "--stat=200",
    baseSha,
    codeRevision,
    "--",
  ]);
  const diff = await deps.git.run(
    ["diff", ...flags, baseSha, codeRevision, "--"],
    { maxOutputBytes: 64 * 1024 * 1024 },
  );
  return { stat, diff };
}

/** Record REVIEW_PREPARED with the runtime's own digest of the export. */
export async function prepareReview(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
): Promise<void> {
  const exported = await buildReviewExport(
    deps,
    state.dispatch!.base_sha,
    state.code_revision!,
  );
  await ctx.append(
    "REVIEW_PREPARED",
    {
      implementation_id: state.implementation_id,
      code_revision: state.code_revision,
      review_digest: exported.digest,
    },
    reviewActor,
  );
}

/** The CI_RECORDED evidence of the current revision (the latest, if superseded). */
export function recordedCi(state: State): RecordedCi {
  const event = [...state.history]
    .reverse()
    .find(
      (e) =>
        e.event_type === "CI_RECORDED" &&
        e.payload.code_revision === state.code_revision,
    );
  if (!event) throw new Error("No CI evidence recorded for this revision");
  return {
    code_revision: event.payload.code_revision as string,
    passed: event.payload.passed as boolean,
    base_tip: event.payload.base_tip as string,
    results: event.payload.results as RecordedCheck[],
    refs: event.payload.refs as string[],
  };
}

/** The stored log tails bound into CI evidence. */
export function ciLogTails(
  runDir: string,
  ci: Pick<RecordedCi, "results">,
): { name: string; text: string }[] {
  return ci.results
    .filter((result) => result.log_tail_sha256)
    .map((result) => ({
      name: result.name,
      text: loadArtifact(runDir, "ci", result.log_tail_sha256!).toString(
        "utf8",
      ),
    }));
}

function priorReviews(state: State): PriorReview[] {
  return state.history
    .filter((e) => e.event_type === "ORACLE_REVIEWED")
    .map((e) => {
      const review = e.payload.review as Review;
      return {
        review_id: review.review_id,
        code_revision: review.code_revision,
        verdict: review.verdict,
        findings: review.findings,
        ...(review.escalation_reason
          ? { escalation_reason: review.escalation_reason }
          : {}),
      };
    });
}

/**
 * Re-read a stored Oracle output: it must still match its digest, report the
 * same session and validate as before.
 */
export function loadOracleOutput(
  runDir: string,
  outputSha256: string,
  sessionId: string,
): OracleOutput {
  const raw = loadArtifact(runDir, "oracle", outputSha256).toString("utf8");
  const session = verifyOracleSession(raw);
  if (session.sessionId !== sessionId)
    throw new Error("Stored Oracle output belongs to another session");
  return validateOracleOutput(session.output);
}

/** What an Oracle attempt is checked against (the journaled facts). */
type AttemptInputs = {
  exported: ReviewExport;
  prompt: string;
};

/**
 * The diff and prompt for the current revision, or undefined after
 * escalating a diff too large for automated review.
 */
export async function attemptInputs(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
): Promise<AttemptInputs | undefined> {
  const d = state.dispatch!;
  const { stat, diff } = await reviewDiff(
    deps,
    d.base_sha,
    state.code_revision!,
  );
  if (diff.length > maxReviewDiffBytes) {
    await escalateRun(
      ctx,
      state,
      `diff too large for automated review (${diff.length} bytes, limit ${maxReviewDiffBytes}); review manually`,
    );
    return undefined;
  }
  const exported = await buildReviewExport(
    deps,
    d.base_sha,
    state.code_revision!,
  );
  if (exported.digest !== d.review_digest)
    throw new Error(
      "The review export no longer matches REVIEW_PREPARED; the runtime checkout's objects changed",
    );
  const ci = recordedCi(state);
  const prompt = buildOraclePrompt({
    repository: ctx.repository,
    runId: ctx.runId,
    issueNumber: ctx.issueNumber,
    issueTitle: state.title,
    sipRevision: state.approved_revision!,
    sipSha256: state.approved_sha256!,
    sipMarkdown: ctx.sipMarkdown(state),
    baseSha: d.base_sha,
    codeRevision: state.code_revision!,
    repairNumber: state.repair_count,
    priorReviews: priorReviews(state),
    ci,
    logTails: ciLogTails(ctx.runDir, ci),
    instructions: exported.instructions,
    diffStat: stat,
    diff: diff.toString("utf8"),
  });
  return { exported, prompt };
}

/**
 * Close an attempt left open by a crash: it counts as failed. If the wrapper
 * recorded a credential match before the crash, the attempt closes as that
 * match (outcome 1), so the run escalates as a credential leak whatever its
 * remaining attempt budget.
 */
export async function closeOpenAttempt(
  ctx: ImplementationContext,
  deps: Pick<ImplementationDependencies, "sandbox">,
  state: State,
): Promise<void> {
  const credential = await deps.sandbox.credentialRecorded(ctx.runId);
  await ctx.append(
    "ORACLE_ATTEMPT_FINISHED",
    {
      implementation_id: state.implementation_id,
      attempt: state.dispatch!.oracle_attempt,
      exit_status: "failed",
      ...(credential ? { failure: "credential" } : {}),
    },
    reviewActor,
  );
}

export const credentialLeakDetail =
  "credential in Oracle output: the wrapper withheld the Oracle's output";

/** Outcome 1: the run escalates; the attempt is never retried. */
export async function escalateCredentialLeak(
  ctx: ImplementationContext,
  state: State,
): Promise<void> {
  await escalateRun(ctx, state, credentialLeakDetail);
}

/** True when the revision's charged Oracle attempts are used up. */
export function oracleBudgetExhausted(state: State): boolean {
  const d = state.dispatch!;
  return (
    d.oracle_last_exit === "failed" && d.oracle_restarts >= maxOracleRestarts
  );
}

/**
 * One Oracle attempt, with its outcomes checked in the order of SIP-004
 * item 3. Returns normally after recording the outcome; throws
 * ImplementationStoppedError for a transient stop (exit 4).
 */
export async function runOracleAttempt(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  inputs: AttemptInputs,
): Promise<void> {
  const d = state.dispatch!;
  const number = d.oracle_attempt + 1;
  // Journaled before the sandbox is touched, so a crash still counts.
  await ctx.append(
    "ORACLE_ATTEMPT_STARTED",
    {
      implementation_id: state.implementation_id,
      code_revision: state.code_revision,
      attempt: number,
    },
    reviewActor,
  );
  const finish = (
    exit_status: "success" | "failed" | "transient",
    extra: {
      output_sha256?: string;
      session_id?: string;
      failure?: "credential";
    } = {},
  ) =>
    ctx.append(
      "ORACLE_ATTEMPT_FINISHED",
      {
        implementation_id: state.implementation_id,
        attempt: number,
        exit_status,
        ...extra,
      },
      reviewActor,
    );
  try {
    // Lifecycle: cleanup-review, prepare-review, review, cleanup-review.
    await deps.sandbox.cleanupReview(ctx.runId);
    markSandbox(ctx, sandboxFlag.review, true);
    const digest = await deps.sandbox.prepareReview(
      ctx.runId,
      repoSlug(ctx.repository),
      inputs.exported.archive,
    );
    if (digest !== d.review_digest) {
      await finish("failed");
      await removeReviewRoot(ctx, deps);
      return;
    }
    const outcome = await deps.sandbox.review(ctx.runId, inputs.prompt);
    // 1. The wrapper found the Oracle's own credential: nothing is stored,
    //    posted or retried.
    //    The failure is journaled with the attempt, so a crash before the
    //    escalation still escalates on resume instead of retrying.
    if (outcome.status === "credential") {
      const finished = await finish("failed", { failure: "credential" });
      await escalateCredentialLeak(ctx, finished);
      await removeReviewRoot(ctx, deps);
      return;
    }
    // 2. Everything else is stored, by digest, before it is parsed.
    const outputSha256 =
      outcome.stdout === undefined
        ? undefined
        : storeArtifact(ctx.runDir, "oracle", Buffer.from(outcome.stdout));
    const stored = outputSha256 ? { output_sha256: outputSha256 } : {};
    await removeReviewRoot(ctx, deps).catch(() => {
      // The attempt's outcome is recorded first; the removal is retried by
      // the next attempt or at the end of the run.
    });
    if (outcome.status === "failed") {
      if (reportsUsageLimit(outcome.stdout)) {
        await finish("transient", stored);
        throw new ImplementationStoppedError(
          "Claude Code usage limit reached for the Oracle; try again later",
          true,
        );
      }
      await finish("failed", stored);
      return;
    }
    // 3. The session and the model's output.
    let sessionId: string;
    try {
      const session = verifyOracleSession(outcome.stdout);
      sessionId = session.sessionId;
      if (d.implementer_session_ids.includes(sessionId))
        throw new OracleSessionPolicyError(
          "The Oracle reported an implementer session",
        );
      const output = validateOracleOutput(session.output);
      // The whole comment, with the real CI references, must fit too.
      assertReviewCommentFits(output, {
        runId: ctx.runId,
        binding: {
          implementationId: state.implementation_id!,
          sipRevision: state.approved_revision!,
          sipSha256: state.approved_sha256!,
          codeRevision: state.code_revision!,
          repairCount: state.repair_count,
          ci: recordedCi(state),
        },
      });
    } catch (error) {
      if (
        error instanceof PlanningProviderError &&
        error.code === "USAGE_EXHAUSTED"
      ) {
        await finish("transient", stored);
        throw new ImplementationStoppedError(error.message, true);
      }
      if (
        error instanceof OracleSessionPolicyError ||
        error instanceof OracleOutputError
      ) {
        await finish("failed", stored);
        return;
      }
      throw error;
    }
    // 4. Success.
    await finish("success", { ...stored, session_id: sessionId });
  } catch (error) {
    if (error instanceof ImplementationStoppedError) throw error;
    if (error instanceof SandboxBusyError) {
      // The lock was never acquired, so the Oracle did not run: not charged.
      await finish("transient");
      throw new ImplementationStoppedError(error.message, true);
    }
    // Leave the attempt open: the next review closes it as failed.
    throw error;
  }
}

/**
 * After the successful attempt: rebuild the output from storage, then
 * either escalate (a model ACCEPT against failed CI, or a record the runtime
 * cannot validate) or record ORACLE_REVIEWED under the Oracle's actor.
 */
export async function recordReview(
  ctx: ImplementationContext,
  state: State,
  now: () => Date,
): Promise<void> {
  const d = state.dispatch!;
  const { output_sha256, session_id } = d.oracle_output!;
  const output = loadOracleOutput(ctx.runDir, output_sha256, session_id);
  const ci = d.ci!;
  // 5. Never a verdict the evidence cannot support.
  if (output.verdict === "ACCEPT" && !ci.passed) {
    await escalateRun(
      ctx,
      state,
      `Oracle accepted while required checks were not passing (model verdict ACCEPT, output sha256 ${output_sha256})`,
    );
    return;
  }
  // 6. The review record: the model's verdict and findings, the runtime's facts.
  const review = buildReviewRecord(output, {
    reviewId: `review-${randomUUID()}`,
    implementationId: state.implementation_id!,
    sipRevision: state.approved_revision!,
    sipSha256: state.approved_sha256!,
    codeRevision: state.code_revision!,
    repairCount: state.repair_count,
    ci,
    timestamp: now().toISOString(),
  });
  try {
    validateReview(
      review,
      {
        implementation_id: state.implementation_id!,
        sip_revision: state.approved_revision!,
        sip_sha256: state.approved_sha256!,
        code_revision: state.code_revision!,
      },
      state.repair_count,
    );
  } catch (error) {
    await escalateRun(
      ctx,
      state,
      `runtime defect: the review record failed validation (${(error as Error).message})`,
    );
    return;
  }
  await ctx.append(
    "ORACLE_REVIEWED",
    {
      review,
      output_sha256,
      session_id,
      review_digest: d.review_digest,
    },
    oracleReviewer,
  );
}
