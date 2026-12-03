import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ImplementationStoppedError } from "../src/implementation-run.ts";
import { SandboxBusyError } from "../src/sandbox.ts";
import {
  acceptOutput,
  failing,
  passing,
  plainGit,
} from "./implementation-fixture.ts";
import {
  payloads,
  rejectOutput,
  reviewHarness,
  verdicts,
} from "./review-fixture.ts";
import type { ReviewHarness } from "./review-fixture.ts";

// Each test drives real Git through several commands.
vi.setConfig({ testTimeout: 60_000 });

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the command to stop");
    },
    (error: unknown) => error,
  );

const branch = (h: ReviewHarness) => `foundry/${h.runId}`;
const notices = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-escalation: "));
const reviewComments = (h: ReviewHarness) =>
  h.github.comments.filter((c) => c.body.startsWith("foundry-review: "));

/** Revisions in order: CODE_SUBMITTED, then each REPAIR_SUBMITTED. */
const revisions = (h: ReviewHarness) =>
  h
    .events()
    .filter(
      (e) =>
        e.event_type === "CODE_SUBMITTED" ||
        e.event_type === "REPAIR_SUBMITTED",
    )
    .map((e) => String(e.payload.code_revision));

describe("SIP-004 repairs", () => {
  for (const repairs of [2, 3]) {
    it(`runs ${repairs} repairs on the same branch and PR, each a fresh commit on the previous one, pushed by compare-and-swap and re-reviewed`, async () => {
      const outputs = [
        ...Array.from({ length: repairs }, () => rejectOutput),
        acceptOutput,
      ];
      const h = await reviewHarness({ review: verdicts(...outputs) });
      const result = await h.review();
      expect(result.status.state).toBe("ACCEPTED");
      expect(result.status.implementation!.review!.repairs_used).toBe(repairs);

      const revs = revisions(h);
      expect(revs).toHaveLength(repairs + 1);
      const submitted = payloads(h, "REPAIR_SUBMITTED");
      const pushed = payloads(h, "BRANCH_PUSHED");
      for (let n = 1; n <= repairs; n++) {
        expect(submitted[n - 1]!.parent).toBe(revs[n - 1]);
        expect(h.git("rev-parse", `${revs[n]}^`)).toBe(revs[n - 1]);
        expect(pushed[n]).toMatchObject({
          head: revs[n],
          previous_head: revs[n - 1],
        });
      }
      expect(pushed[0]!.previous_head).toBeUndefined();
      // One PR, reused; its head is the last repair.
      expect(h.github.creates).toBe(1);
      expect(h.remoteHead(branch(h))).toBe(revs[repairs]);
      // Keyed by (repair_index, round): each repair's round 0 has its index.
      expect(
        payloads(h, "IMPLEMENTER_ATTEMPT_STARTED").map((p) => [
          p.repair_index,
          p.round,
        ]),
      ).toEqual(Array.from({ length: repairs + 1 }, (_, n) => [n, 0]));
      expect(payloads(h, "CHECKS_RECORDED").map((p) => p.repair_index)).toEqual(
        Array.from({ length: repairs + 1 }, (_, n) => n),
      );
      // Every review is published, and later reviews are re-reviews.
      expect(reviewComments(h)).toHaveLength(repairs + 1);
      const scopes = payloads(h, "ORACLE_REVIEWED").map(
        (p) => (p.review as { scope: string }).scope,
      );
      expect(scopes).toEqual([
        "INITIAL_FULL",
        ...Array.from({ length: repairs }, () => "JUSTIFIED_FULL"),
      ]);
      // The Oracle sees the prior findings and the repair number.
      expect(h.sandbox.reviewPrompts.at(-1)).toContain(
        `This is repair ${repairs} of at most 3`,
      );
      expect(h.sandbox.reviewPrompts.at(-1)).toContain("prior-oracle-reviews");
      h.runs.close();
    });
  }

  it("escalates after the third rejected repair, with the last review published and no notice", async () => {
    const h = await reviewHarness({ review: verdicts(rejectOutput) });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(payloads(h, "REPAIR_STARTED")).toHaveLength(3);
    expect(payloads(h, "ORACLE_REVIEWED")).toHaveLength(4);
    expect(reviewComments(h)).toHaveLength(4);
    expect(notices(h)).toHaveLength(0);
    expect(h.github.creates).toBe(1);
    h.runs.close();
  });

  it("starts a repair's round 0 from the candidate and gives the implementer the findings", async () => {
    const seen: string[] = [];
    let attempt = 0;
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
      implement: (ws, prompt) => {
        attempt++;
        if (prompt.includes("Repair 1 of"))
          seen.push(ws.get("settings.py")!.content.toString());
        ws.set("settings.py", {
          content: Buffer.from(`VALUE = ${attempt}\n`),
          mode: 0o644,
        });
      },
    });
    expect((await h.review()).status.state).toBe("ACCEPTED");
    expect(seen).toEqual(["VALUE = 1\n"]);
    const prompt = h.sandbox.prompts.at(-1)!;
    expect(prompt).toContain("Add settings.py and tests."); // the approved SIP
    expect(prompt).toContain("Document VALUE in settings.py."); // the finding
    expect(prompt).toContain("oracle-findings");
    h.runs.close();
  });

  it("keys fix rounds by repair: a repair's fix round gets that repair's check output", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
      checks: (_ws, call) =>
        call === 1 ? failing("REPAIR-ROUND-0-FAILURE\n") : passing(),
    });
    expect((await h.review()).status.state).toBe("ACCEPTED");
    expect(
      payloads(h, "CHECKS_RECORDED").map((p) => [p.repair_index, p.round]),
    ).toEqual([
      [0, 0],
      [1, 0],
      [1, 1],
    ]);
    const fix = h.sandbox.prompts.find((p) => p.includes("Fix round 1"))!;
    expect(fix).toContain("REPAIR-ROUND-0-FAILURE");
    expect(fix).toContain("Repair 1 of");
    h.runs.close();
  });

  it("applies the snapshot limits to the cumulative change, escalating without counting the repair", async () => {
    let call = 0;
    const h = await reviewHarness({
      review: verdicts(rejectOutput),
      implement: (ws) => {
        call++;
        const prefix = call === 1 ? "a" : "b";
        for (let i = 0; i < (call === 1 ? 30 : 25); i++)
          ws.set(`${prefix}${i}.py`, {
            content: Buffer.from(`N = ${i}\n`),
            mode: 0o644,
          });
      },
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "Snapshot rejected",
    );
    expect(result.status.implementation!.review!.repairs_used).toBe(0);
    expect(payloads(h, "REPAIR_SUBMITTED")).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("escalates an empty repair with a notice", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput),
      implement: (ws) => {
        ws.set("settings.py", {
          content: Buffer.from("VALUE = 1\n"),
          mode: 0o644,
        });
      },
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
      "Repair 1 changed nothing",
    );
    expect(payloads(h, "REPAIR_SUBMITTED")).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("escalates a repair that runs out of fix rounds, without counting it", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput),
      checks: (_ws, call) => (call === 0 ? passing() : failing()),
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toBe(
      "Checks still fail after the fix rounds of repair 1",
    );
    expect(result.status.implementation!.review!.repairs_used).toBe(0);
    expect(notices(h)).toHaveLength(1);
    h.runs.close();
  });

  it("escalates a repair that runs out of restarts", async () => {
    let call = 0;
    const h = await reviewHarness({
      review: verdicts(rejectOutput),
      implement: (ws) => {
        call++;
        if (call > 1) return { status: "failed", reason: "exit 1" };
        ws.set("settings.py", {
          content: Buffer.from("VALUE = 1\n"),
          mode: 0o644,
        });
      },
    });
    const result = await h.review();
    expect(result.status.state).toBe("ESCALATED");
    expect(String(payloads(h, "ESCALATED")[0]!.detail)).toBe(
      "Implementer restart budget exhausted",
    );
    expect(result.status.implementation!.review!.repairs_used).toBe(0);
    h.runs.close();
  });

  it("stops without recording a push when the remote branch is at another commit", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    const original = h.remoteHead(branch(h))!;
    h.sandbox.implementScript = (ws) => {
      // Someone moves the branch while the repair runs; GitHub still shows
      // Foundry's head on the PR.
      h.pr().head_override = original;
      plainGit(
        h.repos.remote,
        "update-ref",
        `refs/heads/${branch(h)}`,
        h.repos.baseSha,
      );
      ws.set("settings.py", {
        content: Buffer.from("VALUE = 9\n"),
        mode: 0o644,
      });
    };
    const error = await failure(h.review());
    expect(error).toBeInstanceOf(ImplementationStoppedError);
    expect((error as ImplementationStoppedError).transient).toBe(false);
    expect((error as Error).message).toContain("at a different commit");
    expect(h.types().at(-1)).toBe("REPAIR_SUBMITTED");
    expect(h.remoteHead(branch(h))).toBe(h.repos.baseSha);
    h.runs.close();
  });

  for (const closing of ["closed", "merged"] as const)
    it(`re-reads the PR immediately before a repair push, escalating without pushing when it was ${closing} during the repair`, async () => {
      const h = await reviewHarness({
        review: verdicts(rejectOutput, acceptOutput),
      });
      const original = h.remoteHead(branch(h))!;
      h.sandbox.implementScript = (ws) => {
        // The PR is checked when the repair starts, then closed or merged
        // outside Foundry while the implementer runs.
        h.pr().state = "closed";
        if (closing === "merged") h.pr().merged_at = "2026-12-03T00:00:00Z";
        ws.set("settings.py", {
          content: Buffer.from("VALUE = 9\n"),
          mode: 0o644,
        });
      };
      const result = await h.review();
      expect(result.status.state).toBe("ESCALATED");
      expect(String(payloads(h, "ESCALATED")[0]!.detail)).toContain(
        `was ${closing} outside Foundry`,
      );
      expect(h.types()).toContain("REPAIR_SUBMITTED");
      expect(payloads(h, "BRANCH_PUSHED")).toHaveLength(1);
      expect(h.remoteHead(branch(h))).toBe(original);
      h.runs.close();
    });

  it("reuses a repair commit made before a crash only when its parent is the previous revision", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    const updateRef = h.deps.git.updateRef.bind(h.deps.git);
    let crashed = false;
    h.deps.git.updateRef = async (ref, value, expected) => {
      await updateRef(ref, value, expected);
      if (!crashed && (await h.runs.status(h.runId)).state === "REPAIRING") {
        crashed = true;
        throw new Error("crashed after the repair commit");
      }
    };
    await expect(h.review()).rejects.toThrow("crashed after the repair commit");
    const local = plainGit(
      h.repos.checkout,
      "rev-parse",
      `refs/heads/${branch(h)}`,
    );
    expect((await h.review()).status.state).toBe("ACCEPTED");
    expect(payloads(h, "REPAIR_SUBMITTED")[0]!.code_revision).toBe(local);
    h.runs.close();
  });

  it("removes the implementer sandbox after each repair push, retrying a failed removal on the next review", async () => {
    const h = await reviewHarness({
      review: verdicts(rejectOutput, acceptOutput),
    });
    const cleanup = h.sandbox.cleanup.bind(h.sandbox);
    let failOnce = true;
    h.sandbox.cleanup = async (runId) => {
      const last = h.events().at(-1)!;
      if (
        failOnce &&
        last.event_type === "BRANCH_PUSHED" &&
        last.payload.previous_head
      ) {
        failOnce = false;
        h.sandbox.calls.push("cleanup");
        throw new SandboxBusyError("busy");
      }
      return cleanup(runId);
    };
    const error = await failure(h.review());
    expect((error as ImplementationStoppedError).transient).toBe(true);
    expect((error as Error).message).toContain(
      "implementer sandbox could not be removed",
    );
    expect(h.types().at(-1)).toBe("BRANCH_PUSHED");
    h.sandbox.calls = [];
    expect((await h.review()).status.state).toBe("ACCEPTED");
    expect(h.sandbox.calls[0]).toBe("cleanup");
    const marker = join(
      h.config.state_dir,
      "runs",
      h.runId,
      "sandbox",
      "implementer.present",
    );
    expect(existsSync(marker)).toBe(false);
    h.runs.close();
  });

  for (const verdict of ["ACCEPT", "REJECT"] as const)
    it(`stops for retry when the review copy cannot be removed after an Oracle ${verdict}, and removes it on the next review`, async () => {
      const h = await reviewHarness({
        review: verdicts(
          verdict === "ACCEPT" ? acceptOutput : rejectOutput,
          acceptOutput,
        ),
      });
      const cleanupReview = h.sandbox.cleanupReview.bind(h.sandbox);
      let failures = 0;
      h.sandbox.cleanupReview = async (runId) => {
        // The removal after the first Oracle session fails, and so does
        // the retry before the run moves on.
        if (h.sandbox.calls.includes("review") && failures < 2) {
          failures++;
          h.sandbox.calls.push("cleanup-review");
          throw new SandboxBusyError("busy");
        }
        return cleanupReview(runId);
      };
      const error = await failure(h.review());
      expect((error as ImplementationStoppedError).transient).toBe(true);
      expect((error as Error).message).toContain(
        "review copy could not be removed",
      );
      expect(h.sandbox.hasReviewCopy(h.runId)).toBe(true);
      expect(h.types()).not.toContain("REPAIR_STARTED");
      expect((await h.review()).status.state).toBe("ACCEPTED");
      expect(h.sandbox.hasReviewCopy(h.runId)).toBe(false);
      h.runs.close();
    });

  it("refuses implement after PR_OPENED in every review state", async () => {
    const h = await reviewHarness();
    expect((await h.review()).status.state).toBe("ACCEPTED");
    await expect(h.runs.implement(h.runId, h.deps)).rejects.toThrow(
      `Run review ${h.runId}`,
    );
    h.runs.close();
  });
});
