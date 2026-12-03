import { parseDocument } from "yaml";
import type { GitHubWriteGateway } from "./github-write-gateway.ts";

/**
 * SIP-004 item 1: the workflow audit. The machine user cannot read the
 * repository's default workflow permissions, so every workflow file, at the
 * recorded base and at the current base tip, must declare its own read-only
 * permissions and reference no secrets, and each required workflow must run,
 * unfiltered and unconditionally, for every Foundry push.
 */

/** One configured required check: the check-run name and its workflow file. */
export type RequiredCheck = { name: string; workflow: string };

/** Workflow file path (`.github/workflows/<file>`) to its text. */
export type WorkflowFiles = Readonly<Record<string, string>>;

export class WorkflowAuditError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Workflow audit refused:\n- ${problems.join("\n- ")}`);
    this.name = "WorkflowAuditError";
  }
}

export const workflowDirectory = ".github/workflows";
const workflowFilePattern = /^\.github\/workflows\/[A-Za-z0-9_.-]+$/;
const workflowExtension = /\.ya?ml$/i;

/** Values a permissions scope may have; anything else is refused. */
const allowedScopeValues = ["read", "none"];

/** Every activity type a Foundry push or PR creation produces. */
const requiredPullRequestTypes = ["opened", "synchronize", "reopened"];
const allowedPullRequestKeys = [
  "types",
  "branches",
  "branches-ignore",
  "paths",
  "paths-ignore",
];
const pullRequestFilters = [
  "branches",
  "branches-ignore",
  "paths",
  "paths-ignore",
];

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseWorkflow(
  path: string,
  text: string,
): { workflow?: Mapping; problem?: string } {
  const document = parseDocument(text, {
    version: "1.2",
    uniqueKeys: true,
    merge: false,
    prettyErrors: false,
  });
  if (document.errors.length > 0)
    return { problem: `${path}: not valid YAML (${document.errors[0]!.code})` };
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 100 });
  } catch {
    return { problem: `${path}: YAML aliases could not be resolved safely` };
  }
  if (!isMapping(value))
    return { problem: `${path}: a workflow must be a mapping` };
  if (hasMergeKey(value))
    return {
      problem: `${path}: uses a YAML merge key (<<), which is not allowed in workflows`,
    };
  return { workflow: value };
}

/**
 * True if any mapping, at any depth, has a `<<` key. The parser is told not
 * to apply merges, but GitHub's parser might, so a merge key is refused
 * outright rather than interpreted either way (fail closed).
 */
function hasMergeKey(root: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      stack.push(...(value as unknown[]));
      continue;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === "<<") return true;
      stack.push(item);
    }
  }
  return false;
}

/** `read-all`, `{}`, or a mapping whose every scope is `read` or `none`. */
function permissionProblems(value: unknown, where: string): string[] {
  if (value === "read-all") return [];
  if (!isMapping(value))
    return [
      `${where} permissions ${JSON.stringify(value)} are not allowed; use read-all, {} or read/none scopes`,
    ];
  const problems: string[] = [];
  for (const [scope, grant] of Object.entries(value)) {
    if (!/^[a-z][a-z-]*$/.test(scope))
      problems.push(`${where} permissions name an invalid scope`);
    else if (typeof grant !== "string" || !allowedScopeValues.includes(grant))
      problems.push(
        `${where} grants ${scope}: ${JSON.stringify(grant)}; only read or none is allowed`,
      );
  }
  return problems;
}

/** The `secrets` context, case-insensitively, other than `secrets.GITHUB_TOKEN`. */
function referencesSecrets(expression: string): boolean {
  for (const match of expression.matchAll(/\bsecrets\b/gi)) {
    const rest = expression.slice(match.index);
    if (!/^secrets\.github_token(?![A-Za-z0-9_-])/i.test(rest)) return true;
  }
  return false;
}

/**
 * Every string that can hold an expression: keys and values containing
 * `${{`, and `if:` values, which are expressions without the braces.
 */
function secretProblems(value: unknown, path: string, key?: string): string[] {
  if (typeof value === "string") {
    const isExpression = key === "if" || value.includes("${{");
    return isExpression && referencesSecrets(value)
      ? [
          `${path}: references secrets other than secrets.GITHUB_TOKEN, which is not allowed in any workflow`,
        ]
      : [];
  }
  if (Array.isArray(value))
    return value.flatMap((item) => secretProblems(item, path));
  if (isMapping(value)) {
    const problems: string[] = [];
    for (const [name, item] of Object.entries(value)) {
      if (name.includes("${{") && referencesSecrets(name))
        problems.push(`${path}: a key references secrets`);
      if (name === "secrets" && item === "inherit")
        problems.push(
          `${path}: "secrets: inherit" passes every secret to a reusable workflow, which is not allowed`,
        );
      problems.push(...secretProblems(item, path, name));
    }
    return problems;
  }
  return [];
}

function auditPermissions(path: string, workflow: Mapping): string[] {
  const problems: string[] = [];
  if (!Object.hasOwn(workflow, "permissions"))
    problems.push(
      `${path}: no top-level permissions block; every workflow must declare read-only permissions explicitly`,
    );
  else problems.push(...permissionProblems(workflow.permissions, `${path}:`));
  if (isMapping(workflow.jobs)) {
    for (const [key, job] of Object.entries(workflow.jobs)) {
      if (isMapping(job) && Object.hasOwn(job, "permissions"))
        problems.push(
          ...permissionProblems(job.permissions, `${path}: job ${key}`),
        );
    }
  }
  return problems;
}

/** Why the `pull_request` trigger may not fire on every Foundry push, if it may not. */
function triggerProblems(path: string, on: unknown): string[] {
  let config: unknown;
  if (typeof on === "string") {
    if (on !== "pull_request")
      return [`${path}: required workflow has no pull_request trigger`];
    config = null;
  } else if (Array.isArray(on)) {
    if (!on.includes("pull_request"))
      return [`${path}: required workflow has no pull_request trigger`];
    config = null;
  } else if (isMapping(on) && Object.hasOwn(on, "pull_request")) {
    config = on.pull_request;
  } else {
    return [`${path}: required workflow has no pull_request trigger`];
  }
  if (config === null) return [];
  if (!isMapping(config))
    return [`${path}: the pull_request trigger is not a mapping`];
  const problems: string[] = [];
  for (const key of Object.keys(config)) {
    if (!allowedPullRequestKeys.includes(key))
      problems.push(
        `${path}: the pull_request trigger has an unknown key ${key}`,
      );
    else if (pullRequestFilters.includes(key))
      problems.push(
        `${path}: the pull_request trigger has a ${key} filter; required workflows must run on every push`,
      );
  }
  if (Object.hasOwn(config, "types")) {
    const types = Array.isArray(config.types) ? config.types : [config.types];
    const missing = requiredPullRequestTypes.filter(
      (type) => !types.includes(type),
    );
    if (missing.length > 0)
      problems.push(
        `${path}: the pull_request trigger types leave out ${missing.join(", ")}`,
      );
  }
  return problems;
}

/**
 * The check-run name a job produces when it has no matrix: `name:` or its
 * key. A non-string `name:` is refused: YAML turns `1.0` into the number 1,
 * whose text ("1") is not what GitHub shows.
 */
function jobCheckName(key: string, job: Mapping): string | undefined {
  if (!Object.hasOwn(job, "name")) return key;
  if (typeof job.name === "string") return job.name;
  return undefined;
}

function hasMatrix(job: Mapping): boolean {
  return isMapping(job.strategy) && Object.hasOwn(job.strategy, "matrix");
}

/** Refusals for one required check's job in its workflow. */
function requiredJobProblems(
  path: string,
  workflow: Mapping,
  required: RequiredCheck,
): string[] {
  if (!isMapping(workflow.jobs)) return [`${path}: jobs is not a mapping`];
  const problems: string[] = [];
  const candidates: [string, Mapping][] = [];
  for (const [key, job] of Object.entries(workflow.jobs)) {
    if (!isMapping(job)) {
      problems.push(`${path}: job ${key} is not a mapping`);
      continue;
    }
    const name = jobCheckName(key, job);
    if (name === undefined || name.includes("${{")) {
      problems.push(
        `${path}: job ${key} has an expression or non-text name, so the required check ${JSON.stringify(required.name)} cannot be matched by name`,
      );
      continue;
    }
    if (name === required.name) candidates.push([key, job]);
  }
  if (candidates.length === 0)
    problems.push(
      `${path}: no job produces the required check ${JSON.stringify(required.name)}`,
    );
  if (candidates.length > 1)
    problems.push(
      `${path}: more than one job is named ${JSON.stringify(required.name)}`,
    );
  for (const [key, job] of candidates) {
    const where = `${path}: required job ${key}`;
    if (hasMatrix(job))
      problems.push(
        `${where} uses a matrix, so its check runs cannot be matched by name`,
      );
    if (Object.hasOwn(job, "uses"))
      problems.push(
        `${where} calls a reusable workflow, so its check runs cannot be matched by name`,
      );
    if (Object.hasOwn(job, "if"))
      problems.push(`${where} has an if: condition`);
    if (Object.hasOwn(job, "continue-on-error"))
      problems.push(`${where} has continue-on-error`);
    const steps = Array.isArray(job.steps) ? job.steps : [];
    steps.forEach((step, index) => {
      if (!isMapping(step)) return;
      if (Object.hasOwn(step, "if"))
        problems.push(`${where}, step ${index + 1}, has an if: condition`);
      if (Object.hasOwn(step, "continue-on-error"))
        problems.push(`${where}, step ${index + 1}, has continue-on-error`);
    });
  }
  return problems;
}

/**
 * Audit one version of `.github/workflows`. Returns every refusal; an empty
 * list means the version passes. Pure: no I/O.
 */
export function auditWorkflows(
  files: WorkflowFiles,
  requiredChecks: readonly RequiredCheck[],
): string[] {
  const problems: string[] = [];
  const parsed = new Map<string, Mapping>();
  for (const path of Object.keys(files).sort()) {
    if (!workflowFilePattern.test(path) || !workflowExtension.test(path)) {
      problems.push(`${path}: not a workflow file path`);
      continue;
    }
    const { workflow, problem } = parseWorkflow(path, files[path]!);
    if (!workflow) {
      problems.push(problem!);
      continue;
    }
    parsed.set(path, workflow);
    problems.push(...auditPermissions(path, workflow));
    problems.push(...secretProblems(workflow, path));
  }
  for (const required of requiredChecks) {
    const path = required.workflow;
    const workflow = parsed.get(path);
    if (!workflow) {
      if (!Object.hasOwn(files, path))
        problems.push(
          `${path}: required workflow for ${JSON.stringify(required.name)} does not exist`,
        );
      continue;
    }
    problems.push(...triggerProblems(path, workflow.on));
    problems.push(...requiredJobProblems(path, workflow, required));
  }
  return [...new Set(problems)];
}

export type WorkflowReader = Pick<
  GitHubWriteGateway,
  "workflowDirectory" | "workflowFile" | "branchHead"
>;

/**
 * Every `.yml`/`.yaml` file in `.github/workflows` at `ref`. A non-file
 * entry with a workflow extension is refused rather than skipped.
 */
export async function readWorkflowFiles(
  github: WorkflowReader,
  repository: string,
  ref: string,
): Promise<Record<string, string>> {
  const entries = await github.workflowDirectory(repository, ref);
  const files: Record<string, string> = {};
  for (const entry of entries) {
    if (!workflowExtension.test(entry.name)) continue;
    const path = `${workflowDirectory}/${entry.name}`;
    if (entry.type !== "file" || entry.path !== path)
      throw new WorkflowAuditError([
        `${path}: is a ${entry.type}, not a regular workflow file`,
      ]);
    files[path] = await github.workflowFile(repository, path, ref);
  }
  return files;
}

/**
 * Audit the workflows at the recorded base and at the current tip of the base
 * branch. Throws WorkflowAuditError naming every refusal at either ref;
 * otherwise returns the audited base tip, for `CI_RECORDED.base_tip`.
 * GitHub transient errors propagate unchanged (exit 4).
 */
export async function auditRepositoryWorkflows(
  github: WorkflowReader,
  input: {
    repository: string;
    base_branch: string;
    recorded_base: string;
    required_checks: readonly RequiredCheck[];
  },
): Promise<{ base_tip: string }> {
  const baseTip = await github.branchHead(input.repository, input.base_branch);
  const refs = [
    { label: `recorded base ${input.recorded_base}`, sha: input.recorded_base },
    { label: `base tip ${baseTip}`, sha: baseTip },
  ];
  const problems: string[] = [];
  for (const ref of refs) {
    const files = await readWorkflowFiles(github, input.repository, ref.sha);
    for (const problem of auditWorkflows(files, input.required_checks))
      problems.push(`at ${ref.label}: ${problem}`);
  }
  if (problems.length > 0) throw new WorkflowAuditError(problems);
  return { base_tip: baseTip };
}
