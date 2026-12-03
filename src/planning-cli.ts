import { fetchIssue } from "../scripts/github-issue-intake.mjs";
import { configureApprovalVerification } from "./approval-config.ts";
import { preflightApproval } from "./approval-preflight.ts";
import type { ApprovalPreflight } from "./approval-preflight.ts";
import { ClaudeCodePlanningProvider } from "./claude-code-planner.ts";
import { preflightClaudeCode } from "./claude-code-preflight.ts";
import {
  loadFoundryConfig,
  reviewSettings,
  validateCheckout,
} from "./foundry-config.ts";
import type { FoundryConfig } from "./foundry-config.ts";
import { readBaseTip, readCheckoutState } from "./checkout-base.ts";
import { discoverContext } from "./instruction-discovery.ts";
import { loadGrillMe } from "./planning-prompt.ts";
import { PlanningProviderError } from "./planning-provider.ts";
import {
  ApprovalUnavailableError,
  PlanningRuns,
  RunInterruptedError,
} from "./planning-run.ts";
import type { RunStatus } from "./planning-run.ts";
import { ImplementationStoppedError } from "./implementation-run.ts";
import {
  acceptanceDependencies,
  defaultPreflightDependencies,
  implementationDependencies,
  preflightImplementation,
  reviewDependencies,
} from "./implementation-preflight.ts";
import type { ImplementationPreflight } from "./implementation-preflight.ts";
import { SandboxBusyError } from "./sandbox.ts";
import { GitHubTransientError } from "./github-write-gateway.ts";
import type { GitHubWriteGateway } from "./github-write-gateway.ts";
import { ReviewPausedError } from "./review-run.ts";
import {
  auditRepositoryWorkflows,
  WorkflowAuditError,
} from "./workflow-audit.ts";

export const usage = `Foundry CLI

Planning (SIP-001, Slice 1). Reads foundry.config.json, or the file given with --config:
  npm run cli -- init                      validate config, checkout and Claude Code preflight
  npm run cli -- start <issue-url>         plan a GitHub issue from the configured repository
  npm run cli -- status <run-id>           show state, open questions and SIP (no work done)
  npm run cli -- answer <run-id> <question-id> <answer text>
  npm run cli -- resume <run-id>           continue planning after answers or an interruption
  npm run cli -- approve-sip <run-id> <revision> <sha256> --comment-id <id> --git-sha <sha> --sip-path <path>

Implementation (SIP-003). Needs the implementation config section and the root-owned sandbox wrapper:
  npm run cli -- implement <run-id>        implement an APPROVED SIP in the sandbox, run checks,
                                           push foundry/<run-id> and open one draft PR (resumable)

Review and acceptance (SIP-004). Needs implementation.required_checks and oracle { "enabled": true }:
  npm run cli -- review <run-id> [--reread-ci | --proceed]
                                           read CI, run the independent Oracle, publish its review
                                           and repair on REJECT (up to 3), until ACCEPT or escalation
  npm run cli -- accept <run-id> --comment-id <id>
                                           record your ACCEPT comment on the run's PR (HUMAN_ACCEPTED)
  npm run cli -- accept <run-id> --merged-without-acceptance
                                           end a run whose PR was merged without an ACCEPT comment
  Order: post ACCEPT on the PR, run accept, then merge in GitHub. Foundry never merges.

Exit codes: 0 done (including an escalation, which is reported), 1 refused or stopped until
you act, 2 planner failure, 3 awaiting approval, 4 transient (nothing lost; run the command
again later), 5 required checks failed and the configured pause applies (see review options).

Trusted approval capture is not part of this CLI. It runs only as the signer
identity, through the root-owned wrapper (sudo -u foundry-signer foundry-signer-cli);
see docs/APPROVAL-OPERATIONS.md.

Demonstration (simulated, no real AI or GitHub):
  npm run cli -- demo [database.sqlite]

GITHUB_TOKEN (read-only) is used for issue intake, the base branch tip check before planning, and approval verification. It is never passed to the planner.`;

export const planningCommands = new Set([
  "init",
  "start",
  "status",
  "answer",
  "resume",
  "approve-sip",
  "implement",
  "review",
  "accept",
]);

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--"))
    throw new Error(`${name} needs a value`);
  args.splice(index, 2);
  return value;
}

function flag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

function printStatus(status: RunStatus): void {
  const lines = [
    `Run:   ${status.run.run_id}`,
    `Issue: ${status.run.repository}#${status.run.issue_number} — ${status.title}`,
    `State: ${status.state}`,
  ];
  if (status.planned_base_sha)
    lines.push(`Base:  ${status.planned_base_sha} (the commit planning reads)`);
  if (status.note) lines.push(`Note:  ${status.note}`);
  if (status.pending_questions.length > 0) {
    lines.push("", "Questions awaiting your answer:");
    for (const question of status.pending_questions) {
      lines.push(`  [${question.id}] ${question.question}`);
      if (question.why) lines.push(`      Why it matters: ${question.why}`);
      for (const choice of question.options) lines.push(`      - ${choice}`);
      if (question.recommendation)
        lines.push(`      Recommendation: ${question.recommendation}`);
    }
    lines.push(
      "",
      `Answer with: npm run cli -- answer ${status.run.run_id} <question-id> "<answer>"`,
    );
    lines.push(`Then: npm run cli -- resume ${status.run.run_id}`);
  }
  if (status.sip) {
    lines.push(
      "",
      `SIP revision ${status.sip.revision}`,
      `  File:    ${status.sip.path}`,
      `  SHA-256: ${status.sip.sha256}`,
    );
    if (status.state === "AWAITING_APPROVAL") {
      lines.push(
        "",
        "To approve: commit this exact file to the target repository, then post an explicit approval",
        `comment on issue #${status.run.issue_number} with the line: APPROVE SIP revision <revision> commit <full commit SHA> sha256 <SHA-256>.`,
        "Approval is verified independently (comment author, edits, signed attestation, SIP bytes at",
        "that commit). Nothing is implemented until you run implement on the approved run.",
      );
    }
  }
  if (status.state === "APPROVED")
    lines.push(
      "",
      "SIP approval verified. Implement it with: npm run cli -- implement " +
        status.run.run_id,
    );
  const impl = status.implementation;
  if (impl) {
    lines.push(
      "",
      `Implementation ${impl.implementation_id}`,
      `  Base:     ${impl.base_sha}`,
      `  Round:    ${impl.round} (attempt ${impl.attempt}, restarts ${impl.restarts})`,
    );
    if (impl.code_revision) lines.push(`  Commit:   ${impl.code_revision}`);
    lines.push(`  Pushed:   ${impl.branch_pushed ? "yes" : "no"}`);
    if (impl.pull_request !== undefined)
      lines.push(
        `  Draft PR: #${impl.pull_request} (Oracle review and the owner's merge are still required)`,
      );
    if (impl.escalation_reason)
      lines.push(`  Escalated: ${impl.escalation_reason}`);
    const review = impl.review;
    if (review) {
      lines.push(
        `  CI:       ${review.ci}${review.ci_proceed ? " (proceeding to review)" : ""}`,
        `  Verdict:  ${review.latest_verdict ?? "none yet"}${review.last_review_id ? ` (review ${review.last_review_id})` : ""}`,
        `  Repairs:  ${review.repairs_used} of 3`,
      );
      if (review.accepted_revision)
        lines.push(`  Accepted: ${review.accepted_revision}`);
      if (review.pull_request)
        lines.push(
          `  PR state: ${review.pull_request.state}${review.pull_request.draft ? " (draft)" : ""} at ${review.pull_request.head_sha} (read from GitHub)`,
        );
      if (review.pull_request_note)
        lines.push(`  PR state: ${review.pull_request_note}`);
      for (const warning of review.warnings)
        lines.push(`  WARNING:  ${warning}`);
    }
  }
  console.log(lines.join("\n"));
}

function approvalLine(preflight: ApprovalPreflight): string {
  if (preflight.mode === "not configured") {
    return "not configured: SIPs will stay awaiting approval";
  }
  return preflight.operational
    ? "operational, pilot (local store). Not production-grade: see docs/APPROVAL-OPERATIONS.md"
    : `NOT operational, pilot (local store). SIPs stay awaiting approval:\n            - ${preflight.problems.join("\n            - ")}`;
}

async function implementationLines(
  config: FoundryConfig,
): Promise<{ implement: string; oracle: string }> {
  if (!config.implementation)
    return {
      implement: "not configured: approved SIPs cannot be dispatched",
      oracle: "not configured: needs the implementation section",
    };
  let preflight: { report: ImplementationPreflight; token: string };
  const deps = defaultPreflightDependencies(config);
  try {
    preflight = await preflightImplementation(config, deps);
  } catch (error) {
    const message = `NOT ready: ${error instanceof Error ? error.message : "preflight failed"}`;
    return { implement: message, oracle: message };
  }
  const { report } = preflight;
  return {
    implement: [
      `ready as ${report.identity.login} (${report.identity.id}), scopes repo`,
      `            wrapper ${report.selftest.wrapper_version}, checks: ${report.checkNames.join(", ")}`,
      `            base branch rules: ${report.branchRules.join(", ")}`,
      "            Confirm in GitHub that only you are on the ruleset's bypass list (it cannot be read without admin rights).",
    ].join("\n"),
    oracle: await oracleLine(config, deps.gateway(preflight.token)),
  };
}

/**
 * SIP-004 item 1: the Oracle account as the wrapper's selftest checked it
 * (the preflight above refuses when it is unsound), its login, the required
 * checks, and the workflow audit at the base branch tip.
 */
async function oracleLine(
  config: FoundryConfig,
  github: GitHubWriteGateway,
): Promise<string> {
  let settings;
  try {
    settings = reviewSettings(config.implementation);
  } catch (error) {
    return `not configured: ${(error as Error).message}`;
  }
  const lines = [
    `enabled; required checks: ${settings.required_checks.map((c) => `${c.name} (${c.workflow})`).join(", ")}`,
    "            foundry-oracle user: present, not in foundry-sbx, Claude directory 0700 (wrapper selftest)",
    "            foundry-oracle login: not readable by the runtime (by design); check it as the owner with",
    "              sudo -u foundry-oracle env HOME=/var/lib/foundry-oracle CLAUDE_CONFIG_DIR=/var/lib/foundry-oracle/.claude /opt/foundry-claude/claude auth status --json",
    `            CI wait ${settings.ci_wait_ms} ms; pause on failed CI: ${settings.pause_on_ci_failure ? "yes" : "no"}`,
  ];
  try {
    const tip = await github.branchHead(config.repository, config.base_branch);
    await auditRepositoryWorkflows(github, {
      repository: config.repository,
      base_branch: config.base_branch,
      recorded_base: tip,
      required_checks: settings.required_checks,
    });
    lines.push(
      `            workflow audit at ${config.base_branch} ${tip}: passed`,
    );
  } catch (error) {
    lines.push(
      error instanceof WorkflowAuditError
        ? `            workflow audit: REFUSED (review will refuse too)\n${error.message}`
        : `            workflow audit: not run (${(error as Error).message})`,
    );
  }
  return lines.join("\n");
}

/** The machine user's gateway for reading a PR's state in `status`, if available. */
function pullRequestReader(
  config: FoundryConfig,
): GitHubWriteGateway | undefined {
  if (!config.implementation) return undefined;
  try {
    const deps = defaultPreflightDependencies(config);
    return deps.gateway(deps.readToken(config.implementation.write_token_file));
  } catch {
    return undefined;
  }
}

async function requireOperationalApproval(config: FoundryConfig) {
  const approval = await preflightApproval(config, process.env.GITHUB_TOKEN);
  if (!approval.operational) {
    throw new ApprovalUnavailableError(
      `trusted approval verification is not operational: ${approval.problems.join("; ")}`,
    );
  }
}

function printNext(next: string): void {
  console.log(`\n${next}`);
}

function openRuns(config: FoundryConfig): PlanningRuns {
  const token = process.env.GITHUB_TOKEN;
  return new PlanningRuns(
    config,
    {
      fetchIssue: (url) => fetchIssue(url, { token }),
      // SIP-005 K1: a clean checkout at the base tip, read with GITHUB_TOKEN.
      checkout: {
        baseTip: () => {
          if (!token)
            throw new Error(
              "GITHUB_TOKEN is required to read the base branch tip before planning",
            );
          return readBaseTip(config.repository, config.base_branch, { token });
        },
        state: () => readCheckoutState(config.checkout),
      },
      warn: (message) => console.error(message),
      discoverContext,
      provider: new ClaudeCodePlanningProvider({
        executable: config.planner.executable,
        limits: {
          timeoutMs: config.planner.timeout_ms,
          maxOutputBytes: config.planner.max_output_bytes,
        },
      }),
      methodology: loadGrillMe(),
      // Re-checked immediately before every planner call, including recovery.
      beforePlanning: async () => {
        validateCheckout(config);
        await preflightClaudeCode(
          config.planner.executable,
          config.planner.auth_method,
        );
      },
    },
    configureApprovalVerification(config, token),
  );
}

/** Returns the process exit code. Errors are reported without stack traces or raw provider output. */
export async function runPlanningCommand(input: string[]): Promise<number> {
  const args = [...input];
  let runs: PlanningRuns | undefined;
  let commandName = "";
  try {
    const configPath = option(args, "--config") ?? "foundry.config.json";
    const config = loadFoundryConfig(configPath);
    const [command, ...rest] = args;
    commandName = command ?? "";
    if (command === "init") {
      validateCheckout(config);
      const report = await preflightClaudeCode(
        config.planner.executable,
        config.planner.auth_method,
      );
      runs = openRuns(config);
      const impl = await implementationLines(config);
      console.log(
        [
          `Repository: ${config.repository} (checkout ${config.checkout}, base ${config.base_branch})`,
          `Planner:    Claude Code ${report.version}, auth ${report.auth_method}, read-only tools`,
          `State:      ${config.state_dir}`,
          `Approval:   ${approvalLine(await preflightApproval(config, process.env.GITHUB_TOKEN))}`,
          `Implement:  ${impl.implement}`,
          `Oracle:     ${impl.oracle}`,
          "Ready.",
        ].join("\n"),
      );
      return 0;
    }
    runs = openRuns(config);
    switch (command) {
      case "start": {
        if (rest.length !== 1) throw new Error("Usage: start <issue-url>");
        printStatus(await runs.start(rest[0]!));
        return 0;
      }
      case "status":
        if (rest.length !== 1) throw new Error("Usage: status <run-id>");
        printStatus(await runs.status(rest[0]!, pullRequestReader(config)));
        return 0;
      case "answer":
        if (rest.length < 3)
          throw new Error("Usage: answer <run-id> <question-id> <answer text>");
        printStatus(
          await runs.answer(rest[0]!, rest[1]!, rest.slice(2).join(" ")),
        );
        return 0;
      case "resume": {
        if (rest.length !== 1) throw new Error("Usage: resume <run-id>");
        printStatus(await runs.resume(rest[0]!));
        return 0;
      }
      case "approve-sip": {
        const preflight = await preflightApproval(
          config,
          process.env.GITHUB_TOKEN,
        );
        if (!preflight.operational) {
          throw new ApprovalUnavailableError(
            `trusted approval verification is not operational: ${preflight.problems.join("; ")}`,
          );
        }
        const commentId = Number(option(rest, "--comment-id"));
        const gitSha = option(rest, "--git-sha") ?? "";
        const sipPath = option(rest, "--sip-path") ?? "";
        if (rest.length !== 3)
          throw new Error(
            "Usage: approve-sip <run-id> <revision> <sha256> --comment-id <id> --git-sha <sha> --sip-path <path>",
          );
        printStatus(
          await runs.approveSip(rest[0]!, {
            revision: rest[1]!,
            sha256: rest[2]!,
            commentId,
            gitSha,
            sipPath,
          }),
        );
        return 0;
      }
      case "implement": {
        if (rest.length !== 1) throw new Error("Usage: implement <run-id>");
        const approval = await preflightApproval(
          config,
          process.env.GITHUB_TOKEN,
        );
        if (!approval.operational) {
          throw new ApprovalUnavailableError(
            `trusted approval verification is not operational: ${approval.problems.join("; ")}`,
          );
        }
        const deps = defaultPreflightDependencies(config);
        const { report, token } = await preflightImplementation(config, deps);
        printStatus(
          await runs.implement(
            rest[0]!,
            implementationDependencies(
              config,
              report,
              token,
              process.env.GITHUB_TOKEN,
              deps,
            ),
          ),
        );
        return 0;
      }
      case "review": {
        const rereadCi = flag(rest, "--reread-ci");
        const proceed = flag(rest, "--proceed");
        if (rest.length !== 1)
          throw new Error("Usage: review <run-id> [--reread-ci | --proceed]");
        reviewSettings(config.implementation); // refuse before any preflight
        await requireOperationalApproval(config);
        const deps = defaultPreflightDependencies(config);
        const { report, token } = await preflightImplementation(config, deps);
        const result = await runs.review(
          rest[0]!,
          reviewDependencies(
            config,
            report,
            token,
            process.env.GITHUB_TOKEN,
            deps,
          ),
          { rereadCi, proceed },
        );
        printStatus(result.status);
        printNext(result.next);
        return 0;
      }
      case "accept": {
        const merged = flag(rest, "--merged-without-acceptance");
        const commentOption = option(rest, "--comment-id");
        if (rest.length !== 1 || merged === (commentOption !== undefined))
          throw new Error(
            "Usage: accept <run-id> --comment-id <id> | accept <run-id> --merged-without-acceptance",
          );
        await requireOperationalApproval(config);
        const result = await runs.accept(
          rest[0]!,
          await acceptanceDependencies(config),
          merged
            ? { mergedWithoutAcceptance: true }
            : { commentId: Number(commentOption) },
        );
        printStatus(result.status);
        printNext(result.next);
        return 0;
      }
      default:
        throw new Error("Unknown command. Run with --help for usage.");
    }
  } catch (caught) {
    let error = caught;
    if (error instanceof RunInterruptedError) {
      console.error(`Run ${error.runId} was created, but planning stopped.`);
      error = error.cause;
    }
    if (error instanceof ApprovalUnavailableError) {
      console.error(`Awaiting approval: ${error.message}`);
      return 3;
    }
    if (error instanceof ReviewPausedError) {
      console.error(`Review paused: ${error.message}.`);
      return 5;
    }
    if (
      error instanceof ImplementationStoppedError ||
      error instanceof SandboxBusyError ||
      error instanceof GitHubTransientError
    ) {
      const transient =
        !(error instanceof ImplementationStoppedError) || error.transient;
      const command = ["review", "accept"].includes(commandName)
        ? commandName
        : "implement";
      console.error(
        `${command === "implement" ? "Implementation" : "Review"} stopped: ${error.message}.${transient ? ` Nothing was lost; run ${command} again later.` : ""}`,
      );
      return transient ? 4 : 1;
    }
    if (error instanceof PlanningProviderError) {
      console.error(
        `Planner failed (${error.code}): ${error.message}. Nothing was recorded for this round; run resume to retry.`,
      );
      return 2;
    }
    console.error(error instanceof Error ? error.message : "Command failed");
    return 1;
  } finally {
    runs?.close();
  }
}
