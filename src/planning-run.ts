import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { IssueSnapshot } from "../scripts/github-issue-intake.mjs";
import {
  assertCheckoutAt,
  shellQuote,
  updateCommand,
} from "./checkout-base.ts";
import type { CheckoutBase } from "./checkout-base.ts";
import { digest, reduceEvents } from "./domain.ts";
import type { State } from "./domain.ts";
import { assertStateOutsideCheckout } from "./foundry-config.ts";
import type { FoundryConfig } from "./foundry-config.ts";
import type { DiscoveredContext } from "./instruction-discovery.ts";
import { SQLiteJournal } from "./journal.ts";
import {
  buildPlanningPrompt,
  parsePlannerOutput,
  plannerOutputSchema,
} from "./planning-prompt.ts";
import type {
  AnsweredQuestion,
  PlannerQuestion,
  PlannerRound,
} from "./planning-prompt.ts";
import type { PlanningProvider } from "./planning-provider.ts";
import { PlanningStore } from "./planning-store.ts";
import type { RunRecord } from "./planning-store.ts";
import type { SipApprovalReceipt } from "./sip-approval.ts";
import type { GitHubApprovalPolicy } from "./github-approval-evidence.ts";
import type { TrustedGitHubApprovalGateway } from "./github-approval-resolver.ts";
import { replayWithVerifiedGitHubApprovals } from "./verified-approval-journal.ts";
import { VerifiedApprovalWriter } from "./verified-approval-writer.ts";
import {
  implementerActor,
  pastPullRequest,
  runImplementation,
} from "./implementation-run.ts";
import type {
  ImplementationContext,
  ImplementationDependencies,
} from "./implementation-run.ts";
import { assertReviewable, runReview } from "./review-run.ts";
import type {
  ReviewDependencies,
  ReviewOptions,
  ReviewOutcome,
} from "./review-run.ts";
import { acceptRun } from "./acceptance.ts";
import type { AcceptanceDependencies, AcceptInput } from "./acceptance.ts";
import type {
  GitHubWriteGateway,
  PullRequestDetail,
} from "./github-write-gateway.ts";
import type { Review } from "./domain.ts";

export type SipArtifact = { revision: string; sha256: string; path: string };
export type AnswerRecord = {
  question_id: string;
  answer: string;
  answered_at: string;
};

export type PlanningDependencies = {
  fetchIssue(url: string): Promise<IssueSnapshot>;
  discoverContext(checkout: string): DiscoveredContext;
  provider: PlanningProvider;
  methodology: string;
  /**
   * Checks run immediately before every planner invocation (checkout
   * identity, provider preflight). A failure stops the round before any
   * planner call, so nothing is spent or recorded.
   */
  beforePlanning?: () => Promise<void>;
  /**
   * The checkout and the base branch on GitHub (SIP-005 K1). `start`
   * requires a clean checkout at the base tip; every planner round requires
   * the run's recorded base.
   */
  checkout: CheckoutBase;
  /** Notices that do not stop the command (stderr in the CLI). */
  warn?: (message: string) => void;
};

/** Supplied only when trusted approval verification is configured. */
export type ApprovalVerification = {
  policyFor(run: RunRecord): GitHubApprovalPolicy;
  gatewayFor(
    sipPath: string,
    revision: string,
    gitSha: string,
  ): TrustedGitHubApprovalGateway;
};

export type RunStatus = {
  run: RunRecord;
  state: string;
  title: string;
  pending_questions: PlannerQuestion[];
  answered: AnsweredQuestion[];
  sip?: SipArtifact;
  approval_verified: boolean;
  /** The base commit the run plans from (SIP-005); absent for older runs. */
  planned_base_sha?: string;
  note?: string;
  /** SIP-003 dispatch progress, when the run was implemented by Foundry. */
  implementation?: {
    implementation_id: string;
    base_sha: string;
    round: number;
    attempt: number;
    restarts: number;
    code_revision?: string;
    branch_pushed: boolean;
    pull_request?: number;
    escalation_reason?: string;
    /** SIP-004 review progress (dispatch_version 2 runs with a PR). */
    review?: ReviewProgress;
  };
};

export type ReviewProgress = {
  /** CI of the current revision: passed, failed, or not recorded yet. */
  ci: "passed" | "failed" | "not recorded";
  ci_proceed: boolean;
  latest_verdict?: string;
  last_review_id?: string;
  accepted_revision?: string;
  repairs_used: number;
  /** Read from GitHub when a reader is supplied; records nothing. */
  pull_request?: {
    state: "open" | "closed" | "merged";
    draft: boolean;
    head_sha: string;
    merged_at: string | null;
  };
  /** Why the PR state could not be read, if it could not. */
  pull_request_note?: string;
  warnings: string[];
};

/** Reads the run's PR for `status` (the machine user's gateway). */
export type PullRequestReader = Pick<GitHubWriteGateway, "pullRequest">;

export class ApprovalUnavailableError extends Error {}

/** Planning failed after the run was created; resume the run once the cause is fixed. */
export class RunInterruptedError extends Error {
  constructor(
    readonly runId: string,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "Planning failed");
    this.name = "RunInterruptedError";
  }
}

const runIdPattern = /^run-[0-9a-f-]{36}$/;
const plannerActor = "agent:planner:claude-code";

/**
 * Slice 1 planning lifecycle: init, start, status, answer and resume, plus
 * SIP approval through the existing verified evidence boundary. Planning
 * never dispatches implementation, and approval never relies on simulated
 * evidence: without trusted verification, the run stays awaiting approval.
 */
export class PlanningRuns {
  private readonly store: PlanningStore;
  private readonly journal: SQLiteJournal;
  private readonly dbPath: string;

  constructor(
    private readonly config: FoundryConfig,
    private readonly deps: PlanningDependencies,
    private readonly approval?: ApprovalVerification,
  ) {
    // Real-path check before any state is written (symlink aliases included).
    assertStateOutsideCheckout(config);
    mkdirSync(join(config.state_dir, "runs"), { recursive: true, mode: 0o700 });
    this.dbPath = join(config.state_dir, "foundry.sqlite");
    this.store = new PlanningStore(this.dbPath);
    this.journal = new SQLiteJournal(this.dbPath);
  }

  close(): void {
    this.journal.close();
    this.store.close();
  }

  private runDir(runId: string): string {
    return join(this.config.state_dir, "runs", runId);
  }

  private requireRun(runId: string): RunRecord {
    if (!runIdPattern.test(runId)) throw new Error("Invalid run ID");
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (run.repository.toLowerCase() !== this.config.repository.toLowerCase()) {
      throw new Error(
        `Run ${runId} belongs to ${run.repository}, not the configured ${this.config.repository}`,
      );
    }
    return run;
  }

  private rounds(runId: string): PlannerRound[] {
    return this.store
      .list(runId, "round")
      .map((entry) => entry.value as PlannerRound);
  }

  private answers(runId: string): Map<string, AnswerRecord> {
    return new Map(
      this.store
        .list(runId, "answer")
        .map((entry) => [entry.key, entry.value as AnswerRecord]),
    );
  }

  private answered(runId: string): AnsweredQuestion[] {
    const answers = this.answers(runId);
    return this.rounds(runId)
      .flatMap((round) => (round.status === "questions" ? round.questions : []))
      .filter((question) => answers.has(question.id))
      .map((question) => ({
        ...question,
        answer: answers.get(question.id)!.answer,
      }));
  }

  private latestSip(runId: string): SipArtifact | undefined {
    return this.store.list(runId, "sip").at(-1)?.value as
      SipArtifact | undefined;
  }

  /** Workflow state without approvals needs no verifier; approvals must be reverified. */
  private async state(
    runId: string,
  ): Promise<{ state: State; verified: boolean }> {
    const events = this.journal.read(runId);
    const approvals = events.filter(
      (event) => event.event_type === "SIP_APPROVED",
    );
    if (approvals.length === 0)
      return { state: reduceEvents(runId, events), verified: false };
    if (!this.approval) {
      throw new ApprovalUnavailableError(
        "This run records a SIP approval, but trusted approval verification is not configured, so it cannot be reverified",
      );
    }
    const receipt = approvals.at(-1)!.payload.receipt as SipApprovalReceipt;
    const run = this.requireRun(runId);
    const sip = this.latestSip(runId);
    const sipPath =
      (approvals.at(-1)!.payload.sip_path as string | undefined) ?? "";
    if (!sip || !sipPath)
      throw new Error("Approved run is missing its SIP binding");
    const state = await replayWithVerifiedGitHubApprovals(
      runId,
      events,
      this.approval.policyFor(run),
      this.approval.gatewayFor(
        sipPath,
        receipt.sip_revision,
        receipt.sip_git_sha,
      ),
    );
    return { state, verified: true };
  }

  /** The base commit a run plans from (SIP-005 K1); absent for older runs. */
  plannedBase(runId: string): string | undefined {
    return this.store.get(runId, "base", "planned") as string | undefined;
  }

  /**
   * Every planner round reads the same tree: the run's recorded base, clean.
   * Runs created before SIP-005 have no recorded base and get only the
   * clean-tree check, with a warning.
   */
  private assertPlanningBase(runId: string): void {
    const state = this.deps.checkout.state();
    const base = this.plannedBase(runId);
    if (base === undefined) {
      this.deps.warn?.(
        `Run ${runId} predates the recorded planning base; only checking that the checkout is clean`,
      );
      assertCheckoutAt(state, state.head, "", "");
      return;
    }
    assertCheckoutAt(
      state,
      base,
      "this run's planning base",
      `Put it back with: git -C ${shellQuote(this.config.checkout)} checkout --detach ${base}`,
    );
  }

  /** Begin planning a real GitHub issue from the configured repository. */
  async start(issueUrl: string): Promise<RunStatus> {
    const issue = await this.deps.fetchIssue(issueUrl);
    if (
      `${issue.owner}/${issue.repo}`.toLowerCase() !==
      this.config.repository.toLowerCase()
    ) {
      throw new Error("Issue does not belong to the configured repository");
    }
    // K1: plan only from a clean checkout at the base tip, checked before
    // anything is created.
    const baseTip = await this.deps.checkout.baseTip();
    assertCheckoutAt(
      this.deps.checkout.state(),
      baseTip,
      `the tip of ${this.config.base_branch} on GitHub,`,
      `Update it with: ${updateCommand(this.config.checkout, this.config.base_branch)}`,
    );
    const run: RunRecord = {
      run_id: `run-${randomUUID()}`,
      repository: this.config.repository,
      issue_number: issue.number,
      issue_url: issue.url,
      created_at: new Date().toISOString(),
    };
    mkdirSync(this.runDir(run.run_id), { recursive: true, mode: 0o700 });
    this.store.createRunWithBase(run, baseTip);
    try {
      this.store.put(run.run_id, "issue", "snapshot", issue);
      return await this.resume(run.run_id);
    } catch (error) {
      throw new RunInterruptedError(run.run_id, error);
    }
  }

  /**
   * Complete any interrupted initialization step: ticket creation and the
   * start of grilling. (Repository context is captured just before the first
   * planner call, after the checkout has been validated.) Each step is idempotent, so a crash
   * between them is repaired by the next resume.
   */
  private ensureInitialized(run: RunRecord): void {
    const issue = this.store.get(run.run_id, "issue", "snapshot") as
      IssueSnapshot | undefined;
    if (!issue) {
      throw new Error(
        `Run ${run.run_id} has no issue snapshot; start a new run for ${run.issue_url}`,
      );
    }
    const types = new Set(
      this.journal.read(run.run_id).map((event) => event.event_type),
    );
    if (!types.has("TICKET_CREATED")) {
      this.journal.append(
        run.run_id,
        "TICKET_CREATED",
        "human:local-operator",
        {
          title: issue.title,
          repository: run.repository,
          issue_number: issue.number,
        },
      );
    }
    if (!types.has("GRILL_STARTED")) {
      this.journal.append(run.run_id, "GRILL_STARTED", plannerActor, {});
    }
  }

  /**
   * Report state without doing any work. With a PR reader, a SIP-004 run's
   * PR state is read from GitHub (nothing is recorded).
   */
  async status(
    runId: string,
    pullRequests?: PullRequestReader,
  ): Promise<RunStatus> {
    const run = this.requireRun(runId);
    let note: string | undefined;
    let current: { state: State; verified: boolean };
    try {
      current = await this.state(runId);
    } catch (error) {
      if (!(error instanceof ApprovalUnavailableError)) throw error;
      // Reduce only what precedes the first approval: later events (such as
      // an implementation) need the approval and would not replay without it.
      const all = this.journal.read(runId);
      const first = all.findIndex(
        (event) => event.event_type === "SIP_APPROVED",
      );
      const events = first === -1 ? all : all.slice(0, first);
      current = { state: reduceEvents(runId, events), verified: false };
      note = error.message;
    }
    const answers = this.answers(runId);
    const latest = this.rounds(runId).at(-1);
    const pending =
      current.state.status === "GRILLING" && latest?.status === "questions"
        ? latest.questions.filter((question) => !answers.has(question.id))
        : [];
    return {
      run,
      state: note ? "APPROVAL_UNVERIFIED" : current.state.status,
      title: current.state.title,
      pending_questions: pending,
      answered: this.answered(runId),
      sip: this.latestSip(runId),
      approval_verified: current.verified,
      ...(this.plannedBase(runId) !== undefined
        ? { planned_base_sha: this.plannedBase(runId) }
        : {}),
      note,
      implementation:
        current.state.dispatch && current.state.implementation_id
          ? {
              implementation_id: current.state.implementation_id,
              base_sha: current.state.dispatch.base_sha,
              round: current.state.dispatch.round,
              attempt: current.state.dispatch.attempt,
              restarts: current.state.dispatch.restarts,
              code_revision: current.state.code_revision,
              branch_pushed:
                current.state.dispatch.pushed_head !== undefined &&
                current.state.dispatch.pushed_head ===
                  current.state.code_revision,
              pull_request: current.state.dispatch.pull_request,
              escalation_reason: current.state.escalation_reason,
              review: await reviewProgress(
                run.repository,
                current.state,
                pullRequests,
              ),
            }
          : undefined,
    };
  }

  /** Record one human answer. Answers are immutable once recorded. */
  async answer(
    runId: string,
    questionId: string,
    answer: string,
  ): Promise<RunStatus> {
    this.requireRun(runId);
    const text = answer.trim();
    if (!text) throw new Error("Answer must not be empty");
    if (Buffer.byteLength(text) > 4000)
      throw new Error("Answer is too long (4000 bytes maximum)");
    const latest = this.rounds(runId).at(-1);
    const { state } = await this.state(runId);
    if (state.status !== "GRILLING" || latest?.status !== "questions") {
      throw new Error("No questions are awaiting answers for this run");
    }
    if (!latest.questions.some((question) => question.id === questionId)) {
      throw new Error(
        `Question ${questionId} is not open in the current round`,
      );
    }
    if (this.answers(runId).has(questionId)) {
      throw new Error(`Question ${questionId} has already been answered`);
    }
    const record: AnswerRecord = {
      question_id: questionId,
      answer: text,
      answered_at: new Date().toISOString(),
    };
    this.store.put(runId, "answer", questionId, record);
    return this.status(runId);
  }

  /**
   * Replay durable state and perform the next unfinished planning step, if
   * any. Safe to repeat: it never repeats a committed round, SIP or approval.
   */
  async resume(runId: string, signal?: AbortSignal): Promise<RunStatus> {
    const run = this.requireRun(runId);
    this.ensureInitialized(run);
    this.reconcileSip(runId);
    const { state } = await this.state(runId);
    if (state.status !== "GRILLING") return this.status(runId);
    const latest = this.rounds(runId).at(-1);
    if (latest?.status === "questions") {
      const answers = this.answers(runId);
      if (!latest.questions.every((question) => answers.has(question.id)))
        return this.status(runId);
    }
    const round = (latest?.round ?? 0) + 1;
    await this.withLock(runId, async () => {
      if (this.rounds(runId).some((entry) => entry.round === round)) return; // done by an earlier attempt
      await this.deps.beforePlanning?.();
      this.assertPlanningBase(runId);
      // Captured only after the checkout passed validation, so context from a
      // wrong checkout can never be saved into a resumable run.
      if (this.store.get(runId, "context", "snapshot") === undefined) {
        this.store.put(
          runId,
          "context",
          "snapshot",
          this.deps.discoverContext(this.config.checkout),
        );
      }
      const issue = this.store.get(runId, "issue", "snapshot") as IssueSnapshot;
      const context = this.store.get(
        runId,
        "context",
        "snapshot",
      ) as DiscoveredContext;
      const sipRevision =
        this.rounds(runId).filter((entry) => entry.status === "sip").length + 1;
      const result = await this.deps.provider.plan({
        cwd: this.config.checkout,
        prompt: buildPlanningPrompt({
          repository: run.repository,
          issue,
          context,
          methodology: this.deps.methodology,
          answered: this.answered(runId),
          round,
          sipRevision,
        }),
        outputSchema: plannerOutputSchema,
        signal,
      });
      const parsed = parsePlannerOutput(result.output, round);
      // The recorded round is the committed fact. The SIP artifact and its
      // journal proposal are derived from it idempotently, so a crash at any
      // later point is repaired by reconcileSip() on the next command.
      this.store.put(
        runId,
        "round",
        String(round),
        parsed.status === "sip"
          ? { ...parsed, sip_revision: String(sipRevision) }
          : parsed,
      );
      this.reconcileSip(runId);
    });
    return this.status(runId);
  }

  /**
   * Persist an immutable SIP artifact and record its digest. The content is
   * written and fsynced to a private temporary file, then published with
   * link(), which atomically refuses to replace an existing artifact. An
   * interrupted write therefore never leaves a partial final file.
   */
  private writeSip(runId: string, revision: string, content: string): void {
    const directory = join(this.runDir(runId), "sip");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `SIP-r${revision}.md`);
    const temporary = join(directory, `.SIP-r${revision}.${randomUUID()}.tmp`);
    const fd = openSync(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o400,
    );
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Published by an earlier attempt: only identical bytes may be reused.
      if (readFileSync(path, "utf8") !== content) {
        throw new Error(
          `SIP revision ${revision} already exists with different content`,
        );
      }
    } finally {
      unlinkSync(temporary);
    }
    const dirFd = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY,
    );
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
    const artifact: SipArtifact = { revision, sha256: digest(content), path };
    this.store.put(runId, "sip", revision, artifact);
  }

  /**
   * Derive SIP artifacts from recorded SIP rounds and propose each revision in
   * the journal exactly once. Idempotent; repairs any interrupted step.
   */
  private reconcileSip(runId: string): void {
    for (const round of this.rounds(runId)) {
      if (round.status !== "sip") continue;
      const revision = round.sip_revision;
      if (!revision)
        throw new Error(`SIP round ${round.round} has no revision`);
      if (this.store.get(runId, "sip", revision) === undefined) {
        this.writeSip(runId, revision, round.sip_markdown);
      }
    }
    const proposed = new Set(
      this.journal
        .read(runId)
        .filter((event) => event.event_type === "SIP_PROPOSED")
        .map((event) => event.payload.revision),
    );
    for (const { value } of this.store.list(runId, "sip")) {
      const artifact = value as SipArtifact;
      if (proposed.has(artifact.revision)) continue;
      if (digest(readFileSync(artifact.path, "utf8")) !== artifact.sha256) {
        throw new Error(
          `SIP artifact ${artifact.path} no longer matches its recorded digest`,
        );
      }
      this.journal.append(runId, "SIP_PROPOSED", plannerActor, {
        revision: artifact.revision,
        sha256: artifact.sha256,
      });
    }
  }

  /**
   * Approve an exact SIP revision. The approval comment, the SIP bytes at the
   * given commit and the signed attestation are all verified independently by
   * the existing gateway before anything is written. Without trusted
   * verification, the run stays awaiting approval.
   */
  async approveSip(
    runId: string,
    input: {
      revision: string;
      sha256: string;
      commentId: number;
      gitSha: string;
      sipPath: string;
    },
  ): Promise<RunStatus> {
    const run = this.requireRun(runId);
    this.reconcileSip(runId);
    const { state } = await this.state(runId);
    if (state.status !== "AWAITING_APPROVAL")
      throw new Error(`Run is ${state.status}, not awaiting approval`);
    if (
      input.revision !== state.sip_revision ||
      input.sha256 !== state.sip_sha256
    ) {
      throw new Error(
        "Stale approval: revision or digest does not match the current SIP",
      );
    }
    if (!this.approval) {
      throw new ApprovalUnavailableError(
        "Trusted approval verification is not configured; the run remains awaiting approval",
      );
    }
    if (!Number.isSafeInteger(input.commentId) || input.commentId <= 0)
      throw new Error("Invalid comment ID");
    if (!/^[a-f0-9]{40}$/.test(input.gitSha))
      throw new Error("Full 40-character Git SHA required");
    const policy = this.approval.policyFor(run);
    const gateway = this.approval.gatewayFor(
      input.sipPath,
      input.revision,
      input.gitSha,
    );
    const comment = await gateway.fetchComment(
      policy.repository,
      input.commentId,
    );
    const receipt: SipApprovalReceipt = {
      sip_revision: input.revision,
      sip_sha256: input.sha256,
      sip_git_sha: input.gitSha,
      approver_id: String(comment.author_id),
      approved_at: comment.created_at,
      source: "github-issue-comment",
      source_event_id: String(input.commentId),
    };
    const writer = new VerifiedApprovalWriter(
      (verifier) => new SQLiteJournal(this.dbPath, verifier),
      policy,
      gateway,
      runId,
    );
    await writer.append(
      runId,
      "SIP_APPROVED",
      `human:github:${comment.author_id}`,
      {
        revision: input.revision,
        sha256: input.sha256,
        sip_path: input.sipPath,
        receipt,
      },
    );
    return this.status(runId);
  }

  /**
   * SIP-003: dispatch the approved SIP to the isolated implementer, run the
   * checks, commit, push `foundry/<run-id>` and open one draft PR. Requires
   * verified APPROVED (or a Foundry-dispatched implementation to resume);
   * every journal write re-verifies the approval, and so does each external
   * step. Holds the run's lease, so concurrent calls cannot both act.
   */
  async implement(
    runId: string,
    deps: ImplementationDependencies,
  ): Promise<RunStatus> {
    const run = this.requireRun(runId);
    if (!this.approval) {
      throw new ApprovalUnavailableError(
        "Trusted approval verification is not configured; implementation cannot start",
      );
    }
    const { state } = await this.state(runId);
    // SIP-004: after PR_OPENED, review and repair belong to `review`.
    if (pastPullRequest(state))
      throw new Error(
        `Run is ${state.status} with draft PR #${state.dispatch!.pull_request}; implement does nothing after PR_OPENED. Run review ${runId}`,
      );
    // An escalated Foundry implementation is "resumed" only to remove its
    // sandbox directory; nothing else runs for it.
    const resumable =
      state.dispatch !== undefined &&
      ["IMPLEMENTING", "REVIEW_PENDING", "ESCALATED"].includes(state.status);
    if (state.status !== "APPROVED" && !resumable) {
      throw new Error(
        `Run is ${state.status}; implementation needs a verified APPROVED SIP`,
      );
    }
    const ctx = this.dispatchContext(run);
    await this.withLock(runId, async () => {
      await runImplementation(ctx, deps);
    });
    return this.status(runId);
  }

  /**
   * SIP-004: read CI, run the independent Oracle, publish its review and
   * repair on REJECT, for a version 2 run with its draft PR. Holds the run's
   * lease; every journal write re-verifies the approval.
   */
  async review(
    runId: string,
    deps: ReviewDependencies,
    options: ReviewOptions = {},
  ): Promise<{ status: RunStatus; next: string }> {
    const run = this.requireRun(runId);
    if (!this.approval)
      throw new ApprovalUnavailableError(
        "Trusted approval verification is not configured; review cannot run",
      );
    assertReviewable((await this.state(runId)).state);
    const ctx = this.dispatchContext(run);
    let outcome: ReviewOutcome | undefined;
    await this.withLock(runId, async () => {
      outcome = await runReview(ctx, deps, options);
    });
    return {
      status: await this.status(runId, deps.github),
      next: outcome!.next,
    };
  }

  /**
   * SIP-004 O5: record the owner's ACCEPT comment (HUMAN_ACCEPTED), or end a
   * run whose PR was merged without one. Holds the run's lease.
   */
  async accept(
    runId: string,
    deps: AcceptanceDependencies,
    input: AcceptInput,
  ): Promise<{ status: RunStatus; next: string }> {
    const run = this.requireRun(runId);
    if (!this.approval)
      throw new ApprovalUnavailableError(
        "Trusted approval verification is not configured; accept cannot run",
      );
    const ctx = this.dispatchContext(run);
    let next = "";
    await this.withLock(runId, async () => {
      next = await acceptRun(ctx, deps, input);
    });
    return { status: await this.status(runId, deps.github), next };
  }

  /**
   * The slice of the run that dispatch, review and acceptance may use.
   * Appends go through the verified writer, which re-verifies the SIP
   * approval on every write.
   */
  private dispatchContext(run: RunRecord): ImplementationContext {
    const runId = run.run_id;
    const approvals = this.journal
      .read(runId)
      .filter((event) => event.event_type === "SIP_APPROVED");
    const last = approvals.at(-1);
    if (!last || !this.approval)
      throw new Error("This run has no verified SIP approval");
    const receipt = last.payload.receipt as SipApprovalReceipt;
    const writer = new VerifiedApprovalWriter(
      (verifier) => new SQLiteJournal(this.dbPath, verifier),
      this.approval.policyFor(run),
      this.approval.gatewayFor(
        last.payload.sip_path as string,
        receipt.sip_revision,
        receipt.sip_git_sha,
      ),
      runId,
    );
    return {
      runId,
      repository: run.repository,
      baseBranch: this.config.base_branch,
      issueNumber: run.issue_number,
      runDir: this.runDir(runId),
      state: async () => (await this.state(runId)).state,
      events: () => this.journal.read(runId),
      append: (type, payload, actor = implementerActor) =>
        writer.append(runId, type, actor, payload),
      sipMarkdown: (current) => {
        const artifact = this.store.get(
          runId,
          "sip",
          current.approved_revision!,
        ) as SipArtifact | undefined;
        if (!artifact) throw new Error("Approved SIP artifact is missing");
        const content = readFileSync(artifact.path, "utf8");
        if (digest(content) !== current.approved_sha256)
          throw new Error(
            "Approved SIP artifact no longer matches the approved digest",
          );
        return content;
      },
      record: {
        put: (key, value) =>
          void this.store.put(runId, "implementation", key, value),
        get: (key) => this.store.get(runId, "implementation", key),
      },
    };
  }

  /**
   * One planner invocation per run at a time, across processes. The lease
   * lives in SQLite and is claimed in a single IMMEDIATE transaction, so a
   * stale lease can be taken over by only one process, and each process
   * releases only its own lease.
   */
  private async withLock(
    runId: string,
    work: () => Promise<void>,
  ): Promise<void> {
    const owner = randomUUID();
    if (!this.store.acquireLease(runId, owner, process.pid, processAlive)) {
      throw new Error("A Foundry command is already in progress for this run");
    }
    try {
      await work();
    } finally {
      this.store.releaseLease(runId, owner);
    }
  }
}

/** True only for a positive integer PID naming a live process. */
export function processAlive(pid: number): boolean {
  // Never probe 0 or negative values: they address process groups.
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * SIP-004 `status` additions: CI, the latest verdict, repairs used and the
 * PR state read from GitHub. After handoff, a merged PR whose head is not
 * the accepted revision is warned about. Nothing is recorded.
 */
async function reviewProgress(
  repository: string,
  state: State,
  pullRequests: PullRequestReader | undefined,
): Promise<ReviewProgress | undefined> {
  const d = state.dispatch;
  if (!d || d.dispatch_version !== 2 || d.pull_request === undefined)
    return undefined;
  const reviewed = state.history.filter(
    (e) => e.event_type === "ORACLE_REVIEWED",
  );
  const latest = reviewed.at(-1)?.payload.review as Review | undefined;
  const accepted = state.history.find((e) => e.event_type === "HUMAN_ACCEPTED");
  const progress: ReviewProgress = {
    ci: d.ci ? (d.ci.passed ? "passed" : "failed") : "not recorded",
    ci_proceed: d.ci_proceed,
    latest_verdict: latest?.verdict,
    last_review_id: state.last_review_id,
    accepted_revision:
      state.accepted_revision ??
      (accepted?.payload.code_revision as string | undefined),
    repairs_used: state.repair_count,
    warnings: [],
  };
  if (!pullRequests) return progress;
  let pr: PullRequestDetail;
  try {
    pr = await pullRequests.pullRequest(repository, d.pull_request);
  } catch (error) {
    progress.pull_request_note = `PR state unavailable: ${(error as Error).message}`;
    return progress;
  }
  progress.pull_request = {
    state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
    draft: pr.draft,
    head_sha: pr.head_sha,
    merged_at: pr.merged_at,
  };
  if (
    state.status === "HANDED_OFF" &&
    pr.merged &&
    pr.head_sha !== progress.accepted_revision
  )
    progress.warnings.push(
      `PR #${d.pull_request} was merged at ${pr.head_sha}, not the accepted revision ${progress.accepted_revision}`,
    );
  return progress;
}
