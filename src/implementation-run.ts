import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { maxFixRounds, maxImplementerRestarts } from "./domain.ts";
import type { Event, FoundryDispatch, State } from "./domain.ts";
import {
  buildImplementerPrompt,
  implementerSessionId,
  ImplementerSessionPolicyError,
  reportsUsageLimit,
  verifyImplementerSession,
} from "./implementer.ts";
import type { RepairTaskData } from "./implementer.ts";
import type { Review } from "./domain.ts";
import { loadArtifact } from "./run-artifacts.ts";
import {
  AskPass,
  GitCommandError,
  githubRemote,
  remoteBranchHead,
} from "./implementation-git.ts";
import type { HardenedGit } from "./implementation-git.ts";
import {
  GitHubTransientError,
  matchingPullRequest,
  unusablePullRequest,
} from "./github-write-gateway.ts";
import type {
  GitHubWriteGateway,
  PullRequestSummary,
} from "./github-write-gateway.ts";
import { PlanningProviderError } from "./planning-provider.ts";
import { buildTar, parseTar, TarFormatError } from "./sandbox-tar.ts";
import { repoSlug, SandboxBusyError } from "./sandbox.ts";
import type { SandboxPort } from "./sandbox.ts";
import {
  diffSnapshot,
  scanForSecrets,
  SnapshotPolicyError,
} from "./snapshot-policy.ts";
import type { BaseEntry } from "./snapshot-policy.ts";

export const implementerActor = "agent:foundry:implementation";

/** Everything the dispatch needs from outside; all of it is injectable. */
export type ImplementationDependencies = {
  sandbox: SandboxPort;
  github: GitHubWriteGateway;
  git: HardenedGit;
  /** The machine user's classic token (owner-only file); never logged. */
  writeToken: string;
  /** The machine user's GitHub ID, from the identity preflight. */
  machineUser: { id: number; login: string };
  /** Every token value the runtime holds, for the secret scan. */
  runtimeSecrets: string[];
  forbiddenPaths: string[];
  checkNames: string[];
  /** Tests only: a local remote instead of https://github.com/<repo>.git. */
  remoteUrl?: string;
};

const remoteOf = (
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
) => deps.remoteUrl ?? githubRemote(ctx.repository);

/** The slice of the planning run that dispatch may use. */
export type ImplementationContext = {
  runId: string;
  repository: string;
  baseBranch: string;
  issueNumber: number;
  runDir: string;
  /** Verified replay; throws when an approval no longer verifies. */
  state(): Promise<State>;
  events(): Event[];
  /**
   * Verified append (approvals are re-verified on every write). The actor
   * defaults to the runtime's implementation actor.
   */
  append(
    type: string,
    payload: Record<string, unknown>,
    actor?: string,
  ): Promise<State>;
  sipMarkdown(state: State): string;
  record: {
    put(key: string, value: unknown): void;
    get(key: string): unknown;
  };
};

/** The run stopped for a reason that is not a policy failure; resume later. */
export class ImplementationStoppedError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(message);
    this.name = "ImplementationStoppedError";
  }
}

const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");

export const branchFor = (runId: string) => `foundry/${runId}`;

/**
 * Whether a sandbox root may still exist (SIP-004 "Sandbox removal"): a
 * marker file beside the run's state, created before the wrapper prepares a
 * root and deleted once its removal succeeded, so a failed removal is
 * retried by the next command. (The record store is immutable, so the
 * marker is a plain runtime-private file.)
 */
export const sandboxFlag = {
  implementer: "implementer",
  review: "review",
} as const;

const markerPath = (runDir: string, kind: string) =>
  join(runDir, "sandbox", `${kind}.present`);

export function markSandbox(
  ctx: Pick<ImplementationContext, "runDir">,
  kind: string,
  present: boolean,
): void {
  const path = markerPath(ctx.runDir, kind);
  if (present) {
    mkdirSync(join(ctx.runDir, "sandbox"), { recursive: true, mode: 0o700 });
    writeFileSync(path, "", { mode: 0o600 });
  } else {
    rmSync(path, { force: true });
  }
}

export function sandboxMayExist(
  ctx: Pick<ImplementationContext, "runDir">,
  kind: string,
): boolean {
  return existsSync(markerPath(ctx.runDir, kind));
}

/** Version 2 (SIP-004) runs carry repair_index on implementer events. */
const repairField = (d: FoundryDispatch) =>
  d.dispatch_version === 2 ? { repair_index: d.repair_index } : {};

/**
 * SIP-004: once a version 2 run has its PR, `implement` never acts on it
 * again; review and repair belong to `review`. Version 1 (SIP-003) runs keep
 * their behaviour.
 */
export function pastPullRequest(state: State): boolean {
  return (
    state.dispatch?.dispatch_version === 2 &&
    state.dispatch.pull_request !== undefined
  );
}

/**
 * Drive one Foundry-dispatched implementation as far as it can go, step by
 * step, from durable state only. Every step is idempotent and reconciles
 * external effects before repeating them (SIP-003 resume matrix).
 */
export async function runImplementation(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
): Promise<State> {
  await deps.git.assertNoUrlRewrites();
  const initial = await ctx.state();
  if (pastPullRequest(initial))
    throw new ImplementationStoppedError(
      `Run ${ctx.runId} has its draft PR #${initial.dispatch!.pull_request}; implement does nothing after PR_OPENED. Run review ${ctx.runId} instead`,
      false,
    );
  const askpass = new AskPass();
  try {
    for (let step = 0; step < 64; step++) {
      const state = await ctx.state();
      const next = await advanceImplementation(ctx, deps, state, askpass);
      if (!next) {
        const final = await ctx.state();
        await releaseSandbox(ctx, deps, final);
        return final;
      }
    }
    throw new Error("Implementation did not settle");
  } finally {
    askpass.dispose();
  }
}

/**
 * Once a run is finished (draft PR recorded) or escalated, remove its sandbox
 * directory so no later check can read this repository's workspace. A
 * failure is reported, never hidden: the run stops (transiently) with the
 * sandbox still present, and the next `implement` (or, once a version 2 run
 * has its PR, `review`) retries the removal.
 */
async function releaseSandbox(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
): Promise<void> {
  const finished =
    state.status === "ESCALATED" ||
    (state.status === "REVIEW_PENDING" &&
      state.dispatch?.pull_request !== undefined);
  if (!finished || !state.dispatch) return;
  try {
    await deps.sandbox.cleanup(ctx.runId);
    markSandbox(ctx, sandboxFlag.implementer, false);
  } catch (error) {
    // Only lock contention is transient; any other wrapper refusal needs the
    // operator (see docs/IMPLEMENTATION-OPERATIONS.md, removing a sandbox).
    const retry = pastPullRequest(state) ? "review" : "implement";
    throw new ImplementationStoppedError(
      `The run is ${state.status}, but its sandbox could not be removed (${(error as Error).message}); run ${retry} again to retry the removal`,
      error instanceof SandboxBusyError,
    );
  }
}

/**
 * Perform the next implementation step: the original implementation, a
 * repair (SIP-004), the push of a submitted revision and the draft PR.
 * Returns false when nothing more can be done now.
 */
export async function advanceImplementation(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  askpass: AskPass,
): Promise<boolean> {
  if (state.status === "APPROVED") {
    await start(ctx, deps, state, askpass);
    return true;
  }
  if (state.status === "IMPLEMENTING" || state.status === "REPAIRING") {
    const d = state.dispatch;
    if (!d)
      throw new Error(
        "This run's implementation was not dispatched by Foundry; nothing to do",
      );
    if (d.validated_tree) {
      await commit(ctx, deps, state, d);
      return true;
    }
    if (d.attempt === 0 || d.attempt_open || d.last_exit !== "success") {
      return attempt(ctx, deps, state, d, d.attempt === 0 ? 0 : d.round);
    }
    const checked = d.checks[d.round];
    if (!checked) {
      await runChecks(ctx, deps, state, d);
      return true;
    }
    if (checked.passed) {
      await ctx.append("SNAPSHOT_VALIDATED", {
        implementation_id: state.implementation_id,
        tree: checked.tree,
        ...repairField(d),
      });
      return true;
    }
    if (d.round >= maxFixRounds) {
      await escalate(
        ctx,
        state,
        `Checks still fail after the fix rounds${repairSuffix(d)}`,
      );
      return false;
    }
    return attempt(ctx, deps, state, d, d.round + 1);
  }
  if (state.status === "REVIEW_PENDING" && state.dispatch) {
    const d = state.dispatch;
    if (d.pushed_head !== state.code_revision) {
      await push(ctx, deps, state, askpass);
      return true;
    }
    if (d.pull_request === undefined) {
      await openPullRequest(ctx, deps, state, d);
      return true;
    }
  }
  return false;
}

const repairSuffix = (d: FoundryDispatch) =>
  d.repair_index > 0 ? ` of repair ${d.repair_index}` : "";

async function escalate(
  ctx: ImplementationContext,
  state: State,
  detail: string,
): Promise<void> {
  await ctx.append("ESCALATED", {
    implementation_id: state.implementation_id,
    reason: "POLICY_FAILURE",
    detail,
  });
}

async function start(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  askpass: AskPass,
): Promise<void> {
  const baseRef = `refs/foundry/base/${ctx.runId}`;
  try {
    await deps.git.run(
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        remoteOf(ctx, deps),
        `+refs/heads/${ctx.baseBranch}:${baseRef}`,
      ],
      {
        env: askpass.env(deps.writeToken),
        redact: [deps.writeToken],
        timeoutMs: 300_000,
      },
    );
  } catch (error) {
    if (error instanceof GitCommandError)
      throw new ImplementationStoppedError(
        "Could not fetch the base branch; check the network and try again",
        true,
      );
    throw error;
  }
  const base = await deps.git.resolveRef(baseRef);
  if (!base || !/^[a-f0-9]{40}$/.test(base))
    throw new Error("Fetched base branch has no commit");
  await ctx.append("IMPLEMENTATION_STARTED", {
    revision: state.approved_revision,
    sha256: state.approved_sha256,
    implementation_id: `impl-${randomUUID()}`,
    dispatch: "foundry",
    base_sha: base,
    // SIP-004: runs started from now on may enter review and repair.
    dispatch_version: 2,
  });
}

async function baseArchive(
  deps: ImplementationDependencies,
  base: string,
): Promise<{ archive: Buffer; manifest: BaseEntry[] }> {
  const manifest = await deps.git.baseManifest(base);
  return {
    archive: buildTar(await deps.git.baseArchiveEntries(manifest)),
    manifest,
  };
}

/** A round is identified by (repair_index, round); repair 0 is the original. */
type RoundKey = { repair: number; round: number };

const repairOf = (payload: Record<string, unknown>) =>
  typeof payload.repair_index === "number" ? payload.repair_index : 0;

const currentRound = (d: FoundryDispatch, round = d.round): RoundKey => ({
  repair: d.repair_index,
  round,
});

/** (repair_index, round) of each attempt, and its outcome, from the journal. */
function attemptRounds(events: Event[], implementationId: string) {
  const rounds = new Map<number, RoundKey>();
  const outcomes = new Map<number, string>();
  for (const e of events) {
    if (e.payload.implementation_id !== implementationId) continue;
    if (e.event_type === "IMPLEMENTER_ATTEMPT_STARTED")
      rounds.set(e.payload.attempt as number, {
        repair: repairOf(e.payload),
        round: e.payload.round as number,
      });
    if (e.event_type === "IMPLEMENTER_ATTEMPT_FINISHED")
      outcomes.set(
        e.payload.attempt as number,
        e.payload.exit_status as string,
      );
  }
  return { rounds, outcomes };
}

/** The successful attempt of a round, whose snapshot represents that round. */
function successfulAttempt(
  events: Event[],
  implementationId: string,
  key: RoundKey,
): number {
  const { rounds, outcomes } = attemptRounds(events, implementationId);
  const found = [...rounds.entries()]
    .filter(
      ([a, r]) =>
        r.repair === key.repair &&
        r.round === key.round &&
        outcomes.get(a) === "success",
    )
    .map(([a]) => a);
  if (found.length !== 1)
    throw new Error(
      `No unique successful attempt for round ${key.round}${key.repair > 0 ? ` of repair ${key.repair}` : ""}`,
    );
  return found[0]!;
}

function snapshotKey(implementationId: string, attemptNumber: number) {
  return `snapshot:${implementationId}:a${attemptNumber}`;
}

/** Persist a snapshot archive immutably (fsync + link, never overwritten). */
function storeSnapshot(
  ctx: ImplementationContext,
  implementationId: string,
  attemptNumber: number,
  archive: Buffer,
): void {
  const directory = join(ctx.runDir, "implementation");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const digestHex = sha256(archive);
  const path = join(
    directory,
    `${implementationId}-a${attemptNumber}-${digestHex}.tar`,
  );
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, archive);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temporary);
  }
  ctx.record.put(snapshotKey(implementationId, attemptNumber), {
    path,
    sha256: digestHex,
  });
}

/** Session output kept per attempt: the head (with system/init) and tail. */
export const sessionOutputLimit = 4 * 1024 * 1024;

/**
 * Keep the implementer's session output (bounded) beside the run's state, so
 * a refused or failed attempt can be diagnosed. Runtime-private (0600),
 * written to a fresh temporary file and renamed into place; it is the CLI's
 * own report and never feeds back into any decision. Output over the limit
 * keeps its first and last halves, so the system/init event survives.
 */
export function storeSessionOutput(
  runDir: string,
  implementationId: string,
  attemptNumber: number,
  stdout: string,
): void {
  const directory = join(runDir, "implementation");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(
    directory,
    `${implementationId}-a${attemptNumber}-session.json`,
  );
  let bytes = Buffer.from(stdout, "utf8");
  if (bytes.length > sessionOutputLimit) {
    const half = sessionOutputLimit / 2;
    bytes = Buffer.concat([
      bytes.subarray(0, half),
      Buffer.from("\n[... truncated ...]\n"),
      bytes.subarray(bytes.length - half),
    ]);
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

function loadSnapshot(
  ctx: ImplementationContext,
  implementationId: string,
  attemptNumber: number,
): Buffer {
  const record = ctx.record.get(
    snapshotKey(implementationId, attemptNumber),
  ) as { path: string; sha256: string } | undefined;
  if (!record)
    throw new Error(`Snapshot of attempt ${attemptNumber} is missing`);
  const archive = readFileSync(record.path);
  if (sha256(archive) !== record.sha256)
    throw new Error(
      `Snapshot of attempt ${attemptNumber} no longer matches its digest`,
    );
  return archive;
}

function checkOutputKey(
  implementationId: string,
  key: RoundKey,
  digestHex: string,
) {
  // Repair rounds get their own keys; the original rounds keep SIP-003's.
  const repair = key.repair > 0 ? `p${key.repair}:` : "";
  return `checks:${implementationId}:${repair}r${key.round}:${digestHex}`;
}

/**
 * The task data of a repair (SIP-004 item 5): the findings of the review it
 * answers and the CI evidence recorded for the rejected revision, with its
 * stored log tails.
 */
export function repairTaskData(
  events: Event[],
  runDir: string,
  state: State,
): RepairTaskData {
  const reviewEvent = [...events]
    .reverse()
    .find(
      (e) =>
        e.event_type === "ORACLE_REVIEWED" &&
        (e.payload.review as Review | undefined)?.review_id ===
          state.last_review_id,
    );
  if (!reviewEvent)
    throw new Error("The review this repair answers is missing");
  const review = reviewEvent.payload.review as Review;
  const ciEvent = [...events]
    .reverse()
    .find(
      (e) =>
        e.event_type === "CI_RECORDED" &&
        e.payload.code_revision === state.code_revision,
    );
  const results = (ciEvent?.payload.results ?? []) as {
    name: string;
    conclusion: string;
    failed_steps?: string[];
    log_tail_sha256?: string;
  }[];
  return {
    number: state.dispatch!.repair_index,
    reviewId: review.review_id,
    findings: review.findings,
    ci: ciEvent
      ? {
          passed: ciEvent.payload.passed === true,
          results: results.map((r) => ({
            name: r.name,
            conclusion: r.conclusion,
            ...(r.failed_steps ? { failed_steps: r.failed_steps } : {}),
          })),
        }
      : undefined,
    logTails: results
      .filter((r) => r.log_tail_sha256)
      .map((r) => ({
        name: r.name,
        text: loadArtifact(runDir, "ci", r.log_tail_sha256!).toString("utf8"),
      })),
  };
}

/** Run (or rerun) the implementer for a round, inside its budgets. */
async function attempt(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  d: FoundryDispatch,
  round: number,
): Promise<boolean> {
  const implementationId = state.implementation_id!;
  const isRetry = d.attempt > 0 && round === d.round;
  const charged = isRetry && (d.attempt_open || d.last_exit === "failed");
  if (charged && d.restarts >= maxImplementerRestarts) {
    await escalate(ctx, state, "Implementer restart budget exhausted");
    return false;
  }
  // A repair's task data is read (and its stored log tails verified) before
  // the attempt is journaled, so a local problem never costs an attempt.
  const repair =
    d.repair_index > 0
      ? repairTaskData(ctx.events(), ctx.runDir, state)
      : undefined;
  const number = d.attempt + 1;
  // Journaled before the sandbox is touched, so a crash still counts.
  await ctx.append("IMPLEMENTER_ATTEMPT_STARTED", {
    implementation_id: implementationId,
    attempt: number,
    round,
    ...repairField(d),
  });
  const version2 = d.dispatch_version === 2;
  const finish = (
    exit_status: "success" | "failed" | "transient",
    sessionId?: string,
  ) =>
    ctx.append("IMPLEMENTER_ATTEMPT_FINISHED", {
      implementation_id: implementationId,
      attempt: number,
      exit_status,
      ...repairField(d),
      // SIP-004: the CLI's session, required on success, kept when reported.
      ...(version2 && sessionId ? { session_id: sessionId } : {}),
    });
  const events = ctx.events();
  let archive: Buffer;
  let previousOutput: string | undefined;
  if (round === 0) {
    // A repair starts from the current candidate, not from the base.
    const from = d.repair_index > 0 ? state.code_revision! : d.base_sha;
    archive = (await baseArchive(deps, from)).archive;
  } else {
    archive = loadSnapshot(
      ctx,
      implementationId,
      successfulAttempt(events, implementationId, currentRound(d, round - 1)),
    );
    const checksEvent = [...events]
      .reverse()
      .find(
        (e) =>
          e.event_type === "CHECKS_RECORDED" &&
          e.payload.implementation_id === implementationId &&
          repairOf(e.payload) === d.repair_index &&
          e.payload.round === round - 1,
      );
    const stored = ctx.record.get(
      checkOutputKey(
        implementationId,
        currentRound(d, round - 1),
        String(checksEvent?.payload.output_sha256),
      ),
    ) as { output: string } | undefined;
    previousOutput = stored?.output ?? "";
  }
  let implemented = false;
  try {
    // Every mode first stops this run's orphaned units (wrapper contract).
    await deps.sandbox.cleanup(ctx.runId);
    markSandbox(ctx, sandboxFlag.implementer, true);
    await deps.sandbox.prepare(ctx.runId, repoSlug(ctx.repository), archive);
    const outcome = await deps.sandbox.implement(
      ctx.runId,
      buildImplementerPrompt({
        repository: ctx.repository,
        issueNumber: ctx.issueNumber,
        issueTitle: state.title,
        sipRevision: state.approved_revision!,
        sipSha256: state.approved_sha256!,
        sipMarkdown: ctx.sipMarkdown(state),
        round,
        previousCheckOutput: previousOutput,
        checkNames: deps.checkNames,
        repair,
      }),
    );
    if (outcome.stdout !== undefined)
      storeSessionOutput(ctx.runDir, implementationId, number, outcome.stdout);
    const sessionId = implementerSessionId(outcome.stdout);
    if (outcome.status === "failed") {
      if (reportsUsageLimit(outcome.stdout)) {
        await finish("transient", sessionId);
        throw new ImplementationStoppedError(
          "Claude Code usage limit reached; try again later",
          true,
        );
      }
      await finish("failed", sessionId);
      return true;
    }
    try {
      verifyImplementerSession(outcome.stdout);
      if (version2 && !sessionId)
        throw new ImplementerSessionPolicyError(
          "Implementer session reported no session ID",
        );
    } catch (error) {
      if (
        error instanceof PlanningProviderError &&
        error.code === "USAGE_EXHAUSTED"
      ) {
        await finish("transient", sessionId);
        throw new ImplementationStoppedError(error.message, true);
      }
      if (error instanceof ImplementerSessionPolicyError) {
        await finish("failed", sessionId);
        await escalate(ctx, state, error.message);
        return false;
      }
      await finish("failed", sessionId);
      return true;
    }
    implemented = true;
    const snapshot = await deps.sandbox.snapshot(ctx.runId);
    storeSnapshot(ctx, implementationId, number, snapshot);
    await finish("success", sessionId);
    return true;
  } catch (error) {
    if (error instanceof ImplementationStoppedError) throw error;
    if (error instanceof SandboxBusyError) {
      // Contention before the implementer ran is free; once it has run (and
      // spent usage), losing its snapshot is charged like any failure.
      await finish(implemented ? "failed" : "transient");
      throw new ImplementationStoppedError(error.message, true);
    }
    // Leave the attempt open: the next run counts it as a restart.
    throw error;
  }
}

/** Validate a round's snapshot, then run the configured checks against it. */
async function runChecks(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  d: FoundryDispatch,
): Promise<void> {
  const implementationId = state.implementation_id!;
  const archive = loadSnapshot(
    ctx,
    implementationId,
    successfulAttempt(ctx.events(), implementationId, currentRound(d)),
  );
  // The policy and the secret scan compare against the base, so a repair is
  // held to the cumulative SIP-003 limits.
  const tree = await validatedTree(deps, d.base_sha, archive).catch(
    async (error: unknown) => {
      if (error instanceof SnapshotPolicyError) {
        await escalate(ctx, state, `Snapshot rejected: ${error.message}`);
        return undefined;
      }
      throw error;
    },
  );
  if (!tree) return;
  if (await refuseEmptyRepair(ctx, state, d, tree)) return;
  try {
    // The check copy is made from exactly this archive.
    await deps.sandbox.cleanup(ctx.runId);
    markSandbox(ctx, sandboxFlag.implementer, true);
    await deps.sandbox.prepare(ctx.runId, repoSlug(ctx.repository), archive);
    const report = await deps.sandbox.check(ctx.runId);
    const output = report.output.slice(-64 * 1024);
    const outputDigest = sha256(output);
    ctx.record.put(
      checkOutputKey(implementationId, currentRound(d), outputDigest),
      { output },
    );
    await ctx.append("CHECKS_RECORDED", {
      implementation_id: implementationId,
      round: d.round,
      passed: report.passed,
      results: report.results,
      output_sha256: outputDigest,
      tree,
      ...repairField(d),
    });
  } catch (error) {
    if (error instanceof SandboxBusyError)
      throw new ImplementationStoppedError(error.message, true);
    throw error;
  }
}

/**
 * SIP-004: a repair must change the candidate. A tree equal to the current
 * revision's is an empty or no-op repair; the run escalates.
 */
async function refuseEmptyRepair(
  ctx: ImplementationContext,
  state: State,
  d: FoundryDispatch,
  tree: string,
): Promise<boolean> {
  if (state.status !== "REPAIRING" || tree !== d.previous_tree) return false;
  await escalate(
    ctx,
    state,
    `Repair ${d.repair_index} changed nothing relative to ${state.code_revision}`,
  );
  return true;
}

/**
 * Parse an archive in memory, apply the change policy and secret scan, and
 * return the Git tree it would produce on top of the base.
 */
async function validatedTree(
  deps: ImplementationDependencies,
  base: string,
  archive: Buffer,
): Promise<string> {
  let entries;
  try {
    entries = parseTar(archive);
  } catch (error) {
    if (error instanceof TarFormatError)
      throw new SnapshotPolicyError(error.message);
    throw error;
  }
  const manifest = await deps.git.baseManifest(base);
  const blobs = new Map<string, Buffer>();
  for (const entry of manifest) {
    if (entry.mode === "100644" || entry.mode === "100755")
      blobs.set(entry.blob, await deps.git.blob(entry.blob));
  }
  const diff = diffSnapshot(
    entries,
    manifest,
    (blob) => blobs.get(blob)!,
    deps.forbiddenPaths,
  );
  if (diff.changes.length === 0)
    throw new SnapshotPolicyError("The implementer changed nothing");
  const secrets = scanForSecrets(diff.changes, deps.runtimeSecrets);
  if (secrets.length > 0)
    throw new SnapshotPolicyError(`Secret scan matched: ${secrets.join("; ")}`);
  // File/directory conflicts are rejected by the policy above, so a Git
  // failure here is operational (timeout, disk, lock) and stays retryable.
  return deps.git.buildTree(base, diff.changes);
}

const trailer = (implementationId: string) =>
  `Foundry-Implementation: ${implementationId}`;

async function commit(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  d: FoundryDispatch,
): Promise<void> {
  const implementationId = state.implementation_id!;
  const archive = loadSnapshot(
    ctx,
    implementationId,
    successfulAttempt(ctx.events(), implementationId, currentRound(d)),
  );
  let tree: string;
  try {
    tree = await validatedTree(deps, d.base_sha, archive);
  } catch (error) {
    if (error instanceof SnapshotPolicyError) {
      await escalate(
        ctx,
        state,
        `Snapshot rejected on revalidation: ${error.message}`,
      );
      return;
    }
    throw error;
  }
  if (tree !== d.validated_tree) {
    await escalate(ctx, state, "Snapshot tree differs from the checked tree");
    return;
  }
  if (await refuseEmptyRepair(ctx, state, d, tree)) return;
  // The original submission sits on the base; a repair on the revision it
  // repairs, so the branch only ever moves forward.
  const repair = state.status === "REPAIRING";
  const parent = repair ? state.code_revision! : d.base_sha;
  const ref = `refs/heads/${branchFor(ctx.runId)}`;
  const existing = await deps.git.resolveRef(ref);
  if (existing) {
    const info = await deps.git.describeCommit(existing);
    const acceptable =
      info.parents.length === 1 &&
      info.parents[0] === parent &&
      info.tree === d.validated_tree &&
      info.message.trimEnd().endsWith(trailer(implementationId));
    if (acceptable) {
      await submit(ctx, state, existing, tree, parent);
      return;
    }
    // Not ours, not this tree, or the revision being repaired: rebuild.
    await deps.git.run(["update-ref", "-d", ref, existing]);
  }
  const subject = repair
    ? `Repair ${d.repair_index} for #${ctx.issueNumber}: ${state.title}`
    : `Implement #${ctx.issueNumber}: ${state.title}`;
  const sha = await deps.git.commitTree({
    tree,
    parent,
    message: [
      subject.slice(0, 120),
      "",
      `Foundry implementation of ${ctx.repository}#${ctx.issueNumber}, SIP revision ${state.approved_revision} (sha256 ${state.approved_sha256}).`,
      ...(repair ? [`Answers Oracle review ${state.last_review_id}.`] : []),
      `Foundry-Run: ${ctx.runId}`,
      "",
      trailer(implementationId),
      "",
    ].join("\n"),
    name: deps.machineUser.login,
    email: `${deps.machineUser.id}+${deps.machineUser.login}@users.noreply.github.com`,
  });
  await deps.git.updateRef(ref, sha, "");
  await submit(ctx, state, sha, tree, parent);
}

async function submit(
  ctx: ImplementationContext,
  state: State,
  sha: string,
  tree: string,
  parent: string,
): Promise<void> {
  if (state.status === "REPAIRING") {
    await ctx.append("REPAIR_SUBMITTED", {
      implementation_id: state.implementation_id,
      code_revision: sha,
      parent,
      tree,
    });
    return;
  }
  await ctx.append("CODE_SUBMITTED", {
    implementation_id: state.implementation_id,
    code_revision: sha,
    tree,
  });
}

/**
 * Push the submitted revision to `foundry/<run-id>` as a compare-and-swap
 * from the last recorded head (absent for the first push). A remote already
 * at the new head is reconciled after a crash; a remote anywhere else stops
 * the run.
 */
async function push(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  askpass: AskPass,
): Promise<void> {
  const branch = branchFor(ctx.runId);
  const head = state.code_revision!;
  const previous = state.dispatch!.pushed_head;
  const command = previous === undefined ? "implement" : "review";
  // Re-verify the approval immediately before the external step.
  await ctx.state();
  const lookup = () =>
    remoteBranchHead(
      deps.git,
      remoteOf(ctx, deps),
      branch,
      deps.writeToken,
      askpass,
    );
  const elsewhere = () =>
    new ImplementationStoppedError(
      `Remote branch ${branch} exists at a different commit; stopping`,
      false,
    );
  let remote: string | undefined;
  try {
    remote = await lookup();
  } catch {
    throw new ImplementationStoppedError(
      "Could not reach GitHub to check the branch",
      true,
    );
  }
  if (remote === previous) {
    try {
      await deps.git.run(
        [
          "-c",
          "push.followTags=false",
          "push",
          "--no-verify",
          "--no-follow-tags",
          "--porcelain",
          `--force-with-lease=refs/heads/${branch}:${previous ?? ""}`,
          remoteOf(ctx, deps),
          `${head}:refs/heads/${branch}`,
        ],
        {
          env: askpass.env(deps.writeToken),
          redact: [deps.writeToken],
          timeoutMs: 300_000,
        },
      );
    } catch {
      // The response may have been lost after the push landed: reconcile.
      try {
        remote = await lookup();
      } catch {
        throw new ImplementationStoppedError(
          `Push outcome unknown; run ${command} again`,
          true,
        );
      }
      if (remote === previous)
        throw new ImplementationStoppedError(
          `Push failed; run ${command} again`,
          true,
        );
      if (remote !== head) throw elsewhere();
    }
  } else if (remote !== head) {
    throw elsewhere();
  }
  await ctx.append("BRANCH_PUSHED", {
    implementation_id: state.implementation_id,
    head,
    branch,
    ...(previous === undefined ? {} : { previous_head: previous }),
  });
}

function pullRequestBody(ctx: ImplementationContext, state: State): string {
  const d = state.dispatch!;
  const checks = d.checks[d.round];
  return [
    `Implements #${ctx.issueNumber} according to the approved SIP revision ${state.approved_revision} (sha256 \`${state.approved_sha256}\`).`,
    "",
    `- Base: \`${d.base_sha}\``,
    `- Checks: ${checks?.passed ? "passed" : "not passed"} in round ${d.round} on tree \`${d.validated_tree}\``,
    "- Opened as a draft by Foundry. Independent Oracle review and the owner's merge decision are still required.",
    "",
    `foundry-run: ${ctx.runId}`,
  ].join("\n");
}

async function openPullRequest(
  ctx: ImplementationContext,
  deps: ImplementationDependencies,
  state: State,
  d: FoundryDispatch,
): Promise<void> {
  const branch = branchFor(ctx.runId);
  const expected = {
    repository: ctx.repository,
    branch,
    head_sha: d.pushed_head!,
    author_id: deps.machineUser.id,
  };
  await ctx.state(); // re-verify the approval before the external step
  const find = async () =>
    matchingPullRequest(
      await deps.github.pullRequestsForHead(ctx.repository, branch),
      expected,
    );
  let pr: PullRequestSummary | undefined;
  try {
    pr = await find();
    if (!pr) {
      try {
        pr = await deps.github.createDraftPullRequest(ctx.repository, {
          head: branch,
          base: ctx.baseBranch,
          title: `Implement #${ctx.issueNumber}: ${state.title}`.slice(0, 200),
          body: pullRequestBody(ctx, state),
        });
      } catch (error) {
        if (!(error instanceof GitHubTransientError)) throw error;
        pr = await find(); // the response may have been lost
        if (!pr) throw error;
      }
      if (!matchingPullRequest([pr], expected))
        throw new Error("Created pull request does not match this run");
    }
  } catch (error) {
    if (error instanceof GitHubTransientError)
      throw new ImplementationStoppedError(
        `${error.message}; run implement again`,
        true,
      );
    throw error;
  }
  // A matching PR that was closed, merged, marked ready or retargeted since
  // it was opened is not the run's open draft PR: never record it as done
  // and never open a second one. A closed or merged PR ends the run
  // (escalated, so its sandbox is removed); one the owner can still restore
  // stops the run until they do, or close it.
  const problem = unusablePullRequest(pr, ctx.baseBranch);
  if (problem?.final) {
    await escalate(
      ctx,
      state,
      `Pull request #${pr.number} for ${branch} ${problem.reason} outside Foundry`,
    );
    return;
  }
  if (problem !== undefined)
    throw new ImplementationStoppedError(
      `Pull request #${pr.number} for ${branch} ${problem.reason}; mark it as a draft against ${ctx.baseBranch} again and run implement, or close it and run implement to end the run`,
      false,
    );
  await ctx.append("PR_OPENED", {
    implementation_id: state.implementation_id,
    number: pr.number,
    head: d.pushed_head,
    url: pr.url,
  });
}
