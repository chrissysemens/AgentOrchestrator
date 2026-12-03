/**
 * The machine user's narrow GitHub path. SIP-003: identity and scope
 * preflight, pull request lookup by head branch, and draft PR creation.
 * SIP-004 item 7 adds the read-only CI evidence and workflow audit endpoints,
 * the job-log redirect, and PR comments (post, list, read one). Nothing here
 * merges, edits comments, or touches any other endpoint.
 */

export type HttpResponse = {
  status: number;
  headers: { get(name: string): string | null };
  body: unknown;
};

export type GitHubHttp = (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) => Promise<HttpResponse>;

/**
 * GitHub 5xx, 429, a rate-limit 403, or a network error (including one while
 * reading a response): the run stops with exit 4.
 */
export class GitHubTransientError extends Error {}
/** Any other GitHub refusal; `status` is the HTTP status when there was one. */
export class GitHubWriteError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
/** A job log larger than the download limit: definite, never transient. */
export class GitHubLogTooLargeError extends GitHubWriteError {}
/** A paginated list longer than the page cap allows. */
export class GitHubPageLimitError extends GitHubWriteError {}

const repo = String.raw`^/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+`;
const id = "[1-9][0-9]{0,19}";
const sha = "[0-9a-f]{40}";
const page = "per_page=100&page=[1-9][0-9]{0,2}";
/** The `since` filter: a UTC timestamp to the second, nothing else. */
const isoSecond = "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z";
const isoSecondPattern = new RegExp(`^${isoSecond}$`);

function route(pattern: string): RegExp {
  return new RegExp(`${repo}${pattern}$`);
}

/**
 * Every method and path this gateway may send (SIP-003, and SIP-004 item 7).
 * Anything else is refused before a request is made.
 */
const allowedRequests: readonly { method: "GET" | "POST"; path: RegExp }[] = [
  { method: "GET", path: /^\/user$/ },
  // SIP-003
  { method: "GET", path: route(String.raw`/pulls\?[A-Za-z0-9_.=&%:/-]*`) },
  { method: "POST", path: route("/pulls") },
  { method: "GET", path: route("/rules/branches/[A-Za-z0-9._%-]+") },
  // SIP-004 item 7
  { method: "GET", path: route(`/pulls/${id}`) },
  {
    method: "GET",
    path: route(
      String.raw`/contents/\.github/workflows(/[A-Za-z0-9_.-]+)?\?ref=${sha}`,
    ),
  },
  { method: "GET", path: route("/branches/[A-Za-z0-9._%-]+") },
  {
    method: "GET",
    path: route(
      String.raw`/actions/runs\?head_sha=${sha}&event=pull_request&${page}`,
    ),
  },
  {
    method: "GET",
    path: route(String.raw`/actions/runs/${id}/attempts/${id}/jobs\?${page}`),
  },
  {
    method: "GET",
    path: route(String.raw`/commits/${sha}/check-runs\?filter=all&${page}`),
  },
  { method: "GET", path: route(`/actions/jobs/${id}/logs`) },
  { method: "POST", path: route(`/issues/${id}/comments`) },
  { method: "GET", path: route(String.raw`/issues/${id}/comments\?${page}`) },
  {
    method: "GET",
    path: route(String.raw`/issues/${id}/comments\?since=${isoSecond}&${page}`),
  },
  { method: "GET", path: route(`/issues/comments/${id}`) },
];

const jobLogsPath = route(`/actions/jobs/${id}/logs`);

/** True when the gateway may send `method path`; nothing else is ever sent. */
export function isAllowedGitHubRequest(method: string, path: string): boolean {
  if (path.includes("..")) return false;
  return allowedRequests.some(
    (allowed) => allowed.method === method && allowed.path.test(path),
  );
}

/** Fetch-based transport limited to the endpoints this gateway uses. */
export function createGitHubWriteHttp(token: string): GitHubHttp {
  // eslint-disable-next-line no-control-regex
  if (!token || /[\s\x00-\x1f\x7f]/.test(token))
    throw new Error("Nonempty GitHub token required");
  return async (method, path, body) => {
    if (!isAllowedGitHubRequest(method, path)) {
      throw new Error("Unapproved GitHub write-gateway path");
    }
    let response: Response;
    try {
      response = await fetch(`https://api.github.com${path}`, {
        method,
        // Only the job-log endpoint answers with a redirect, and the gateway
        // follows it itself, without the token. Nothing else may redirect.
        redirect: jobLogsPath.test(path) ? "manual" : "error",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new GitHubTransientError("GitHub could not be reached");
    }
    const text = await readBoundedText(response, maxResponseBytes);
    let parsed: unknown = undefined;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    return { status: response.status, headers: response.headers, body: parsed };
  };
}

/** The most an API response body may hold. */
export const maxResponseBytes = 4 * 1024 * 1024;

/**
 * Read a response body as UTF-8, counting bytes as they stream in and
 * stopping at `limit` instead of buffering the whole body first. A network
 * error or timeout while reading is transient (exit 4); an oversized body is
 * a refusal.
 */
export async function readBoundedText(
  response: Pick<Response, "body" | "headers">,
  limit: number,
): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new GitHubWriteError("GitHub response too large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => undefined);
        throw new GitHubWriteError("GitHub response too large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof GitHubWriteError) throw error;
    throw new GitHubTransientError("The GitHub response could not be read");
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The last bytes of a downloaded job log; `bytes` is the full length read. */
export type LogDownloadResult = { status: number; tail: Buffer; bytes: number };

/**
 * An unauthenticated HTTPS GET of a signed job-log URL. It never carries a
 * token and never follows a redirect.
 */
export type LogDownload = (url: URL) => Promise<LogDownloadResult>;

/** SIP-004 item 2: a failed job's log tail is at most 8 KB. */
export const logTailBytes = 8 * 1024;
/** The most the log follow reads before it gives up. */
export const maxLogBytes = 64 * 1024 * 1024;

/** Refuse anything but a plain `https` URL on the default port, without credentials. */
export function signedLogUrl(location: string): URL {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    throw new GitHubWriteError("Job log redirect is not a URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hostname === ""
  ) {
    throw new GitHubWriteError("Job log redirect must be a plain https URL");
  }
  return url;
}

/**
 * The smallest transport for the log follow: one GET with no credentials and
 * no redirects, reading at most `maxBytes` and keeping only the last
 * `tailBytes`. Network errors are transient (exit 4).
 */
export function createLogDownload(
  options: { tailBytes?: number; maxBytes?: number; timeoutMs?: number } = {},
): LogDownload {
  const tailBytes = options.tailBytes ?? logTailBytes;
  const maxBytes = options.maxBytes ?? maxLogBytes;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return async (url) => {
    signedLogUrl(url.href);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GitHubTransientError("The job log could not be reached");
    }
    let tail = Buffer.alloc(0);
    let bytes = 0;
    // The status decides first: an error page is never read as a log.
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, tail, bytes };
    }
    if (!response.body) return { status: response.status, tail, bytes };
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new GitHubLogTooLargeError("Job log exceeds the size limit");
        }
        tail = Buffer.concat([tail, value]);
        if (tail.length > tailBytes)
          tail = tail.subarray(tail.length - tailBytes);
      }
    } catch (error) {
      if (error instanceof GitHubWriteError) throw error;
      throw new GitHubTransientError("The job log download failed");
    }
    return { status: response.status, tail: Buffer.from(tail), bytes };
  };
}

export type TokenIdentity = { id: number; login: string; scopes: string[] };

export type PullRequestSummary = {
  number: number;
  author_id: number;
  head_sha: string;
  head_repository: string;
  head_ref: string;
  /** The branch the PR merges into. */
  base_ref: string;
  draft: boolean;
  state: string;
  /** True when the PR was merged (state is then "closed"). */
  merged: boolean;
  url: string;
};

/** `GET /repos/{r}/pulls/{n}`: the summary plus what SIP-004 reads. */
export type PullRequestDetail = PullRequestSummary & {
  /** null while GitHub is still computing it. */
  mergeable: boolean | null;
  merged_at: string | null;
  /** The base repository's ID, compared with `head_repository.id` of runs. */
  base_repo_id: number;
};

/** One entry of a contents directory listing. */
export type ContentEntry = {
  name: string;
  path: string;
  type: string;
  size: number;
};

/** A workflow run from `GET /repos/{r}/actions/runs`. */
export type WorkflowRun = {
  id: number;
  run_attempt: number;
  event: string;
  head_sha: string;
  head_branch: string;
  /** The workflow file, for example `.github/workflows/ci.yml`. */
  path: string;
  head_repository_id: number | null;
  pull_request_numbers: number[];
  status: string;
  conclusion: string | null;
  html_url: string;
};

export type WorkflowJobStep = {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
};

/** A job of one run attempt; its `id` is also its check run's ID. */
export type WorkflowJob = {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  steps: WorkflowJobStep[];
};

/** A check run from `GET /repos/{r}/commits/{sha}/check-runs`. */
export type CheckRun = {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  /** null when the check run has no app. */
  app_slug: string | null;
  html_url: string;
};

export type IssueComment = {
  id: number;
  /** The API URL of the issue or PR the comment is on. */
  issue_url: string;
  author_id: number;
  author_login: string;
  /** "User", "Bot", and so on. */
  author_type: string;
  body: string;
  created_at: string;
  updated_at: string;
  html_url: string;
};

const shaPattern = /^[0-9a-f]{40}$/;
const maxPages = 10;

function positiveId(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0)
    throw new GitHubWriteError(`${what} must be a positive integer`);
  return value as number;
}

function commitSha(value: unknown, what: string): string {
  if (typeof value !== "string" || !shaPattern.test(value))
    throw new GitHubWriteError(`${what} must be a 40-hex commit SHA`);
  return value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function workflowRun(raw: unknown): WorkflowRun {
  const run = record(raw);
  const headRepository = record(run.head_repository);
  const pulls = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  return {
    id: positiveId(run.id, "Workflow run ID"),
    run_attempt: positiveId(run.run_attempt, "Workflow run attempt"),
    event: String(run.event ?? ""),
    head_sha: String(run.head_sha ?? ""),
    head_branch: String(run.head_branch ?? ""),
    path: String(run.path ?? ""),
    head_repository_id: Number.isSafeInteger(headRepository.id)
      ? (headRepository.id as number)
      : null,
    pull_request_numbers: pulls
      .map((pull) => record(pull).number)
      .filter((number): number is number => Number.isSafeInteger(number)),
    status: String(run.status ?? ""),
    conclusion: optionalText(run.conclusion),
    html_url: String(run.html_url ?? ""),
  };
}

function workflowJob(raw: unknown): WorkflowJob {
  const job = record(raw);
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return {
    id: positiveId(job.id, "Job ID"),
    run_id: positiveId(job.run_id, "Job run ID"),
    run_attempt: positiveId(job.run_attempt, "Job run attempt"),
    name: String(job.name ?? ""),
    head_sha: String(job.head_sha ?? ""),
    status: String(job.status ?? ""),
    conclusion: optionalText(job.conclusion),
    html_url: String(job.html_url ?? ""),
    steps: steps.map((raw) => {
      const step = record(raw);
      return {
        number: Number(step.number),
        name: String(step.name ?? ""),
        status: String(step.status ?? ""),
        conclusion: optionalText(step.conclusion),
      };
    }),
  };
}

function checkRun(raw: unknown): CheckRun {
  const run = record(raw);
  const app = record(run.app);
  return {
    id: positiveId(run.id, "Check run ID"),
    name: String(run.name ?? ""),
    head_sha: String(run.head_sha ?? ""),
    status: String(run.status ?? ""),
    conclusion: optionalText(run.conclusion),
    app_slug: optionalText(app.slug),
    html_url: String(run.html_url ?? ""),
  };
}

function issueComment(raw: unknown): IssueComment {
  const comment = record(raw);
  const user = record(comment.user);
  return {
    id: positiveId(comment.id, "Comment ID"),
    issue_url: String(comment.issue_url ?? ""),
    author_id: positiveId(user.id, "Comment author ID"),
    author_login: String(user.login ?? ""),
    author_type: String(user.type ?? ""),
    body: typeof comment.body === "string" ? comment.body : "",
    created_at: String(comment.created_at ?? ""),
    updated_at: String(comment.updated_at ?? ""),
    html_url: String(comment.html_url ?? ""),
  };
}

/**
 * A 403 that is GitHub's rate limit rather than a permission refusal: no
 * requests left, a `retry-after`, or a message that says so.
 */
export function isRateLimited(response: HttpResponse): boolean {
  if (response.status !== 403) return false;
  if (response.headers.get("x-ratelimit-remaining")?.trim() === "0")
    return true;
  if (response.headers.get("retry-after") !== null) return true;
  const message = record(response.body).message;
  return typeof message === "string" && /rate limit/i.test(message);
}

function check(response: HttpResponse, what: string): void {
  if (
    response.status >= 500 ||
    response.status === 429 ||
    isRateLimited(response)
  )
    throw new GitHubTransientError(`${what}: GitHub HTTP ${response.status}`);
  if (response.status < 200 || response.status >= 300)
    throw new GitHubWriteError(
      `${what}: GitHub HTTP ${response.status}`,
      response.status,
    );
}

function summary(raw: unknown): PullRequestSummary {
  const pr = raw as Record<string, unknown>;
  const user = pr.user as Record<string, unknown> | null;
  const head = pr.head as Record<string, unknown>;
  const repo = head?.repo as Record<string, unknown> | null;
  const base = pr.base as Record<string, unknown> | null;
  return {
    number: Number(pr.number),
    author_id: Number(user?.id),
    head_sha: String(head?.sha ?? ""),
    head_repository: String(repo?.full_name ?? ""),
    head_ref: String(head?.ref ?? ""),
    base_ref: String(base?.ref ?? ""),
    draft: pr.draft === true,
    state: String(pr.state ?? ""),
    merged: typeof pr.merged_at === "string" && pr.merged_at !== "",
    url: String(pr.html_url ?? ""),
  };
}

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const workflowFilePattern = /^\.github\/workflows\/[A-Za-z0-9_.-]+$/;

function assertRepository(repository: string): void {
  if (
    !repositoryPattern.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..")
  )
    throw new GitHubWriteError("Repository must be owner/name");
}

function assertPositiveId(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new GitHubWriteError(`${what} must be a positive integer`);
}

function assertSha(value: string, what: string): void {
  if (!shaPattern.test(value))
    throw new GitHubWriteError(`${what} must be a 40-hex commit SHA`);
}

export class GitHubWriteGateway {
  /**
   * `logDownload` is the unauthenticated transport for the job-log redirect;
   * without it, `jobLogTail` refuses.
   */
  constructor(
    private readonly http: GitHubHttp,
    private readonly logDownload?: LogDownload,
  ) {}

  /**
   * Collect up to `maxPages` pages of 100; more than that is refused. Where
   * the endpoint reports `total_count`, paging continues until that many
   * items were collected, not merely until a short page.
   */
  private async paginated(
    what: string,
    pathFor: (page: number) => string,
    items: (body: unknown) => unknown,
    totalCount?: (body: unknown) => unknown,
  ): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const response = await this.http("GET", pathFor(page));
      check(response, what);
      const list = items(response.body);
      if (!Array.isArray(list))
        throw new GitHubWriteError(`${what} returned no list`);
      all.push(...list);
      const total = totalCount?.(response.body);
      const known = Number.isSafeInteger(total) && (total as number) >= 0;
      if (known && all.length >= (total as number)) return all;
      if (list.length === 0) {
        if (known)
          throw new GitHubTransientError(
            `${what} returned ${all.length} of its ${total as number} results`,
          );
        return all;
      }
      if (!known && list.length < 100) return all;
    }
    throw new GitHubPageLimitError(
      `${what} returned more than ${maxPages * 100} results`,
    );
  }

  /** `GET /repos/{r}/pulls/{n}`, with `mergeable`, `merged_at` and `base.repo.id`. */
  async pullRequest(
    repository: string,
    number: number,
  ): Promise<PullRequestDetail> {
    assertRepository(repository);
    assertPositiveId(number, "Pull request number");
    const response = await this.http(
      "GET",
      `/repos/${repository}/pulls/${number}`,
    );
    check(response, "Pull request read");
    const pr = record(response.body);
    const mergeable = pr.mergeable;
    return {
      ...summary(pr),
      mergeable: typeof mergeable === "boolean" ? mergeable : null,
      merged_at: optionalText(pr.merged_at),
      base_repo_id: positiveId(
        record(record(pr.base).repo).id,
        "Pull request base repository ID",
      ),
    };
  }

  /**
   * `GET /repos/{r}/contents/.github/workflows?ref=<sha>`. A missing
   * directory is an empty list.
   */
  async workflowDirectory(
    repository: string,
    ref: string,
  ): Promise<ContentEntry[]> {
    assertRepository(repository);
    assertSha(ref, "Workflow ref");
    const response = await this.http(
      "GET",
      `/repos/${repository}/contents/.github/workflows?ref=${ref}`,
    );
    if (response.status === 404) return [];
    check(response, "Workflow directory read");
    if (!Array.isArray(response.body))
      throw new GitHubWriteError("Workflow directory read returned no list");
    return response.body.map((raw) => {
      const entry = record(raw);
      return {
        name: String(entry.name ?? ""),
        path: String(entry.path ?? ""),
        type: String(entry.type ?? ""),
        size: Number(entry.size ?? 0),
      };
    });
  }

  /** `GET /repos/{r}/contents/.github/workflows/<file>?ref=<sha>`, decoded. */
  async workflowFile(
    repository: string,
    path: string,
    ref: string,
  ): Promise<string> {
    assertRepository(repository);
    assertSha(ref, "Workflow ref");
    if (!workflowFilePattern.test(path) || path.includes(".."))
      throw new GitHubWriteError(
        "Workflow path must be .github/workflows/<file>",
      );
    const response = await this.http(
      "GET",
      `/repos/${repository}/contents/${path}?ref=${ref}`,
    );
    check(response, "Workflow file read");
    const file = record(response.body);
    if (
      file.type !== "file" ||
      file.encoding !== "base64" ||
      typeof file.content !== "string" ||
      file.path !== path
    )
      throw new GitHubWriteError(`${path} could not be read as a file`);
    return Buffer.from(file.content, "base64").toString("utf8");
  }

  /** `GET /repos/{r}/branches/{branch}`: the branch tip SHA. */
  async branchHead(repository: string, branch: string): Promise<string> {
    assertRepository(repository);
    if (!branch || branch.includes(".."))
      throw new GitHubWriteError("Branch name required");
    const response = await this.http(
      "GET",
      `/repos/${repository}/branches/${encodeURIComponent(branch)}`,
    );
    check(response, "Branch read");
    return commitSha(record(record(response.body).commit).sha, "Branch tip");
  }

  /** `GET /repos/{r}/actions/runs?head_sha=<sha>&event=pull_request`, every page. */
  async pullRequestWorkflowRuns(
    repository: string,
    headSha: string,
  ): Promise<WorkflowRun[]> {
    assertRepository(repository);
    assertSha(headSha, "Head SHA");
    const runs = await this.paginated(
      "Workflow run list",
      (page) =>
        `/repos/${repository}/actions/runs?head_sha=${headSha}&event=pull_request&per_page=100&page=${page}`,
      (body) => record(body).workflow_runs,
      (body) => record(body).total_count,
    );
    return runs.map(workflowRun);
  }

  /** `GET /repos/{r}/actions/runs/{id}/attempts/{n}/jobs`, every page. */
  async attemptJobs(
    repository: string,
    runId: number,
    attempt: number,
  ): Promise<WorkflowJob[]> {
    assertRepository(repository);
    assertPositiveId(runId, "Workflow run ID");
    assertPositiveId(attempt, "Run attempt");
    const jobs = await this.paginated(
      "Run attempt job list",
      (page) =>
        `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      (body) => record(body).jobs,
      (body) => record(body).total_count,
    );
    return jobs.map(workflowJob);
  }

  /** `GET /repos/{r}/commits/{sha}/check-runs`, every page, every attempt. */
  async checkRuns(repository: string, sha: string): Promise<CheckRun[]> {
    assertRepository(repository);
    assertSha(sha, "Commit SHA");
    const runs = await this.paginated(
      "Check run list",
      (page) =>
        `/repos/${repository}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`,
      (body) => record(body).check_runs,
      (body) => record(body).total_count,
    );
    return runs.map(checkRun);
  }

  /**
   * `GET /repos/{r}/actions/jobs/{id}/logs`: the API answers 302 to a signed
   * URL, which is followed here, once, without the token, and only to https.
   * Returns at most the last 8 KB.
   */
  async jobLogTail(
    repository: string,
    jobId: number,
  ): Promise<LogDownloadResult> {
    assertRepository(repository);
    assertPositiveId(jobId, "Job ID");
    if (!this.logDownload)
      throw new GitHubWriteError("No job-log transport configured");
    const response = await this.http(
      "GET",
      `/repos/${repository}/actions/jobs/${jobId}/logs`,
    );
    if (response.status !== 302) {
      check(response, "Job log read");
      throw new GitHubWriteError(
        `Job log read: expected a redirect, got HTTP ${response.status}`,
      );
    }
    const location = response.headers.get("location");
    if (!location) throw new GitHubWriteError("Job log redirect has no URL");
    const result = await this.logDownload(signedLogUrl(location));
    check(
      { status: result.status, headers: response.headers, body: undefined },
      "Job log download",
    );
    return result;
  }

  /** `POST /repos/{r}/issues/{pr}/comments`. */
  async createIssueComment(
    repository: string,
    issue: number,
    body: string,
  ): Promise<IssueComment> {
    assertRepository(repository);
    assertPositiveId(issue, "Issue number");
    const response = await this.http(
      "POST",
      `/repos/${repository}/issues/${issue}/comments`,
      { body },
    );
    check(response, "Comment creation");
    return issueComment(response.body);
  }

  /**
   * `GET /repos/{r}/issues/{pr}/comments`, every page. With `since` (a UTC
   * timestamp to the second, `YYYY-MM-DDTHH:MM:SSZ`), only comments updated
   * at or after it are listed, so an old, busy PR cannot exhaust the pages.
   */
  async issueComments(
    repository: string,
    issue: number,
    options: { since?: string } = {},
  ): Promise<IssueComment[]> {
    assertRepository(repository);
    assertPositiveId(issue, "Issue number");
    const since = options.since;
    if (
      since !== undefined &&
      (!isoSecondPattern.test(since) || Number.isNaN(Date.parse(since)))
    )
      throw new GitHubWriteError(
        "since must be a UTC timestamp like 2026-01-02T03:04:05Z",
      );
    const filter = since === undefined ? "" : `since=${since}&`;
    const comments = await this.paginated(
      "Comment list",
      (page) =>
        `/repos/${repository}/issues/${issue}/comments?${filter}per_page=100&page=${page}`,
      (body) => body,
    );
    return comments.map(issueComment);
  }

  /** `GET /repos/{r}/issues/comments/{id}`; undefined when it does not exist. */
  async issueComment(
    repository: string,
    commentId: number,
  ): Promise<IssueComment | undefined> {
    assertRepository(repository);
    assertPositiveId(commentId, "Comment ID");
    const response = await this.http(
      "GET",
      `/repos/${repository}/issues/comments/${commentId}`,
    );
    if (response.status === 404) return undefined;
    check(response, "Comment read");
    return issueComment(response.body);
  }

  /** `GET /user` and the classic token's `X-OAuth-Scopes` header. */
  async identity(): Promise<TokenIdentity> {
    const response = await this.http("GET", "/user");
    check(response, "Token identity");
    const user = response.body as Record<string, unknown>;
    const scopes = (response.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean);
    if (!Number.isSafeInteger(user?.id))
      throw new GitHubWriteError("Token identity has no numeric user ID");
    return { id: user.id as number, login: String(user.login), scopes };
  }

  /**
   * Every PR (any state) whose head is `<owner>:<branch>`. The caller decides
   * which one counts; GitHub's head filter alone is not trusted.
   */
  async pullRequestsForHead(
    repository: string,
    branch: string,
  ): Promise<PullRequestSummary[]> {
    const owner = repository.split("/")[0]!;
    const head = encodeURIComponent(`${owner}:${branch}`);
    const response = await this.http(
      "GET",
      `/repos/${repository}/pulls?head=${head}&state=all&per_page=100`,
    );
    check(response, "Pull request lookup");
    if (!Array.isArray(response.body))
      throw new GitHubWriteError("Pull request lookup returned no list");
    return response.body.map(summary);
  }

  /** Rule types active on a branch (readable without admin rights). */
  async branchRules(repository: string, branch: string): Promise<string[]> {
    const response = await this.http(
      "GET",
      `/repos/${repository}/rules/branches/${encodeURIComponent(branch)}`,
    );
    check(response, "Branch rules lookup");
    if (!Array.isArray(response.body))
      throw new GitHubWriteError("Branch rules lookup returned no list");
    return response.body.map((rule) =>
      String((rule as { type?: unknown }).type),
    );
  }

  async createDraftPullRequest(
    repository: string,
    input: { head: string; base: string; title: string; body: string },
  ): Promise<PullRequestSummary> {
    const response = await this.http("POST", `/repos/${repository}/pulls`, {
      ...input,
      draft: true,
      maintainer_can_modify: false,
    });
    check(response, "Draft pull request creation");
    return summary(response.body);
  }
}

/**
 * The only PR that counts for a run: opened by the machine user, from the
 * base repository itself, on the exact branch and commit Foundry pushed.
 */
export function matchingPullRequest(
  candidates: readonly PullRequestSummary[],
  expected: {
    repository: string;
    branch: string;
    head_sha: string;
    author_id: number;
  },
): PullRequestSummary | undefined {
  const matches = candidates.filter(
    (pr) =>
      pr.author_id === expected.author_id &&
      pr.head_repository.toLowerCase() === expected.repository.toLowerCase() &&
      pr.head_ref === expected.branch &&
      pr.head_sha === expected.head_sha,
  );
  if (matches.length > 1)
    throw new GitHubWriteError(
      "More than one pull request matches this run; resolve manually",
    );
  return matches[0];
}

/**
 * Why a run's own PR cannot be recorded as its one draft PR, or undefined
 * when it can: it must still be open, still a draft, and target the
 * configured base branch (SIP-003 step 5). `final` is true when the owner
 * cannot restore it for the run (closed or merged), so the run must end.
 */
export function unusablePullRequest(
  pr: PullRequestSummary,
  baseBranch: string,
): { reason: string; final: boolean } | undefined {
  if (pr.merged) return { reason: "was merged", final: true };
  if (pr.state !== "open")
    return { reason: `is ${pr.state || "not open"}`, final: true };
  if (!pr.draft) return { reason: "is no longer a draft", final: false };
  if (pr.base_ref !== baseBranch)
    return {
      reason: `targets ${JSON.stringify(pr.base_ref)} instead of ${JSON.stringify(baseBranch)}`,
      final: false,
    };
  return undefined;
}

/**
 * SIP-003 step 7: the write token must belong to an identity that can never
 * approve, and must carry exactly the classic `repo` scope.
 */
export function assertWriteIdentity(
  identity: TokenIdentity,
  allowedHumanIds: readonly number[],
  machineUser: { id: number; login: string },
): void {
  if (allowedHumanIds.includes(machineUser.id)) {
    throw new Error(
      `implementation.machine_user_id ${machineUser.id} is an approver; the machine account must never approve`,
    );
  }
  if (allowedHumanIds.includes(identity.id)) {
    throw new Error(
      `The write token belongs to approver ${identity.id}; use the machine user's token`,
    );
  }
  // SIP-003 D1: writes use the designated machine account and no other.
  if (
    identity.id !== machineUser.id ||
    identity.login.toLowerCase() !== machineUser.login.toLowerCase()
  ) {
    throw new Error(
      `The write token belongs to ${identity.login} (${identity.id}), not the configured machine account ${machineUser.login} (${machineUser.id})`,
    );
  }
  if (identity.scopes.length !== 1 || identity.scopes[0] !== "repo") {
    throw new Error(
      `The write token's scopes must be exactly "repo" (found: ${identity.scopes.join(", ") || "none"})`,
    );
  }
}
