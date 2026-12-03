import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  checkRefs,
  CiEvidenceError,
  GitHubCiEvidence,
  isTransientCiError,
  logWithheldNote,
  patternSecretScanner,
  pollCiEvidence,
} from "../src/ci-evidence.ts";
import type {
  CiEvidencePort,
  CiReadInput,
  CiReadResult,
  SecretScanner,
} from "../src/ci-evidence.ts";
import {
  GitHubLogTooLargeError,
  GitHubTransientError,
  GitHubWriteError,
} from "../src/github-write-gateway.ts";
import {
  baseTipSha,
  branch,
  checkName,
  FakeGitHubApi,
  headSha,
  prNumber,
  rawCheckRun,
  rawJob,
  rawPullRequest,
  rawRun,
  repository,
  runId,
  staleSha,
  workflowPath,
} from "./ci-fixture.ts";

const input: CiReadInput = {
  implementation_id: "impl-1",
  run_id: runId,
  repository,
  pr_number: prNumber,
  code_revision: headSha,
  base_tip: baseTipSha,
  required_checks: [{ name: checkName, workflow: workflowPath }],
};

const noSecrets: SecretScanner = () => [];

async function read(
  github: FakeGitHubApi,
  scanner: SecretScanner = noSecrets,
  over: Partial<CiReadInput> = {},
): Promise<CiReadResult> {
  return new GitHubCiEvidence(github.gateway(), scanner).read({
    ...input,
    ...over,
  });
}

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A world with one qualifying run whose `test` job has this conclusion. */
function oneRun(
  jobOver: Record<string, unknown> = {},
  runOver: Record<string, unknown> = {},
) {
  const github = new FakeGitHubApi();
  const run = rawRun(100, runOver);
  github.runs.push(run);
  const job = github.addJobWithCheckRun(
    { id: 100, run_attempt: run.run_attempt as number },
    rawJob(1000, { id: 100, run_attempt: run.run_attempt as number }, jobOver),
  );
  return { github, run, job };
}

const passingResult = (name: string) => ({
  name,
  workflow_run_id: 1,
  run_attempt: 1,
  check_run_id: 1,
  conclusion: "success",
  html_url: "",
});

function expectPending(result: CiReadResult, reason: string) {
  expect(result.status).toBe("pending");
  if (result.status !== "pending") return;
  expect(result.pending[0]!.reason).toContain(reason);
}

function expectDecided(result: CiReadResult) {
  expect(result.status).toBe("decided");
  if (result.status !== "decided") throw new Error("not decided");
  return result;
}

describe("CI evidence: decision per required check", () => {
  it("records a passing job of the qualifying run, in CI_RECORDED's shape", async () => {
    const { github } = oneRun();
    const result = expectDecided(await read(github));
    expect(result.evidence).toEqual({
      implementation_id: "impl-1",
      code_revision: headSha,
      passed: true,
      base_tip: baseTipSha,
      results: [
        {
          name: checkName,
          workflow_run_id: 100,
          run_attempt: 1,
          check_run_id: 1000,
          conclusion: "success",
          html_url: `https://github.com/${repository}/runs/1000`,
        },
      ],
      refs: [`https://github.com/${repository}/runs/1000`],
    });
    expect(result.logs).toEqual([]);
  });

  it("is pending while no workflow run exists (a missing check)", async () => {
    expectPending(
      await read(new FakeGitHubApi()),
      "no qualifying workflow run",
    );
  });

  it.each(["queued", "in_progress"])(
    "is pending while the deciding job is %s",
    async (status) => {
      const { github } = oneRun(
        { status, conclusion: null },
        { status: "in_progress", conclusion: null },
      );
      expectPending(await read(github), `is ${status}`);
    },
  );

  it("is pending while a run in progress has not created the job yet", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100, { status: "queued", conclusion: null }));
    expectPending(await read(github), "no job of that name yet");
  });

  it.each([
    "failure",
    "cancelled",
    "timed_out",
    "skipped",
    "neutral",
    "action_required",
  ])("fails a completed job with conclusion %s", async (conclusion) => {
    const { github } = oneRun({ conclusion });
    const result = expectDecided(await read(github));
    expect(result.evidence.passed).toBe(false);
    expect(result.evidence.results[0]!.conclusion).toBe(conclusion);
  });

  it("fails a completed run without a job of the configured name", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100));
    github.addJobWithCheckRun(
      { id: 100 },
      rawJob(1000, { id: 100 }, { name: "lint" }),
    );
    const result = expectDecided(await read(github));
    expect(result.evidence.passed).toBe(false);
    expect(result.evidence.results[0]).toEqual({
      name: checkName,
      workflow_run_id: 100,
      run_attempt: 1,
      check_run_id: null,
      conclusion: "missing_job",
      html_url: `https://github.com/${repository}/actions/runs/100`,
    });
  });

  it("gives two missing jobs of one workflow run unique refs, so CI_RECORDED is possible", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100));
    github.addJobWithCheckRun(
      { id: 100 },
      rawJob(1000, { id: 100 }, { name: "lint" }),
    );
    const result = expectDecided(
      await read(github, noSecrets, {
        required_checks: [
          { name: "unit tests", workflow: workflowPath },
          { name: "docs/check", workflow: workflowPath },
        ],
      }),
    );
    const runUrl = `https://github.com/${repository}/actions/runs/100`;
    expect(result.evidence.results.map((r) => r.html_url)).toEqual([
      runUrl,
      runUrl,
    ]);
    expect(result.evidence.refs).toEqual([
      `${runUrl}#check=unit%20tests`,
      `${runUrl}#check=docs%2Fcheck`,
    ]);
    expect(new Set(result.evidence.refs).size).toBe(2);
  });

  it("keeps a unique check-run URL as its ref", () => {
    expect(
      checkRefs([
        { ...passingResult("a"), html_url: "https://x/1" },
        { ...passingResult("b"), html_url: "https://x/2" },
        { ...passingResult("c"), html_url: "https://x/2" },
      ]),
    ).toEqual(["https://x/1", "https://x/2#check=b", "https://x/2#check=c"]);
  });

  it("ignores evidence for a stale SHA", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100, { head_sha: staleSha }));
    github.addJobWithCheckRun(
      { id: 100 },
      rawJob(1000, { id: 100 }, { head_sha: staleSha }),
    );
    expectPending(await read(github), "no qualifying workflow run");
  });

  it("refuses when the PR head is not the revision being read", async () => {
    const { github } = oneRun();
    github.pull = rawPullRequest({
      head: { sha: staleSha, ref: branch, repo: { full_name: repository } },
    });
    await expect(read(github)).rejects.toBeInstanceOf(CiEvidenceError);
  });

  it("decides several required checks from different workflows", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(
      rawRun(100),
      rawRun(101, { path: ".github/workflows/lint.yml" }),
    );
    github.addJobWithCheckRun({ id: 100 }, rawJob(1000, { id: 100 }));
    github.addJobWithCheckRun(
      { id: 101 },
      rawJob(1010, { id: 101 }, { name: "lint", conclusion: "failure" }),
    );
    const result = expectDecided(
      await read(github, noSecrets, {
        required_checks: [
          { name: checkName, workflow: workflowPath },
          { name: "lint", workflow: ".github/workflows/lint.yml" },
        ],
      }),
    );
    expect(result.evidence.passed).toBe(false);
    expect(result.evidence.results.map((r) => [r.name, r.conclusion])).toEqual([
      [checkName, "success"],
      ["lint", "failure"],
    ]);
  });

  it("refuses two jobs with the required name in the deciding attempt", async () => {
    const { github } = oneRun();
    github.addJobWithCheckRun({ id: 100 }, rawJob(1001, { id: 100 }));
    await expect(read(github)).rejects.toThrow("more than one job named");
  });
});

describe("CI evidence: what never counts", () => {
  it("ignores a check run created through the API, which belongs to no job", async () => {
    const github = new FakeGitHubApi();
    github.checkRuns.push(
      rawCheckRun(rawJob(5555, { id: 1 }), { app: { slug: "github-actions" } }),
    );
    expectPending(await read(github), "no qualifying workflow run");
  });

  it("does not let an API-created passing check run override a failed job", async () => {
    const { github } = oneRun({ conclusion: "failure" });
    github.checkRuns.push(rawCheckRun(rawJob(5555, { id: 1 })));
    const result = expectDecided(await read(github));
    expect(result.evidence.passed).toBe(false);
    expect(result.evidence.results[0]!.check_run_id).toBe(1000);
  });

  it("ignores a job whose check run is from another app", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100));
    const job = rawJob(1000, { id: 100 });
    github.addJobs({ id: 100 }, job);
    github.checkRuns.push(rawCheckRun(job, { app: { slug: "my-ci-app" } }));
    expectPending(await read(github), "no matching github-actions check run");
  });

  it("is pending when the job's check run is not listed yet", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100));
    github.addJobs({ id: 100 }, rawJob(1000, { id: 100 }));
    expectPending(await read(github), "no matching github-actions check run");
  });

  it.each([
    ["a push run", { event: "push" }],
    ["a pull_request_target run", { event: "pull_request_target" }],
    [
      "a workflow that is not allow-listed",
      { path: ".github/workflows/other.yml" },
    ],
    ["a fork run", { head_repository: { id: 999 }, pull_requests: [] }],
    ["a fork run that names the PR", { head_repository: { id: 999 } }],
    ["a run for another branch", { head_branch: "feature/x" }],
    ["a run for another PR", { pull_requests: [{ number: prNumber + 1 }] }],
    ["a run for another SHA", { head_sha: staleSha }],
  ])("ignores %s", async (_label, over) => {
    const { github } = oneRun({}, over);
    expectPending(await read(github), "no qualifying workflow run");
  });
});

describe("CI evidence: attempts and duplicate runs", () => {
  function attempts(first: string, second: string) {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100, { run_attempt: 2 }));
    github.addJobWithCheckRun(
      { id: 100, run_attempt: 1 },
      rawJob(1000, { id: 100, run_attempt: 1 }, { conclusion: first }),
    );
    github.addJobWithCheckRun(
      { id: 100, run_attempt: 2 },
      rawJob(2000, { id: 100, run_attempt: 2 }, { conclusion: second }),
    );
    return github;
  }

  it("ignores a superseded failed attempt when the latest attempt passed", async () => {
    const result = expectDecided(await read(attempts("failure", "success")));
    expect(result.evidence.passed).toBe(true);
    expect(result.evidence.results[0]).toMatchObject({
      run_attempt: 2,
      check_run_id: 2000,
    });
  });

  it("ignores a superseded passing attempt when the latest attempt failed", async () => {
    const github = attempts("success", "failure");
    const result = expectDecided(await read(github));
    expect(result.evidence.passed).toBe(false);
    expect(github.calls.some((c) => c.includes("/attempts/1/"))).toBe(false);
  });

  it("lets the newest qualifying run decide over an older passing one", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100), rawRun(200));
    github.addJobWithCheckRun({ id: 100 }, rawJob(1000, { id: 100 }));
    github.addJobWithCheckRun(
      { id: 200 },
      rawJob(2000, { id: 200 }, { conclusion: "failure" }),
    );
    const result = expectDecided(await read(github));
    expect(result.evidence.results[0]).toMatchObject({
      workflow_run_id: 200,
      conclusion: "failure",
    });
  });

  it("is pending when a newer queued run follows an older completed one", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(
      rawRun(100),
      rawRun(200, { status: "queued", conclusion: null }),
    );
    github.addJobWithCheckRun({ id: 100 }, rawJob(1000, { id: 100 }));
    expectPending(await read(github), "workflow run 200");
  });

  it("ignores an older queued run after a newer completed one", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(
      rawRun(200),
      rawRun(100, { status: "queued", conclusion: null }),
    );
    github.addJobWithCheckRun({ id: 200 }, rawJob(2000, { id: 200 }));
    const result = expectDecided(await read(github));
    expect(result.evidence.results[0]!.workflow_run_id).toBe(200);
    expect(result.evidence.passed).toBe(true);
  });
});

describe("CI evidence: pagination and the PR's mergeability", () => {
  it("finds the qualifying run, job and check run beyond the first page", async () => {
    const github = new FakeGitHubApi();
    for (let i = 1; i <= 150; i++)
      github.runs.push(rawRun(i, { head_branch: `other/${i}` }));
    github.runs.push(rawRun(500));
    for (let i = 0; i < 120; i++)
      github.addJobWithCheckRun(
        { id: 500 },
        rawJob(10_000 + i, { id: 500 }, { name: `other-${i}` }),
      );
    github.addJobWithCheckRun({ id: 500 }, rawJob(5000, { id: 500 }));
    const result = expectDecided(await read(github));
    expect(result.evidence.results[0]).toMatchObject({
      workflow_run_id: 500,
      check_run_id: 5000,
    });
    expect(
      github.calls.filter((c) => c.includes("/actions/runs?")),
    ).toHaveLength(2);
    expect(github.calls.filter((c) => c.includes("/check-runs?"))).toHaveLength(
      2,
    );
    expect(github.calls.filter((c) => c.includes("/jobs?"))).toHaveLength(2);
  });

  it("is pending while GitHub computes mergeability (mergeable: null)", async () => {
    const { github } = oneRun();
    github.pull = rawPullRequest({ mergeable: null });
    expectPending(await read(github), "still computing mergeability");
  });

  it("reports a conflict when the PR is not mergeable", async () => {
    const { github } = oneRun();
    github.pull = rawPullRequest({ mergeable: false });
    expect(await read(github)).toEqual({ status: "conflict" });
  });
});

describe("CI evidence: failed jobs' steps and log tails", () => {
  const failingSteps = [
    {
      number: 1,
      name: "Set up job",
      status: "completed",
      conclusion: "success",
    },
    {
      number: 2,
      name: "Run tests",
      status: "completed",
      conclusion: "failure",
    },
    {
      number: 3,
      name: "Docstrings",
      status: "completed",
      conclusion: "failure",
    },
    { number: 4, name: "Upload", status: "completed", conclusion: "skipped" },
  ];

  it("records the failed steps and a capped log tail bound by its digest", async () => {
    const { github } = oneRun({ conclusion: "failure", steps: failingSteps });
    const log = Array.from({ length: 2000 }, (_, i) => `line ${i}\n`).join("");
    github.logs.set(1000, log);
    const scanner = vi.fn<SecretScanner>(() => []);
    const result = expectDecided(await read(github, scanner));
    const [entry] = result.evidence.results;
    expect(entry!.failed_steps).toEqual(["Run tests", "Docstrings"]);
    const [artifact] = result.logs;
    expect(artifact!.content.length).toBeLessThanOrEqual(8192);
    expect(artifact!.withheld).toBe(false);
    // The partial first line of a cut tail is dropped.
    expect(artifact!.content.toString().startsWith("line ")).toBe(true);
    expect(log.endsWith(artifact!.content.toString())).toBe(true);
    expect(artifact!.sha256).toBe(sha256(artifact!.content));
    expect(entry!.log_tail_sha256).toBe(artifact!.sha256);
    expect(scanner).toHaveBeenCalledWith(artifact!.content.toString());
    expect(github.downloads).toHaveLength(1);
  });

  it("drops a tail the secret scan matches and keeps a note instead", async () => {
    const { github } = oneRun({ conclusion: "failure", steps: failingSteps });
    const token = `ghp_${"x".repeat(36)}`;
    github.logs.set(1000, `npm test\nleaked ${token}\n`);
    const result = expectDecided(await read(github, patternSecretScanner([])));
    const [artifact] = result.logs;
    expect(artifact!.withheld).toBe(true);
    expect(artifact!.content.toString()).toBe(logWithheldNote);
    expect(artifact!.content.toString()).not.toContain(token);
    expect(result.evidence.results[0]!.log_tail_sha256).toBe(
      sha256(logWithheldNote),
    );
  });

  it("matches the runtime's own secret values too", () => {
    const scan = patternSecretScanner(["runtime-secret-value", "short"]);
    expect(scan("x runtime-secret-value y")).toEqual(["runtime secret"]);
    expect(scan("short is ignored")).toEqual([]);
  });

  it("keeps a note when GitHub no longer has the log", async () => {
    const { github } = oneRun({ conclusion: "failure", steps: failingSteps });
    const result = expectDecided(await read(github));
    expect(result.logs[0]!.withheld).toBe(true);
    expect(result.logs[0]!.content.toString()).toContain(
      "log tail unavailable",
    );
  });

  it("fetches logs for at most three failed jobs", async () => {
    const github = new FakeGitHubApi();
    github.runs.push(rawRun(100));
    const names = ["a", "b", "c", "d"];
    names.forEach((name, i) => {
      github.addJobWithCheckRun(
        { id: 100 },
        rawJob(
          1000 + i,
          { id: 100 },
          { name, conclusion: "failure", steps: failingSteps },
        ),
      );
      github.logs.set(1000 + i, `log ${name}\n`);
    });
    const result = expectDecided(
      await read(github, noSecrets, {
        required_checks: names.map((name) => ({
          name,
          workflow: workflowPath,
        })),
      }),
    );
    expect(result.logs.map((log) => log.check_name)).toEqual(["a", "b", "c"]);
    expect(result.evidence.results[3]!.log_tail_sha256).toBeUndefined();
    expect(result.evidence.results[3]!.failed_steps).toBeUndefined();
    expect(github.downloads).toHaveLength(3);
  });
});

describe("CI evidence: transient errors", () => {
  it.each([
    ["/actions/runs?", 502],
    ["/check-runs?", 503],
    ["/jobs?", 429],
    [`/pulls/${prNumber}`, 500],
  ])(
    "keeps a GitHub error on %s (HTTP %d) transient",
    async (match, status) => {
      const { github } = oneRun();
      github.failures.push({ match, status });
      const error = await read(github).catch((e: unknown) => e);
      expect(isTransientCiError(error)).toBe(true);
    },
  );

  it("keeps a transient log download error transient", async () => {
    const { github } = oneRun({ conclusion: "failure" });
    github.logs.set(1000, "log\n");
    github.logDownload = async () => {
      throw new GitHubTransientError("The job log could not be reached");
    };
    const error = await read(github).catch((e: unknown) => e);
    expect(isTransientCiError(error)).toBe(true);
  });

  it.each([
    ["x-ratelimit-remaining: 0", { "x-ratelimit-remaining": "0" }, "Forbidden"],
    ["a retry-after header", { "retry-after": "60" }, "Forbidden"],
    [
      "a rate-limit message",
      {},
      "You have exceeded a secondary rate limit. Please wait.",
    ],
  ])(
    "treats a rate-limit 403 (%s) as transient",
    async (_label, headers, message) => {
      const { github } = oneRun();
      github.failures.push({
        match: "/check-runs?",
        status: 403,
        headers,
        message,
      });
      const error = await read(github).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GitHubTransientError);
    },
  );

  it("keeps an ordinary 403 a refusal, not transient", async () => {
    const { github } = oneRun();
    github.failures.push({
      match: "/check-runs?",
      status: 403,
      headers: { "x-ratelimit-remaining": "4999" },
      message: "Resource not accessible by integration",
    });
    const error = await read(github).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubWriteError);
    expect(isTransientCiError(error)).toBe(false);
  });

  it("propagates a rate-limited log read instead of recording a note", async () => {
    const { github } = oneRun({ conclusion: "failure" });
    github.logs.set(1000, "log\n");
    github.failures.push({
      match: "/actions/jobs/1000/logs",
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
      message: "API rate limit exceeded",
    });
    const error = await read(github).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubTransientError);
  });

  it("propagates an indefinite log refusal (403) instead of recording a note", async () => {
    const { github } = oneRun({ conclusion: "failure" });
    github.logs.set(1000, "log\n");
    github.failures.push({
      match: "/actions/jobs/1000/logs",
      status: 403,
      message: "Must have admin rights to Repository.",
    });
    const error = await read(github).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubWriteError);
    expect((error as GitHubWriteError).status).toBe(403);
  });

  it.each([
    [
      "404",
      (github: FakeGitHubApi) =>
        github.failures.push({ match: "/actions/jobs/1000/logs", status: 404 }),
    ],
    [
      "410",
      (github: FakeGitHubApi) =>
        github.failures.push({ match: "/actions/jobs/1000/logs", status: 410 }),
    ],
    [
      "a log over the size limit",
      (github: FakeGitHubApi) => {
        github.logDownload = async () => {
          throw new GitHubLogTooLargeError("Job log exceeds the size limit");
        };
      },
    ],
  ])("records a note for a definite log answer: %s", async (_label, inject) => {
    const { github } = oneRun({ conclusion: "failure" });
    github.logs.set(1000, "log\n");
    inject(github);
    const result = expectDecided(await read(github));
    expect(result.logs[0]!.withheld).toBe(true);
    expect(result.logs[0]!.content.toString()).toContain(
      "log tail unavailable",
    );
  });

  it("does not treat evidence errors as transient", () => {
    expect(isTransientCiError(new CiEvidenceError("x"))).toBe(false);
  });
});

describe("Polling with backoff, bounded by ci_wait_ms", () => {
  function clock() {
    let time = 0;
    const sleeps: number[] = [];
    return {
      now: () => time,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        time += ms;
      },
      sleeps,
    };
  }

  function scripted(
    results: CiReadResult[],
  ): CiEvidencePort & { reads: number } {
    const port = {
      reads: 0,
      read: async () => {
        port.reads++;
        return results[Math.min(port.reads - 1, results.length - 1)]!;
      },
    };
    return port;
  }

  const pending: CiReadResult = {
    status: "pending",
    pending: [{ name: checkName, reason: "no qualifying workflow run yet" }],
  };

  it("returns the decision once checks complete, backing off in between", async () => {
    const { github } = oneRun();
    const decided = await read(github);
    const port = scripted([pending, pending, pending, decided]);
    const time = clock();
    const result = await pollCiEvidence(port, input, {
      wait_ms: 15 * 60_000,
      ...time,
    });
    expect(result).toEqual(decided);
    expect(time.sleeps).toEqual([10_000, 20_000, 40_000]);
  });

  it("expires after ci_wait_ms without waiting past it", async () => {
    const port = scripted([pending]);
    const time = clock();
    const result = await pollCiEvidence(port, input, {
      wait_ms: 15 * 60_000,
      ...time,
    });
    expect(result).toEqual({ status: "expired", pending: pending.pending });
    expect(time.sleeps.reduce((a, b) => a + b, 0)).toBe(15 * 60_000);
    expect(Math.max(...time.sleeps)).toBe(60_000);
  });

  it("returns a conflict at once", async () => {
    const port = scripted([{ status: "conflict" }]);
    const time = clock();
    expect(
      await pollCiEvidence(port, input, { wait_ms: 1000, ...time }),
    ).toEqual({ status: "conflict" });
    expect(time.sleeps).toEqual([]);
  });

  it("lets transient errors stop the poll", async () => {
    const port: CiEvidencePort = {
      read: async () => {
        throw new GitHubTransientError("GitHub HTTP 502");
      },
    };
    const error = await pollCiEvidence(port, input, {
      wait_ms: 1000,
      ...clock(),
    }).catch((e: unknown) => e);
    expect(isTransientCiError(error)).toBe(true);
  });
});
