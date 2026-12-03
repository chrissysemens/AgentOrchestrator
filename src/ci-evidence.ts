import { createHash } from "node:crypto";
import {
  GitHubLogTooLargeError,
  GitHubTransientError,
  GitHubWriteError,
} from "./github-write-gateway.ts";
import type {
  CheckRun,
  GitHubWriteGateway,
  WorkflowJob,
  WorkflowRun,
} from "./github-write-gateway.ts";
import { secretPatterns } from "./snapshot-policy.ts";
import type { RequiredCheck } from "./workflow-audit.ts";

/**
 * SIP-004 item 2: CI evidence for the exact PR head. Only a job of the latest
 * attempt of the newest qualifying `pull_request` workflow run counts, joined
 * to its check run by ID. Missing, pending or failed checks never pass.
 */

/** One decided required check, as recorded in `CI_RECORDED.results`. */
export type CiCheckResult = {
  name: string;
  workflow_run_id: number;
  run_attempt: number;
  /** null only when a completed run has no job of the configured name. */
  check_run_id: number | null;
  /** GitHub's conclusion, or "missing_job" for a completed run without the job. */
  conclusion: string;
  html_url: string;
  /** Failed jobs only (at most three): the names of the failed steps. */
  failed_steps?: string[];
  /** Failed jobs only (at most three): the digest of the stored log tail or note. */
  log_tail_sha256?: string;
};

/** `CI_RECORDED`'s payload (the caller adds `supersedes` when re-reading). */
export type CiRecordedPayload = {
  implementation_id: string;
  code_revision: string;
  passed: boolean;
  /** The base tip audited at record time (from the workflow audit). */
  base_tip: string;
  results: CiCheckResult[];
  /** `automated_check_refs` for the review: one URL per result. */
  refs: string[];
};

/**
 * A failed job's log tail, or the note kept in its place, to be stored
 * immutably under `sha256` (which `log_tail_sha256` names).
 */
export type CiLogArtifact = {
  check_name: string;
  job_id: number;
  sha256: string;
  content: Buffer;
  /** True when the content is a note, not log text. */
  withheld: boolean;
};

export type CiReadInput = {
  implementation_id: string;
  run_id: string;
  repository: string;
  pr_number: number;
  /** The exact PR head SHA the evidence is for. */
  code_revision: string;
  base_tip: string;
  required_checks: readonly RequiredCheck[];
};

export type CiPendingCheck = { name: string; reason: string };

export type CiReadResult =
  /** Not every check is decided yet, or GitHub has not computed mergeability. */
  | { status: "pending"; pending: CiPendingCheck[] }
  /** `mergeable: false`: GitHub will not run pull_request workflows. */
  | { status: "conflict" }
  | { status: "decided"; evidence: CiRecordedPayload; logs: CiLogArtifact[] };

/** The CI evidence boundary; the GitHub adapter is one implementation. */
export interface CiEvidencePort {
  read(input: CiReadInput): Promise<CiReadResult>;
}

/** Evidence that contradicts itself or the PR; not transient, never passing. */
export class CiEvidenceError extends Error {}

/** GitHub 5xx, 429 or network errors: stop with exit 4, record nothing. */
export function isTransientCiError(error: unknown): boolean {
  return error instanceof GitHubTransientError;
}

/** Returns the names of what matched, never the matched text. */
export type SecretScanner = (text: string) => string[];

/** A scanner over the fixed SIP-003 patterns and the runtime's own secrets. */
export function patternSecretScanner(
  ownSecrets: readonly string[],
): SecretScanner {
  const secrets = ownSecrets.filter((secret) => secret.length >= 8);
  return (text) => {
    const found: string[] = [];
    if (secrets.some((secret) => text.includes(secret)))
      found.push("runtime secret");
    for (const { name, pattern } of secretPatterns)
      if (pattern.test(text)) found.push(name);
    return found;
  };
}

export const maxFailedJobLogs = 3;
export const githubActionsSlug = "github-actions";
export const logWithheldNote =
  "[log tail withheld: the secret scan matched; see the job on GitHub]\n";

export type CiGitHub = Pick<
  GitHubWriteGateway,
  | "pullRequest"
  | "pullRequestWorkflowRuns"
  | "attemptJobs"
  | "checkRuns"
  | "jobLogTail"
>;

type Decision =
  | { state: "pending"; reason: string }
  | { state: "decided"; result: CiCheckResult; job?: WorkflowJob };

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** A workflow run whose jobs may count for this PR head (SIP-004 item 2). */
export function isQualifyingRun(
  run: WorkflowRun,
  expected: {
    sha: string;
    workflow: string;
    repository_id: number;
    branch: string;
    pr_number: number;
  },
): boolean {
  return (
    run.event === "pull_request" &&
    run.head_sha === expected.sha &&
    run.path === expected.workflow &&
    run.head_repository_id === expected.repository_id &&
    run.head_branch === expected.branch &&
    run.pull_request_numbers.includes(expected.pr_number)
  );
}

/**
 * `automated_check_refs`: one unique reference per decided check. A
 * missing job has only its workflow run's URL, which another missing job of
 * the same run shares, so its reference names the check:
 * `<run URL>#check=<encodeURIComponent(name)>`. Any other URL that repeats
 * gets the same suffix.
 */
export function checkRefs(results: readonly CiCheckResult[]): string[] {
  const counts = new Map<string, number>();
  for (const result of results)
    counts.set(result.html_url, (counts.get(result.html_url) ?? 0) + 1);
  return results.map((result) =>
    result.conclusion === "missing_job" || counts.get(result.html_url)! > 1
      ? `${result.html_url}#check=${encodeURIComponent(result.name)}`
      : result.html_url,
  );
}

/** Log reads that definitely cannot succeed: a note is kept in their place. */
const definiteLogStatuses = [404, 410];

export class GitHubCiEvidence implements CiEvidencePort {
  constructor(
    private readonly github: CiGitHub,
    private readonly scanSecrets: SecretScanner,
  ) {}

  async read(input: CiReadInput): Promise<CiReadResult> {
    const pr = await this.github.pullRequest(input.repository, input.pr_number);
    const branch = `foundry/${input.run_id}`;
    if (pr.head_sha !== input.code_revision || pr.head_ref !== branch)
      throw new CiEvidenceError(
        `PR #${input.pr_number} head is ${pr.head_ref}@${pr.head_sha}, not ${branch}@${input.code_revision}`,
      );
    if (pr.mergeable === false) return { status: "conflict" };
    if (pr.mergeable === null)
      return {
        status: "pending",
        pending: [
          {
            name: "(mergeable)",
            reason: "GitHub is still computing mergeability",
          },
        ],
      };

    const runs = await this.github.pullRequestWorkflowRuns(
      input.repository,
      input.code_revision,
    );
    const checkRuns = await this.github.checkRuns(
      input.repository,
      input.code_revision,
    );
    const jobsByRun = new Map<number, WorkflowJob[]>();
    const jobsOf = async (run: WorkflowRun) => {
      let jobs = jobsByRun.get(run.id);
      if (!jobs) {
        jobs = await this.github.attemptJobs(
          input.repository,
          run.id,
          run.run_attempt,
        );
        jobsByRun.set(run.id, jobs);
      }
      return jobs;
    };

    const pending: CiPendingCheck[] = [];
    const decided: { result: CiCheckResult; job?: WorkflowJob }[] = [];
    for (const required of input.required_checks) {
      const qualifying = runs.filter((run) =>
        isQualifyingRun(run, {
          sha: input.code_revision,
          workflow: required.workflow,
          repository_id: pr.base_repo_id,
          branch,
          pr_number: input.pr_number,
        }),
      );
      const decision = await this.decide(
        required,
        input.code_revision,
        qualifying,
        checkRuns,
        jobsOf,
      );
      if (decision.state === "pending")
        pending.push({ name: required.name, reason: decision.reason });
      else decided.push(decision);
    }
    if (pending.length > 0) return { status: "pending", pending };

    const logs: CiLogArtifact[] = [];
    const failedWithJobs = decided.filter(
      (item) => item.job && item.result.conclusion !== "success",
    );
    for (const item of failedWithJobs.slice(0, maxFailedJobLogs)) {
      const job = item.job!;
      item.result.failed_steps = job.steps
        .filter((step) => step.conclusion === "failure")
        .map((step) => step.name);
      const artifact = await this.logTail(
        input.repository,
        item.result.name,
        job,
      );
      item.result.log_tail_sha256 = artifact.sha256;
      logs.push(artifact);
    }
    const results = decided.map((item) => item.result);
    return {
      status: "decided",
      evidence: {
        implementation_id: input.implementation_id,
        code_revision: input.code_revision,
        passed: results.every((result) => result.conclusion === "success"),
        base_tip: input.base_tip,
        results,
        refs: checkRefs(results),
      },
      logs,
    };
  }

  /** The decision for one required check from its qualifying runs. */
  private async decide(
    required: RequiredCheck,
    sha: string,
    qualifying: readonly WorkflowRun[],
    checkRuns: readonly CheckRun[],
    jobsOf: (run: WorkflowRun) => Promise<WorkflowJob[]>,
  ): Promise<Decision> {
    if (qualifying.length === 0)
      return { state: "pending", reason: "no qualifying workflow run yet" };
    const newest = qualifying.reduce((a, b) => (b.id > a.id ? b : a));
    const jobs = (await jobsOf(newest)).filter(
      (job) =>
        job.name === required.name &&
        job.run_id === newest.id &&
        job.run_attempt === newest.run_attempt,
    );
    if (jobs.length > 1)
      throw new CiEvidenceError(
        `Workflow run ${newest.id} has more than one job named ${JSON.stringify(required.name)}`,
      );
    const job = jobs[0];
    if (!job) {
      if (newest.status !== "completed")
        return {
          state: "pending",
          reason: `workflow run ${newest.id} has no job of that name yet`,
        };
      return {
        state: "decided",
        result: {
          name: required.name,
          workflow_run_id: newest.id,
          run_attempt: newest.run_attempt,
          check_run_id: null,
          conclusion: "missing_job",
          html_url: newest.html_url,
        },
      };
    }
    const checkRun = checkRuns.find((run) => run.id === job.id);
    if (
      !checkRun ||
      checkRun.name !== required.name ||
      checkRun.head_sha !== sha ||
      job.head_sha !== sha ||
      checkRun.app_slug !== githubActionsSlug
    )
      return {
        state: "pending",
        reason: `job ${job.id} has no matching github-actions check run for this SHA`,
      };
    if (job.status !== "completed" || checkRun.status !== "completed")
      return {
        state: "pending",
        reason: `job ${job.id} is ${checkRun.status}`,
      };
    if (!checkRun.conclusion || checkRun.conclusion !== job.conclusion)
      return {
        state: "pending",
        reason: `job ${job.id} and its check run disagree on the conclusion`,
      };
    if (!checkRun.html_url)
      throw new CiEvidenceError(`Check run ${checkRun.id} has no URL`);
    return {
      state: "decided",
      job,
      result: {
        name: required.name,
        workflow_run_id: newest.id,
        run_attempt: newest.run_attempt,
        check_run_id: checkRun.id,
        conclusion: checkRun.conclusion,
        html_url: checkRun.html_url,
      },
    };
  }

  /**
   * The last 8 KB of a failed job's log, scanned for secrets. A match, or a
   * log GitHub cannot provide, is replaced by a note. Transient errors
   * propagate.
   */
  private async logTail(
    repository: string,
    checkName: string,
    job: WorkflowJob,
  ): Promise<CiLogArtifact> {
    const note = (text: string): CiLogArtifact => {
      const content = Buffer.from(text, "utf8");
      return {
        check_name: checkName,
        job_id: job.id,
        sha256: sha256(content),
        content,
        withheld: true,
      };
    };
    let tail: Buffer;
    try {
      const download = await this.github.jobLogTail(repository, job.id);
      tail = download.tail;
      // A cut tail starts mid-line; drop the partial line so a secret cut in
      // half cannot slip past the scan.
      if (download.bytes > tail.length) {
        const newline = tail.indexOf(0x0a);
        tail = newline === -1 ? Buffer.alloc(0) : tail.subarray(newline + 1);
      }
    } catch (error) {
      // Only a definite answer becomes a note: the log is gone (404, 410) or
      // too large. Anything else (a rate limit, a network error, another
      // refusal) propagates, so no evidence is recorded without the tail.
      if (
        error instanceof GitHubLogTooLargeError ||
        (error instanceof GitHubWriteError &&
          error.status !== undefined &&
          definiteLogStatuses.includes(error.status))
      )
        return note(`[log tail unavailable: ${error.message}]\n`);
      throw error;
    }
    if (this.scanSecrets(tail.toString("utf8")).length > 0)
      return note(logWithheldNote);
    const content = Buffer.from(tail);
    return {
      check_name: checkName,
      job_id: job.id,
      sha256: sha256(content),
      content,
      withheld: false,
    };
  }
}

export type CiWaitExpired = { status: "expired"; pending: CiPendingCheck[] };

export type CiPollOptions = {
  /** `implementation.ci_wait_ms`. */
  wait_ms: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  initial_delay_ms?: number;
  max_delay_ms?: number;
};

/**
 * Read until every required check is decided (or the PR conflicts), backing
 * off between reads, for at most `wait_ms`. Then `expired`: the caller
 * records `CI_WAIT_EXPIRED` and stops with exit 4. Errors propagate.
 */
export async function pollCiEvidence(
  port: CiEvidencePort,
  input: CiReadInput,
  options: CiPollOptions,
): Promise<Exclude<CiReadResult, { status: "pending" }> | CiWaitExpired> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const maxDelay = options.max_delay_ms ?? 60_000;
  let delay = options.initial_delay_ms ?? 10_000;
  const deadline = now() + options.wait_ms;
  for (;;) {
    const result = await port.read(input);
    if (result.status !== "pending") return result;
    const remaining = deadline - now();
    if (remaining <= 0) return { status: "expired", pending: result.pending };
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, maxDelay);
  }
}
