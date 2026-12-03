import { join } from "node:path";
import { GitHubCiEvidence, patternSecretScanner } from "../src/ci-evidence.ts";
import type { AcceptanceDependencies, AcceptInput } from "../src/acceptance.ts";
import { SQLiteJournal } from "../src/journal.ts";
import { acceptLine } from "../src/oracle.ts";
import type {
  ReviewDependencies,
  ReviewOptions,
  ReviewSettings,
} from "../src/review-run.ts";
import {
  FakeSandbox,
  harness,
  machineUser,
  oracleSession,
  ownerId,
  passing,
  requiredCheck,
  writeToken,
} from "./implementation-fixture.ts";
import type {
  CheckScript,
  ImplementScript,
  ReviewScript,
} from "./implementation-fixture.ts";

/**
 * SIP-004 runtime tests: a run taken to its draft PR by `implement` (with
 * real Git in temporary directories), then reviewed against the in-memory
 * GitHub and wrapper fakes.
 */

export const rejectOutput = {
  verdict: "REJECT",
  findings: [
    {
      id: "F1",
      category: "sip",
      severity: "high",
      location: "settings.py:1",
      evidence: "The SIP asks for a documented VALUE.",
      resolution: "Document VALUE in settings.py.",
      rule_ref: "SIP revision 1, objective",
    },
  ],
  summary: "The candidate misses part of the approved SIP.",
};

export const inconclusiveOutput = {
  verdict: "INCONCLUSIVE",
  findings: [],
  escalation_reason: "The SIP is ambiguous about VALUE.",
  summary: "Cannot decide.",
};

/** An Oracle that answers each review with the next verdict in turn. */
export function verdicts(...outputs: unknown[]): ReviewScript {
  return (_ws, _prompt, call) => ({
    status: "success",
    stdout: oracleSession(outputs[Math.min(call, outputs.length - 1)]),
  });
}

/** An implementer that changes settings.py on every attempt. */
export function changingImplementer() {
  let attempt = 0;
  return (ws: Map<string, { content: Buffer; mode: number }>) => {
    attempt++;
    ws.set("settings.py", {
      content: Buffer.from(`VALUE = ${attempt}\n`),
      mode: 0o644,
    });
  };
}

export type ReviewHarness = Awaited<ReturnType<typeof reviewHarness>>;

/** A run with its draft PR (#100), ready for `review`. */
export async function reviewHarness(
  options: {
    review?: ReviewScript;
    implement?: ImplementScript;
    checks?: CheckScript;
    settings?: Partial<ReviewSettings>;
  } = {},
) {
  const sandbox = new FakeSandbox(
    options.implement ?? changingImplementer(),
    options.checks ?? (() => passing()),
  );
  if (options.review) sandbox.reviewScript = options.review;
  const h = await harness({ sandbox });
  const implemented = await h.runs.implement(h.runId, h.deps);
  if (implemented.implementation?.pull_request !== 100)
    throw new Error("The fixture run did not reach its draft PR");
  let clock = 0;
  const settings: ReviewSettings = {
    required_checks: [requiredCheck],
    ci_wait_ms: 60_000,
    pause_on_ci_failure: false,
    ...options.settings,
  };
  const reviewDeps = (): ReviewDependencies => ({
    ...h.deps,
    ci: new GitHubCiEvidence(h.deps.github, patternSecretScanner([writeToken])),
    settings,
    ciPoll: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  const acceptDeps = (): AcceptanceDependencies => ({
    github: h.deps.github,
    machineUser,
    runtimeTokenId: machineUser.id,
    allowedHumanIds: [ownerId],
  });
  const journal = () =>
    new SQLiteJournal(join(h.config.state_dir, "foundry.sqlite")).read(h.runId);
  const pr = () => h.github.pulls[0]!;
  return {
    ...h,
    settings,
    review: (reviewOptions?: ReviewOptions) =>
      h.runs.review(h.runId, reviewDeps(), reviewOptions),
    accept: (input: AcceptInput) => h.runs.accept(h.runId, acceptDeps(), input),
    reviewDeps,
    acceptDeps,
    events: journal,
    types: () => journal().map((e) => e.event_type),
    pr,
    /** Post the exact O5 line for the run's accepted head and last review. */
    postAccept: async (
      over: Parameters<typeof h.github.addComment>[1] = {},
    ) => {
      const status = await h.runs.status(h.runId);
      const review = status.implementation!.review!;
      return h.github.addComment(
        acceptLine(h.runId, review.accepted_revision!, review.last_review_id!),
        over,
      );
    },
  };
}

/** The journaled payloads of one event type. */
export const payloads = (h: ReviewHarness, type: string) =>
  h
    .events()
    .filter((e) => e.event_type === type)
    .map((e) => e.payload);
