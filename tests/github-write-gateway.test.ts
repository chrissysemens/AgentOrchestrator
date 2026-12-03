import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubWriteHttp,
  createLogDownload,
  GitHubPageLimitError,
  GitHubTransientError,
  GitHubWriteError,
  GitHubWriteGateway,
  isAllowedGitHubRequest,
  signedLogUrl,
} from "../src/github-write-gateway.ts";
import type { GitHubHttp } from "../src/github-write-gateway.ts";
import {
  FakeGitHubApi,
  headSha,
  prNumber,
  rawJob,
  rawRun,
  repository,
  repositoryId,
  respond,
} from "./ci-fixture.ts";

const r = `/repos/${repository}`;
const sha = headSha;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GitHub gateway allow-list (SIP-004 item 7)", () => {
  it.each([
    ["GET", "/user"],
    ["GET", `${r}/pulls?head=owner%3Afoundry%2Frun&state=all&per_page=100`],
    ["POST", `${r}/pulls`],
    ["GET", `${r}/rules/branches/main`],
    ["GET", `${r}/pulls/7`],
    ["GET", `${r}/contents/.github/workflows?ref=${sha}`],
    ["GET", `${r}/contents/.github/workflows/ci.yml?ref=${sha}`],
    ["GET", `${r}/branches/main`],
    [
      "GET",
      `${r}/actions/runs?head_sha=${sha}&event=pull_request&per_page=100&page=2`,
    ],
    ["GET", `${r}/actions/runs/12/attempts/3/jobs?per_page=100&page=1`],
    ["GET", `${r}/commits/${sha}/check-runs?filter=all&per_page=100&page=1`],
    ["GET", `${r}/actions/jobs/99/logs`],
    ["POST", `${r}/issues/7/comments`],
    ["GET", `${r}/issues/7/comments?per_page=100&page=1`],
    [
      "GET",
      `${r}/issues/7/comments?since=2026-12-02T09:55:00Z&per_page=100&page=1`,
    ],
    ["GET", `${r}/issues/comments/123`],
  ])("allows %s %s", (method, path) => {
    expect(isAllowedGitHubRequest(method, path)).toBe(true);
  });

  it.each([
    ["PUT", `${r}/pulls/7/merge`],
    ["GET", `${r}/pulls/7/merge`],
    ["PATCH", `${r}/pulls/7`],
    ["POST", `${r}/pulls/7`],
    ["PATCH", `${r}/issues/comments/123`],
    ["DELETE", `${r}/issues/comments/123`],
    ["POST", `${r}/issues/comments/123`],
    ["GET", `${r}/pulls`],
    ["POST", `${r}/pulls?head=x`],
    ["GET", `${r}/contents/src/index.ts?ref=${sha}`],
    ["GET", `${r}/contents/.github/workflows/ci.yml?ref=main`],
    ["GET", `${r}/contents/.github/workflows/../secrets?ref=${sha}`],
    ["GET", `${r}/contents/.github/workflows/a/b.yml?ref=${sha}`],
    ["GET", `${r}/actions/runs?head_sha=${sha}`],
    ["GET", `${r}/actions/runs?head_sha=${sha}&event=push&per_page=100&page=1`],
    ["POST", `${r}/actions/runs/12/rerun`],
    ["GET", `${r}/actions/runs/12/jobs?filter=all&per_page=100&page=1`],
    ["GET", `${r}/commits/${sha}/status`],
    ["POST", `${r}/check-runs`],
    ["GET", `${r}/actions/jobs/0/logs`],
    ["GET", `${r}/actions/jobs/99/logs?redirect=1`],
    ["GET", `${r}/issues/7/comments`],
    ["GET", `${r}/issues/7/comments?since=2026-12-02&per_page=100&page=1`],
    [
      "GET",
      `${r}/issues/7/comments?since=2026-12-02T09:55:00.000Z&per_page=100&page=1`,
    ],
    [
      "GET",
      `${r}/issues/7/comments?since=2026-12-02T09:55:00Z&sort=x&per_page=100&page=1`,
    ],
    [
      "GET",
      `${r}/issues/7/comments?per_page=100&page=1&since=2026-12-02T09:55:00Z`,
    ],
    ["GET", "/repos/owner/../repo/pulls/7"],
    ["GET", "/orgs/owner/repos"],
  ])("refuses %s %s", (method, path) => {
    expect(isAllowedGitHubRequest(method, path)).toBe(false);
  });

  it("refuses an unapproved path before any request is made", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const http = createGitHubWriteHttp("token-value");
    await expect(http("GET", `${r}/pulls/7/merge`)).rejects.toThrow(
      "Unapproved GitHub write-gateway path",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("lets only the job-log endpoint answer with a redirect, and keeps it manual", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://logs.example.net/x" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const http = createGitHubWriteHttp("token-value");
    const logs = await http("GET", `${r}/actions/jobs/99/logs`);
    expect(logs.status).toBe(302);
    expect(logs.headers.get("location")).toBe("https://logs.example.net/x");
    await http("GET", `${r}/pulls/7`);
    const [first, second] = fetch.mock.calls as unknown as [
      [string, RequestInit],
      [string, RequestInit],
    ];
    expect(first[1].redirect).toBe("manual");
    expect(second[1].redirect).toBe("error");
    expect((first[1].headers as Record<string, string>).Authorization).toBe(
      "Bearer token-value",
    );
  });

  it("turns a network error or timeout while reading the body into a transient error", async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        controller.error(new TypeError("terminated"));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(failing, { status: 200 })),
    );
    const http = createGitHubWriteHttp("token-value");
    await expect(http("GET", `${r}/pulls/7`)).rejects.toBeInstanceOf(
      GitHubTransientError,
    );
  });

  it("streams the body with a byte counter and stops at the 4 MB cap", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(chunk);
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(endless, { status: 200 })),
    );
    const http = createGitHubWriteHttp("token-value");
    const error = await http("GET", `${r}/pulls/7`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubWriteError);
    expect((error as Error).message).toBe("GitHub response too large");
    // It stopped just past the cap instead of reading an endless body.
    expect(pulls).toBeLessThanOrEqual(8);
  });

  it("refuses a declared oversized body without reading it", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("the body must not be read");
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(body, {
            status: 200,
            headers: { "content-length": String(5 * 1024 * 1024) },
          }),
      ),
    );
    const http = createGitHubWriteHttp("token-value");
    await expect(http("GET", `${r}/pulls/7`)).rejects.toThrow(
      "GitHub response too large",
    );
  });

  it("turns a network error into a transient error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const http = createGitHubWriteHttp("token-value");
    await expect(http("GET", `${r}/pulls/7`)).rejects.toBeInstanceOf(
      GitHubTransientError,
    );
  });
});

describe("GitHub gateway SIP-004 reads", () => {
  it("reads a pull request with mergeable, merged_at and the base repository ID", async () => {
    const github = new FakeGitHubApi();
    const pr = await github.gateway().pullRequest(repository, prNumber);
    expect(pr).toMatchObject({
      number: prNumber,
      head_sha: headSha,
      mergeable: true,
      merged_at: null,
      base_repo_id: repositoryId,
      draft: true,
      merged: false,
    });
    github.pull = { ...github.pull, mergeable: null };
    expect(
      (await github.gateway().pullRequest(repository, prNumber)).mergeable,
    ).toBeNull();
  });

  it("validates path parameters before any request", async () => {
    const github = new FakeGitHubApi();
    const gateway = github.gateway();
    await expect(gateway.pullRequest("owner/../x", 1)).rejects.toThrow(
      GitHubWriteError,
    );
    await expect(gateway.pullRequest(repository, 0)).rejects.toThrow(
      "positive integer",
    );
    await expect(
      gateway.pullRequestWorkflowRuns(repository, "main"),
    ).rejects.toThrow("40-hex");
    await expect(gateway.attemptJobs(repository, 1, 1.5)).rejects.toThrow(
      "positive integer",
    );
    await expect(
      gateway.workflowFile(repository, "src/app.ts", headSha),
    ).rejects.toThrow(".github/workflows/<file>");
    await expect(gateway.issueComment(repository, -1)).rejects.toThrow(
      "positive integer",
    );
    expect(github.calls).toEqual([]);
  });

  it("follows every page of workflow runs and stops at a short page", async () => {
    const github = new FakeGitHubApi();
    github.runs = Array.from({ length: 150 }, (_, i) => rawRun(i + 1));
    const runs = await github
      .gateway()
      .pullRequestWorkflowRuns(repository, headSha);
    expect(runs).toHaveLength(150);
    expect(runs[149]).toMatchObject({
      id: 150,
      head_repository_id: repositoryId,
      pull_request_numbers: [prNumber],
      path: ".github/workflows/ci.yml",
    });
    expect(github.calls).toHaveLength(2);
    expect(github.calls[1]).toContain("page=2");
  });

  it("keeps paging while fewer items than total_count were collected, even after a short page", async () => {
    const calls: string[] = [];
    const pages = [
      Array.from({ length: 60 }, (_, i) => rawRun(i + 1)),
      Array.from({ length: 40 }, (_, i) => rawRun(i + 61)),
    ];
    const http: GitHubHttp = async (_method, path) => {
      calls.push(path);
      const page = Number(new URL(`https://x${path}`).searchParams.get("page"));
      return respond(200, {
        total_count: 100,
        workflow_runs: pages[page - 1] ?? [],
      });
    };
    const runs = await new GitHubWriteGateway(http).pullRequestWorkflowRuns(
      repository,
      headSha,
    );
    expect(runs).toHaveLength(100);
    expect(calls).toHaveLength(2);
  });

  it("stops (transiently) when a page comes back empty before total_count is reached", async () => {
    const http: GitHubHttp = async () =>
      respond(200, { total_count: 5, check_runs: [] });
    await expect(
      new GitHubWriteGateway(http).checkRuns(repository, headSha),
    ).rejects.toBeInstanceOf(GitHubTransientError);
  });

  it("refuses a listing longer than ten pages", async () => {
    const github = new FakeGitHubApi();
    github.runs = Array.from({ length: 1001 }, (_, i) => rawRun(i + 1));
    await expect(
      github.gateway().pullRequestWorkflowRuns(repository, headSha),
    ).rejects.toThrow("more than 1000 results");
  });

  it("reads a run attempt's jobs with their steps", async () => {
    const github = new FakeGitHubApi();
    github.addJobs(
      { id: 5, run_attempt: 2 },
      rawJob(50, { id: 5, run_attempt: 2 }),
    );
    const jobs = await github.gateway().attemptJobs(repository, 5, 2);
    expect(jobs).toEqual([
      expect.objectContaining({
        id: 50,
        run_id: 5,
        run_attempt: 2,
        steps: [expect.objectContaining({ name: "Set up job" })],
      }),
    ]);
    expect(github.calls[0]).toContain("/actions/runs/5/attempts/2/jobs");
  });

  it("treats GitHub 5xx and 429 as transient and 4xx as an error", async () => {
    const github = new FakeGitHubApi();
    github.failures.push({ match: "/check-runs", status: 502 });
    await expect(
      github.gateway().checkRuns(repository, headSha),
    ).rejects.toBeInstanceOf(GitHubTransientError);
    github.failures.push({ match: "/branches/", status: 429 });
    await expect(
      github.gateway().branchHead(repository, "main"),
    ).rejects.toBeInstanceOf(GitHubTransientError);
    github.failures.push({ match: "/pulls/", status: 403 });
    await expect(
      github.gateway().pullRequest(repository, prNumber),
    ).rejects.toBeInstanceOf(GitHubWriteError);
  });

  it("reads the workflow directory and decodes workflow files at a ref", async () => {
    const github = new FakeGitHubApi();
    expect(
      await github.gateway().workflowDirectory(repository, headSha),
    ).toEqual([]);
    github.workflows.set(headSha, { ".github/workflows/ci.yml": "name: ci\n" });
    const gateway = github.gateway();
    expect(await gateway.workflowDirectory(repository, headSha)).toEqual([
      expect.objectContaining({ name: "ci.yml", type: "file" }),
    ]);
    expect(
      await gateway.workflowFile(
        repository,
        ".github/workflows/ci.yml",
        headSha,
      ),
    ).toBe("name: ci\n");
  });

  it("reads the base branch tip", async () => {
    const github = new FakeGitHubApi();
    expect(await github.gateway().branchHead(repository, "main")).toBe(
      github.branchTip,
    );
  });
});

describe("Job log follow", () => {
  it("follows the redirect itself, through the unauthenticated transport", async () => {
    const github = new FakeGitHubApi();
    github.logs.set(99, "line\n".repeat(3000));
    const result = await github.gateway().jobLogTail(repository, 99);
    expect(result.tail.length).toBe(8192);
    expect(result.bytes).toBe(15000);
    expect(github.downloads.map(String)).toEqual([
      "https://pipelines.example.net/logs/99?sig=abc",
    ]);
  });

  it.each([
    "http://pipelines.example.net/logs/99",
    "https://user:pass@pipelines.example.net/logs/99",
    "https://pipelines.example.net:8443/logs/99",
    "file:///etc/passwd",
    "not a url",
  ])("refuses a redirect to %s", async (location) => {
    const github = new FakeGitHubApi();
    github.logs.set(99, "x");
    github.logLocation = () => location;
    await expect(
      github.gateway().jobLogTail(repository, 99),
    ).rejects.toBeInstanceOf(GitHubWriteError);
    expect(github.downloads).toEqual([]);
  });

  it("refuses a log response that is not a redirect", async () => {
    const http: GitHubHttp = async () => respond(200, "log text");
    const download = vi.fn();
    await expect(
      new GitHubWriteGateway(http, download).jobLogTail(repository, 99),
    ).rejects.toThrow("expected a redirect");
    expect(download).not.toHaveBeenCalled();
  });

  it("refuses without a log transport", async () => {
    const github = new FakeGitHubApi();
    await expect(
      new GitHubWriteGateway(github.http).jobLogTail(repository, 99),
    ).rejects.toThrow("No job-log transport");
  });

  it("downloads without credentials or redirects, keeping only the tail", async () => {
    const fetch = vi.fn(async () => new Response("x".repeat(20_000)));
    vi.stubGlobal("fetch", fetch);
    const result = await createLogDownload()(
      new URL("https://pipelines.example.net/logs/1"),
    );
    expect(result).toMatchObject({ status: 200, bytes: 20_000 });
    expect(result.tail.length).toBe(8192);
    const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.headers).toBeUndefined();
  });

  it("stops reading a log over the size cap", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(5000))),
    );
    await expect(
      createLogDownload({ maxBytes: 4096 })(
        new URL("https://pipelines.example.net/logs/1"),
      ),
    ).rejects.toThrow("exceeds the size limit");
  });

  it("checks the status before reading the body, and never reads an error page", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("the body must not be read");
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 404 })),
    );
    const result = await createLogDownload()(
      new URL("https://pipelines.example.net/logs/1"),
    );
    expect(result).toMatchObject({ status: 404, bytes: 0 });
    expect(result.tail.length).toBe(0);
  });

  it("refuses a non-https URL before fetching and treats network errors as transient", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetch);
    await expect(
      createLogDownload()(new URL("http://pipelines.example.net/logs/1")),
    ).rejects.toBeInstanceOf(GitHubWriteError);
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      createLogDownload()(new URL("https://pipelines.example.net/logs/1")),
    ).rejects.toBeInstanceOf(GitHubTransientError);
    expect(signedLogUrl("https://a.example/x").hostname).toBe("a.example");
  });
});

describe("PR comments", () => {
  it("posts a comment, lists every page and reads one by ID", async () => {
    const github = new FakeGitHubApi();
    const gateway = github.gateway();
    const posted = await gateway.createIssueComment(
      repository,
      prNumber,
      "foundry-review: r1",
    );
    expect(posted).toMatchObject({
      body: "foundry-review: r1",
      author_id: 2,
      author_type: "User",
    });
    for (let i = 0; i < 120; i++)
      await gateway.createIssueComment(repository, prNumber, `c${i}`);
    expect(await gateway.issueComments(repository, prNumber)).toHaveLength(121);
    expect(await gateway.issueComment(repository, posted.id)).toMatchObject({
      id: posted.id,
      created_at: "2026-12-02T10:00:00Z",
      updated_at: "2026-12-02T10:00:00Z",
    });
    expect(await gateway.issueComment(repository, 1)).toBeUndefined();
  });

  it("lists only recent comments with a validated since filter", async () => {
    const github = new FakeGitHubApi();
    const gateway = github.gateway();
    await gateway.issueComments(repository, prNumber, {
      since: "2026-12-02T09:55:00Z",
    });
    expect(github.calls.at(-1)).toBe(
      `GET /repos/${repository}/issues/${prNumber}/comments?since=2026-12-02T09:55:00Z&per_page=100&page=1`,
    );
    for (const since of [
      "2026-12-02",
      "2026-12-02T09:55:00.000Z",
      "2026-12-02T09:55:00+01:00",
      "2026-13-45T99:99:99Z",
    ])
      await expect(
        gateway.issueComments(repository, prNumber, { since }),
      ).rejects.toThrow("since must be a UTC timestamp");
  });

  it("reports a listing over the page cap as a page-limit error", async () => {
    const github = new FakeGitHubApi();
    const gateway = github.gateway();
    for (let i = 0; i < 1001; i++)
      await gateway.createIssueComment(repository, prNumber, `c${i}`);
    await expect(
      gateway.issueComments(repository, prNumber),
    ).rejects.toBeInstanceOf(GitHubPageLimitError);
  });
});
