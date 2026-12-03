import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import {
  defaultPlanningLimits,
  PlanningProviderError,
} from "./planning-provider.ts";
import type {
  PlanningLimits,
  PlanningProvider,
  PlanningRequest,
  PlanningResult,
} from "./planning-provider.ts";

/**
 * Read-only tools for the planner. `--restricted` removes every built-in tool
 * that runs commands or code (and WebFetch) and ignores user, project and
 * local settings files, so a repository cannot widen these permissions.
 * CLI permissions are not an OS security boundary; see the SIP-001 risks.
 */
export const plannerTools = ["Read", "Grep", "Glob"] as const;

export type ClaudeCodePlannerOptions = {
  executable?: string;
  limits?: PlanningLimits;
  /** Extra variables allowed into the subprocess (tests only). */
  extraEnv?: Readonly<Record<string, string>>;
};

/**
 * Non-secret variables the subprocess may inherit. USER and LOGNAME are
 * needed on macOS, where Claude Code reads its login from the Keychain
 * (found during the owner's Mac preflight). CLAUDE_CONFIG_DIR and
 * XDG_CONFIG_HOME locate an existing login; they hold paths, not secrets.
 */
const inheritedVariables = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
] as const;

export function plannerEnvironment(
  source: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of inheritedVariables) {
    const value = source[name];
    if (typeof value === "string") env[name] = value;
  }
  return { ...env, ...extra };
}

/**
 * The prompt is sent on stdin, not as an argument: Linux limits a single
 * argument to 128 KiB, and a bounded planning prompt can exceed that.
 */
export function plannerArguments(outputSchema: object): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(outputSchema),
    "--restricted",
    "--tools",
    plannerTools.join(","),
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--strict-mcp-config",
  ];
}

const authenticationPattern =
  /not logged in|please run \/login|authentication|unauthori[sz]ed|invalid api key|oauth token|401/i;
const usagePattern =
  /usage limit|rate limit|quota|limit reached|429|credit balance/i;

/** Classify an error report without echoing it back. */
function classify(report: string): PlanningProviderError | undefined {
  if (authenticationPattern.test(report)) {
    return new PlanningProviderError(
      "AUTHENTICATION_FAILED",
      "Claude Code is not authenticated with the configured method",
    );
  }
  if (usagePattern.test(report)) {
    return new PlanningProviderError(
      "USAGE_EXHAUSTED",
      "Claude Code usage limit reached; try again later",
    );
  }
  return undefined;
}

/** Parse the `--output-format json` result envelope (Claude Code 2.x). */
export function parseClaudeResult(stdout: string): unknown {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    throw new PlanningProviderError(
      "MALFORMED_RESPONSE",
      "Claude Code returned output that is not JSON",
    );
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new PlanningProviderError(
      "MALFORMED_RESPONSE",
      "Claude Code returned an unexpected result envelope",
    );
  }
  const result = envelope as Record<string, unknown>;
  if (result.type !== "result") {
    throw new PlanningProviderError(
      "MALFORMED_RESPONSE",
      "Claude Code result envelope has the wrong type",
    );
  }
  if (result.is_error === true || result.subtype !== "success") {
    const report = [result.subtype, result.result, result.api_error_status]
      .filter((part) => part !== undefined && part !== null)
      .map(String)
      .join(" ");
    throw (
      classify(report) ??
      new PlanningProviderError(
        "MALFORMED_RESPONSE",
        `Claude Code reported an unsuccessful result (${String(result.subtype)})`,
      )
    );
  }
  if (
    !result.structured_output ||
    typeof result.structured_output !== "object" ||
    Array.isArray(result.structured_output)
  ) {
    throw new PlanningProviderError(
      "MALFORMED_RESPONSE",
      "Claude Code returned no structured output",
    );
  }
  return result.structured_output;
}

/** Claude Code subprocess adapter: one bounded, read-only invocation per call. */
export class ClaudeCodePlanningProvider implements PlanningProvider {
  readonly name = "claude-code";
  private readonly executable: string;
  private readonly limits: PlanningLimits;
  private readonly extraEnv: Readonly<Record<string, string>>;

  constructor(options: ClaudeCodePlannerOptions = {}) {
    this.executable = options.executable ?? "claude";
    this.limits = options.limits ?? defaultPlanningLimits;
    this.extraEnv = options.extraEnv ?? {};
    if (
      !Number.isSafeInteger(this.limits.timeoutMs) ||
      this.limits.timeoutMs <= 0 ||
      !Number.isSafeInteger(this.limits.maxOutputBytes) ||
      this.limits.maxOutputBytes <= 0
    ) {
      throw new Error("Planning limits must be positive integers");
    }
  }

  plan(request: PlanningRequest): Promise<PlanningResult> {
    if (!isAbsolute(request.cwd)) {
      return Promise.reject(
        new Error("Planner working directory must be absolute"),
      );
    }
    if (request.signal?.aborted) {
      return Promise.reject(
        new PlanningProviderError("CANCELLED", "Planning was cancelled"),
      );
    }
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.executable,
        plannerArguments(request.outputSchema),
        {
          cwd: request.cwd,
          env: plannerEnvironment(process.env, this.extraEnv),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      // A closed pipe (the child exited early) surfaces through "close".
      child.stdin.on("error", () => {});
      child.stdin.end(request.prompt, "utf8");
      const stdout: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = "";
      let failure: PlanningProviderError | undefined;
      let settled = false;

      const stop = (error: PlanningProviderError) => {
        if (failure) return;
        failure = error;
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }, 2_000).unref();
      };

      const timer = setTimeout(
        () =>
          stop(
            new PlanningProviderError(
              "TIMEOUT",
              `Claude Code did not finish within ${this.limits.timeoutMs} ms`,
            ),
          ),
        this.limits.timeoutMs,
      );
      const onAbort = () =>
        stop(new PlanningProviderError("CANCELLED", "Planning was cancelled"));
      request.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        outcome();
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > this.limits.maxOutputBytes) {
          stop(
            new PlanningProviderError(
              "OUTPUT_LIMIT",
              `Claude Code output exceeded ${this.limits.maxOutputBytes} bytes`,
            ),
          );
          return;
        }
        stdout.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        // Kept in memory only for classification; never logged or persisted.
        if (stderr.length < 16_384) stderr += chunk.toString("utf8");
      });
      child.on("error", (error: NodeJS.ErrnoException) =>
        finish(() =>
          reject(
            new PlanningProviderError(
              "UNAVAILABLE",
              error.code === "ENOENT"
                ? "Claude Code executable not found"
                : "Claude Code could not be started",
            ),
          ),
        ),
      );
      child.on("close", (code) =>
        finish(() => {
          if (failure) return reject(failure);
          const output = Buffer.concat(stdout).toString("utf8");
          if (code !== 0) {
            return reject(
              classify(`${stderr} ${output}`) ??
                new PlanningProviderError(
                  "NONZERO_EXIT",
                  `Claude Code exited with status ${String(code)}`,
                ),
            );
          }
          try {
            resolve({ output: parseClaudeResult(output), provider: this.name });
          } catch (error) {
            reject(error);
          }
        }),
      );
    });
  }
}
