import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { defaultPlanningLimits } from "./planning-provider.ts";

/**
 * Minimal target repository configuration (one JSON file per target).
 * Contains paths and identities only: never tokens, keys or secrets.
 */
export type FoundryConfig = {
  repository: string;
  checkout: string;
  base_branch: string;
  state_dir: string;
  planner: {
    provider: "claude-code";
    executable: string;
    auth_method: string;
    timeout_ms: number;
    max_output_bytes: number;
  };
  /** Optional. Without it, SIP approval stays pending (fail closed). */
  approval?: {
    allowed_human_ids: number[];
    attestation_dir: string;
    trusted_keys_file: string;
    /**
     * Optional: the signer identity's private directory. Used only by the
     * preflight to confirm the runtime user cannot read it.
     */
    signer_dir?: string;
  };
  /** Optional. SIP-003 implementation dispatch; without it, `implement` refuses. */
  implementation?: {
    /** Owner-only file holding the machine user's classic `repo` token. */
    write_token_file: string;
    /** The designated machine account (SIP-003 D1); any other token identity is refused. */
    machine_user_id: number;
    machine_user_login: string;
    /** Must be the fixed wrapper path. */
    wrapper: string;
    /** Extra forbidden paths, added to the built-in defaults. */
    forbidden_paths: string[];
    /** Expected implementer budget; must match the wrapper's root config. */
    max_budget_usd: number;
    /** How long to wait for the host-wide sandbox lock. */
    lock_wait_ms: number;
    /**
     * SIP-004 item 1. The checks that must pass on the PR head, each the
     * check-run name of one job in one workflow file. `review` refuses
     * without them.
     */
    required_checks?: RequiredCheckConfig[];
    /** How long `review` waits for pending checks (default 15 minutes). */
    ci_wait_ms?: number;
    /** Stop with exit 5 on failed checks instead of reviewing (default false). */
    pause_on_ci_failure?: boolean;
    /** `review` refuses unless the Oracle is enabled. */
    oracle?: { enabled: boolean };
  };
};

export type RequiredCheckConfig = { name: string; workflow: string };

export const defaultCiWaitMs = 15 * 60_000;
/** A CI wait longer than a day is a configuration mistake. */
const maxCiWaitMs = 24 * 60 * 60_000;
const requiredWorkflowPattern = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;

export const fixedWrapperPath = "/usr/local/libexec/foundry-sandbox";
const implementationKeys = [
  "write_token_file",
  "machine_user_id",
  "machine_user_login",
  "wrapper",
  "forbidden_paths",
  "max_budget_usd",
  "lock_wait_ms",
  "required_checks",
  "ci_wait_ms",
  "pause_on_ci_failure",
  "oracle",
];

/**
 * Runtime approval config must never point at signing material or the
 * signer's GitHub token: those belong to the signer identity only.
 */
const allowedApprovalKeys = [
  "allowed_human_ids",
  "attestation_dir",
  "trusted_keys_file",
  "signer_dir",
];

const forbiddenApprovalKeys = [
  "private_key",
  "private_key_file",
  "signing_key",
  "signing_key_file",
  "key_id",
  "github_token",
  "github_token_file",
  "signer_token",
  "signer_token_file",
  "token",
];

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const branchPattern = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]+$/;

function fail(message: string): never {
  throw new Error(`Invalid Foundry config: ${message}`);
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) fail(`${field} required`);
  return value;
}

function absolute(value: unknown, field: string): string {
  const path = text(value, field);
  if (!isAbsolute(path) || path.split("/").includes("..")) {
    fail(`${field} must be an absolute path without ".."`);
  }
  // Normalise trailing slashes and "." segments so comparisons are reliable.
  return resolve(path);
}

/** True when `child` is `parent` or lies inside it (both already normalised). */
export function isSameOrInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  // Only a whole ".." component leaves the parent; "..foundry" is a child.
  const leaves = rel === ".." || rel.startsWith(`..${sep}`);
  return rel === "" || (!leaves && !isAbsolute(rel));
}

/** Resolve symlinks for the deepest existing ancestor, keeping the rest as written. */
function realPathOf(path: string): string {
  let current = path;
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...rest);
}

function positiveInteger(
  value: unknown,
  fallback: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    fail(`${field} must be a positive integer`);
  }
  return value as number;
}

/** Parse and validate the shape of a config object (no filesystem checks). */
export function parseFoundryConfig(raw: unknown): FoundryConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    fail("object required");
  const data = raw as Record<string, unknown>;
  const repository = text(data.repository, "repository");
  if (
    !repositoryPattern.test(repository) ||
    repository.split("/").some((p) => p === "." || p === "..")
  ) {
    fail("repository must be owner/name");
  }
  const baseBranch = text(data.base_branch, "base_branch");
  if (!branchPattern.test(baseBranch))
    fail("base_branch is not a safe branch name");

  const planner = (data.planner ?? {}) as Record<string, unknown>;
  if (typeof planner !== "object" || Array.isArray(planner))
    fail("planner must be an object");
  if ((planner.provider ?? "claude-code") !== "claude-code") {
    fail('planner.provider must be "claude-code" (the only supported backend)');
  }
  const executable = text(planner.executable ?? "claude", "planner.executable");
  if (/\s/.test(executable))
    fail("planner.executable must not contain whitespace");

  const config: FoundryConfig = {
    repository,
    checkout: absolute(data.checkout, "checkout"),
    base_branch: baseBranch,
    state_dir: absolute(data.state_dir, "state_dir"),
    planner: {
      provider: "claude-code",
      executable,
      auth_method: text(
        planner.auth_method ?? "claude.ai",
        "planner.auth_method",
      ),
      timeout_ms: positiveInteger(
        planner.timeout_ms,
        defaultPlanningLimits.timeoutMs,
        "planner.timeout_ms",
      ),
      max_output_bytes: positiveInteger(
        planner.max_output_bytes,
        defaultPlanningLimits.maxOutputBytes,
        "planner.max_output_bytes",
      ),
    },
  };

  if (data.approval !== undefined) {
    const approval = data.approval as Record<string, unknown>;
    if (!approval || typeof approval !== "object" || Array.isArray(approval)) {
      fail("approval must be an object");
    }
    const forbidden = Object.keys(approval).filter((key) =>
      forbiddenApprovalKeys.includes(key),
    );
    if (forbidden.length > 0) {
      fail(
        `approval must not reference signing keys or signer tokens (${forbidden.join(", ")}); they belong to the signer identity only`,
      );
    }
    const unknown = Object.keys(approval).filter(
      (key) => !allowedApprovalKeys.includes(key),
    );
    if (unknown.length > 0) {
      fail(
        `approval has unsupported keys (${unknown.join(", ")}); allowed: ${allowedApprovalKeys.join(", ")}`,
      );
    }
    const ids = approval.allowed_human_ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every((id) => Number.isSafeInteger(id) && (id as number) > 0)
    ) {
      fail("approval.allowed_human_ids must list numeric GitHub user IDs");
    }
    config.approval = {
      allowed_human_ids: ids as number[],
      attestation_dir: absolute(
        approval.attestation_dir,
        "approval.attestation_dir",
      ),
      trusted_keys_file: absolute(
        approval.trusted_keys_file,
        "approval.trusted_keys_file",
      ),
    };
    if (approval.signer_dir !== undefined) {
      config.approval.signer_dir = absolute(
        approval.signer_dir,
        "approval.signer_dir",
      );
    }
  }
  if (data.checks !== undefined) {
    fail(
      "checks are not configured here; they live in the root-owned /etc/foundry/checks/<owner>__<repo>.json",
    );
  }
  if (data.implementation !== undefined) {
    config.implementation = parseImplementation(data.implementation);
  }
  if (isSameOrInside(config.state_dir, config.checkout)) {
    fail("state_dir must be outside the target checkout");
  }
  return config;
}

function parseImplementation(
  raw: unknown,
): NonNullable<FoundryConfig["implementation"]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    fail("implementation must be an object");
  const data = raw as Record<string, unknown>;
  if (data.checks !== undefined || data.check_commands !== undefined) {
    fail(
      "implementation checks are not accepted from user config (no shell strings); use the root-owned checks file",
    );
  }
  const unknown = Object.keys(data).filter(
    (key) => !implementationKeys.includes(key),
  );
  if (unknown.length > 0) {
    fail(
      `implementation has unsupported keys (${unknown.join(", ")}); allowed: ${implementationKeys.join(", ")}`,
    );
  }
  const wrapper = text(
    data.wrapper ?? fixedWrapperPath,
    "implementation.wrapper",
  );
  if (wrapper !== fixedWrapperPath)
    fail(`implementation.wrapper must be ${fixedWrapperPath}`);
  const forbidden = data.forbidden_paths ?? [];
  if (
    !Array.isArray(forbidden) ||
    !forbidden.every(
      (item) =>
        typeof item === "string" &&
        item.trim() !== "" &&
        !item.startsWith("/") &&
        !item.split("/").includes(".."),
    )
  ) {
    fail("implementation.forbidden_paths must list relative paths");
  }
  const budget = data.max_budget_usd;
  if (
    typeof budget !== "number" ||
    !Number.isFinite(budget) ||
    budget <= 0 ||
    budget > 100
  ) {
    fail(
      "implementation.max_budget_usd must be a number above 0 and at most 100",
    );
  }
  const machineUserId = data.machine_user_id;
  if (!Number.isSafeInteger(machineUserId) || (machineUserId as number) <= 0)
    fail(
      "implementation.machine_user_id must be the machine account's numeric GitHub user ID",
    );
  const machineUserLogin = data.machine_user_login;
  if (
    typeof machineUserLogin !== "string" ||
    !/^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(
      machineUserLogin,
    )
  )
    fail(
      "implementation.machine_user_login must be the machine account's GitHub login",
    );
  const implementation: NonNullable<FoundryConfig["implementation"]> = {
    write_token_file: absolute(
      data.write_token_file,
      "implementation.write_token_file",
    ),
    machine_user_id: machineUserId as number,
    machine_user_login: machineUserLogin,
    wrapper,
    forbidden_paths: forbidden as string[],
    max_budget_usd: budget,
    lock_wait_ms: positiveInteger(
      data.lock_wait_ms,
      10 * 60_000,
      "implementation.lock_wait_ms",
    ),
  };
  // SIP-004 keys are optional here, so SIP-003 configs still parse; `review`
  // refuses without required_checks and an enabled Oracle.
  if (data.required_checks !== undefined)
    implementation.required_checks = parseRequiredChecks(data.required_checks);
  if (data.ci_wait_ms !== undefined) {
    const wait = positiveInteger(
      data.ci_wait_ms,
      defaultCiWaitMs,
      "implementation.ci_wait_ms",
    );
    if (wait > maxCiWaitMs)
      fail("implementation.ci_wait_ms must be at most 24 hours");
    implementation.ci_wait_ms = wait;
  }
  if (data.pause_on_ci_failure !== undefined) {
    if (typeof data.pause_on_ci_failure !== "boolean")
      fail("implementation.pause_on_ci_failure must be true or false");
    implementation.pause_on_ci_failure = data.pause_on_ci_failure;
  }
  if (data.oracle !== undefined) {
    const oracle = data.oracle as Record<string, unknown>;
    if (
      !oracle ||
      typeof oracle !== "object" ||
      Array.isArray(oracle) ||
      Object.keys(oracle).some((key) => key !== "enabled") ||
      typeof oracle.enabled !== "boolean"
    )
      fail('implementation.oracle must be { "enabled": true|false }');
    implementation.oracle = { enabled: oracle.enabled };
  }
  return implementation;
}

function parseRequiredChecks(raw: unknown): RequiredCheckConfig[] {
  if (!Array.isArray(raw) || raw.length === 0)
    fail("implementation.required_checks must be a non-empty list");
  const checks = raw.map((item): RequiredCheckConfig => {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).some((key) => key !== "name" && key !== "workflow")
    )
      fail(
        'implementation.required_checks entries must be { "name": ..., "workflow": ".github/workflows/<file>" }',
      );
    const { name, workflow } = item as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      name.trim() !== name ||
      name === "" ||
      name.length > 200 ||
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(name)
    )
      fail(
        "implementation.required_checks names must be non-empty check names without surrounding whitespace",
      );
    if (typeof workflow !== "string" || !requiredWorkflowPattern.test(workflow))
      fail(
        "implementation.required_checks workflows must be .github/workflows/<file>.yml or .yaml",
      );
    return { name, workflow };
  });
  const names = checks.map((check) => check.name);
  if (new Set(names).size !== names.length)
    fail("implementation.required_checks names must be unique");
  return checks;
}

/** The SIP-004 review settings with defaults applied, or why `review` must refuse. */
export function reviewSettings(
  implementation: FoundryConfig["implementation"],
): {
  required_checks: RequiredCheckConfig[];
  ci_wait_ms: number;
  pause_on_ci_failure: boolean;
} {
  if (!implementation)
    throw new Error("review requires the implementation configuration");
  if (!implementation.required_checks)
    throw new Error("review requires implementation.required_checks");
  if (implementation.oracle?.enabled !== true)
    throw new Error(
      'review requires implementation.oracle { "enabled": true }',
    );
  return {
    required_checks: implementation.required_checks,
    ci_wait_ms: implementation.ci_wait_ms ?? defaultCiWaitMs,
    pause_on_ci_failure: implementation.pause_on_ci_failure ?? false,
  };
}

export function loadFoundryConfig(path: string): FoundryConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Cannot read Foundry config at ${path}`);
  }
  return parseFoundryConfig(raw);
}

/** Accepts the HTTPS and SSH forms of a GitHub remote for the configured repository. */
export function remoteMatchesRepository(
  remote: string,
  repository: string,
): boolean {
  const trimmed = remote.trim().replace(/\.git$/, "");
  const lower = repository.toLowerCase();
  const match =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(trimmed) ??
    /^git@github\.com:([^/]+\/[^/]+)$/.exec(trimmed) ??
    /^ssh:\/\/git@github\.com\/([^/]+\/[^/]+)$/.exec(trimmed);
  return !!match && match[1]!.toLowerCase() === lower;
}

/**
 * Resolve symlinks and other aliases on both paths and refuse a state
 * directory equal to or inside the checkout. Call before anything is written
 * to state_dir.
 */
export function assertStateOutsideCheckout(
  config: Pick<FoundryConfig, "checkout" | "state_dir">,
): void {
  if (
    isSameOrInside(realPathOf(config.state_dir), realPathOf(config.checkout))
  ) {
    throw new Error("state_dir must be outside the target checkout");
  }
}

/** Validate that the checkout exists, belongs to the repository and has the base branch. */
export function validateCheckout(config: FoundryConfig): void {
  if (
    !existsSync(config.checkout) ||
    !statSync(config.checkout).isDirectory()
  ) {
    throw new Error("Configured checkout does not exist");
  }
  if (!existsSync(join(config.checkout, ".git"))) {
    throw new Error("Configured checkout is not a Git repository");
  }
  assertStateOutsideCheckout(config);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", config.checkout, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
  let remote: string;
  try {
    remote = git("remote", "get-url", "origin");
  } catch {
    throw new Error("Configured checkout has no origin remote");
  }
  if (!remoteMatchesRepository(remote, config.repository)) {
    throw new Error("Checkout origin does not match the configured repository");
  }
  try {
    git("rev-parse", "--verify", "--quiet", `refs/heads/${config.base_branch}`);
  } catch {
    try {
      git(
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/remotes/origin/${config.base_branch}`,
      );
    } catch {
      throw new Error("Configured base branch not found in checkout");
    }
  }
}
