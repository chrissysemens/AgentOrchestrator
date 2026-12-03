import { describe, expect, it, vi } from "vitest";
import { acceptOutput } from "./implementation-fixture.ts";
import {
  payloads,
  rejectOutput,
  reviewHarness,
  verdicts,
} from "./review-fixture.ts";
import type { ReviewHarness } from "./review-fixture.ts";

// Each test drives real Git through several commands.
vi.setConfig({ testTimeout: 60_000 });

/**
 * SIP-004 resume matrix: a crash (an exception from a fake) at each
 * external step of review, CI, the Oracle, publication and a repair, then
 * `review` again. Every run ends where an uninterrupted one would, without
 * duplicate reviews, comments, commits, pushes or PRs.
 */
type Crash = {
  step: string;
  inject: (h: ReviewHarness) => void;
  /** Transient stops (exit 4) versus a crash (any other error). */
  transient?: boolean;
};

const github =
  (match: string, method?: string): Crash["inject"] =>
  (h) =>
    h.github.failures.push({ match, method, status: 502 });

const crashes: Crash[] = [
  { step: "reading the PR", inject: github("/pulls/100"), transient: true },
  {
    step: "reading the base branch tip",
    inject: github("/branches/main"),
    transient: true,
  },
  {
    step: "the workflow audit",
    inject: github("/contents/.github/workflows"),
    transient: true,
  },
  {
    step: "listing workflow runs",
    inject: github("/actions/runs?"),
    transient: true,
  },
  {
    step: "listing a run attempt's jobs",
    inject: github("/attempts/1/jobs"),
    transient: true,
  },
  {
    step: "listing check runs",
    inject: github("/check-runs"),
    transient: true,
  },
  {
    step: "building the review export",
    inject: (h) => h.breakGit("ls-tree"),
  },
  {
    step: "cleanup-review before the attempt",
    inject: (h) => {
      h.sandbox.failNext["cleanup-review"] = new Error("killed");
    },
  },
  {
    step: "prepare-review",
    inject: (h) => {
      h.sandbox.failNext["prepare-review"] = new Error("killed");
    },
  },
  {
    step: "the Oracle session",
    inject: (h) => {
      h.sandbox.failNext.review = new Error("killed");
    },
  },
  {
    step: "listing comments before publishing",
    inject: github("/issues/100/comments", "GET"),
    transient: true,
  },
  {
    step: "posting the review comment",
    inject: github("/issues/100/comments", "POST"),
    transient: true,
  },
  {
    step: "the repair implementer",
    inject: (h) => {
      h.sandbox.failNext.implement = new Error("killed");
    },
  },
  {
    step: "the repair snapshot",
    inject: (h) => {
      h.sandbox.failNext.snapshot = new Error("killed");
    },
  },
  {
    step: "the repair checks",
    inject: (h) => {
      h.sandbox.failNext.check = new Error("killed");
    },
  },
  {
    step: "the repair commit",
    inject: (h) => h.breakGit("commit-tree"),
  },
  {
    step: "the branch lookup before the repair push",
    inject: (h) => h.breakGit("ls-remote"),
    transient: true,
  },
  {
    step: "the repair push",
    inject: (h) => h.breakGit("push"),
    transient: true,
  },
];

describe("SIP-004 resume matrix", () => {
  for (const crash of crashes) {
    it(`resumes after a crash at ${crash.step}`, async () => {
      const h = await reviewHarness({
        review: verdicts(rejectOutput, acceptOutput),
      });
      crash.inject(h);
      const stopped = await h.review().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(stopped).toBeInstanceOf(Error);
      if (crash.transient)
        expect((stopped as { transient?: boolean }).transient).toBe(true);
      const result = await h.review();
      expect(result.status.state).toBe("ACCEPTED");
      // Exactly once, whatever was interrupted.
      expect(h.github.creates).toBe(1);
      expect(payloads(h, "ORACLE_REVIEWED")).toHaveLength(2);
      expect(payloads(h, "REVIEW_PUBLISHED")).toHaveLength(2);
      expect(
        h.github.comments.filter((c) => c.body.startsWith("foundry-review: ")),
      ).toHaveLength(2);
      expect(payloads(h, "REPAIR_STARTED")).toHaveLength(1);
      expect(payloads(h, "REPAIR_SUBMITTED")).toHaveLength(1);
      expect(payloads(h, "BRANCH_PUSHED")).toHaveLength(2);
      expect(payloads(h, "CI_RECORDED")).toHaveLength(2);
      expect(h.sandbox.hasReviewCopy(h.runId)).toBe(false);
      h.runs.close();
    });
  }

  it("resumes after a crash while posting the escalation notice, posting it once", async () => {
    const h = await reviewHarness();
    h.pr().mergeable = false;
    h.github.failures.push({
      match: "/issues/100/comments",
      method: "POST",
      status: 502,
    });
    const stopped = await h.review().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((stopped as { transient?: boolean }).transient).toBe(true);
    expect((await h.review()).status.state).toBe("ESCALATED");
    expect(
      h.github.comments.filter((c) =>
        c.body.startsWith("foundry-escalation: "),
      ),
    ).toHaveLength(1);
    expect(payloads(h, "NOTICE_PUBLISHED")).toHaveLength(1);
    h.runs.close();
  });
});
