import { describe, expect, it } from "vitest";
import type { Payload } from "../src/domain.ts";
import {
  approverId,
  attemptFinished,
  attemptStarted,
  branchPushed,
  checksRecorded,
  ciProceed,
  ciRecorded,
  ciWaitExpired,
  head,
  humanAccepted,
  implementedRound,
  implementerSession,
  impl,
  oracleActor,
  oracleFinished,
  oracleReviewed,
  oracleStarted,
  oracleSucceeded,
  outputDigest,
  reduce,
  repair,
  repairStarted,
  repairSubmitted,
  review,
  reviewCommentAt,
  reviewDigest,
  reviewPrepared,
  reviewPublished,
  reviewedRevision,
  runtimeActor,
  snapshotValidated,
  started,
  toPullRequest,
  tree,
} from "./oracle-domain-fixture.ts";
import type { Step } from "./oracle-domain-fixture.ts";

/** Reducer rules of SIP-004 item 4, for dispatch: "foundry" only. */

const withPayload = (step: Step, changes: Payload): Step => [
  step[0],
  step[1],
  { ...step[2], ...changes },
];

/** The same history as a SIP-003 (dispatch_version 1) run writes it. */
function asVersion1(steps: Step[]): Step[] {
  return steps.map(([type, actor, payload]) => {
    const copy = { ...payload };
    delete copy.repair_index;
    delete copy.session_id;
    delete copy.dispatch_version;
    return [type, actor, copy] as Step;
  });
}

const accepted = [...toPullRequest(), ...reviewedRevision(0, "ACCEPT")];
const rejected = [...toPullRequest(), ...reviewedRevision(0, "REJECT")];
const ciAndPrepared = [
  ...toPullRequest(),
  ciRecorded(0, true),
  reviewPrepared(0),
];

describe("SIP-004 dispatch_version", () => {
  it("treats an absent dispatch_version as 1 and accepts exactly 2", () => {
    expect(reduce(started({})).dispatch?.dispatch_version).toBe(1);
    expect(reduce(started()).dispatch?.dispatch_version).toBe(2);
  });

  it("refuses any other dispatch_version on IMPLEMENTATION_STARTED", () => {
    for (const dispatch_version of [1, 3, "2", null, 2.5])
      expect(() => reduce(started({ dispatch_version }))).toThrow(
        "Unsupported dispatch_version",
      );
    expect(() =>
      reduce([
        "IMPLEMENTATION_STARTED",
        runtimeActor,
        {
          revision: "1",
          sha256: started()[2].sha256,
          implementation_id: impl,
          dispatch_version: 2,
        },
      ]),
    ).toThrow("dispatch_version requires Foundry dispatch");
  });

  it("requires session_id on a successful version 2 implementer attempt", () => {
    expect(() =>
      reduce(
        started(),
        attemptStarted(1, 0),
        attemptFinished(1, "success", 0, {}),
      ),
    ).toThrow("requires its session_id");
    const failedWithout = reduce(
      started(),
      attemptStarted(1, 0),
      attemptFinished(1, "failed", 0, {}),
    );
    expect(failedWithout.dispatch?.implementer_session_ids).toEqual([]);
    const failedWith = reduce(
      started(),
      attemptStarted(1, 0),
      attemptFinished(1, "failed"),
    );
    expect(failedWith.dispatch?.implementer_session_ids).toEqual([
      implementerSession(1),
    ]);
  });

  it("refuses the extended implementer forms on a version 1 run", () => {
    const v1 = started({});
    expect(() => reduce(v1, attemptStarted(1, 0))).toThrow(
      "repair_index requires dispatch_version 2",
    );
    expect(() =>
      reduce(
        v1,
        [
          "IMPLEMENTER_ATTEMPT_STARTED",
          runtimeActor,
          { implementation_id: impl, attempt: 1, round: 0 },
        ],
        [
          "IMPLEMENTER_ATTEMPT_FINISHED",
          runtimeActor,
          {
            implementation_id: impl,
            attempt: 1,
            exit_status: "success",
            session_id: "s",
          },
        ],
      ),
    ).toThrow("session_id requires dispatch_version 2");
  });

  it("requires repair_index on version 2 implementer events", () => {
    expect(() =>
      reduce(started(), [
        "IMPLEMENTER_ATTEMPT_STARTED",
        runtimeActor,
        { implementation_id: impl, attempt: 1, round: 0 },
      ]),
    ).toThrow("another repair");
  });

  describe("refuses every Slice 3 event on a run without dispatch_version 2", () => {
    const version1Run = asVersion1(toPullRequest({}));
    const slice3Events: Step[] = [
      ciWaitExpired(0),
      ciRecorded(0, true),
      ciProceed(0),
      reviewPrepared(0),
      oracleStarted(0, 1),
      oracleFinished(1, "failed"),
      oracleReviewed(0, "ACCEPT"),
      reviewPublished(0),
      repairStarted(0),
      repairSubmitted(1),
      [
        "NOTICE_PUBLISHED",
        runtimeActor,
        {
          implementation_id: impl,
          code_revision: head(0),
          comment_id: 1,
          comment_created_at: reviewCommentAt(0),
        },
      ],
      humanAccepted(0),
    ];
    for (const event of slice3Events)
      it(event[0], () => {
        expect(reduce(version1Run).dispatch?.dispatch_version).toBe(1);
        expect(() => reduce(version1Run, event)).toThrow(
          "requires dispatch_version 2",
        );
      });

    it("a repair push with previous_head", () => {
      expect(() =>
        reduce(...version1Run.slice(0, -2), branchPushed(head(0), head(9))),
      ).toThrow("The first push has no previous head");
    });
  });
});

describe("SIP-004 CI evidence events", () => {
  it("counts CI_WAIT_EXPIRED per revision and refuses a seventh", () => {
    const six = Array.from({ length: 6 }, () => ciWaitExpired(0));
    expect(reduce(toPullRequest(), six).dispatch?.ci_wait_expired).toBe(6);
    expect(() => reduce(toPullRequest(), six, ciWaitExpired(0))).toThrow(
      "CI wait budget exhausted",
    );
  });

  it("refuses CI_WAIT_EXPIRED once CI is recorded, or for a stale revision", () => {
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, true), ciWaitExpired(0)),
    ).toThrow("CI already recorded");
    expect(() => reduce(toPullRequest(), ciWaitExpired(1))).toThrow(
      "another code revision",
    );
  });

  it("records CI once per revision unless superseded before any Oracle attempt", () => {
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, false), ciRecorded(0, true)),
    ).toThrow("CI already recorded");
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, true, { supersedes: true })),
    ).toThrow("No CI evidence to supersede");
    const reread = reduce(
      toPullRequest(),
      ciRecorded(0, false),
      ciProceed(0),
      ciRecorded(0, true, { supersedes: true }),
    );
    expect(reread.dispatch).toMatchObject({
      ci: { passed: true },
      ci_proceed: false,
    });
    expect(() =>
      reduce(
        toPullRequest(),
        ciRecorded(0, false),
        ciProceed(0),
        reviewPrepared(0),
        oracleStarted(0, 1),
        oracleFinished(1, "transient"),
        ciRecorded(0, true, { supersedes: true }),
      ),
    ).toThrow("final once an Oracle attempt has started");
  });

  it("refuses CI evidence whose outcome disagrees with its conclusions", () => {
    expect(() =>
      reduce(
        toPullRequest(),
        withPayload(ciRecorded(0, false), { passed: true }),
      ),
    ).toThrow("disagrees with the check conclusions");
    expect(() =>
      reduce(toPullRequest(), withPayload(ciRecorded(0, true), { refs: [] })),
    ).toThrow("CI evidence references required");
  });

  it("refuses CI before the revision is pushed", () => {
    const pushedless = toPullRequest().slice(0, -2);
    expect(() => reduce(pushedless, ciRecorded(0, true))).toThrow(
      "has not been pushed",
    );
  });

  it("allows CI_PROCEED only once and only on failed CI", () => {
    expect(() => reduce(toPullRequest(), ciProceed(0))).toThrow(
      "requires failed CI evidence",
    );
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, true), ciProceed(0)),
    ).toThrow("requires failed CI evidence");
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, false), ciProceed(0), ciProceed(0)),
    ).toThrow("already recorded");
  });
});

describe("SIP-004 REVIEW_PREPARED and Oracle attempts", () => {
  it("prepares a review once, after CI, with a 64-hex digest", () => {
    expect(() => reduce(toPullRequest(), reviewPrepared(0))).toThrow(
      "requires CI evidence",
    );
    expect(() => reduce(ciAndPrepared, reviewPrepared(0))).toThrow(
      "already prepared",
    );
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, true), reviewPrepared(0, "x")),
    ).toThrow("64-hex");
  });

  it("keeps a credential failure in dispatch state, refuses it on other outcomes, and never retries it", () => {
    const credential = [
      toPullRequest(),
      ciRecorded(0, true),
      reviewPrepared(0),
      oracleStarted(0, 1),
      oracleFinished(1, "failed", { failure: "credential" }),
    ];
    expect(reduce(...credential).dispatch!.oracle_last_failure).toBe(
      "credential",
    );
    expect(() => reduce(...credential, oracleStarted(0, 2))).toThrow(
      "leaked a credential is never retried",
    );
    for (const [status, failure] of [
      ["success", "credential"],
      ["transient", "credential"],
      ["failed", "usage"],
    ] as const)
      expect(() =>
        reduce(
          toPullRequest(),
          ciRecorded(0, true),
          reviewPrepared(0),
          oracleStarted(0, 1),
          oracleFinished(1, status, {
            failure,
            ...(status === "success"
              ? { output_sha256: outputDigest(0), session_id: "s" }
              : {}),
          }),
        ),
      ).toThrow('failure must be "credential", and only on a failed attempt');
    // An ordinary failure leaves no such mark.
    const ordinary = reduce(
      toPullRequest(),
      ciRecorded(0, true),
      reviewPrepared(0),
      oracleStarted(0, 1),
      oracleFinished(1, "failed"),
    );
    expect(ordinary.dispatch!.oracle_last_failure).toBeUndefined();
  });

  it("requires CI_RECORDED and REVIEW_PREPARED before an attempt", () => {
    expect(() => reduce(toPullRequest(), oracleStarted(0, 1))).toThrow(
      "requires CI evidence",
    );
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, true), oracleStarted(0, 1)),
    ).toThrow("requires REVIEW_PREPARED");
  });

  it("requires CI_PROCEED before an attempt on failed CI", () => {
    const failed = [
      ...toPullRequest(),
      ciRecorded(0, false),
      reviewPrepared(0),
    ];
    expect(() => reduce(failed, oracleStarted(0, 1))).toThrow(
      "requires CI_PROCEED",
    );
    const proceeded = reduce(failed, ciProceed(0), oracleStarted(0, 1));
    expect(proceeded.dispatch?.oracle_attempt_open).toBe(true);
  });

  it("refuses an attempt while one is open, or after a success", () => {
    expect(() =>
      reduce(ciAndPrepared, oracleStarted(0, 1), oracleStarted(0, 2)),
    ).toThrow("already open");
    expect(() =>
      reduce(ciAndPrepared, ...oracleSucceeded(0), oracleStarted(0, 2)),
    ).toThrow("already has a successful Oracle attempt");
    expect(() => reduce(ciAndPrepared, oracleStarted(0, 2))).toThrow(
      "numbered in order",
    );
    expect(() => reduce(ciAndPrepared, oracleStarted(1, 1))).toThrow(
      "another code revision",
    );
  });

  it("finishes only the open attempt, and success carries output and session", () => {
    expect(() => reduce(ciAndPrepared, oracleFinished(1, "failed"))).toThrow(
      "No matching Oracle attempt",
    );
    expect(() =>
      reduce(ciAndPrepared, oracleStarted(0, 1), oracleFinished(1, "success")),
    ).toThrow("requires output_sha256 and session_id");
    const done = reduce(ciAndPrepared, ...oracleSucceeded(0));
    expect(done.dispatch?.oracle_output).toEqual({
      output_sha256: outputDigest(0),
      session_id: "oracle-session-0",
    });
  });

  it("allows two charged restarts per revision, including attempts closed after a crash", () => {
    const failedTwice = [
      oracleStarted(0, 1),
      oracleFinished(1, "failed", { output_sha256: "1".repeat(64) }),
      oracleStarted(0, 2),
      // Closed on resume after a crash: counts as failed.
      oracleFinished(2, "failed"),
    ];
    const third = reduce(ciAndPrepared, failedTwice, oracleStarted(0, 3));
    expect(third.dispatch?.oracle_restarts).toBe(2);
    expect(() =>
      reduce(
        ciAndPrepared,
        failedTwice,
        oracleStarted(0, 3),
        oracleFinished(3, "failed"),
        oracleStarted(0, 4),
      ),
    ).toThrow("Oracle restart budget exhausted");
  });

  it("does not charge transient Oracle failures", () => {
    const s = reduce(
      ciAndPrepared,
      oracleStarted(0, 1),
      oracleFinished(1, "transient"),
      oracleStarted(0, 2),
      oracleFinished(2, "transient"),
      oracleStarted(0, 3),
      oracleFinished(3, "transient"),
      oracleStarted(0, 4),
    );
    expect(s.dispatch?.oracle_restarts).toBe(0);
  });
});

describe("SIP-004 ORACLE_REVIEWED binding", () => {
  it("accepts a review bound to the pushed head, CI, digest and attempt", () => {
    const s = reduce(accepted);
    expect(s.status).toBe("ACCEPTED");
    expect(s.accepted_revision).toBe(head(0));
    expect(s.last_review_id).toBe("review-0");
  });

  it("refuses a review without PR_OPENED", () => {
    const noPr = toPullRequest().slice(0, -1);
    expect(() =>
      reduce(
        noPr,
        ciRecorded(0, true),
        reviewPrepared(0),
        ...oracleSucceeded(0),
        oracleReviewed(0, "ACCEPT"),
      ),
    ).toThrow("requires PR_OPENED");
  });

  it("refuses a review without CI_RECORDED, REVIEW_PREPARED or a successful attempt", () => {
    expect(() => reduce(toPullRequest(), oracleReviewed(0, "ACCEPT"))).toThrow(
      "requires CI_RECORDED",
    );
    expect(() =>
      reduce(toPullRequest(), ciRecorded(0, true), oracleReviewed(0, "ACCEPT")),
    ).toThrow("requires REVIEW_PREPARED");
    expect(() =>
      reduce(
        ciAndPrepared,
        oracleStarted(0, 1),
        oracleFinished(1, "failed"),
        oracleReviewed(0, "ACCEPT"),
      ),
    ).toThrow("requires a successful Oracle attempt");
  });

  it("refuses a review of a stale SHA", () => {
    expect(() =>
      reduce(
        ciAndPrepared,
        ...oracleSucceeded(0),
        oracleReviewed(0, "ACCEPT", {
          review: { ...review(0, "ACCEPT"), code_revision: head(1) },
        }),
      ),
    ).toThrow("another code revision");
  });

  it("refuses automated_check_refs that differ from the recorded CI", () => {
    expect(() =>
      reduce(
        ciAndPrepared,
        ...oracleSucceeded(0),
        oracleReviewed(0, "ACCEPT", {
          review: {
            ...review(0, "ACCEPT"),
            automated_check_refs: ["https://example.invalid/forged"],
          },
        }),
      ),
    ).toThrow("automated_check_refs differ");
  });

  it("refuses checks_passed that disagrees with the recorded CI", () => {
    const failedCi = [
      ...toPullRequest(),
      ciRecorded(0, false),
      ciProceed(0),
      reviewPrepared(0),
      ...oracleSucceeded(0),
    ];
    expect(() =>
      reduce(
        failedCi,
        oracleReviewed(0, "REJECT", { review: review(0, "REJECT", true) }),
      ),
    ).toThrow("checks_passed disagrees");
    // A model ACCEPT against failing CI can never be recorded.
    expect(() =>
      reduce(
        failedCi,
        oracleReviewed(0, "ACCEPT", { review: review(0, "ACCEPT", false) }),
      ),
    ).toThrow("checks_passed must be equal to constant");
    expect(() => reduce(failedCi, oracleReviewed(0, "ACCEPT"))).toThrow(
      "checks_passed disagrees",
    );
  });

  it("refuses an output_sha256 or session_id that disagrees with the attempt", () => {
    const ready = [...ciAndPrepared, ...oracleSucceeded(0)];
    expect(() =>
      reduce(
        ready,
        oracleReviewed(0, "ACCEPT", { output_sha256: "0".repeat(64) }),
      ),
    ).toThrow("output digest differs");
    expect(() =>
      reduce(ready, oracleReviewed(0, "ACCEPT", { session_id: "other" })),
    ).toThrow("session differs");
  });

  it("refuses a review digest that differs from REVIEW_PREPARED", () => {
    expect(() =>
      reduce(
        ciAndPrepared,
        ...oracleSucceeded(0),
        oracleReviewed(0, "ACCEPT", { review_digest: reviewDigest(1) }),
      ),
    ).toThrow("differs from REVIEW_PREPARED");
  });

  it("refuses a same-context reviewer: an implementer session_id", () => {
    const shared = implementerSession(1);
    expect(() =>
      reduce(
        ciAndPrepared,
        oracleStarted(0, 1),
        oracleFinished(1, "success", {
          output_sha256: outputDigest(0),
          session_id: shared,
        }),
        oracleReviewed(0, "ACCEPT", { session_id: shared }),
      ),
    ).toThrow("must not be an implementer session");
  });

  it("refuses the Oracle actor for any event other than ORACLE_REVIEWED", () => {
    const asOracle = (step: Step): Step => [step[0], oracleActor, step[2]];
    for (const step of [
      ciRecorded(0, true),
      ciWaitExpired(0),
      reviewPrepared(0),
    ])
      expect(() => reduce(toPullRequest(), asOracle(step))).toThrow(
        "may only record ORACLE_REVIEWED",
      );
    expect(() => reduce(ciAndPrepared, asOracle(oracleStarted(0, 1)))).toThrow(
      "may only record ORACLE_REVIEWED",
    );
    expect(() => reduce(accepted, asOracle(reviewPublished(0)))).toThrow(
      "may only record ORACLE_REVIEWED",
    );
    // The legacy advisory path is unchanged.
    const advised = reduce(toPullRequest(), [
      "ADVISORY_PROPOSED",
      oracleActor,
      { fingerprint: "f1", description: "Later" },
    ]);
    expect(advised.proposals.f1?.status).toBe("PROPOSED");
  });

  it("refuses ORACLE_REVIEWED from a non-Oracle actor", () => {
    expect(() =>
      reduce(
        ciAndPrepared,
        ...oracleSucceeded(0),
        oracleReviewed(0, "ACCEPT", {}, runtimeActor),
      ),
    ).toThrow("Oracle actor required");
  });

  it("escalates on an INCONCLUSIVE verdict", () => {
    const s = reduce(
      ...toPullRequest(),
      ...reviewedRevision(0, "INCONCLUSIVE"),
    );
    expect(s.status).toBe("ESCALATED");
  });
});

describe("SIP-004 REVIEW_PUBLISHED", () => {
  it("records the last review's comment once", () => {
    expect(reduce(accepted).dispatch?.published_reviews["review-0"]).toEqual({
      comment_id: 900,
      comment_created_at: reviewCommentAt(0),
      body_sha256: "9".repeat(64),
    });
    expect(() => reduce(accepted, reviewPublished(0))).toThrow(
      "already published",
    );
    expect(() => reduce(toPullRequest(), reviewPublished(0))).toThrow(
      "must name the last recorded review",
    );
    expect(() => reduce(accepted.slice(0, -1), reviewPublished(1))).toThrow(
      "must name the last recorded review",
    );
  });
});

describe("SIP-004 repairs", () => {
  it("starts a repair only for the published last review, from REWORK", () => {
    expect(reduce(rejected).status).toBe("REWORK");
    expect(() => reduce(rejected.slice(0, -1), repairStarted(0))).toThrow(
      "requires the review to be published",
    );
    expect(() =>
      reduce(rejected, [
        "REPAIR_STARTED",
        runtimeActor,
        { implementation_id: impl, review_id: "other" },
      ]),
    ).toThrow("must answer the last review");
    expect(() => reduce(accepted, repairStarted(0))).toThrow(
      "Run is not REWORK",
    );
  });

  it("resets the round state and keeps attempt numbers global", () => {
    const s = reduce(rejected, repairStarted(0));
    expect(s.status).toBe("REPAIRING");
    expect(s.dispatch).toMatchObject({
      repair_index: 1,
      round: 0,
      restarts: 0,
      checks: {},
      attempt: 1,
      attempt_open: false,
    });
    expect(s.dispatch?.validated_tree).toBeUndefined();
    expect(s.dispatch?.last_exit).toBeUndefined();
    expect(() =>
      reduce(rejected, repairStarted(0), attemptStarted(1, 0, 1)),
    ).toThrow("numbered in order");
  });

  it("keys implementer rounds by (repair_index, round)", () => {
    // The repair's round 0 fails checks, round 1 fixes them; the original
    // submission's passing round 0 does not count for the repair.
    const s = reduce(
      rejected,
      repairStarted(0),
      attemptStarted(2, 0, 1),
      attemptFinished(2, "success", 1),
      checksRecorded(0, false, tree(1), 1),
      attemptStarted(3, 1, 1),
      attemptFinished(3, "success", 1),
      checksRecorded(1, true, tree(1), 1),
      snapshotValidated(tree(1), 1),
    );
    expect(s.dispatch).toMatchObject({
      repair_index: 1,
      round: 1,
      checks: {
        0: { passed: false, tree: tree(1) },
        1: { passed: true, tree: tree(1) },
      },
      validated_tree: tree(1),
    });
    expect(() =>
      reduce(rejected, repairStarted(0), attemptStarted(2, 0, 0)),
    ).toThrow("another repair");
    expect(() =>
      reduce(
        rejected,
        repairStarted(0),
        attemptStarted(2, 0, 1),
        attemptFinished(2, "success", 0),
      ),
    ).toThrow("another repair");
    expect(() =>
      reduce(
        rejected,
        repairStarted(0),
        attemptStarted(2, 0, 1),
        attemptFinished(2, "success", 1),
        checksRecorded(0, true, tree(1), 0),
      ),
    ).toThrow("another repair");
    expect(() =>
      reduce(
        rejected,
        repairStarted(0),
        ...implementedRound(2, tree(1), 1).slice(0, 3),
        snapshotValidated(tree(1), 0),
      ),
    ).toThrow("another repair");
  });

  it("submits a repair whose parent is the previous revision and tree the validated tree", () => {
    const implemented = [
      ...rejected,
      repairStarted(0),
      ...implementedRound(2, tree(1), 1),
    ];
    const s = reduce(implemented, repairSubmitted(1));
    expect(s.status).toBe("REVIEW_PENDING");
    expect(s.repair_count).toBe(1);
    expect(s.code_revision).toBe(head(1));
    expect(s.dispatch?.previous_tree).toBe(tree(1));
    expect(() =>
      reduce(implemented, repairSubmitted(1, { parent: head(2) })),
    ).toThrow("parent must be the previous code revision");
    expect(() =>
      reduce(implemented, repairSubmitted(1, { tree: tree(2) })),
    ).toThrow("must carry the validated tree");
    expect(() =>
      reduce(implemented, repairSubmitted(1, { code_revision: head(0) })),
    ).toThrow("fresh 40-hex");
    expect(() =>
      reduce(implemented, repairSubmitted(1, { code_revision: "abc" })),
    ).toThrow("fresh 40-hex");
    expect(() =>
      reduce(rejected, repairStarted(0), repairSubmitted(1)),
    ).toThrow("must carry the validated tree");
  });

  it("refuses an empty or no-op repair", () => {
    expect(() =>
      reduce(
        rejected,
        repairStarted(0),
        ...implementedRound(2, tree(0), 1),
        repairSubmitted(1, { tree: tree(0) }),
      ),
    ).toThrow("empty or no-op repair");
  });

  it("resets the per-revision state at REPAIR_SUBMITTED", () => {
    const s = reduce(
      ...toPullRequest(),
      ciWaitExpired(0),
      ...reviewedRevision(0, "REJECT"),
      repairStarted(0),
      ...implementedRound(2, tree(1), 1),
      repairSubmitted(1),
    );
    expect(s.dispatch).toMatchObject({
      oracle_attempt: 0,
      oracle_attempt_open: false,
      oracle_restarts: 0,
      ci_proceed: false,
      ci_wait_expired: 0,
    });
    expect(s.dispatch?.oracle_output).toBeUndefined();
    expect(s.dispatch?.review_digest).toBeUndefined();
    expect(s.dispatch?.ci).toBeUndefined();
    // The old head is still the pushed one until the repair push.
    expect(s.dispatch?.pushed_head).toBe(head(0));
  });

  it("pushes a repair as a compare-and-swap from the previous head", () => {
    const submitted = [
      ...rejected,
      repairStarted(0),
      ...implementedRound(2, tree(1), 1),
      repairSubmitted(1),
    ];
    expect(() => reduce(submitted, ciRecorded(1, true))).toThrow(
      "has not been pushed",
    );
    expect(() => reduce(submitted, branchPushed(head(1)))).toThrow(
      "must replace the previously pushed head",
    );
    expect(() => reduce(submitted, branchPushed(head(1), head(3)))).toThrow(
      "must replace the previously pushed head",
    );
    const pushed = reduce(submitted, branchPushed(head(1), head(0)));
    expect(pushed.dispatch).toMatchObject({
      pushed_head: head(1),
      pull_request: 7,
    });
  });

  it("re-reviews two repairs on the same PR and accepts the second", () => {
    const s = reduce(
      rejected,
      repair(1, 2),
      ...reviewedRevision(1, "REJECT"),
      repair(2, 3),
      ...reviewedRevision(2, "ACCEPT"),
    );
    expect(s.status).toBe("ACCEPTED");
    expect(s.repair_count).toBe(2);
    expect(s.accepted_revision).toBe(head(2));
    expect(s.dispatch).toMatchObject({ repair_index: 2, pull_request: 7 });
  });

  it("escalates after three rejected repairs", () => {
    const s = reduce(
      rejected,
      repair(1, 2),
      ...reviewedRevision(1, "REJECT"),
      repair(2, 3),
      ...reviewedRevision(2, "REJECT"),
      repair(3, 4),
      ...reviewedRevision(3, "REJECT"),
    );
    expect(s.status).toBe("ESCALATED");
    expect(s.escalation_reason).toBe("Three rejected repairs");
    expect(s.repair_count).toBe(3);
    expect(() =>
      reduce(
        rejected,
        repair(1, 2),
        ...reviewedRevision(1, "REJECT"),
        repair(2, 3),
        ...reviewedRevision(2, "REJECT"),
        repair(3, 4),
        ...reviewedRevision(3, "REJECT"),
        repairStarted(3),
      ),
    ).toThrow("Run is not REWORK");
  });

  it("escalates a repair that runs out of restarts without counting it", () => {
    const crashed = [
      ...rejected,
      repairStarted(0),
      attemptStarted(2, 0, 1),
      attemptStarted(3, 0, 1),
      attemptStarted(4, 0, 1),
    ];
    expect(() => reduce(crashed, attemptStarted(5, 0, 1))).toThrow(
      "Implementer restart budget exhausted",
    );
    const s = reduce(crashed, [
      "ESCALATED",
      runtimeActor,
      { reason: "PROVIDER_FAILURE" },
    ]);
    expect(s.status).toBe("ESCALATED");
    expect(s.repair_count).toBe(0);
  });

  it("escalates a repair that runs out of fix rounds without counting it", () => {
    const failedRound = (attempt: number, round: number): Step[] => [
      attemptStarted(attempt, round, 1),
      attemptFinished(attempt, "success", 1),
      checksRecorded(round, false, tree(1), 1),
    ];
    const exhausted = [
      ...rejected,
      repairStarted(0),
      ...failedRound(2, 0),
      ...failedRound(3, 1),
      ...failedRound(4, 2),
    ];
    expect(() => reduce(exhausted, attemptStarted(5, 3, 1))).toThrow(
      "Fix round budget exhausted",
    );
    const s = reduce(exhausted, [
      "ESCALATED",
      runtimeActor,
      { reason: "POLICY_FAILURE" },
    ]);
    expect(s.repair_count).toBe(0);
  });
});

describe("SIP-004 escalation from ACCEPTED and NOTICE_PUBLISHED", () => {
  const escalate: Step = [
    "ESCALATED",
    runtimeActor,
    { reason: "POLICY_FAILURE" },
  ];
  const notice = (code_revision = head(0)): Step => [
    "NOTICE_PUBLISHED",
    runtimeActor,
    {
      implementation_id: impl,
      code_revision,
      comment_id: 77,
      comment_created_at: "2026-12-02T12:00:00Z",
    },
  ];

  it("allows ESCALATED from ACCEPTED under foundry dispatch", () => {
    expect(reduce(accepted, escalate).status).toBe("ESCALATED");
  });

  it("refuses ESCALATED from ACCEPTED without foundry dispatch", () => {
    const legacy: Step[] = [
      [
        "IMPLEMENTATION_STARTED",
        "agent:dev",
        { revision: "1", sha256: started()[2].sha256, implementation_id: impl },
      ],
      [
        "CODE_SUBMITTED",
        "agent:dev",
        { implementation_id: impl, code_revision: head(0) },
      ],
      ["ORACLE_REVIEWED", oracleActor, { review: review(0, "ACCEPT") }],
    ];
    expect(reduce(legacy).status).toBe("ACCEPTED");
    expect(() => reduce(legacy, escalate)).toThrow("Cannot escalate");
  });

  it("records one notice per escalation, for the current revision", () => {
    const escalated = [...toPullRequest(), escalate];
    expect(reduce(escalated, notice()).dispatch?.notice).toEqual({
      code_revision: head(0),
      comment_id: 77,
    });
    expect(() => reduce(escalated, notice(), notice())).toThrow(
      "already published",
    );
    expect(() => reduce(escalated, notice(head(1)))).toThrow(
      "current code revision",
    );
    expect(() => reduce(toPullRequest(), notice())).toThrow(
      "Run is not ESCALATED",
    );
  });
});

describe("SIP-004 HUMAN_ACCEPTED", () => {
  it("hands off an Oracle-accepted, published review", () => {
    const s = reduce(accepted, humanAccepted(0));
    expect(s.status).toBe("HANDED_OFF");
    expect(
      reduce(accepted, humanAccepted(0, { pr_state: "merged" })).status,
    ).toBe("HANDED_OFF");
  });

  it("refuses acceptance without REVIEW_PUBLISHED", () => {
    expect(() => reduce(accepted.slice(0, -1), humanAccepted(0))).toThrow(
      "requires the review to be published",
    );
  });

  it("refuses an actor that is not human:<approver_id>", () => {
    expect(() => reduce(accepted, humanAccepted(0, {}, "human:1"))).toThrow(
      "actor must be the approving human",
    );
    expect(() =>
      reduce(accepted, humanAccepted(0, {}, `human:github:${approverId}`)),
    ).toThrow("actor must be the approving human");
    expect(() => reduce(accepted, humanAccepted(0, {}, runtimeActor))).toThrow(
      "actor must be the approving human",
    );
    expect(() => reduce(accepted, humanAccepted(0, {}, oracleActor))).toThrow(
      "may only record ORACLE_REVIEWED",
    );
    expect(() =>
      reduce(accepted, humanAccepted(0, { approver_id: 46443589 })),
    ).toThrow("Numeric approver ID required");
  });

  it("refuses acceptance from any status other than ACCEPTED", () => {
    expect(() => reduce(rejected, humanAccepted(0))).toThrow(
      "Run is not ACCEPTED",
    );
    expect(() => reduce(toPullRequest(), humanAccepted(0))).toThrow(
      "Run is not ACCEPTED",
    );
    expect(() => reduce(accepted, humanAccepted(0), humanAccepted(0))).toThrow(
      "Run is not ACCEPTED",
    );
  });

  it("refuses the wrong SHA or review", () => {
    expect(() =>
      reduce(accepted, humanAccepted(0, { code_revision: head(1) })),
    ).toThrow("Oracle-accepted revision");
    expect(() =>
      reduce(accepted, humanAccepted(0, { review_id: "review-9" })),
    ).toThrow("must name the last review");
  });

  it("refuses an ACCEPT comment older than the review comment", () => {
    expect(() =>
      reduce(
        accepted,
        humanAccepted(0, { comment_created_at: reviewCommentAt(0) }),
      ),
    ).toThrow("after the review comment");
  });

  it("refuses an unknown PR state", () => {
    expect(() =>
      reduce(accepted, humanAccepted(0, { pr_state: "closed" })),
    ).toThrow("open or merged");
  });

  it("leaves HANDED_OFF terminal", () => {
    expect(() =>
      reduce(accepted, humanAccepted(0), [
        "ESCALATED",
        runtimeActor,
        { reason: "POLICY_FAILURE" },
      ]),
    ).toThrow("Cannot escalate");
  });
});
