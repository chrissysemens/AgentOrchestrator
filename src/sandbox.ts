import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";

/**
 * The runtime's only route to the implementer and check users (SIP-003): the
 * root-owned wrapper `foundry-sandbox <mode> <run-id> [<owner>__<repo>]`,
 * run through one sudoers rule. No environment, command or path is ever
 * passed; the wrapper derives everything from its fixed base and root-owned
 * configuration.
 */
export const sandboxWrapperPath = "/usr/local/libexec/foundry-sandbox";

/**
 * Where the wrapper records a credential match (ops/foundry-sandbox,
 * credential_marker). The review base is root-owned 0711, so the runtime can
 * test a known name there but can neither list, create nor remove it.
 */
export const reviewBase = "/var/lib/foundry-sandbox/review";

/** Wrapper exit codes (see ops/foundry-sandbox). */
export const sandboxExit = {
  ok: 0,
  failed: 1,
  usage: 64,
  data: 65,
  internal: 70,
  busy: 75,
  timeout: 124,
  /** `review` only: the Oracle's output contained its own credential. */
  credentialInOutput: 66,
} as const;

export type CheckResult = {
  name: string;
  /** The configured argv, as run (from the root-owned checks file). */
  argv: string[];
  exit: number | null;
  timed_out: boolean;
};

export type CheckReport = {
  passed: boolean;
  results: CheckResult[];
  /** Bounded, wrapper-truncated check output (agent-influenced text). */
  output: string;
};

export type SelftestReport = {
  wrapper_version: string;
  claude_version: string;
  max_budget_usd: number;
  /** Check names per configured repository slug (<owner>__<repo>). */
  checks: Record<string, string[]>;
};

export type ImplementOutcome =
  | { status: "success"; stdout: string }
  /** stdout is whatever the CLI printed, used only to classify the failure. */
  | { status: "failed"; reason: string; stdout?: string };

/**
 * The Oracle's session (SIP-004 `review` mode). `credential` means the
 * wrapper found the Oracle's own login in the output and printed nothing.
 */
export type ReviewOutcome =
  | { status: "success"; stdout: string }
  | { status: "failed"; reason: string; stdout?: string }
  | { status: "credential" };

/** Contention for the host-wide sandbox lock: transient, never charged. */
export class SandboxBusyError extends Error {}
/** Anything else the wrapper refuses or cannot do. */
export class SandboxError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface SandboxPort {
  prepare(runId: string, repoSlug: string, archive: Buffer): Promise<void>;
  implement(runId: string, prompt: string): Promise<ImplementOutcome>;
  check(runId: string): Promise<CheckReport>;
  snapshot(runId: string): Promise<Buffer>;
  cleanup(runId: string): Promise<void>;
  selftest(): Promise<SelftestReport>;
  /** Extract the review copy as foundry-oracle; returns the review digest. */
  prepareReview(
    runId: string,
    repoSlug: string,
    archive: Buffer,
  ): Promise<string>;
  review(runId: string, prompt: string): Promise<ReviewOutcome>;
  cleanupReview(runId: string): Promise<void>;
  /**
   * Whether the wrapper has recorded a credential match for this run (its
   * root-owned marker beside the review roots). Throws if it cannot tell.
   */
  credentialRecorded(runId: string): Promise<boolean>;
}

export const runIdPattern = /^run-[0-9a-f-]{36}$/;
export const repoSlugPattern = /^[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+$/;

export function repoSlug(repository: string): string {
  const slug = repository.replace("/", "__");
  if (!repoSlugPattern.test(slug)) throw new Error("Invalid repository slug");
  return slug;
}

export type Invoke = (
  args: readonly string[],
  input: Buffer | string,
  maxOutputBytes: number,
) => Promise<{ code: number | null; stdout: Buffer; stderr: string }>;

/** `sudo -n <wrapper> ...` with an empty environment apart from PATH. */
export const sudoInvoke: Invoke = (args, input, maxOutputBytes) =>
  new Promise((resolve, reject) => {
    const child = spawn("sudo", ["-n", sandboxWrapperPath, ...args], {
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let overflow = false;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        overflow = true;
        child.kill("SIGTERM");
      } else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("error", reject);
    child.on("close", (code) =>
      overflow
        ? reject(new SandboxError("Sandbox output exceeded its limit", code))
        : resolve({ code, stdout: Buffer.concat(out), stderr }),
    );
  });

function assertRunId(runId: string): void {
  if (!runIdPattern.test(runId)) throw new Error("Invalid run ID");
}

/**
 * The wrapper client. Lock contention is retried up to `lockWaitMs`, then
 * reported as SandboxBusyError (transient).
 */
export class WrapperSandbox implements SandboxPort {
  constructor(
    private readonly invoke: Invoke = sudoInvoke,
    private readonly options: {
      lockWaitMs: number;
      retryDelayMs?: number;
      maxOutputBytes?: number;
      reviewBase?: string;
    } = { lockWaitMs: 10 * 60_000 },
  ) {}

  private async call(
    args: string[],
    input: Buffer | string = "",
    maxOutputBytes = this.options.maxOutputBytes ?? 64 * 1024 * 1024,
  ): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
    const deadline = Date.now() + this.options.lockWaitMs;
    for (;;) {
      const result = await this.invoke(args, input, maxOutputBytes);
      if (result.code !== sandboxExit.busy) return result;
      if (Date.now() >= deadline)
        throw new SandboxBusyError(
          "Another sandbox run holds the host-wide lock; try again later",
        );
      await new Promise((r) =>
        setTimeout(r, this.options.retryDelayMs ?? 5000),
      );
    }
  }

  private fail(mode: string, code: number | null, stderr: string): never {
    const line = stderr
      .split("\n")
      .find((l) => l.startsWith("foundry-sandbox:"));
    throw new SandboxError(
      `Sandbox ${mode} failed (exit ${String(code)})${line ? `: ${line.slice(16).trim().slice(0, 300)}` : ""}`,
      code,
    );
  }

  async prepare(runId: string, slug: string, archive: Buffer): Promise<void> {
    assertRunId(runId);
    if (!repoSlugPattern.test(slug)) throw new Error("Invalid repository slug");
    const r = await this.call(["prepare", runId, slug], archive, 4096);
    if (r.code !== 0) this.fail("prepare", r.code, r.stderr);
  }

  async implement(runId: string, prompt: string): Promise<ImplementOutcome> {
    assertRunId(runId);
    const r = await this.call(["implement", runId], prompt);
    if (r.code === sandboxExit.ok)
      return { status: "success", stdout: r.stdout.toString("utf8") };
    if (r.code === sandboxExit.failed || r.code === sandboxExit.timeout)
      return {
        status: "failed",
        reason:
          r.code === sandboxExit.timeout
            ? "implementer timed out"
            : "implementer exited unsuccessfully",
        stdout: r.stdout.toString("utf8"),
      };
    this.fail("implement", r.code, r.stderr);
  }

  async check(runId: string): Promise<CheckReport> {
    assertRunId(runId);
    const r = await this.call(["check", runId], "", 4 * 1024 * 1024);
    if (r.code !== 0) this.fail("check", r.code, r.stderr);
    return parseCheckReport(r.stdout.toString("utf8"));
  }

  async snapshot(runId: string): Promise<Buffer> {
    assertRunId(runId);
    const r = await this.call(["snapshot", runId]);
    if (r.code !== 0) this.fail("snapshot", r.code, r.stderr);
    return r.stdout;
  }

  async cleanup(runId: string): Promise<void> {
    assertRunId(runId);
    const r = await this.call(["cleanup", runId], "", 4096);
    if (r.code !== 0) this.fail("cleanup", r.code, r.stderr);
  }

  async prepareReview(
    runId: string,
    slug: string,
    archive: Buffer,
  ): Promise<string> {
    assertRunId(runId);
    if (!repoSlugPattern.test(slug)) throw new Error("Invalid repository slug");
    const r = await this.call(["prepare-review", runId, slug], archive, 4096);
    if (r.code !== 0) this.fail("prepare-review", r.code, r.stderr);
    const digest = r.stdout.toString("utf8");
    if (!/^[a-f0-9]{64}\n$/.test(digest))
      throw new SandboxError("Malformed review digest", r.code);
    return digest.slice(0, 64);
  }

  async review(runId: string, prompt: string): Promise<ReviewOutcome> {
    assertRunId(runId);
    const r = await this.call(["review", runId], prompt);
    if (r.code === sandboxExit.ok)
      return { status: "success", stdout: r.stdout.toString("utf8") };
    if (r.code === sandboxExit.credentialInOutput)
      return { status: "credential" };
    if (r.code === sandboxExit.failed || r.code === sandboxExit.timeout)
      return {
        status: "failed",
        reason:
          r.code === sandboxExit.timeout
            ? "Oracle timed out"
            : "Oracle exited unsuccessfully",
        stdout: r.stdout.toString("utf8"),
      };
    this.fail("review", r.code, r.stderr);
  }

  async cleanupReview(runId: string): Promise<void> {
    assertRunId(runId);
    const r = await this.call(["cleanup-review", runId], "", 4096);
    if (r.code !== 0) this.fail("cleanup-review", r.code, r.stderr);
  }

  async credentialRecorded(runId: string): Promise<boolean> {
    assertRunId(runId);
    const marker = `${this.options.reviewBase ?? reviewBase}/${runId}.credential`;
    try {
      await lstat(marker);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new SandboxError(
        `Cannot tell whether the wrapper recorded a credential match (${(error as Error).message})`,
        null,
      );
    }
  }

  async selftest(): Promise<SelftestReport> {
    // selftest takes no lock, so a busy answer is a malfunction, not contention.
    const r = await this.invoke(["selftest"], "", 64 * 1024);
    if (r.code !== 0) this.fail("selftest", r.code, r.stderr);
    const report = JSON.parse(r.stdout.toString("utf8")) as SelftestReport;
    if (
      typeof report.wrapper_version !== "string" ||
      typeof report.max_budget_usd !== "number" ||
      !report.checks ||
      typeof report.checks !== "object" ||
      !Object.values(report.checks).every(
        (names) =>
          Array.isArray(names) && names.every((n) => typeof n === "string"),
      )
    )
      throw new SandboxError("Sandbox selftest report is malformed", r.code);
    return report;
  }
}

export function parseCheckReport(text: string): CheckReport {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (
    !Array.isArray(raw.results) ||
    raw.results.length === 0 ||
    typeof raw.output !== "string"
  )
    throw new SandboxError("Malformed check report", 0);
  const results = raw.results.map((item) => {
    const r = item as Record<string, unknown>;
    if (typeof r.name !== "string")
      throw new SandboxError("Malformed check report", 0);
    return {
      name: r.name,
      argv: Array.isArray(r.argv) ? r.argv.map(String) : [],
      exit: typeof r.exit === "number" ? r.exit : null,
      timed_out: r.timed_out === true,
    };
  });
  return {
    passed: results.every((r) => r.exit === 0 && !r.timed_out),
    results,
    output: raw.output,
  };
}
