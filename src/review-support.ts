import type { State } from "./domain.ts";
import {
  GitHubTransientError,
  GitHubWriteError,
} from "./github-write-gateway.ts";
import type { PullRequestDetail } from "./github-write-gateway.ts";
import {
  branchFor,
  ImplementationStoppedError,
  markSandbox,
  sandboxFlag,
  sandboxMayExist,
} from "./implementation-run.ts";
import type {
  ImplementationContext,
  ImplementationDependencies,
} from "./implementation-run.ts";
import { SandboxBusyError } from "./sandbox.ts";

/**
 * Shared pieces of the SIP-004 review commands (`review`, `accept`): the
 * runtime's actor, escalation, GitHub error mapping and sandbox removal.
 */

/** The runtime actor for every SIP-004 event except ORACLE_REVIEWED and HUMAN_ACCEPTED. */
export const reviewActor = "agent:foundry:review";

export type EscalationReason =
  "POLICY_FAILURE" | "PROVIDER_FAILURE" | "DEFECTIVE_SIP" | "REDESIGN";

export async function escalateRun(
  ctx: ImplementationContext,
  state: State,
  detail: string,
  reason: EscalationReason = "POLICY_FAILURE",
): Promise<State> {
  return ctx.append(
    "ESCALATED",
    { implementation_id: state.implementation_id, reason, detail },
    reviewActor,
  );
}

/**
 * Run a GitHub call. 5xx, 429 and network errors stop with exit 4; any other
 * GitHub refusal stops with exit 1. Nothing is recorded either way.
 */
export async function onGitHub<T>(
  what: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof GitHubTransientError)
      throw new ImplementationStoppedError(`${what}: ${error.message}`, true);
    if (error instanceof GitHubWriteError)
      throw new ImplementationStoppedError(`${what}: ${error.message}`, false);
    throw error;
  }
}

/** A sandbox removal failure: transient only for a busy lock (as SIP-003). */
function removalStopped(what: string, error: unknown): Error {
  return new ImplementationStoppedError(
    `The ${what} could not be removed (${(error as Error).message}); run review again to retry the removal`,
    error instanceof SandboxBusyError,
  );
}

export async function removeImplementerRoot(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
): Promise<void> {
  if (!sandboxMayExist(ctx, sandboxFlag.implementer)) return;
  try {
    await deps.sandbox.cleanup(ctx.runId);
  } catch (error) {
    throw removalStopped("implementer sandbox", error);
  }
  markSandbox(ctx, sandboxFlag.implementer, false);
}

export async function removeReviewRoot(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
): Promise<void> {
  if (!sandboxMayExist(ctx, sandboxFlag.review)) return;
  try {
    await deps.sandbox.cleanupReview(ctx.runId);
  } catch (error) {
    throw removalStopped("Oracle's review copy", error);
  }
  markSandbox(ctx, sandboxFlag.review, false);
}

/** The run's own PR: Foundry's branch, in this repository, by the machine user. */
export function assertRunPullRequest(
  ctx: ImplementationContext,
  deps: Pick<ImplementationDependencies, "machineUser">,
  pr: PullRequestDetail,
): void {
  if (
    pr.head_ref !== branchFor(ctx.runId) ||
    pr.head_repository.toLowerCase() !== ctx.repository.toLowerCase() ||
    pr.author_id !== deps.machineUser.id
  )
    throw new ImplementationStoppedError(
      `PR #${pr.number} is not this run's pull request`,
      false,
    );
}
