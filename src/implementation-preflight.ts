import type { AcceptanceDependencies } from "./acceptance.ts";
import { GitHubCiEvidence, patternSecretScanner } from "./ci-evidence.ts";
import { reviewSettings } from "./foundry-config.ts";
import type { FoundryConfig } from "./foundry-config.ts";
import {
  assertWriteIdentity,
  createGitHubWriteHttp,
  createLogDownload,
  GitHubWriteGateway,
} from "./github-write-gateway.ts";
import type { TokenIdentity } from "./github-write-gateway.ts";
import { HardenedGit } from "./implementation-git.ts";
import type { ImplementationDependencies } from "./implementation-run.ts";
import type { ReviewDependencies } from "./review-run.ts";
import { repoSlug, WrapperSandbox } from "./sandbox.ts";
import type { SandboxPort, SelftestReport } from "./sandbox.ts";
import { readOwnerOnlySecret } from "./sip-approval-capture.ts";

/** Rules the R1 ruleset must contribute on the base branch. */
export const requiredBranchRules = [
  "deletion",
  "non_fast_forward",
  "pull_request",
  "update",
];

export type ImplementationPreflight = {
  identity: TokenIdentity;
  selftest: SelftestReport;
  branchRules: string[];
  checkNames: string[];
};

export type ImplementationPreflightDependencies = {
  readToken(path: string): string;
  gateway(token: string): GitHubWriteGateway;
  sandbox: SandboxPort;
};

export const defaultPreflightDependencies = (
  config: FoundryConfig,
): ImplementationPreflightDependencies => ({
  readToken: (path) => readOwnerOnlySecret(path, "Write token file").trim(),
  gateway: (token) => new GitHubWriteGateway(createGitHubWriteHttp(token)),
  sandbox: new WrapperSandbox(undefined, {
    lockWaitMs: config.implementation?.lock_wait_ms ?? 10 * 60_000,
  }),
});

/**
 * SIP-003 step 7. Every check must pass before `implement` acts:
 * - the write token file is owner-only, the token's identity is the
 *   configured machine account (SIP-003 D1), which can never approve (not in
 *   allowed_human_ids), and its scopes are exactly `repo`
 * - the wrapper and sudoers rule work (`selftest`), the root config's budget
 *   matches, and a checks file exists for this repository
 * - the base branch carries the R1 ruleset rules (the owner confirms the
 *   bypass list, which cannot be read without admin rights)
 */
export async function preflightImplementation(
  config: FoundryConfig,
  deps: ImplementationPreflightDependencies = defaultPreflightDependencies(
    config,
  ),
): Promise<{ report: ImplementationPreflight; token: string }> {
  const implementation = config.implementation;
  if (!implementation)
    throw new Error(
      "Implementation is not configured (no implementation section in the config)",
    );
  if (!config.approval)
    throw new Error("Implementation requires trusted approval verification");
  const token = deps.readToken(implementation.write_token_file);
  if (!token) throw new Error("Write token file is empty");
  const gateway = deps.gateway(token);
  const identity = await gateway.identity();
  assertWriteIdentity(identity, config.approval.allowed_human_ids, {
    id: implementation.machine_user_id,
    login: implementation.machine_user_login,
  });
  const selftest = await deps.sandbox.selftest();
  if (selftest.max_budget_usd !== implementation.max_budget_usd) {
    throw new Error(
      `The wrapper's budget (${selftest.max_budget_usd} USD) differs from implementation.max_budget_usd (${implementation.max_budget_usd})`,
    );
  }
  const checkNames = selftest.checks[repoSlug(config.repository)];
  if (!checkNames || checkNames.length === 0) {
    throw new Error(
      `No checks file for ${config.repository} in the wrapper's configuration`,
    );
  }
  const branchRules = await gateway.branchRules(
    config.repository,
    config.base_branch,
  );
  const missing = requiredBranchRules.filter(
    (rule) => !branchRules.includes(rule),
  );
  if (missing.length > 0) {
    throw new Error(
      `The base branch ruleset is missing: ${missing.join(", ")} (see docs/IMPLEMENTATION-OPERATIONS.md, R1)`,
    );
  }
  return {
    report: { identity, selftest, branchRules, checkNames },
    token,
  };
}

/** Assemble the dispatch dependencies after a successful preflight. */
export function implementationDependencies(
  config: FoundryConfig,
  preflight: ImplementationPreflight,
  token: string,
  readToken: string | undefined,
  deps: ImplementationPreflightDependencies,
): ImplementationDependencies {
  return {
    sandbox: deps.sandbox,
    github: deps.gateway(token),
    git: new HardenedGit(config.checkout),
    writeToken: token,
    machineUser: { id: preflight.identity.id, login: preflight.identity.login },
    runtimeSecrets: [token, ...(readToken ? [readToken] : [])],
    forbiddenPaths: config.implementation?.forbidden_paths ?? [],
    checkNames: preflight.checkNames,
  };
}

/**
 * SIP-004: the `review` dependencies. The gateway also follows job-log
 * redirects (without the token), and CI log tails are scanned for the
 * runtime's own secrets and the fixed patterns.
 */
export function reviewDependencies(
  config: FoundryConfig,
  preflight: ImplementationPreflight,
  token: string,
  readToken: string | undefined,
  deps: ImplementationPreflightDependencies,
): ReviewDependencies {
  const settings = reviewSettings(config.implementation);
  const base = implementationDependencies(
    config,
    preflight,
    token,
    readToken,
    deps,
  );
  const github = new GitHubWriteGateway(
    createGitHubWriteHttp(token),
    createLogDownload(),
  );
  return {
    ...base,
    github,
    ci: new GitHubCiEvidence(github, patternSecretScanner(base.runtimeSecrets)),
    settings,
  };
}

/**
 * SIP-004: what `accept` needs. Only the write identity is checked (no
 * sandbox is used); it must be the configured machine account.
 */
export async function acceptanceDependencies(
  config: FoundryConfig,
  deps: ImplementationPreflightDependencies = defaultPreflightDependencies(
    config,
  ),
): Promise<AcceptanceDependencies> {
  const implementation = config.implementation;
  if (!implementation || !config.approval)
    throw new Error(
      "accept requires the implementation and approval configuration",
    );
  const token = deps.readToken(implementation.write_token_file);
  if (!token) throw new Error("Write token file is empty");
  const github = deps.gateway(token);
  const identity = await github.identity();
  assertWriteIdentity(identity, config.approval.allowed_human_ids, {
    id: implementation.machine_user_id,
    login: implementation.machine_user_login,
  });
  return {
    github,
    machineUser: { id: identity.id, login: identity.login },
    runtimeTokenId: identity.id,
    allowedHumanIds: config.approval.allowed_human_ids,
  };
}
