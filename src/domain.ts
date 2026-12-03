import { validateSipApprovalReceipt } from "./sip-approval.ts";
import type {
  SipApprovalReceipt,
  VerifiedHumanApproval,
  VerifiedSipContent,
} from "./sip-approval.ts";
import { validateReviewContract } from "./contracts.ts";
import { createHash } from "node:crypto";
export const digest = (content: string) =>
  createHash("sha256").update(content).digest("hex");
export class WorkflowError extends Error {}
export function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new WorkflowError(message);
}
export type Payload = Record<string, unknown>;
export type Event = {
  event_id: string;
  ticket_id: string;
  event_type: string;
  actor: string;
  timestamp: string;
  payload: Payload;
};
export type Finding = {
  id: string;
  category: "sip" | "standard" | "check" | "advisory";
  severity: "low" | "medium" | "high" | "critical";
  location: string;
  evidence: string;
  resolution: string;
  rule_ref?: string;
};
export type Review = {
  schema_version: "1";
  review_id: string;
  implementation_id: string;
  sip_revision: string;
  sip_sha256: string;
  code_revision: string;
  reviewer: string;
  scope: "INITIAL_FULL" | "INCREMENTAL" | "JUSTIFIED_FULL";
  verdict: "ACCEPT" | "REJECT" | "INCONCLUSIVE";
  timestamp: string;
  findings: Finding[];
  automated_check_refs: string[];
  checks_passed: boolean;
  escalation_reason?: string;
  scope_reason?: string;
  changed_files?: string[];
  outstanding_findings?: string[];
  affected_paths?: string[];
  regression_checks?: string[];
  usage?: { input_tokens?: number; output_tokens?: number };
};
export type State = {
  ticket_id: string;
  status: string;
  title: string;
  sip_revision?: string;
  sip_sha256?: string;
  approved_revision?: string;
  approved_sha256?: string;
  approved_git_sha?: string;
  approval_receipt?: SipApprovalReceipt;
  implementation_id?: string;
  code_revision?: string;
  repair_count: number;
  pending_repair: boolean;
  accepted_revision?: string;
  last_review_id?: string;
  escalation_reason?: string;
  /** Present only for SIP-003 dispatch ("foundry"); see FoundryDispatch. */
  dispatch?: FoundryDispatch;
  proposals: Record<
    string,
    { description: string; status: "PROPOSED" | "APPROVED_FOR_BACKLOG" }
  >;
  history: Event[];
};
/**
 * Durable progress of a Foundry-dispatched implementation (SIP-003, extended
 * by SIP-004). Budgets live here so they survive crashes: an attempt is
 * counted when it starts, before the sandbox is called.
 */
export type FoundryDispatch = {
  base_sha: string;
  /**
   * 1 for SIP-003 runs (IMPLEMENTATION_STARTED without the field), 2 for runs
   * started under SIP-004. Only version 2 runs may enter Slice 3 states.
   */
  dispatch_version: 1 | 2;
  /** Number of the last implementer attempt started (0 = none yet). Global. */
  attempt: number;
  /** True between IMPLEMENTER_ATTEMPT_STARTED and _FINISHED. */
  attempt_open: boolean;
  /** Outcome of the last finished attempt; transient ones are not charged. */
  last_exit?: "success" | "failed" | "transient";
  /** Current round: 0 is the initial implementation, 1..2 are fix rounds. */
  round: number;
  restarts: number;
  /** Check outcome per round of the current repair_index, once recorded. */
  checks: Record<number, { passed: boolean; tree: string }>;
  validated_tree?: string;
  pushed_head?: string;
  pull_request?: number;
  /** 0 for the original submission, n during and after the n-th repair. */
  repair_index: number;
  /** The tree of the current code_revision. */
  previous_tree?: string;
  /** Every implementer session_id journaled for the run. */
  implementer_session_ids: string[];
  // Per-revision state below: reset at REPAIR_SUBMITTED.
  /** Number of the last Oracle attempt started for the revision. */
  oracle_attempt: number;
  oracle_attempt_open: boolean;
  oracle_last_exit?: "success" | "failed" | "transient";
  /**
   * Why the revision's last finished Oracle attempt failed, when the reason
   * forbids any retry: "credential" (the wrapper withheld the output).
   */
  oracle_last_failure?: "credential";
  oracle_restarts: number;
  /** The successful Oracle attempt's output for the revision. */
  oracle_output?: { output_sha256: string; session_id: string };
  /** The expected review digest (REVIEW_PREPARED) for the revision. */
  review_digest?: string;
  /** The CI_RECORDED result for the revision. */
  ci?: { passed: boolean; base_tip: string; refs: string[] };
  /** Whether CI_PROCEED was recorded for the current CI evidence. */
  ci_proceed: boolean;
  /** Count of CI_WAIT_EXPIRED for the revision. */
  ci_wait_expired: number;
  // Per-run state below.
  /** REVIEW_PUBLISHED records, by review_id. */
  published_reviews: Record<
    string,
    { comment_id: number; comment_created_at: string; body_sha256: string }
  >;
  /** NOTICE_PUBLISHED for the escalation, once recorded. */
  notice?: { code_revision: string; comment_id: number };
};

/** One required check as decided from the CI evidence (SIP-004 item 2). */
export type CiCheckResult = {
  name: string;
  workflow_run_id?: number;
  run_attempt?: number;
  check_run_id?: number;
  conclusion: string;
  html_url?: string;
  failed_steps?: string[];
  log_tail_sha256?: string;
};

/**
 * Payloads of the events SIP-004 introduces or extends, under foundry
 * dispatch. The reducer reads payloads as untyped data and checks every field
 * it relies on; these types document the accepted shapes for writers.
 */
export type Sip004Payloads = {
  IMPLEMENTATION_STARTED: {
    revision: string;
    sha256: string;
    implementation_id: string;
    dispatch: "foundry";
    base_sha: string;
    /** Absent means 1 (SIP-003). Any value other than 2 is refused. */
    dispatch_version?: 2;
  };
  IMPLEMENTER_ATTEMPT_STARTED: {
    implementation_id: string;
    attempt: number;
    round: number;
    /** Required when dispatch_version is 2; refused on version 1. */
    repair_index?: number;
  };
  IMPLEMENTER_ATTEMPT_FINISHED: {
    implementation_id: string;
    attempt: number;
    exit_status: "success" | "failed" | "transient";
    /** Required when dispatch_version is 2; refused on version 1. */
    repair_index?: number;
    /** Required on success when dispatch_version is 2; refused on version 1. */
    session_id?: string;
  };
  CHECKS_RECORDED: {
    implementation_id: string;
    round: number;
    passed: boolean;
    tree: string;
    results: unknown[];
    output_sha256: string;
    /** Required when dispatch_version is 2; refused on version 1. */
    repair_index?: number;
  };
  SNAPSHOT_VALIDATED: {
    implementation_id: string;
    tree: string;
    /** Required when dispatch_version is 2; refused on version 1. */
    repair_index?: number;
  };
  BRANCH_PUSHED: {
    implementation_id: string;
    head: string;
    branch: string;
    /** Required on a repair push (version 2 only); absent on the first. */
    previous_head?: string;
  };
  CI_WAIT_EXPIRED: { implementation_id: string; code_revision: string };
  CI_RECORDED: {
    implementation_id: string;
    code_revision: string;
    passed: boolean;
    base_tip: string;
    results: CiCheckResult[];
    refs: string[];
    supersedes?: true;
  };
  CI_PROCEED: { implementation_id: string; code_revision: string };
  REVIEW_PREPARED: {
    implementation_id: string;
    code_revision: string;
    review_digest: string;
  };
  ORACLE_ATTEMPT_STARTED: {
    implementation_id: string;
    code_revision: string;
    attempt: number;
  };
  ORACLE_ATTEMPT_FINISHED: {
    implementation_id: string;
    attempt: number;
    exit_status: "success" | "failed" | "transient";
    /** Required on success. */
    output_sha256?: string;
    /** Required on success. */
    session_id?: string;
    /**
     * Only with exit_status "failed": the wrapper found the Oracle's own
     * credential in its output (exit 66). The run must escalate, never retry.
     */
    failure?: "credential";
  };
  /** Foundry dispatch only: the review and its binding, side by side. */
  ORACLE_REVIEWED: {
    review: Review;
    output_sha256: string;
    session_id: string;
    review_digest: string;
  };
  REVIEW_PUBLISHED: {
    review_id: string;
    comment_id: number;
    comment_created_at: string;
    body_sha256: string;
  };
  REPAIR_STARTED: { implementation_id: string; review_id: string };
  REPAIR_SUBMITTED: {
    implementation_id: string;
    code_revision: string;
    parent: string;
    tree: string;
  };
  NOTICE_PUBLISHED: {
    implementation_id: string;
    code_revision: string;
    comment_id: number;
    comment_created_at: string;
    /** The run escalated for another reason and its review was refused (422). */
    review_unposted?: true;
  };
  HUMAN_ACCEPTED: {
    implementation_id: string;
    code_revision: string;
    review_id: string;
    comment_id: number;
    /** The author's numeric GitHub ID, as a decimal string. */
    approver_id: string;
    comment_created_at: string;
    body_sha256: string;
    pr_state: "open" | "merged";
  };
};

/** SIP-003 D4: at most two fix rounds and two restarts per implementation. */
export const maxFixRounds = 2;
export const maxImplementerRestarts = 2;
/** SIP-004: three repairs; per revision, two Oracle restarts and six CI waits. */
export const maxRepairs = 3;
export const maxOracleRestarts = 2;
export const maxCiWaitExpiries = 6;
/** Events whose writer is the Foundry runtime (SIP-004 "Writers and actors"). */
const runtimeActorPrefix = "agent:";
const sha1Pattern = /^[a-f0-9]{40}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const isSha1 = (x: unknown): x is string =>
  typeof x === "string" && sha1Pattern.test(x);
const isSha256 = (x: unknown): x is string =>
  typeof x === "string" && sha256Pattern.test(x);
const isPositiveInteger = (x: unknown): x is number =>
  Number.isSafeInteger(x) && (x as number) > 0;
const isTimestamp = (x: unknown): x is string =>
  typeof x === "string" && !Number.isNaN(Date.parse(x));

const nonempty = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0;
const mandatory = new Set(["sip", "standard", "check"]);
export function validateReview(
  value: unknown,
  expected: Pick<
    Review,
    "implementation_id" | "sip_revision" | "sip_sha256" | "code_revision"
  >,
  repairs: number,
): asserts value is Review {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Review must be object",
  );
  validateReviewContract(value);

  const r = value as Record<string, unknown>;
  for (const k of [
    "review_id",
    "implementation_id",
    "sip_revision",
    "sip_sha256",
    "code_revision",
    "reviewer",
    "scope",
    "verdict",
    "timestamp",
  ])
    assert(nonempty(r[k]), `Missing review field: ${k}`);
  for (const k of [
    "implementation_id",
    "sip_revision",
    "sip_sha256",
    "code_revision",
  ] as const)
    assert(r[k] === expected[k], `Stale review: ${k}`);

  assert(
    (r.reviewer as string).startsWith("oracle:"),
    "Oracle reviewer required",
  );

  assert(
    ["ACCEPT", "REJECT", "INCONCLUSIVE"].includes(r.verdict as string),
    "Invalid verdict",
  );

  assert(
    ["INITIAL_FULL", "INCREMENTAL", "JUSTIFIED_FULL"].includes(
      r.scope as string,
    ),
    "Invalid scope",
  );

  assert(
    r.scope !== "INITIAL_FULL" || repairs === 0,
    "Initial scope only for original submission",
  );
  assert(
    r.scope !== "INCREMENTAL" || repairs > 0,
    "Incremental scope requires repair",
  );
  if (r.scope === "INCREMENTAL") {
    for (const k of [
      "changed_files",
      "outstanding_findings",
      "affected_paths",
      "regression_checks",
    ])
      assert(Array.isArray(r[k]), `Incremental review missing ${k}`);
    assert(
      (r.regression_checks as unknown[]).length > 0,
      "Regression checks required",
    );
  }
  if (r.scope === "JUSTIFIED_FULL")
    assert(nonempty(r.scope_reason), "Full review requires justification");
  assert(Array.isArray(r.findings), "Findings must be an array");
  let blocking = 0;
  for (const f of r.findings as Record<string, unknown>[]) {
    assert(
      f !== null && typeof f === "object" && !Array.isArray(f),
      "Finding must be object",
    );
    for (const k of [
      "id",
      "category",
      "severity",
      "location",
      "evidence",
      "resolution",
    ])
      assert(nonempty(f[k]), `Finding missing ${k}`);
    assert(
      ["low", "medium", "high", "critical"].includes(f.severity as string),
      "Invalid severity",
    );
    assert(
      [...mandatory, "advisory"].includes(f.category as string),
      "Invalid category",
    );
    if (mandatory.has(f.category as string)) {
      assert(nonempty(f.rule_ref), "Mandatory finding needs rule reference");
      blocking++;
    }
  }
  assert(
    Array.isArray(r.automated_check_refs) &&
      r.automated_check_refs.length > 0 &&
      r.automated_check_refs.every(nonempty) &&
      new Set(r.automated_check_refs).size === r.automated_check_refs.length,
    "Automated check references required",
  );
  assert(typeof r.checks_passed === "boolean", "checks_passed required");
  if (r.verdict === "REJECT")
    assert(blocking > 0, "Reject requires evidenced mandatory finding");
  if (r.verdict === "ACCEPT") {
    assert(blocking === 0, "Cannot accept blocking findings");
    assert(r.checks_passed, "Required checks must pass");
  }
  if (r.verdict === "INCONCLUSIVE")
    assert(
      nonempty(r.escalation_reason),
      "Inconclusive requires escalation reason",
    );
}
export type OracleRequest = {
  implementation_id: string;
  sip_revision: string;
  sip_sha256: string;
  code_revision: string;
  diff: string;
  standards: string[];
  checks: { name: string; passed: boolean }[];
  previous_findings: Finding[];
};
export interface OraclePort {
  review(request: OracleRequest): Promise<Review>;
}
export class FakeOracle implements OraclePort {
  private readonly responses: Review[];
  constructor(responses: Review[]) {
    this.responses = responses;
  }
  async review(_request: OracleRequest): Promise<Review> {
    const next = this.responses.shift();
    assert(next, "No scripted Oracle response");
    return next;
  }
}
function requireDispatch(
  s: State,
  p: Payload,
  status: string | string[],
): FoundryDispatch {
  const allowed = typeof status === "string" ? [status] : status;
  assert(allowed.includes(s.status), `Run is not ${allowed.join(" or ")}`);
  assert(s.dispatch, "Not a Foundry-dispatched implementation");
  assert(
    p.implementation_id === s.implementation_id,
    "Implementation identity mismatch",
  );
  return s.dispatch;
}

/**
 * SIP-004 version gate: every event SIP-004 introduces, and every extended
 * foundry form, requires a run started with dispatch_version 2. Checked before
 * anything else so older runs get one clear refusal.
 */
function requireVersion2(s: State, eventType: string): FoundryDispatch {
  assert(s.dispatch, `${eventType} requires Foundry dispatch`);
  assert(
    s.dispatch.dispatch_version === 2,
    `${eventType} requires dispatch_version 2`,
  );
  return s.dispatch;
}

/** The payload names the current revision, and that revision is pushed. */
function requirePushedRevision(s: State, d: FoundryDispatch, p: Payload) {
  assert(
    isSha1(p.code_revision) && p.code_revision === s.code_revision,
    "Event is for another code revision",
  );
  assert(
    d.pushed_head === s.code_revision,
    "The current code revision has not been pushed",
  );
}

/**
 * Implementer events carry repair_index from dispatch_version 2 on, so every
 * round-keyed lookup is keyed by (repair_index, round). Version 1 runs must
 * not carry it.
 */
function requireRepairIndex(d: FoundryDispatch, p: Payload) {
  if (d.dispatch_version === 2) {
    assert(
      p.repair_index === d.repair_index,
      "Implementer event is for another repair",
    );
  } else {
    assert(
      p.repair_index === undefined,
      "repair_index requires dispatch_version 2",
    );
  }
}

/** Per-revision state, reset whenever a new code revision is submitted. */
function resetRevisionState(d: FoundryDispatch) {
  d.oracle_attempt = 0;
  d.oracle_attempt_open = false;
  d.oracle_last_exit = undefined;
  d.oracle_last_failure = undefined;
  d.oracle_restarts = 0;
  d.oracle_output = undefined;
  d.review_digest = undefined;
  d.ci = undefined;
  d.ci_proceed = false;
  d.ci_wait_expired = 0;
}

function validateCiResults(p: Payload): {
  passed: boolean;
  base_tip: string;
  refs: string[];
} {
  assert(typeof p.passed === "boolean", "CI outcome required");
  assert(isSha1(p.base_tip), "Audited base tip SHA required");
  assert(
    Array.isArray(p.results) && p.results.length > 0,
    "CI results required",
  );
  for (const result of p.results as unknown[]) {
    assert(
      result !== null && typeof result === "object" && !Array.isArray(result),
      "CI result must be an object",
    );
    const r = result as Record<string, unknown>;
    assert(
      nonempty(r.name) && nonempty(r.conclusion),
      "CI result needs a check name and conclusion",
    );
    assert(
      r.log_tail_sha256 === undefined || isSha256(r.log_tail_sha256),
      "CI log tail must be bound by its SHA-256",
    );
  }
  const allSucceeded = (p.results as Record<string, unknown>[]).every(
    (r) => r.conclusion === "success",
  );
  assert(
    p.passed === allSucceeded,
    "CI outcome disagrees with the check conclusions",
  );
  assert(
    Array.isArray(p.refs) &&
      p.refs.length > 0 &&
      p.refs.every(nonempty) &&
      new Set(p.refs).size === p.refs.length,
    "CI evidence references required",
  );
  return { passed: p.passed, base_tip: p.base_tip, refs: [...p.refs] };
}

function revisionsSubmitted(history: Event[]): Set<unknown> {
  return new Set(
    history
      .filter(
        (e) =>
          e.event_type === "CODE_SUBMITTED" ||
          e.event_type === "REPAIR_SUBMITTED",
      )
      .map((e) => e.payload.code_revision),
  );
}

export type ApprovalEvidenceVerifier = (
  receipt: SipApprovalReceipt,
) => { sip: VerifiedSipContent; human: VerifiedHumanApproval } | undefined;

/** Fail closed: no SIP approval without independently resolved evidence. */
export function reduceEvents(
  ticket_id: string,
  events: Event[],
  verifyApproval?: ApprovalEvidenceVerifier,
): State {
  const s: State = {
    ticket_id,
    status: "MISSING",
    title: "",
    repair_count: 0,
    pending_repair: false,
    proposals: {},
    history: [],
  };
  const seen = new Set<string>();
  for (const e of events) {
    assert(e.ticket_id === ticket_id, "Mixed ticket histories");
    const p = e.payload;
    const human = e.actor.startsWith("human:");
    const oracle = e.actor.startsWith("oracle:");
    const runtime = e.actor.startsWith(runtimeActorPrefix);
    // SIP-004: under foundry dispatch the Oracle actor records reviews only.
    // The legacy ADVISORY_PROPOSED path is unchanged.
    if (s.dispatch && oracle)
      assert(
        e.event_type === "ORACLE_REVIEWED" ||
          e.event_type === "ADVISORY_PROPOSED",
        "The Oracle actor may only record ORACLE_REVIEWED under Foundry dispatch",
      );
    switch (e.event_type) {
      case "TICKET_CREATED":
        assert(s.status === "MISSING", "Already created");
        assert(nonempty(p.title), "Title required");
        s.title = p.title;
        s.status = "DRAFT";
        break;
      case "GRILL_STARTED":
        assert(["DRAFT", "GRILLING"].includes(s.status), "Cannot grill");
        s.status = "GRILLING";
        break;
      case "SIP_PROPOSED":
        assert(
          ["GRILLING", "AWAITING_APPROVAL", "APPROVED", "ESCALATED"].includes(
            s.status,
          ),
          "Cannot propose SIP",
        );
        assert(
          nonempty(p.revision) && nonempty(p.sha256),
          "SIP identity required",
        );
        assert(
          p.revision !== s.sip_revision || p.sha256 === s.sip_sha256,
          "Revision reused with changed content",
        );
        if (s.implementation_id) {
          assert(s.status === "ESCALATED", "Cannot replan active work");
          assert(p.revision !== s.sip_revision, "New SIP revision required");
        }
        s.sip_revision = p.revision;
        s.sip_sha256 = p.sha256;
        s.approved_revision = undefined;
        s.approved_sha256 = undefined;
        s.approved_git_sha = undefined;
        s.approval_receipt = undefined;
        s.implementation_id = undefined;
        s.dispatch = undefined;
        s.code_revision = undefined;
        s.accepted_revision = undefined;
        s.repair_count = 0;
        s.pending_repair = false;
        s.status = "AWAITING_APPROVAL";
        break;
      case "SIP_APPROVED": {
        assert(s.status === "AWAITING_APPROVAL", "Not awaiting approval");
        assert(human, "Human approval required");
        assert(
          p.receipt !== null &&
            typeof p.receipt === "object" &&
            !Array.isArray(p.receipt),
          "Approval receipt required",
        );
        const receipt = p.receipt as SipApprovalReceipt;
        assert(
          receipt.sip_revision === s.sip_revision &&
            receipt.sip_sha256 === s.sip_sha256 &&
            p.revision === receipt.sip_revision &&
            p.sha256 === receipt.sip_sha256,
          "Stale SIP approval",
        );
        const verified = verifyApproval?.(receipt);
        assert(verified, "Trusted human approval evidence unavailable");
        validateSipApprovalReceipt(receipt, verified.sip, verified.human);
        assert(
          Date.parse(e.timestamp) >= Date.parse(receipt.approved_at),
          "Approval cannot precede its source event",
        );
        s.approved_git_sha = receipt.sip_git_sha;
        s.approval_receipt = structuredClone(receipt);
        s.approved_revision = s.sip_revision;
        s.approved_sha256 = s.sip_sha256;
        s.status = "APPROVED";
        break;
      }
      case "IMPLEMENTATION_STARTED":
        assert(s.status === "APPROVED", "SIP approval required");
        assert(
          p.revision === s.approved_revision && p.sha256 === s.approved_sha256,
          "SIP mismatch",
        );
        assert(nonempty(p.implementation_id), "Implementation ID required");
        if (p.dispatch !== undefined) {
          assert(p.dispatch === "foundry", "Unknown dispatch marker");
          assert(
            typeof p.base_sha === "string" && sha1Pattern.test(p.base_sha),
            "Foundry dispatch requires a 40-hex base SHA",
          );
          // Absent means 1 (SIP-003); SIP-004 runs carry exactly 2.
          assert(
            p.dispatch_version === undefined || p.dispatch_version === 2,
            "Unsupported dispatch_version",
          );
          s.dispatch = {
            base_sha: p.base_sha,
            dispatch_version: p.dispatch_version === 2 ? 2 : 1,
            attempt: 0,
            attempt_open: false,
            round: 0,
            restarts: 0,
            checks: {},
            repair_index: 0,
            implementer_session_ids: [],
            oracle_attempt: 0,
            oracle_attempt_open: false,
            oracle_restarts: 0,
            ci_proceed: false,
            ci_wait_expired: 0,
            published_reviews: {},
          };
        } else {
          assert(
            p.dispatch_version === undefined,
            "dispatch_version requires Foundry dispatch",
          );
        }
        s.implementation_id = p.implementation_id;
        s.status = "IMPLEMENTING";
        break;
      case "IMPLEMENTER_ATTEMPT_STARTED": {
        const d = requireDispatch(s, p, ["IMPLEMENTING", "REPAIRING"]);
        requireRepairIndex(d, p);
        assert(
          p.attempt === d.attempt + 1,
          "Implementer attempts must be numbered in order",
        );
        assert(d.validated_tree === undefined, "Snapshot already validated");
        if (d.attempt === 0) {
          assert(p.round === 0, "The first attempt starts round 0");
        } else if (p.round === d.round) {
          // A retry of this round. A crashed (still open) or failed attempt is
          // a restart and is charged; a transient failure (usage limit, lock
          // contention) is not.
          assert(d.last_exit !== "success", "Round already implemented");
          if (d.attempt_open || d.last_exit === "failed") {
            assert(
              d.restarts < maxImplementerRestarts,
              "Implementer restart budget exhausted",
            );
            d.restarts++;
          }
        } else {
          assert(p.round === d.round + 1, "Rounds must advance by one");
          assert(p.round <= maxFixRounds, "Fix round budget exhausted");
          assert(
            !d.attempt_open && d.checks[d.round]?.passed === false,
            "A fix round requires failed checks for the previous round",
          );
          d.round = p.round as number;
        }
        d.attempt = p.attempt as number;
        d.attempt_open = true;
        d.last_exit = undefined;
        break;
      }
      case "IMPLEMENTER_ATTEMPT_FINISHED": {
        const d = requireDispatch(s, p, ["IMPLEMENTING", "REPAIRING"]);
        requireRepairIndex(d, p);
        assert(
          d.attempt_open && p.attempt === d.attempt,
          "No matching implementer attempt is open",
        );
        assert(
          p.exit_status === "success" ||
            p.exit_status === "failed" ||
            p.exit_status === "transient",
          "Invalid implementer exit status",
        );
        if (d.dispatch_version === 2) {
          if (p.exit_status === "success")
            assert(
              nonempty(p.session_id),
              "A successful implementer attempt requires its session_id",
            );
          assert(
            p.session_id === undefined || nonempty(p.session_id),
            "Implementer session_id must be a non-empty string",
          );
          if (nonempty(p.session_id))
            d.implementer_session_ids.push(p.session_id);
        } else {
          assert(
            p.session_id === undefined,
            "Implementer session_id requires dispatch_version 2",
          );
        }
        d.attempt_open = false;
        d.last_exit = p.exit_status;
        break;
      }
      case "CHECKS_RECORDED": {
        const d = requireDispatch(s, p, ["IMPLEMENTING", "REPAIRING"]);
        requireRepairIndex(d, p);
        assert(
          !d.attempt_open && d.last_exit === "success",
          "Checks require a finished implementer attempt",
        );
        assert(p.round === d.round, "Checks must be for the current round");
        assert(
          d.checks[d.round] === undefined,
          "Checks already recorded for this round",
        );
        assert(typeof p.passed === "boolean", "Check outcome required");
        assert(
          typeof p.tree === "string" && sha1Pattern.test(p.tree),
          "Checked tree digest required",
        );
        assert(
          Array.isArray(p.results) &&
            p.results.length > 0 &&
            typeof p.output_sha256 === "string" &&
            /^[a-f0-9]{64}$/.test(p.output_sha256),
          "Check results and output digest required",
        );
        d.checks[d.round] = { passed: p.passed, tree: p.tree };
        break;
      }
      case "SNAPSHOT_VALIDATED": {
        const d = requireDispatch(s, p, ["IMPLEMENTING", "REPAIRING"]);
        requireRepairIndex(d, p);
        assert(d.validated_tree === undefined, "Snapshot already validated");
        const checked = d.checks[d.round];
        assert(checked?.passed === true, "Passing checks required");
        assert(
          p.tree === checked.tree,
          "Validated tree differs from the checked tree",
        );
        d.validated_tree = p.tree as string;
        break;
      }
      case "CODE_SUBMITTED":
        assert(s.status === "IMPLEMENTING", "Implementation not ready");
        assert(
          p.implementation_id === s.implementation_id &&
            nonempty(p.code_revision),
          "Code submission mismatch",
        );
        if (s.dispatch) {
          assert(
            s.dispatch.validated_tree !== undefined,
            "Foundry dispatch requires a validated snapshot",
          );
          assert(
            sha1Pattern.test(p.code_revision) &&
              p.tree === s.dispatch.validated_tree,
            "Submitted commit must carry the validated tree",
          );
          s.dispatch.previous_tree = p.tree as string;
        }
        s.code_revision = p.code_revision;
        s.accepted_revision = undefined;
        s.status = "REVIEW_PENDING";
        break;
      case "BRANCH_PUSHED": {
        const d = requireDispatch(s, p, "REVIEW_PENDING");
        assert(
          p.head === s.code_revision,
          "Pushed head must be the submission",
        );
        assert(d.pushed_head !== p.head, "Revision already pushed");
        assert(nonempty(p.branch), "Pushed branch required");
        if (d.pushed_head === undefined) {
          assert(
            p.previous_head === undefined,
            "The first push has no previous head",
          );
        } else {
          // A repair push: a compare-and-swap from the last recorded head.
          requireVersion2(s, "A repair BRANCH_PUSHED");
          assert(
            p.previous_head === d.pushed_head,
            "A repair push must replace the previously pushed head",
          );
        }
        d.pushed_head = p.head as string;
        break;
      }
      case "PR_OPENED": {
        const d = requireDispatch(s, p, "REVIEW_PENDING");
        assert(
          d.pushed_head !== undefined && d.pushed_head === s.code_revision,
          "Pull request requires a pushed head",
        );
        assert(d.pull_request === undefined, "Pull request already recorded");
        assert(
          Number.isSafeInteger(p.number) && (p.number as number) > 0,
          "Pull request number required",
        );
        assert(p.head === d.pushed_head, "Pull request head mismatch");
        d.pull_request = p.number as number;
        break;
      }
      case "CI_WAIT_EXPIRED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "REVIEW_PENDING");
        requirePushedRevision(s, d, p);
        assert(d.ci === undefined, "CI already recorded for this revision");
        assert(
          d.ci_wait_expired < maxCiWaitExpiries,
          "CI wait budget exhausted for this revision",
        );
        d.ci_wait_expired++;
        break;
      }
      case "CI_RECORDED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "REVIEW_PENDING");
        requirePushedRevision(s, d, p);
        assert(
          p.supersedes === undefined || p.supersedes === true,
          "supersedes must be true when present",
        );
        if (d.ci === undefined) {
          assert(
            p.supersedes === undefined,
            "No CI evidence to supersede for this revision",
          );
        } else {
          assert(
            p.supersedes === true,
            "CI already recorded for this revision",
          );
          assert(
            d.oracle_attempt === 0,
            "CI evidence is final once an Oracle attempt has started",
          );
        }
        d.ci = validateCiResults(p);
        // CI_PROCEED applied to the superseded evidence only.
        d.ci_proceed = false;
        break;
      }
      case "CI_PROCEED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "REVIEW_PENDING");
        requirePushedRevision(s, d, p);
        assert(
          d.ci !== undefined && d.ci.passed === false,
          "CI_PROCEED requires failed CI evidence for this revision",
        );
        assert(!d.ci_proceed, "CI_PROCEED already recorded for this revision");
        d.ci_proceed = true;
        break;
      }
      case "REVIEW_PREPARED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "REVIEW_PENDING");
        requirePushedRevision(s, d, p);
        assert(d.ci !== undefined, "REVIEW_PREPARED requires CI evidence");
        assert(
          d.review_digest === undefined,
          "Review already prepared for this revision",
        );
        assert(isSha256(p.review_digest), "Review digest must be 64-hex");
        d.review_digest = p.review_digest;
        break;
      }
      case "ORACLE_ATTEMPT_STARTED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "REVIEW_PENDING");
        requirePushedRevision(s, d, p);
        assert(d.ci !== undefined, "Oracle attempt requires CI evidence");
        assert(
          d.review_digest !== undefined,
          "Oracle attempt requires REVIEW_PREPARED",
        );
        assert(
          d.ci.passed || d.ci_proceed,
          "Oracle attempt on failed CI requires CI_PROCEED",
        );
        assert(!d.oracle_attempt_open, "An Oracle attempt is already open");
        assert(
          d.oracle_output === undefined,
          "The revision already has a successful Oracle attempt",
        );
        assert(
          d.oracle_last_failure !== "credential",
          "An Oracle attempt that leaked a credential is never retried",
        );
        assert(
          p.attempt === d.oracle_attempt + 1,
          "Oracle attempts must be numbered in order",
        );
        // A failed attempt (including one closed after a crash) is a charged
        // restart; a transient one is not.
        if (d.oracle_last_exit === "failed") {
          assert(
            d.oracle_restarts < maxOracleRestarts,
            "Oracle restart budget exhausted",
          );
          d.oracle_restarts++;
        }
        d.oracle_attempt = p.attempt as number;
        d.oracle_attempt_open = true;
        d.oracle_last_exit = undefined;
        break;
      }
      case "ORACLE_ATTEMPT_FINISHED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "REVIEW_PENDING");
        assert(
          d.oracle_attempt_open && p.attempt === d.oracle_attempt,
          "No matching Oracle attempt is open",
        );
        assert(
          p.exit_status === "success" ||
            p.exit_status === "failed" ||
            p.exit_status === "transient",
          "Invalid Oracle exit status",
        );
        assert(
          p.output_sha256 === undefined || isSha256(p.output_sha256),
          "Oracle output digest must be 64-hex",
        );
        assert(
          p.session_id === undefined || nonempty(p.session_id),
          "Oracle session_id must be a non-empty string",
        );
        assert(
          p.failure === undefined ||
            (p.failure === "credential" && p.exit_status === "failed"),
          'Oracle attempt failure must be "credential", and only on a failed attempt',
        );
        if (p.exit_status === "success") {
          assert(
            isSha256(p.output_sha256) && nonempty(p.session_id),
            "A successful Oracle attempt requires output_sha256 and session_id",
          );
          d.oracle_output = {
            output_sha256: p.output_sha256,
            session_id: p.session_id,
          };
        }
        d.oracle_attempt_open = false;
        d.oracle_last_exit = p.exit_status;
        d.oracle_last_failure =
          p.failure === "credential" ? "credential" : undefined;
        break;
      }
      case "REVIEW_PUBLISHED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        assert(
          s.last_review_id !== undefined && p.review_id === s.last_review_id,
          "REVIEW_PUBLISHED must name the last recorded review",
        );
        assert(
          d.published_reviews[p.review_id] === undefined,
          "Review already published",
        );
        assert(isPositiveInteger(p.comment_id), "Review comment ID required");
        assert(
          isTimestamp(p.comment_created_at),
          "Review comment timestamp required",
        );
        assert(isSha256(p.body_sha256), "Review comment body digest required");
        d.published_reviews[p.review_id] = {
          comment_id: p.comment_id,
          comment_created_at: p.comment_created_at,
          body_sha256: p.body_sha256,
        };
        break;
      }
      case "REPAIR_STARTED":
        if (s.dispatch) {
          const d = requireVersion2(s, "Foundry REPAIR_STARTED");
          assert(runtime, "Runtime actor required");
          requireDispatch(s, p, "REWORK");
          assert(s.repair_count < maxRepairs, "Repair budget exhausted");
          assert(
            p.review_id === s.last_review_id,
            "A repair must answer the last review",
          );
          assert(
            d.published_reviews[p.review_id as string] !== undefined,
            "A repair requires the review to be published",
          );
          d.repair_index++;
          d.round = 0;
          d.restarts = 0;
          d.checks = {};
          d.validated_tree = undefined;
          d.last_exit = undefined;
          d.attempt_open = false;
          s.pending_repair = true;
          s.status = "REPAIRING";
          break;
        }
        assert(s.status === "REWORK", "No repair authorized");
        assert(s.repair_count < 3, "Repair budget exhausted");
        assert(
          p.implementation_id === s.implementation_id,
          "Implementation identity mismatch",
        );
        s.pending_repair = true;
        s.status = "REPAIRING";
        break;
      case "REPAIR_SUBMITTED":
        if (s.dispatch) {
          const d = requireVersion2(s, "Foundry REPAIR_SUBMITTED");
          assert(runtime, "Runtime actor required");
          requireDispatch(s, p, "REPAIRING");
          assert(s.pending_repair, "No repair in progress");
          assert(
            p.parent === s.code_revision,
            "A repair commit's parent must be the previous code revision",
          );
          assert(
            d.validated_tree !== undefined && p.tree === d.validated_tree,
            "A repair commit must carry the validated tree",
          );
          assert(
            p.tree !== d.previous_tree,
            "An empty or no-op repair is refused",
          );
          assert(
            isSha1(p.code_revision) &&
              !revisionsSubmitted(s.history).has(p.code_revision),
            "A repair requires a fresh 40-hex code revision",
          );
          assert(s.repair_count < maxRepairs, "Repair budget exhausted");
          s.repair_count++;
          s.code_revision = p.code_revision;
          s.pending_repair = false;
          s.accepted_revision = undefined;
          d.previous_tree = p.tree as string;
          resetRevisionState(d);
          s.status = "REVIEW_PENDING";
          break;
        }
        assert(
          s.status === "REPAIRING" && s.pending_repair,
          "No repair in progress",
        );
        assert(
          p.implementation_id === s.implementation_id,
          "Implementation identity mismatch",
        );
        assert(
          nonempty(p.code_revision) && p.code_revision !== s.code_revision,
          "New code revision required",
        );
        s.repair_count++;
        assert(s.repair_count <= 3, "Repair budget exhausted");
        s.code_revision = p.code_revision;
        s.pending_repair = false;
        s.accepted_revision = undefined;
        s.status = "REVIEW_PENDING";
        break;
      case "ORACLE_REVIEWED": {
        if (s.dispatch) {
          const d = requireVersion2(s, "Foundry ORACLE_REVIEWED");
          assert(s.status === "REVIEW_PENDING", "No review pending");
          assert(oracle, "Oracle actor required");
          assert(d.pull_request !== undefined, "A review requires PR_OPENED");
          assert(
            d.pushed_head !== undefined && d.pushed_head === s.code_revision,
            "A review requires the current revision to be pushed",
          );
          assert(d.ci !== undefined, "A review requires CI_RECORDED");
          assert(
            d.review_digest !== undefined,
            "A review requires REVIEW_PREPARED",
          );
          assert(
            d.oracle_output !== undefined,
            "A review requires a successful Oracle attempt",
          );
          // The review fields below are checked by validateReview; read them
          // here only once the shape is known to be an object.
          const r = p.review as Partial<Review> | undefined;
          assert(r !== null && typeof r === "object", "Review must be object");
          assert(
            r.code_revision === d.pushed_head,
            "Review is for another code revision",
          );
          assert(
            r.checks_passed === d.ci.passed,
            "checks_passed disagrees with the recorded CI evidence",
          );
          assert(
            Array.isArray(r.automated_check_refs) &&
              JSON.stringify(r.automated_check_refs) ===
                JSON.stringify(d.ci.refs),
            "automated_check_refs differ from the recorded CI evidence",
          );
          assert(
            p.output_sha256 === d.oracle_output.output_sha256,
            "Review output digest differs from the successful Oracle attempt",
          );
          assert(
            p.session_id === d.oracle_output.session_id,
            "Review session differs from the successful Oracle attempt",
          );
          assert(
            p.review_digest === d.review_digest,
            "Review digest differs from REVIEW_PREPARED",
          );
          assert(
            !d.implementer_session_ids.includes(p.session_id as string),
            "The Oracle session must not be an implementer session",
          );
        }
        assert(s.status === "REVIEW_PENDING", "No review pending");
        assert(oracle, "Oracle actor required");
        validateReview(
          p.review,
          {
            implementation_id: s.implementation_id!,
            sip_revision: s.approved_revision!,
            sip_sha256: s.approved_sha256!,
            code_revision: s.code_revision!,
          },
          s.repair_count,
        );
        const r = p.review as Review;
        assert(r.reviewer === e.actor, "Reviewer mismatch");
        assert(!seen.has(r.review_id), "Duplicate review ID");
        seen.add(r.review_id);
        s.last_review_id = r.review_id;
        if (r.verdict === "ACCEPT") {
          s.accepted_revision = s.code_revision;
          s.status = "ACCEPTED";
        } else if (r.verdict === "INCONCLUSIVE") {
          s.status = "ESCALATED";
          s.escalation_reason = r.escalation_reason;
        } else {
          s.status = s.repair_count >= 3 ? "ESCALATED" : "REWORK";
          if (s.status === "ESCALATED")
            s.escalation_reason = "Three rejected repairs";
        }
        break;
      }
      case "ESCALATED":
        assert(
          ["IMPLEMENTING", "REPAIRING", "REWORK", "REVIEW_PENDING"].includes(
            s.status,
          ) ||
            // SIP-004: a closed PR after the Oracle's ACCEPT, foundry only.
            (s.status === "ACCEPTED" && s.dispatch !== undefined),
          "Cannot escalate",
        );
        assert(
          [
            "DEFECTIVE_SIP",
            "REDESIGN",
            "POLICY_FAILURE",
            "PROVIDER_FAILURE",
          ].includes(p.reason as string),
          "Invalid escalation reason",
        );
        s.escalation_reason = p.reason as string;
        s.status = "ESCALATED";
        break;
      case "NOTICE_PUBLISHED": {
        const d = requireVersion2(s, e.event_type);
        assert(runtime, "Runtime actor required");
        requireDispatch(s, p, "ESCALATED");
        assert(d.notice === undefined, "Escalation notice already published");
        assert(
          isSha1(p.code_revision) && p.code_revision === s.code_revision,
          "Escalation notice must name the current code revision",
        );
        assert(
          isPositiveInteger(p.comment_id),
          "Escalation notice comment ID required",
        );
        assert(
          isTimestamp(p.comment_created_at),
          "Escalation notice timestamp required",
        );
        d.notice = { code_revision: p.code_revision, comment_id: p.comment_id };
        break;
      }
      case "HUMAN_ACCEPTED": {
        const d = requireVersion2(s, e.event_type);
        assert(
          typeof p.approver_id === "string" &&
            /^[1-9][0-9]*$/.test(p.approver_id),
          "Numeric approver ID required",
        );
        assert(
          e.actor === `human:${p.approver_id}`,
          "HUMAN_ACCEPTED actor must be the approving human",
        );
        requireDispatch(s, p, "ACCEPTED");
        assert(
          p.code_revision === s.accepted_revision &&
            p.code_revision === s.code_revision,
          "Acceptance must name the Oracle-accepted revision",
        );
        assert(
          p.review_id === s.last_review_id,
          "Acceptance must name the last review",
        );
        const published = d.published_reviews[s.last_review_id as string];
        assert(published, "Acceptance requires the review to be published");
        assert(
          isPositiveInteger(p.comment_id),
          "Acceptance comment ID required",
        );
        assert(
          isTimestamp(p.comment_created_at) &&
            Date.parse(p.comment_created_at) >
              Date.parse(published.comment_created_at),
          "Acceptance must be posted after the review comment",
        );
        assert(isSha256(p.body_sha256), "Acceptance body digest required");
        assert(
          p.pr_state === "open" || p.pr_state === "merged",
          "Pull request state must be open or merged",
        );
        s.status = "HANDED_OFF";
        break;
      }
      case "ADVISORY_PROPOSED":
        assert(s.status !== "MISSING" && oracle, "Oracle proposal required");
        assert(
          nonempty(p.fingerprint) && nonempty(p.description),
          "Proposal identity required",
        );

        assert(!s.proposals[p.fingerprint], "Duplicate proposal");

        s.proposals[p.fingerprint] = {
          description: p.description,
          status: "PROPOSED",
        };
        break;
      case "ADVISORY_APPROVED": {
        assert(human, "Human approval required");
        assert(nonempty(p.fingerprint), "Proposal identity required");

        const proposal = s.proposals[p.fingerprint];
        assert(
          proposal && proposal.status === "PROPOSED",
          "Unknown or approved proposal",
        );

        proposal.status = "APPROVED_FOR_BACKLOG";

        break;
      }
      case "MERGE_AUTHORIZED":
        assert(
          s.status === "ACCEPTED" && human,
          "Human authorization and Oracle acceptance required",
        );
        assert(
          p.implementation_id === s.implementation_id &&
            p.code_revision === s.accepted_revision &&
            p.review_id === s.last_review_id,
          "Stale merge authorization",
        );
        s.status = "MERGE_AUTHORIZED";
        break;
      case "COMPLETED":
        assert(
          s.status === "MERGE_AUTHORIZED" && human,
          "Human completion authorization required",
        );
        s.status = "COMPLETE";
        break;
      default:
        throw new WorkflowError(`Unknown event ${e.event_type}`);
    }
    s.history.push(e);
  }
  return s;
}
