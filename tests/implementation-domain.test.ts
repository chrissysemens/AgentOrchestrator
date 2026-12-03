import { describe, expect, it } from "vitest";
import { makeEvent } from "../src/journal.ts";
import { digest, reduceEvents } from "../src/domain.ts";
import type { Payload } from "../src/domain.ts";

/**
 * Reducer guards for SIP-003 events. Approval itself is covered elsewhere;
 * here a stub verifier stands in so the dispatch guards can be exercised.
 */
const ticket = "run-00000000-0000-0000-0000-000000000000";
const sipContent = "# SIP\n";
const sipDigest = digest(sipContent);
const receipt = {
  sip_revision: "1",
  sip_sha256: sipDigest,
  sip_git_sha: "b".repeat(40),
  approver_id: "1",
  approved_at: "2026-01-01T00:00:00Z",
  source: "github-issue-comment",
  source_event_id: "5",
};
const verify = () => ({
  sip: { revision: "1", git_sha: "b".repeat(40), utf8_content: sipContent },
  human: {
    approver_id: "1",
    approved_at: "2026-01-01T00:00:00Z",
    source: "github-issue-comment",
    source_event_id: "5",
  },
});

const approved = [
  ["TICKET_CREATED", "human:x", { title: "T" }],
  ["GRILL_STARTED", "agent:p", {}],
  ["SIP_PROPOSED", "agent:p", { revision: "1", sha256: sipDigest }],
  [
    "SIP_APPROVED",
    "human:github:1",
    { revision: "1", sha256: sipDigest, receipt },
  ],
] as const;

const impl = "impl-1";
const started = (extra: Payload = {}) =>
  [
    "IMPLEMENTATION_STARTED",
    "agent:f",
    {
      revision: "1",
      sha256: sipDigest,
      implementation_id: impl,
      dispatch: "foundry",
      base_sha: "c".repeat(40),
      ...extra,
    },
  ] as const;
const attemptStarted = (attempt: number, round: number) =>
  [
    "IMPLEMENTER_ATTEMPT_STARTED",
    "agent:f",
    { implementation_id: impl, attempt, round },
  ] as const;
const attemptFinished = (attempt: number, exit_status: string) =>
  [
    "IMPLEMENTER_ATTEMPT_FINISHED",
    "agent:f",
    { implementation_id: impl, attempt, exit_status },
  ] as const;
const checks = (round: number, passed: boolean, tree = "d".repeat(40)) =>
  [
    "CHECKS_RECORDED",
    "agent:f",
    {
      implementation_id: impl,
      round,
      passed,
      tree,
      results: [{ name: "unittest", exit: passed ? 0 : 1 }],
      output_sha256: "e".repeat(64),
    },
  ] as const;

function reduce(...steps: (readonly [string, string, Payload])[]) {
  const events = [...approved, ...steps].map(([type, actor, payload]) =>
    makeEvent(ticket, type, actor, payload as Payload),
  );
  return reduceEvents(ticket, events, verify as never);
}

describe("SIP-003 reducer guards", () => {
  it("keeps IMPLEMENTATION_STARTED without the dispatch marker unchanged", () => {
    const s = reduce([
      "IMPLEMENTATION_STARTED",
      "agent:f",
      { revision: "1", sha256: sipDigest, implementation_id: impl },
    ]);
    expect(s.status).toBe("IMPLEMENTING");
    expect(s.dispatch).toBeUndefined();
    const submitted = reduce(
      [
        "IMPLEMENTATION_STARTED",
        "agent:f",
        { revision: "1", sha256: sipDigest, implementation_id: impl },
      ],
      [
        "CODE_SUBMITTED",
        "agent:f",
        { implementation_id: impl, code_revision: "anything" },
      ],
    );
    expect(submitted.status).toBe("REVIEW_PENDING");
  });

  it("requires a 40-hex base SHA with the dispatch marker", () => {
    expect(() => reduce(started({ base_sha: "main" }))).toThrow(
      "40-hex base SHA",
    );
    expect(() => reduce(started({ dispatch: "other" }))).toThrow(
      "Unknown dispatch marker",
    );
  });

  it("counts a crashed attempt as a restart and caps restarts at two", () => {
    const s = reduce(
      started(),
      attemptStarted(1, 0),
      attemptStarted(2, 0),
      attemptStarted(3, 0),
    );
    expect(s.dispatch).toMatchObject({
      attempt: 3,
      restarts: 2,
      attempt_open: true,
    });
    expect(() =>
      reduce(
        started(),
        attemptStarted(1, 0),
        attemptStarted(2, 0),
        attemptStarted(3, 0),
        attemptStarted(4, 0),
      ),
    ).toThrow("restart budget exhausted");
  });

  it("does not charge transient failures", () => {
    const s = reduce(
      started(),
      attemptStarted(1, 0),
      attemptFinished(1, "transient"),
      attemptStarted(2, 0),
      attemptFinished(2, "transient"),
      attemptStarted(3, 0),
      attemptFinished(3, "transient"),
      attemptStarted(4, 0),
    );
    expect(s.dispatch?.restarts).toBe(0);
  });

  it("allows a fix round only after failed checks, and at most two", () => {
    expect(() =>
      reduce(
        started(),
        attemptStarted(1, 0),
        attemptFinished(1, "success"),
        attemptStarted(2, 1),
      ),
    ).toThrow("requires failed checks");
    const twoRounds = reduce(
      started(),
      attemptStarted(1, 0),
      attemptFinished(1, "success"),
      checks(0, false),
      attemptStarted(2, 1),
      attemptFinished(2, "success"),
      checks(1, false),
      attemptStarted(3, 2),
      attemptFinished(3, "success"),
      checks(2, false),
    );
    expect(twoRounds.dispatch?.round).toBe(2);
    expect(() =>
      reduce(
        started(),
        attemptStarted(1, 0),
        attemptFinished(1, "success"),
        checks(0, false),
        attemptStarted(2, 1),
        attemptFinished(2, "success"),
        checks(1, false),
        attemptStarted(3, 2),
        attemptFinished(3, "success"),
        checks(2, false),
        attemptStarted(4, 3),
      ),
    ).toThrow("Fix round budget exhausted");
  });

  it("records checks once per round and only after a successful attempt", () => {
    expect(() =>
      reduce(started(), attemptStarted(1, 0), checks(0, true)),
    ).toThrow("finished implementer attempt");
    expect(() =>
      reduce(
        started(),
        attemptStarted(1, 0),
        attemptFinished(1, "success"),
        checks(0, true),
        checks(0, true),
      ),
    ).toThrow("already recorded");
  });

  it("ties the validated snapshot and the commit to the checked tree", () => {
    const base = [
      started(),
      attemptStarted(1, 0),
      attemptFinished(1, "success"),
      checks(0, true),
    ] as const;
    expect(() =>
      reduce(...base, [
        "SNAPSHOT_VALIDATED",
        "agent:f",
        { implementation_id: impl, tree: "9".repeat(40) },
      ]),
    ).toThrow("differs from the checked tree");
    const validated = [
      ...base,
      [
        "SNAPSHOT_VALIDATED",
        "agent:f",
        { implementation_id: impl, tree: "d".repeat(40) },
      ],
    ] as const;
    expect(() =>
      reduce(...validated, [
        "CODE_SUBMITTED",
        "agent:f",
        {
          implementation_id: impl,
          code_revision: "1".repeat(40),
          tree: "9".repeat(40),
        },
      ]),
    ).toThrow("validated tree");
    expect(() =>
      reduce(started(), attemptStarted(1, 0), attemptFinished(1, "success"), [
        "CODE_SUBMITTED",
        "agent:f",
        {
          implementation_id: impl,
          code_revision: "1".repeat(40),
          tree: "d".repeat(40),
        },
      ]),
    ).toThrow("validated snapshot");
    const submitted = reduce(...validated, [
      "CODE_SUBMITTED",
      "agent:f",
      {
        implementation_id: impl,
        code_revision: "1".repeat(40),
        tree: "d".repeat(40),
      },
    ]);
    expect(submitted.status).toBe("REVIEW_PENDING");
  });

  it("records a push of the submitted head once, then one PR for it", () => {
    const head = "1".repeat(40);
    const upToSubmit = [
      started(),
      attemptStarted(1, 0),
      attemptFinished(1, "success"),
      checks(0, true),
      [
        "SNAPSHOT_VALIDATED",
        "agent:f",
        { implementation_id: impl, tree: "d".repeat(40) },
      ],
      [
        "CODE_SUBMITTED",
        "agent:f",
        { implementation_id: impl, code_revision: head, tree: "d".repeat(40) },
      ],
    ] as const;
    const pushed = [
      "BRANCH_PUSHED",
      "agent:f",
      { implementation_id: impl, head, branch: "foundry/x" },
    ] as const;
    const pr = [
      "PR_OPENED",
      "agent:f",
      { implementation_id: impl, number: 5, head },
    ] as const;
    expect(() => reduce(...upToSubmit, pr)).toThrow("requires a pushed head");
    expect(() =>
      reduce(...upToSubmit, [
        "BRANCH_PUSHED",
        "agent:f",
        { implementation_id: impl, head: "2".repeat(40), branch: "b" },
      ]),
    ).toThrow("must be the submission");
    expect(() => reduce(...upToSubmit, pushed, pushed)).toThrow(
      "already pushed",
    );
    expect(() => reduce(...upToSubmit, pushed, pr, pr)).toThrow(
      "already recorded",
    );
    const done = reduce(...upToSubmit, pushed, pr);
    expect(done.dispatch).toMatchObject({ pushed_head: head, pull_request: 5 });
  });

  it("rejects dispatch events for another implementation or a legacy run", () => {
    expect(() =>
      reduce(started(), [
        "IMPLEMENTER_ATTEMPT_STARTED",
        "agent:f",
        { implementation_id: "other", attempt: 1, round: 0 },
      ]),
    ).toThrow("Implementation identity mismatch");
    expect(() =>
      reduce(
        [
          "IMPLEMENTATION_STARTED",
          "agent:f",
          { revision: "1", sha256: sipDigest, implementation_id: impl },
        ],
        attemptStarted(1, 0),
      ),
    ).toThrow("Not a Foundry-dispatched implementation");
  });
});
