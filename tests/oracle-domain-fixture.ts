import { makeEvent } from "../src/journal.ts";
import { digest, reduceEvents } from "../src/domain.ts";
import type { Payload, Review } from "../src/domain.ts";

/**
 * Readable journal steps for SIP-004 reducer tests. Each helper returns one
 * [event_type, actor, payload] step, or a list of steps, so a test reads as
 * the run's history. A stub verifier stands in for SIP approval, which is
 * covered elsewhere.
 */
export type Step = readonly [string, string, Payload];

export const ticket = "run-00000000-0000-0000-0000-000000000004";
export const impl = "impl-1";
export const runtimeActor = "agent:foundry:runtime";
export const oracleActor = "oracle:claude-code:foundry-oracle";
export const approverId = "46443589";
export const humanActor = `human:${approverId}`;

const sipContent = "# SIP-004\n";
export const sipDigest = digest(sipContent);
const receipt = {
  sip_revision: "1",
  sip_sha256: sipDigest,
  sip_git_sha: "b".repeat(40),
  approver_id: approverId,
  approved_at: "2026-01-01T00:00:00Z",
  source: "github-issue-comment",
  source_event_id: "5",
};
const verify = () => ({
  sip: { revision: "1", git_sha: "b".repeat(40), utf8_content: sipContent },
  human: {
    approver_id: approverId,
    approved_at: "2026-01-01T00:00:00Z",
    source: "github-issue-comment",
    source_event_id: "5",
  },
});

const approved: Step[] = [
  ["TICKET_CREATED", "human:x", { title: "T" }],
  ["GRILL_STARTED", "agent:p", {}],
  ["SIP_PROPOSED", "agent:p", { revision: "1", sha256: sipDigest }],
  [
    "SIP_APPROVED",
    `human:github:${approverId}`,
    { revision: "1", sha256: sipDigest, receipt },
  ],
];

export function reduce(...steps: (Step | Step[])[]) {
  // A Step is itself an array, so tell a single step from a list of steps by
  // its first element (the event type).
  const flat = steps.flatMap((item) =>
    typeof item[0] === "string" ? [item as Step] : (item as Step[]),
  );
  const events = [...approved, ...flat].map(([type, actor, payload]) =>
    makeEvent(ticket, type, actor, payload),
  );
  return reduceEvents(ticket, events, verify as never);
}

/** Commit, tree and digest values for each revision: 0 is the original. */
export const head = (revision: number) => String(revision + 1).repeat(40);
export const tree = (revision: number) => "defa".charAt(revision).repeat(40);
export const reviewDigest = (revision: number) =>
  String(revision + 5).repeat(64);
export const outputDigest = (revision: number) =>
  "abcd".charAt(revision).repeat(64);
export const oracleSession = (revision: number) => `oracle-session-${revision}`;
export const implementerSession = (attempt: number) =>
  `implementer-session-${attempt}`;
export const reviewId = (revision: number) => `review-${revision}`;
/** Review comments at 10:0n, an ACCEPT comment later. */
export const reviewCommentAt = (revision: number) =>
  `2026-12-02T10:0${revision}:00Z`;

export const started = (extra: Payload = { dispatch_version: 2 }): Step => [
  "IMPLEMENTATION_STARTED",
  runtimeActor,
  {
    revision: "1",
    sha256: sipDigest,
    implementation_id: impl,
    dispatch: "foundry",
    base_sha: "c".repeat(40),
    ...extra,
  },
];

export const attemptStarted = (
  attempt: number,
  round: number,
  repair_index = 0,
): Step => [
  "IMPLEMENTER_ATTEMPT_STARTED",
  runtimeActor,
  { implementation_id: impl, attempt, round, repair_index },
];

export const attemptFinished = (
  attempt: number,
  exit_status: string,
  repair_index = 0,
  extra: Payload = { session_id: implementerSession(attempt) },
): Step => [
  "IMPLEMENTER_ATTEMPT_FINISHED",
  runtimeActor,
  { implementation_id: impl, attempt, exit_status, repair_index, ...extra },
];

export const checksRecorded = (
  round: number,
  passed: boolean,
  checkedTree: string,
  repair_index = 0,
): Step => [
  "CHECKS_RECORDED",
  runtimeActor,
  {
    implementation_id: impl,
    round,
    passed,
    tree: checkedTree,
    results: [{ name: "unittest", exit: passed ? 0 : 1 }],
    output_sha256: "e".repeat(64),
    repair_index,
  },
];

export const snapshotValidated = (
  validatedTree: string,
  repair_index = 0,
): Step => [
  "SNAPSHOT_VALIDATED",
  runtimeActor,
  { implementation_id: impl, tree: validatedTree, repair_index },
];

/** One successful round 0 that passes checks, from attempt `attempt`. */
export const implementedRound = (
  attempt: number,
  validatedTree: string,
  repair_index = 0,
): Step[] => [
  attemptStarted(attempt, 0, repair_index),
  attemptFinished(attempt, "success", repair_index),
  checksRecorded(0, true, validatedTree, repair_index),
  snapshotValidated(validatedTree, repair_index),
];

export const branchPushed = (pushed: string, previous_head?: string): Step => [
  "BRANCH_PUSHED",
  runtimeActor,
  {
    implementation_id: impl,
    head: pushed,
    branch: "foundry/run",
    ...(previous_head === undefined ? {} : { previous_head }),
  },
];

/** A version 2 run up to its draft PR on revision 0 (SIP-003's end state). */
export const toPullRequest = (extra?: Payload): Step[] => [
  started(extra),
  ...implementedRound(1, tree(0)),
  [
    "CODE_SUBMITTED",
    runtimeActor,
    { implementation_id: impl, code_revision: head(0), tree: tree(0) },
  ],
  branchPushed(head(0)),
  [
    "PR_OPENED",
    runtimeActor,
    { implementation_id: impl, number: 7, head: head(0) },
  ],
];

export const ciWaitExpired = (revision: number): Step => [
  "CI_WAIT_EXPIRED",
  runtimeActor,
  { implementation_id: impl, code_revision: head(revision) },
];

export const ciRecorded = (
  revision: number,
  passed: boolean,
  extra: Payload = {},
): Step => [
  "CI_RECORDED",
  runtimeActor,
  {
    implementation_id: impl,
    code_revision: head(revision),
    passed,
    base_tip: "c".repeat(40),
    results: [
      {
        name: "verify",
        workflow_run_id: 100 + revision,
        run_attempt: 1,
        check_run_id: 200 + revision,
        conclusion: passed ? "success" : "failure",
        html_url: "https://github.com/owner/repo/actions/runs/100",
        ...(passed
          ? {}
          : { failed_steps: ["npm test"], log_tail_sha256: "f".repeat(64) }),
      },
    ],
    refs: [`github-actions:verify:${200 + revision}`],
    ...extra,
  },
];

export const ciProceed = (revision: number): Step => [
  "CI_PROCEED",
  runtimeActor,
  { implementation_id: impl, code_revision: head(revision) },
];

export const reviewPrepared = (
  revision: number,
  review_digest = reviewDigest(revision),
): Step => [
  "REVIEW_PREPARED",
  runtimeActor,
  { implementation_id: impl, code_revision: head(revision), review_digest },
];

export const oracleStarted = (revision: number, attempt: number): Step => [
  "ORACLE_ATTEMPT_STARTED",
  runtimeActor,
  { implementation_id: impl, code_revision: head(revision), attempt },
];

export const oracleFinished = (
  attempt: number,
  exit_status: string,
  extra: Payload = {},
): Step => [
  "ORACLE_ATTEMPT_FINISHED",
  runtimeActor,
  { implementation_id: impl, attempt, exit_status, ...extra },
];

/** A successful Oracle attempt for `revision`, bound to its stored output. */
export const oracleSucceeded = (revision: number, attempt = 1): Step[] => [
  oracleStarted(revision, attempt),
  oracleFinished(attempt, "success", {
    output_sha256: outputDigest(revision),
    session_id: oracleSession(revision),
  }),
];

export function review(
  revision: number,
  verdict: Review["verdict"],
  checks_passed = verdict === "ACCEPT",
): Review {
  return {
    schema_version: "1",
    review_id: reviewId(revision),
    implementation_id: impl,
    sip_revision: "1",
    sip_sha256: sipDigest,
    code_revision: head(revision),
    reviewer: oracleActor,
    scope: revision === 0 ? "INITIAL_FULL" : "JUSTIFIED_FULL",
    ...(revision === 0
      ? {}
      : {
          scope_reason: `fresh-context full re-review after repair ${revision}`,
        }),
    verdict,
    timestamp: "2026-12-02T10:00:00Z",
    automated_check_refs: [`github-actions:verify:${200 + revision}`],
    checks_passed,
    findings:
      verdict === "REJECT"
        ? [
            {
              id: "F1",
              category: "sip",
              severity: "high",
              location: "settings.py:1",
              evidence: "Missing the approved flag",
              resolution: "Add the flag",
              rule_ref: "SIP-004",
            },
          ]
        : [],
    ...(verdict === "INCONCLUSIVE"
      ? { escalation_reason: "Cannot decide" }
      : {}),
  };
}

export const oracleReviewed = (
  revision: number,
  verdict: Review["verdict"],
  overrides: Payload = {},
  actor = oracleActor,
): Step => [
  "ORACLE_REVIEWED",
  actor,
  {
    review: review(revision, verdict),
    output_sha256: outputDigest(revision),
    session_id: oracleSession(revision),
    review_digest: reviewDigest(revision),
    ...overrides,
  },
];

export const reviewPublished = (revision: number): Step => [
  "REVIEW_PUBLISHED",
  runtimeActor,
  {
    review_id: reviewId(revision),
    comment_id: 900 + revision,
    comment_created_at: reviewCommentAt(revision),
    body_sha256: "9".repeat(64),
  },
];

/** CI, preparation, one successful attempt, the review and its comment. */
export const reviewedRevision = (
  revision: number,
  verdict: Review["verdict"],
): Step[] => [
  ciRecorded(revision, verdict === "ACCEPT"),
  ...(verdict === "ACCEPT" ? [] : [ciProceed(revision)]),
  reviewPrepared(revision),
  ...oracleSucceeded(revision),
  oracleReviewed(revision, verdict),
  reviewPublished(revision),
];

export const repairStarted = (revision: number): Step => [
  "REPAIR_STARTED",
  runtimeActor,
  { implementation_id: impl, review_id: reviewId(revision) },
];

export const repairSubmitted = (
  revision: number,
  overrides: Payload = {},
): Step => [
  "REPAIR_SUBMITTED",
  runtimeActor,
  {
    implementation_id: impl,
    code_revision: head(revision),
    parent: head(revision - 1),
    tree: tree(revision),
    ...overrides,
  },
];

/**
 * Repair n answers the review of revision n-1 and produces revision n. Its
 * round 0 is implementer attempt `attempt`.
 */
export const repair = (revision: number, attempt: number): Step[] => [
  repairStarted(revision - 1),
  ...implementedRound(attempt, tree(revision), revision),
  repairSubmitted(revision),
  branchPushed(head(revision), head(revision - 1)),
];

export const humanAccepted = (
  revision: number,
  overrides: Payload = {},
  actor = humanActor,
): Step => [
  "HUMAN_ACCEPTED",
  actor,
  {
    implementation_id: impl,
    code_revision: head(revision),
    review_id: reviewId(revision),
    comment_id: 1000,
    approver_id: approverId,
    comment_created_at: "2026-12-02T11:00:00Z",
    body_sha256: "8".repeat(64),
    pr_state: "open",
    ...overrides,
  },
];
