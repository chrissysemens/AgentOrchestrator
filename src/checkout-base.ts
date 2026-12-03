import { execFileSync } from "node:child_process";

/**
 * SIP-005 K1: the planner reads the configured checkout's working tree, so
 * a run may only start from a clean checkout at the base branch's current
 * tip on GitHub, and keeps planning from that same commit.
 *
 * Kept outside the signer's import closure on purpose: the branch read is a
 * plain read-only GET with the runtime's GITHUB_TOKEN, and every failure is a
 * plain Error (exit 1), never a transient error.
 */

/** The checkout is not where planning needs it; nothing was created. */
export class CheckoutNotAtBaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutNotAtBaseError";
  }
}

export type CheckoutState = { head: string; clean: boolean };

/** The planner's view of the checkout and of the base branch on GitHub. */
export type CheckoutBase = {
  /** The base branch's tip on GitHub (40-hex). */
  baseTip(): Promise<string>;
  /** The checkout's HEAD and whether it has no changes or untracked files. */
  state(): CheckoutState;
};

const sha1 = /^[0-9a-f]{40}$/;

/** Read the tip of `branch` in `repository` with a read-only GET. */
export async function readBaseTip(
  repository: string,
  branch: string,
  options: { token?: string; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const [owner, repo] = repository.split("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/branches/${encodeURIComponent(branch)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "agent-foundry-read-only-base-tip",
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error(
      `Could not reach GitHub to read the tip of ${branch}; nothing was started. Check the network and run the command again`,
    );
  }
  if (!response.ok) {
    const limited =
      response.status === 429 ||
      (response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") === "0");
    throw new Error(
      response.status === 404
        ? `GitHub has no branch ${branch} in ${repository} visible to GITHUB_TOKEN; nothing was started. Check base_branch, and that the runtime read token covers the repository (docs/ONBOARDING.md B5)`
        : limited
          ? `GitHub rate-limited the read of the tip of ${branch} (HTTP ${response.status}); nothing was started. Run the command again later`
          : response.status === 401 || response.status === 403
            ? `GitHub refused GITHUB_TOKEN when reading the tip of ${branch} (HTTP ${response.status}); nothing was started. Check that the runtime read token is valid and covers ${repository} (docs/ONBOARDING.md B5)`
            : `GitHub could not read the tip of ${branch} (HTTP ${response.status}); nothing was started. Run the command again later`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("GitHub returned an unreadable branch response");
  }
  const sha = (body as { commit?: { sha?: unknown } } | null)?.commit?.sha;
  if (typeof sha !== "string" || !sha1.test(sha))
    throw new Error("GitHub returned a branch without a valid commit SHA");
  return sha;
}

/** HEAD and cleanliness of a local checkout. Never touches the network. */
export function readCheckoutState(checkout: string): CheckoutState {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "core.fsmonitor=false", "-C", checkout, ...args],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      },
    );
  let head: string;
  let status: string;
  try {
    head = git("rev-parse", "--verify", "HEAD^{commit}").trim();
    status = git("status", "--porcelain", "--untracked-files=all");
  } catch {
    throw new Error("Could not read the checkout's HEAD and status");
  }
  return { head, clean: status.length === 0 };
}

/** Quote a value for a POSIX shell command shown to the operator. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The documented way to put the checkout at the base tip: fetch with the
 * read-only token for one command only (docs/ONBOARDING.md B7), then check
 * out the tip. Never a plain fetch, which would need a stored credential.
 */
export function updateCommand(checkout: string, baseBranch: string): string {
  return `fetch with the read-only token for this command only, as in docs/OPERATOR-GUIDE.md step 1 (docs/ONBOARDING.md B7), then run: git -C ${shellQuote(checkout)} checkout --detach ${shellQuote(`origin/${baseBranch}`)}`;
}

/**
 * Refuse unless the checkout is clean and at `expected`. `what` names the
 * expectation for the message.
 */
export function assertCheckoutAt(
  state: CheckoutState,
  expected: string,
  what: string,
  hint: string,
): void {
  if (state.head !== expected)
    throw new CheckoutNotAtBaseError(
      `The checkout is at ${state.head}, not ${what} ${expected}. ${hint}`,
    );
  if (!state.clean)
    throw new CheckoutNotAtBaseError(
      `The checkout has uncommitted changes or untracked files; the planner would read them. Clean it (git status) and run the command again. ${hint}`,
    );
}
