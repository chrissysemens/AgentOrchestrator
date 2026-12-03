import { describe, expect, it } from "vitest";
import {
  auditRepositoryWorkflows,
  auditWorkflows,
  WorkflowAuditError,
} from "../src/workflow-audit.ts";
import {
  baseSha,
  baseTipSha,
  FakeGitHubApi,
  repository,
} from "./ci-fixture.ts";

const ci = ".github/workflows/ci.yml";
const deploy = ".github/workflows/deploy.yaml";
const required = [{ name: "test", workflow: ci }];

/** A required workflow that passes the audit. */
const goodCi = `name: ci
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo "no secrets are printed here"
      - run: npm test
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          LOWER: \${{ secrets.github_token }}
`;

/** A push-only workflow that passes the audit. */
const goodDeploy = `on:
  push:
    branches: [main]
permissions: read-all
jobs:
  build:
    runs-on: ubuntu-latest
    permissions: {}
    if: github.ref == 'refs/heads/main'
    steps:
      - run: make
        continue-on-error: true
`;

function audit(files: Record<string, string>, checks = required) {
  return auditWorkflows(files, checks);
}

describe("workflow audit: every workflow file", () => {
  it("passes read-only workflows with an unconditional required job", () => {
    expect(audit({ [ci]: goodCi, [deploy]: goodDeploy })).toEqual([]);
  });

  it("refuses a push-only workflow without a permissions block", () => {
    const pushOnly = goodDeploy.replace("permissions: read-all\n", "");
    expect(audit({ [ci]: goodCi, [deploy]: pushOnly })).toEqual([
      expect.stringContaining(`${deploy}: no top-level permissions block`),
    ]);
  });

  it("refuses the required workflow without a permissions block", () => {
    const bare = goodCi.replace("permissions:\n  contents: read\n", "");
    expect(audit({ [ci]: bare })).toEqual([
      expect.stringContaining("no top-level permissions block"),
    ]);
  });

  it.each([
    ["write-all", "permissions: write-all"],
    ["issues: write", "permissions:\n  issues: write"],
    ["id-token: write", "permissions:\n  contents: read\n  id-token: write"],
    ["an empty value", "permissions:"],
    ["an expression", "permissions: ${{ inputs.perms }}"],
    ["a list", "permissions: [read]"],
  ])("refuses workflow-level %s", (_label, block) => {
    const text = goodDeploy.replace("permissions: read-all", block);
    const problems = audit({ [ci]: goodCi, [deploy]: text });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(deploy);
  });

  it.each([
    ["contents: write", "permissions:\n      contents: write"],
    ["pull-requests: write", "permissions:\n      pull-requests: write"],
    ["write-all", "permissions: write-all"],
  ])("refuses job-level %s", (_label, block) => {
    const text = goodDeploy.replace("permissions: {}", block);
    expect(audit({ [ci]: goodCi, [deploy]: text })).toEqual([
      expect.stringContaining(`${deploy}: job build`),
    ]);
  });

  it.each([
    ["a named secret", "run: echo ${{ secrets.NPM_TOKEN }}"],
    ["an index expression", "run: echo ${{ secrets['NPM_TOKEN'] }}"],
    ["the whole context", "run: echo '${{ toJSON(secrets) }}'"],
    ["an upper-case context", "run: echo ${{ SECRETS.NPM_TOKEN }}"],
    ["an if: expression", "if: secrets.NPM_TOKEN != ''\n        run: make"],
    ["a lookalike of GITHUB_TOKEN", "run: echo ${{ secrets.GITHUB_TOKEN_2 }}"],
  ])("refuses %s in a push-only workflow", (_label, step) => {
    const text = goodDeploy.replace(
      "      - run: make\n        continue-on-error: true\n",
      `      - ${step}\n`,
    );
    expect(audit({ [ci]: goodCi, [deploy]: text })).toEqual([
      expect.stringContaining(
        `${deploy}: references secrets other than secrets.GITHUB_TOKEN`,
      ),
    ]);
  });

  it("refuses secrets: inherit to a reusable workflow", () => {
    const text = `on: push
permissions: read-all
jobs:
  call:
    uses: other/repo/.github/workflows/release.yml@v1
    secrets: inherit
`;
    expect(audit({ [ci]: goodCi, [deploy]: text })).toEqual([
      expect.stringContaining('"secrets: inherit"'),
    ]);
  });

  it.each([
    [
      "a top-level merge key",
      `defaults: &d
  permissions: read-all
<<: *d
on: push
permissions: read-all
jobs: {}
`,
    ],
    [
      "a merge key deep in a job's step",
      `on: push
permissions: read-all
x-env: &env
  A: "1"
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: make
        env:
          <<: *env
`,
    ],
    [
      "a quoted merge key in a job",
      `on: push
permissions: read-all
jobs:
  build:
    "<<": {}
    runs-on: ubuntu-latest
    steps:
      - run: make
`,
    ],
  ])("refuses %s in any workflow (fail closed)", (_label, text) => {
    expect(audit({ [ci]: goodCi, [deploy]: text })).toEqual([
      `${deploy}: uses a YAML merge key (<<), which is not allowed in workflows`,
    ]);
  });

  it("refuses invalid YAML and duplicate keys", () => {
    expect(audit({ [ci]: goodCi, [deploy]: "on: [push\n" })[0]).toContain(
      "not valid YAML",
    );
    const duplicate = goodDeploy.replace(
      "permissions: read-all\n",
      "permissions: read-all\npermissions: write-all\n",
    );
    expect(audit({ [ci]: goodCi, [deploy]: duplicate })[0]).toContain(
      "not valid YAML",
    );
  });
});

describe("workflow audit: required workflows", () => {
  it("refuses a missing required workflow", () => {
    expect(audit({ [deploy]: goodDeploy })).toEqual([
      expect.stringContaining(
        `${ci}: required workflow for "test" does not exist`,
      ),
    ]);
  });

  it.each([
    ["a single string", "on: pull_request"],
    ["a list", "on: [push, pull_request]"],
    [
      "all three required types",
      "on:\n  pull_request:\n    types: [opened, synchronize, reopened, labeled]",
    ],
  ])("accepts a pull_request trigger given as %s", (_label, on) => {
    const text = goodCi.replace(
      /on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]\n/,
      `${on}\n`,
    );
    expect(text).not.toBe(goodCi);
    expect(audit({ [ci]: text })).toEqual([]);
  });

  it.each([
    ["paths", "paths: [src/**]"],
    ["paths-ignore", "paths-ignore: [docs/**]"],
    ["branches", "branches: [main]"],
    ["branches-ignore", "branches-ignore: [release]"],
    ["types without synchronize", "types: [opened, reopened]"],
    ["types as one string", "types: opened"],
    ["an unknown key", "branch: [main]"],
  ])("refuses a pull_request trigger with %s", (_label, filter) => {
    const text = goodCi.replace(
      "  pull_request:\n",
      `  pull_request:\n    ${filter}\n`,
    );
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining(`${ci}: the pull_request trigger`),
    ]);
  });

  it("refuses a required workflow without a pull_request trigger", () => {
    const text = goodCi.replace(
      "  pull_request:\n",
      "  pull_request_target:\n",
    );
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining("has no pull_request trigger"),
    ]);
  });

  it.each([
    ["a job-level if:", "    if: github.actor != 'bot'\n"],
    ["job-level continue-on-error", "    continue-on-error: true\n"],
    ["continue-on-error: false", "    continue-on-error: false\n"],
  ])("refuses %s on the required job", (_label, line) => {
    const text = goodCi.replace(
      "    runs-on: ubuntu-latest\n",
      `    runs-on: ubuntu-latest\n${line}`,
    );
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining(`${ci}: required job test has`),
    ]);
  });

  it.each([
    ["an if:", "        if: success()\n"],
    ["continue-on-error", "        continue-on-error: true\n"],
  ])("refuses %s on a step of the required job", (_label, line) => {
    const text = goodCi.replace(
      "      - run: npm test\n",
      `      - run: npm test\n${line}`,
    );
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining("required job test, step 3, has"),
    ]);
  });

  it("allows conditions and continue-on-error on other jobs", () => {
    const text = `${goodCi}  lint:
    runs-on: ubuntu-latest
    if: always()
    continue-on-error: true
    steps:
      - run: npm run lint
        if: always()
`;
    expect(audit({ [ci]: text })).toEqual([]);
  });

  it("matches the required job by its name: when set, else by its key", () => {
    const named = goodCi.replace(
      "  test:\n    runs-on",
      "  unit:\n    name: test\n    runs-on",
    );
    expect(audit({ [ci]: named })).toEqual([]);
    const renamed = goodCi.replace(
      "  test:\n    runs-on",
      "  test:\n    name: Unit tests\n    runs-on",
    );
    expect(audit({ [ci]: renamed })).toEqual([
      expect.stringContaining('no job produces the required check "test"'),
    ]);
  });

  it("refuses a required job using a matrix", () => {
    const text = goodCi.replace(
      "    runs-on: ubuntu-latest\n",
      "    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        node: [22, 24]\n",
    );
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining("uses a matrix"),
    ]);
  });

  it("refuses any job with an expression in its name", () => {
    const text = `${goodCi}  other:
    name: \${{ github.event_name }}
    runs-on: ubuntu-latest
    steps:
      - run: true
`;
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining("job other has an expression or non-text name"),
    ]);
  });

  it("refuses a non-string job name: such as YAML 1.0, which parses as the number 1", () => {
    const configured = [{ name: "1", workflow: ci }];
    const numeric = goodCi.replace(
      "  test:\n    runs-on",
      "  test:\n    name: 1.0\n    runs-on",
    );
    expect(audit({ [ci]: numeric }, configured)).toEqual([
      expect.stringContaining("job test has an expression or non-text name"),
      expect.stringContaining('no job produces the required check "1"'),
    ]);
    const boolean = goodCi.replace(
      "  test:\n    runs-on",
      "  test:\n    name: true\n    runs-on",
    );
    expect(audit({ [ci]: boolean })[0]).toContain(
      "job test has an expression or non-text name",
    );
    // A quoted name is a string and matches.
    const quoted = goodCi.replace(
      "  test:\n    runs-on",
      '  test:\n    name: "1.0"\n    runs-on',
    );
    expect(audit({ [ci]: quoted }, [{ name: "1.0", workflow: ci }])).toEqual(
      [],
    );
  });

  it("refuses two jobs with the required name", () => {
    const text = `${goodCi}  again:
    name: test
    runs-on: ubuntu-latest
    steps:
      - run: true
`;
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining('more than one job is named "test"'),
    ]);
  });

  it("refuses a required job that calls a reusable workflow", () => {
    const text = `on: pull_request
permissions: read-all
jobs:
  test:
    uses: ./.github/workflows/inner.yml
`;
    expect(audit({ [ci]: text })).toEqual([
      expect.stringContaining("calls a reusable workflow"),
    ]);
  });
});

describe("workflow audit at the recorded base and the base tip", () => {
  const input = {
    repository,
    base_branch: "main",
    recorded_base: baseSha,
    required_checks: required,
  };

  function world(base: Record<string, string>, tip: Record<string, string>) {
    const github = new FakeGitHubApi();
    github.workflows.set(baseSha, base);
    github.workflows.set(baseTipSha, tip);
    return github;
  }

  it("returns the audited base tip when both refs pass", async () => {
    const github = world(
      { [ci]: goodCi, [deploy]: goodDeploy },
      { [ci]: goodCi, [deploy]: goodDeploy, "x/README.md": "ignored" },
    );
    expect(await auditRepositoryWorkflows(github.gateway(), input)).toEqual({
      base_tip: baseTipSha,
    });
    expect(github.calls.filter((c) => c.includes("/contents/"))).toHaveLength(
      6,
    );
  });

  const pushOnlyWithoutPermissions = `on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: make
`;
  const issuesWrite = goodDeploy.replace(
    "permissions: read-all",
    "permissions:\n  issues: write",
  );
  const secretUse = goodDeploy.replace(
    "      - run: make\n",
    "      - run: npm publish --token ${{ secrets.NPM_TOKEN }}\n",
  );
  const filtered = goodCi.replace(
    "  pull_request:\n",
    "  pull_request:\n    paths: [src/**]\n",
  );
  const conditional = goodCi.replace(
    "    runs-on: ubuntu-latest\n",
    "    runs-on: ubuntu-latest\n    if: github.actor == 'me'\n",
  );
  const continuing = goodCi.replace(
    "      - run: npm test\n",
    "      - run: npm test\n        continue-on-error: true\n",
  );

  it.each([
    [
      "a push-only workflow without permissions",
      { [deploy]: pushOnlyWithoutPermissions },
      "no top-level permissions",
    ],
    ["issues: write", { [deploy]: issuesWrite }, "grants issues"],
    ["a secret", { [deploy]: secretUse }, "references secrets"],
    ["a trigger filter", { [ci]: filtered }, "paths filter"],
    ["an if: on the required job", { [ci]: conditional }, "has an if:"],
    [
      "continue-on-error on a step",
      { [ci]: continuing },
      "has continue-on-error",
    ],
  ])("refuses %s at either ref", async (_label, change, message) => {
    const good = { [ci]: goodCi, [deploy]: goodDeploy };
    const bad = { ...good, ...change };
    for (const [base, tip, where] of [
      [bad, good, `at recorded base ${baseSha}`],
      [good, bad, `at base tip ${baseTipSha}`],
    ] as const) {
      const github = world(base, tip);
      const error = await auditRepositoryWorkflows(
        github.gateway(),
        input,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WorkflowAuditError);
      const problems = (error as WorkflowAuditError).problems;
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(where);
      expect(problems[0]).toContain(message);
    }
  });

  it("refuses a workflow-named entry that is not a regular file", async () => {
    const github = world({ [ci]: goodCi }, { [ci]: goodCi });
    github.extraEntries.set(baseSha, [
      {
        name: "link.yml",
        path: ".github/workflows/link.yml",
        type: "symlink",
        size: 10,
      },
    ]);
    await expect(
      auditRepositoryWorkflows(github.gateway(), input),
    ).rejects.toThrow("not a regular workflow file");
  });

  it("refuses when the workflow directory is missing at a ref", async () => {
    const github = new FakeGitHubApi();
    github.workflows.set(baseTipSha, { [ci]: goodCi });
    await expect(
      auditRepositoryWorkflows(github.gateway(), input),
    ).rejects.toThrow(`at recorded base ${baseSha}`);
  });
});
