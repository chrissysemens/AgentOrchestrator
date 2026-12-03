import {
  GitHubWriteGateway,
  isAllowedGitHubRequest,
} from "../src/github-write-gateway.ts";
import type {
  GitHubHttp,
  HttpResponse,
  LogDownload,
} from "../src/github-write-gateway.ts";

/**
 * An in-memory GitHub for the SIP-004 read endpoints. Every request must be
 * one the real transport allows, so tests also prove the gateway never
 * leaves the allow-list.
 */

export const repository = "owner/repo";
export const repositoryId = 4242;
export const runId = "run-00000000-0000-4000-8000-000000000001";
export const branch = `foundry/${runId}`;
export const prNumber = 7;
export const headSha = "a".repeat(40);
export const staleSha = "b".repeat(40);
export const baseSha = "c".repeat(40);
export const baseTipSha = "d".repeat(40);
export const workflowPath = ".github/workflows/ci.yml";
export const checkName = "test";

export type RawRun = Record<string, unknown> & { id: number };
export type RawJob = Record<string, unknown> & { id: number };
export type RawCheckRun = Record<string, unknown> & { id: number };

export function rawPullRequest(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number: prNumber,
    user: { id: 2 },
    head: { sha: headSha, ref: branch, repo: { full_name: repository } },
    base: { ref: "main", repo: { id: repositoryId } },
    draft: true,
    state: "open",
    mergeable: true,
    merged_at: null,
    html_url: `https://github.com/${repository}/pull/${prNumber}`,
    ...over,
  };
}

/** A qualifying workflow run unless overridden. */
export function rawRun(id: number, over: Record<string, unknown> = {}): RawRun {
  return {
    id,
    run_attempt: 1,
    event: "pull_request",
    head_sha: headSha,
    head_branch: branch,
    path: workflowPath,
    head_repository: { id: repositoryId },
    pull_requests: [{ number: prNumber }],
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/${repository}/actions/runs/${id}`,
    ...over,
  };
}

export function rawJob(
  id: number,
  run: { id: number; run_attempt?: number },
  over: Record<string, unknown> = {},
): RawJob {
  return {
    id,
    run_id: run.id,
    run_attempt: run.run_attempt ?? 1,
    name: checkName,
    head_sha: headSha,
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/${repository}/actions/runs/${run.id}/job/${id}`,
    steps: [
      {
        number: 1,
        name: "Set up job",
        status: "completed",
        conclusion: "success",
      },
    ],
    ...over,
  };
}

/** The check run GitHub Actions creates for a job (same ID, name and SHA). */
export function rawCheckRun(
  job: RawJob,
  over: Record<string, unknown> = {},
): RawCheckRun {
  return {
    id: job.id,
    name: job.name,
    head_sha: job.head_sha,
    status: job.status,
    conclusion: job.conclusion,
    app: { slug: "github-actions" },
    html_url: `https://github.com/${repository}/runs/${job.id}`,
    ...over,
  };
}

export type RawComment = Record<string, unknown> & { id: number };

export class FakeGitHubApi {
  pull: Record<string, unknown> = rawPullRequest();
  runs: RawRun[] = [];
  /** Jobs per `<run id>/<attempt>`. */
  jobs = new Map<string, RawJob[]>();
  checkRuns: RawCheckRun[] = [];
  /** Workflow files per ref: path to text. */
  workflows = new Map<string, Record<string, string>>();
  /** Extra directory entries per ref (for non-file entries). */
  extraEntries = new Map<string, Record<string, unknown>[]>();
  branchTip = baseTipSha;
  comments: RawComment[] = [];
  /** Log text per job ID; served from a signed https URL. */
  logs = new Map<number, string>();
  logLocation = (jobId: number) =>
    `https://pipelines.example.net/logs/${jobId}?sig=abc`;
  calls: string[] = [];
  /** Respond to the next request whose path includes this text with this status. */
  failures: {
    match: string;
    status: number;
    headers?: Record<string, string>;
    message?: string;
  }[] = [];

  addJobs(run: { id: number; run_attempt?: number }, ...jobs: RawJob[]) {
    const key = `${run.id}/${run.run_attempt ?? 1}`;
    this.jobs.set(key, [...(this.jobs.get(key) ?? []), ...jobs]);
  }

  /** A job and its github-actions check run. */
  addJobWithCheckRun(
    run: { id: number; run_attempt?: number },
    job: RawJob,
  ): RawJob {
    this.addJobs(run, job);
    this.checkRuns.push(rawCheckRun(job));
    return job;
  }

  http: GitHubHttp = async (method, path, body) => {
    if (!isAllowedGitHubRequest(method, path))
      throw new Error(`request outside the allow-list: ${method} ${path}`);
    this.calls.push(`${method} ${path}`);
    const failure = this.failures.findIndex((f) => path.includes(f.match));
    if (failure !== -1) {
      const { status, headers, message } = this.failures.splice(failure, 1)[0]!;
      return respond(status, { message: message ?? "failure" }, headers);
    }
    const url = new URL(`https://api.github.com${path}`);
    const page = Number(url.searchParams.get("page") ?? "1");
    const paged = <T>(items: T[]) => items.slice((page - 1) * 100, page * 100);
    const route = url.pathname.slice(`/repos/${repository}`.length);
    if (!url.pathname.startsWith(`/repos/${repository}/`))
      return respond(404, { message: "Not Found" });

    if (method === "GET" && route === `/pulls/${prNumber}`)
      return respond(200, structuredClone(this.pull));
    if (method === "GET" && route === "/actions/runs") {
      // Deliberately unfiltered: the adapter must not rely on GitHub's
      // head_sha and event filters.
      const runs = this.runs;
      return respond(200, {
        total_count: runs.length,
        workflow_runs: paged(structuredClone(runs)),
      });
    }
    const jobs = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(route);
    if (method === "GET" && jobs) {
      const list = this.jobs.get(`${jobs[1]}/${jobs[2]}`) ?? [];
      return respond(200, {
        total_count: list.length,
        jobs: paged(structuredClone(list)),
      });
    }
    const checks = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(route);
    if (method === "GET" && checks) {
      const list = this.checkRuns.filter((run) => run.head_sha === checks[1]);
      return respond(200, {
        total_count: list.length,
        check_runs: paged(structuredClone(list)),
      });
    }
    const logs = /^\/actions\/jobs\/(\d+)\/logs$/.exec(route);
    if (method === "GET" && logs) {
      const jobId = Number(logs[1]);
      if (!this.logs.has(jobId)) return respond(410, { message: "Gone" });
      return respond(302, undefined, { location: this.logLocation(jobId) });
    }
    const branches = /^\/branches\/(.+)$/.exec(route);
    if (method === "GET" && branches)
      return respond(200, {
        name: decodeURIComponent(branches[1]!),
        commit: { sha: this.branchTip },
      });
    if (method === "GET" && route.startsWith("/contents/")) {
      const ref = url.searchParams.get("ref")!;
      const files = this.workflows.get(ref) ?? {};
      const target = route.slice("/contents/".length);
      if (target === ".github/workflows") {
        if (!this.workflows.has(ref)) return respond(404, {});
        return respond(200, [
          ...Object.keys(files).map((file) => ({
            name: file.split("/").pop(),
            path: file,
            type: "file",
            size: files[file]!.length,
          })),
          ...(this.extraEntries.get(ref) ?? []),
        ]);
      }
      const text = files[target];
      if (text === undefined) return respond(404, {});
      return respond(200, {
        type: "file",
        encoding: "base64",
        path: target,
        content: Buffer.from(text, "utf8").toString("base64"),
      });
    }
    const issueComments = new RegExp(`^/issues/${prNumber}/comments$`);
    if (method === "POST" && issueComments.test(route)) {
      const comment: RawComment = {
        id: 9000 + this.comments.length,
        issue_url: `https://api.github.com/repos/${repository}/issues/${prNumber}`,
        user: { id: 2, login: "machine", type: "User" },
        body: (body as { body: string }).body,
        created_at: "2026-12-02T10:00:00Z",
        updated_at: "2026-12-02T10:00:00Z",
        html_url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${9000 + this.comments.length}`,
      };
      this.comments.push(comment);
      return respond(201, structuredClone(comment));
    }
    if (method === "GET" && issueComments.test(route))
      return respond(200, paged(structuredClone(this.comments)));
    const single = /^\/issues\/comments\/(\d+)$/.exec(route);
    if (method === "GET" && single) {
      const comment = this.comments.find((c) => c.id === Number(single[1]));
      return comment
        ? respond(200, structuredClone(comment))
        : respond(404, { message: "Not Found" });
    }
    throw new Error(`unexpected GitHub call ${method} ${path}`);
  };

  /** The unauthenticated log follow: serves the stored log text. */
  downloads: URL[] = [];
  logDownload: LogDownload = async (url) => {
    this.downloads.push(url);
    const jobId = Number(/\/logs\/(\d+)/.exec(url.pathname)![1]);
    const content = Buffer.from(this.logs.get(jobId) ?? "", "utf8");
    const tail = content.subarray(Math.max(0, content.length - 8192));
    return { status: 200, tail: Buffer.from(tail), bytes: content.length };
  };

  gateway(): GitHubWriteGateway {
    return new GitHubWriteGateway(this.http, this.logDownload);
  }
}

export function respond(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse {
  return {
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body,
  };
}
