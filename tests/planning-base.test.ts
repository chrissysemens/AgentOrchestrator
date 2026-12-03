import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPlanningCommand } from "../src/planning-cli.ts";
import type { IssueSnapshot } from "../scripts/github-issue-intake.mjs";
import {
  CheckoutNotAtBaseError,
  readBaseTip,
  readCheckoutState,
} from "../src/checkout-base.ts";
import type { CheckoutState } from "../src/checkout-base.ts";
import { parseFoundryConfig } from "../src/foundry-config.ts";
import type { FoundryConfig } from "../src/foundry-config.ts";
import { GitHubTransientError } from "../src/github-write-gateway.ts";
import type {
  PlanningProvider,
  PlanningRequest,
  PlanningResult,
} from "../src/planning-provider.ts";
import { PlanningRuns, RunInterruptedError } from "../src/planning-run.ts";
import { PlanningStore } from "../src/planning-store.ts";

/**
 * SIP-005 K1: planning starts only from a clean checkout at the base tip on
 * GitHub, and every round reads the run's recorded base.
 */

class ScriptedPlanner implements PlanningProvider {
  readonly name = "scripted-test-planner";
  calls: PlanningRequest[] = [];
  constructor(private readonly script: unknown[]) {}
  async plan(request: PlanningRequest): Promise<PlanningResult> {
    this.calls.push(request);
    const next = this.script.shift();
    if (next === undefined) throw new Error("No scripted response left");
    return { output: next, provider: this.name };
  }
}

const tip = "a".repeat(40);
const other = "b".repeat(40);
const issue: IssueSnapshot = {
  owner: "owner",
  repo: "repo",
  number: 7,
  url: "https://github.com/owner/repo/issues/7",
  title: "Add a flag",
  body: "",
};
const questions = {
  status: "questions",
  questions: [
    {
      question: "Which output format?",
      why: "Changes the tests",
      options: ["text", "json"],
      recommendation: "text",
    },
  ],
  no_questions_reason: "",
  sip_markdown: "",
};

let config: FoundryConfig;
beforeEach(() => {
  config = parseFoundryConfig({
    repository: "owner/repo",
    checkout: mkdtempSync(join(tmpdir(), "foundry-base-target-")),
    base_branch: "main",
    state_dir: mkdtempSync(join(tmpdir(), "foundry-base-state-")),
  });
});

type World = { tip: string | Error; state: CheckoutState; warnings: string[] };

function runsFor(world: World, planner: PlanningProvider) {
  return new PlanningRuns(config, {
    fetchIssue: async () => structuredClone(issue),
    discoverContext: () => ({ instructions: [], skills: [] }),
    provider: planner,
    methodology: "Grill Me",
    checkout: {
      baseTip: async () => {
        if (world.tip instanceof Error) throw world.tip;
        return world.tip;
      },
      state: () => world.state,
    },
    warn: (message) => world.warnings.push(message),
  });
}

/** No run record and no run directory exist. */
function expectNoRun(): void {
  const runsDir = join(config.state_dir, "runs");
  expect(existsSync(runsDir) ? readdirSync(runsDir) : []).toEqual([]);
  new PlanningStore(join(config.state_dir, "foundry.sqlite")); // ensures the schema
  const db = new DatabaseSync(join(config.state_dir, "foundry.sqlite"));
  expect(db.prepare("SELECT COUNT(*) AS n FROM planning_runs").get()).toEqual({
    n: 0,
  });
  db.close();
}

async function refusal(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => error as Error,
  );
}

describe("SIP-005 K1: start", () => {
  it("refuses a checkout whose HEAD is not the base tip, creating nothing", async () => {
    const world = { tip, state: { head: other, clean: true }, warnings: [] };
    const planner = new ScriptedPlanner([questions]);
    const error = await refusal(runsFor(world, planner).start(issue.url));
    expect(error).toBeInstanceOf(CheckoutNotAtBaseError);
    expect(error).not.toBeInstanceOf(RunInterruptedError);
    expect(error.message).toContain(`not the tip of main on GitHub, ${tip}`);
    // The documented update: a per-command read-only fetch, never a plain
    // fetch that would need a stored credential; paths quoted.
    expect(error.message).toContain(
      "fetch with the read-only token for this command only, as in docs/OPERATOR-GUIDE.md step 1",
    );
    expect(error.message).toContain(
      `git -C '${config.checkout}' checkout --detach 'origin/main'`,
    );
    expect(error.message).not.toContain("fetch origin");
    expect(planner.calls).toHaveLength(0);
    expectNoRun();
  });

  it("refuses a checkout with changes or untracked files, creating nothing", async () => {
    const world = { tip, state: { head: tip, clean: false }, warnings: [] };
    const planner = new ScriptedPlanner([questions]);
    const error = await refusal(runsFor(world, planner).start(issue.url));
    expect(error).toBeInstanceOf(CheckoutNotAtBaseError);
    expect(error.message).toContain("uncommitted changes or untracked files");
    expect(planner.calls).toHaveLength(0);
    expectNoRun();
  });

  it("uses the configured base branch, not main, in the check and the message", async () => {
    config = parseFoundryConfig({ ...config, base_branch: "develop" });
    const world = { tip, state: { head: other, clean: true }, warnings: [] };
    const error = await refusal(
      runsFor(world, new ScriptedPlanner([])).start(issue.url),
    );
    expect(error.message).toContain("the tip of develop on GitHub");
    expect(error.message).toContain("checkout --detach 'origin/develop'");
  });

  it("stops with a plain error (exit 1), creating nothing, when GitHub cannot be read", async () => {
    const world = {
      tip: new Error("Could not reach GitHub to read the tip of main"),
      state: { head: tip, clean: true },
      warnings: [],
    };
    const error = await refusal(
      runsFor(world, new ScriptedPlanner([questions])).start(issue.url),
    );
    expect(error.message).toContain("Could not reach GitHub");
    expect(error).not.toBeInstanceOf(RunInterruptedError);
    expectNoRun();
  });

  it("records the base with the run and shows it in status", async () => {
    const world = { tip, state: { head: tip, clean: true }, warnings: [] };
    const runs = runsFor(world, new ScriptedPlanner([questions]));
    const started = await runs.start(issue.url);
    expect(started.state).toBe("GRILLING");
    expect(started.planned_base_sha).toBe(tip);
    expect(runs.plannedBase(started.run.run_id)).toBe(tip);
  });
});

describe("SIP-005 K1: every planning round reads the recorded base", () => {
  it("refuses resume once the checkout has moved off the recorded base, even onto the new tip", async () => {
    const world: World = {
      tip,
      state: { head: tip, clean: true },
      warnings: [],
    };
    const planner = new ScriptedPlanner([questions, questions]);
    const runs = runsFor(world, planner);
    const started = await runs.start(issue.url);
    const runId = started.run.run_id;
    await runs.answer(runId, started.pending_questions[0]!.id, "text");
    // The base moved on GitHub and the operator updated the checkout.
    world.tip = other;
    world.state = { head: other, clean: true };
    const error = await refusal(runs.resume(runId));
    expect(error.message).toContain(`not this run's planning base ${tip}`);
    expect(error.message).toContain(
      `git -C '${config.checkout}' checkout --detach ${tip}`,
    );
    expect(planner.calls).toHaveLength(1);
    // Back on the recorded base, planning continues.
    world.state = { head: tip, clean: true };
    await runs.resume(runId);
    expect(planner.calls).toHaveLength(2);
  });

  it("refuses resume with a dirty checkout at the recorded base", async () => {
    const world: World = {
      tip,
      state: { head: tip, clean: true },
      warnings: [],
    };
    const planner = new ScriptedPlanner([questions, questions]);
    const runs = runsFor(world, planner);
    const started = await runs.start(issue.url);
    await runs.answer(
      started.run.run_id,
      started.pending_questions[0]!.id,
      "x",
    );
    world.state = { head: tip, clean: false };
    await expect(runs.resume(started.run.run_id)).rejects.toThrow(
      "uncommitted changes or untracked files",
    );
    expect(planner.calls).toHaveLength(1);
  });

  it("gives runs created before SIP-005 only the clean-tree check, with a warning", async () => {
    const store = new PlanningStore(join(config.state_dir, "foundry.sqlite"));
    const runId = "run-00000000-0000-4000-8000-000000000001";
    store.createRun({
      run_id: runId,
      repository: "owner/repo",
      issue_number: 7,
      issue_url: issue.url,
      created_at: new Date().toISOString(),
    });
    store.put(runId, "issue", "snapshot", issue);
    const world: World = {
      tip,
      state: { head: other, clean: false },
      warnings: [],
    };
    const planner = new ScriptedPlanner([questions]);
    const runs = runsFor(world, planner);
    await expect(runs.resume(runId)).rejects.toThrow("untracked files");
    expect(world.warnings[0]).toContain("predates the recorded planning base");
    world.state = { head: other, clean: true };
    expect((await runs.resume(runId)).state).toBe("GRILLING");
    expect(planner.calls).toHaveLength(1);
    expect(runs.plannedBase(runId)).toBeUndefined();
  });
});

describe("SIP-005 K1: the base record is written with the run", () => {
  it("leaves no run when the base record cannot be written", () => {
    const store = new PlanningStore(join(config.state_dir, "foundry.sqlite"));
    const run = {
      run_id: "run-00000000-0000-4000-8000-000000000002",
      repository: "owner/repo",
      issue_number: 7,
      issue_url: issue.url,
      created_at: new Date().toISOString(),
    };
    const put = store.put.bind(store);
    store.put = () => {
      throw new Error("disk full");
    };
    expect(() => store.createRunWithBase(run, tip)).toThrow("disk full");
    store.put = put;
    expect(store.getRun(run.run_id)).toBeUndefined();
    store.createRunWithBase(run, tip);
    expect(store.get(run.run_id, "base", "planned")).toBe(tip);
  });
});

describe("SIP-005 K1: reading the base tip from GitHub", () => {
  const answer =
    (status: number, body: unknown = {}): typeof fetch =>
    async () =>
      new Response(JSON.stringify(body), { status });

  it("returns the branch's commit SHA with a read-only GET and the token", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl: typeof fetch = async (url, init) => {
      seen = { url: String(url), init: init! };
      return new Response(JSON.stringify({ commit: { sha: tip } }), {
        status: 200,
      });
    };
    expect(
      await readBaseTip("owner/repo", "main", { token: "t0k", fetchImpl }),
    ).toBe(tip);
    expect(seen!.url).toBe(
      "https://api.github.com/repos/owner/repo/branches/main",
    );
    expect(seen!.init.method).toBe("GET");
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe(
      "Bearer t0k",
    );
  });

  for (const [label, fetchImpl] of [
    [
      "a network error",
      (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    ],
    ["a 500", answer(500)],
    ["a 502", answer(502)],
    ["a 429", answer(429)],
    ["a rate-limit 403", answer(403, { message: "API rate limit exceeded" })],
    ["a 404 (missing branch)", answer(404)],
    ["a malformed SHA", answer(200, { commit: { sha: "nope" } })],
  ] as const)
    it(`fails with a plain error, never a transient one, on ${label}`, async () => {
      const error = await refusal(
        readBaseTip("owner/repo", "main", { token: "t", fetchImpl }),
      );
      expect(error.constructor).toBe(Error);
      expect(error).not.toBeInstanceOf(GitHubTransientError);
    });
});

describe("SIP-005 K1: base tip errors name the cause", () => {
  const read = (response: Response) =>
    refusal(
      readBaseTip("owner/repo", "main", {
        token: "t",
        fetchImpl: (async () => response) as typeof fetch,
      }),
    );

  it("points a refused or out-of-scope token (401, plain 403) at ONBOARDING B5", async () => {
    for (const status of [401, 403])
      expect((await read(new Response("{}", { status }))).message).toContain(
        "covers owner/repo (docs/ONBOARDING.md B5)",
      );
  });

  it("says to try later only for rate limits", async () => {
    const limited = new Response("{}", {
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
    });
    expect((await read(limited)).message).toContain("rate-limited");
    expect((await read(new Response("{}", { status: 429 }))).message).toContain(
      "rate-limited",
    );
  });
});

describe("SIP-005 K1: reading the checkout", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

  function repo(): { dir: string; head: string } {
    const dir = mkdtempSync(join(tmpdir(), "foundry-base-repo-"));
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "a\n");
    writeFileSync(join(dir, ".gitignore"), "ignored/\n");
    git(dir, "add", ".");
    git(
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "init",
    );
    return { dir, head: git(dir, "rev-parse", "HEAD") };
  }

  it("reports HEAD and a clean tree on a branch and on a detached HEAD", () => {
    const { dir, head } = repo();
    expect(readCheckoutState(dir)).toEqual({ head, clean: true });
    git(dir, "checkout", "-q", "--detach", head);
    expect(readCheckoutState(dir)).toEqual({ head, clean: true });
  });

  it("reports a modified tracked file and an untracked file as not clean", () => {
    const { dir } = repo();
    writeFileSync(join(dir, "a.txt"), "changed\n");
    expect(readCheckoutState(dir).clean).toBe(false);
    git(dir, "checkout", "-q", "--", "a.txt");
    writeFileSync(join(dir, "new.txt"), "new\n");
    expect(readCheckoutState(dir).clean).toBe(false);
  });

  it("does not count ignored files (a documented known limit)", () => {
    const { dir } = repo();
    execFileSync("mkdir", [join(dir, "ignored")]);
    writeFileSync(join(dir, "ignored", "cache.pyc"), "x");
    expect(readCheckoutState(dir).clean).toBe(true);
  });
});

describe("SIP-005 K1: the CLI's start exits 1 and creates nothing when the base tip cannot be read", () => {
  const issueJson = {
    number: 7,
    html_url: "https://github.com/owner/repo/issues/7",
    repository_url: "https://api.github.com/repos/owner/repo",
    title: "Add a flag",
    body: "",
    state: "open",
    user: { login: "owner" },
  };
  let savedToken: string | undefined;
  beforeEach(() => {
    savedToken = process.env.GITHUB_TOKEN;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
  });

  function configFile(): string {
    const file = join(config.state_dir, "..", `cfg-${Date.now()}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        repository: "owner/repo",
        checkout: config.checkout,
        base_branch: "main",
        state_dir: config.state_dir,
      }),
    );
    return file;
  }

  /** GitHub answers the issue, then the branch read with `branch`. */
  let requested: string[] = [];
  function github(branch: () => Promise<Response>): typeof fetch {
    requested = [];
    return (async (url: string | URL | Request) =>
      requested.push(String(url)) && String(url).includes("/branches/")
        ? branch()
        : new Response(JSON.stringify(issueJson), {
            status: 200,
          })) as typeof fetch;
  }

  for (const [label, branch] of [
    [
      "a network error",
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
    ["a 502", async () => new Response("{}", { status: 502 })],
    ["a 429", async () => new Response("{}", { status: 429 })],
    [
      "a rate-limit 403",
      async () =>
        new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
        }),
    ],
    ["a 404", async () => new Response("{}", { status: 404 })],
  ] as const)
    it(`on ${label}`, async () => {
      process.env.GITHUB_TOKEN = "read-token";
      vi.stubGlobal("fetch", github(branch));
      const code = await runPlanningCommand([
        "start",
        issueJson.html_url,
        "--config",
        configFile(),
      ]);
      expect(code).toBe(1);
      // The issue was read, so the failure is the branch read's.
      expect(requested).toEqual([
        "https://api.github.com/repos/owner/repo/issues/7",
        "https://api.github.com/repos/owner/repo/branches/main",
      ]);
      expectNoRun();
    });

  it("without GITHUB_TOKEN", async () => {
    delete process.env.GITHUB_TOKEN;
    vi.stubGlobal(
      "fetch",
      github(async () => {
        throw new Error("the branch must not be read without a token");
      }),
    );
    const code = await runPlanningCommand([
      "start",
      issueJson.html_url,
      "--config",
      configFile(),
    ]);
    expect(code).toBe(1);
    expectNoRun();
  });
});

describe("SIP-005 K1: status shows the planning base only when one is recorded", () => {
  it("is absent for a run created before SIP-005", async () => {
    const store = new PlanningStore(join(config.state_dir, "foundry.sqlite"));
    const runId = "run-00000000-0000-4000-8000-000000000003";
    store.createRun({
      run_id: runId,
      repository: "owner/repo",
      issue_number: 7,
      issue_url: issue.url,
      created_at: new Date().toISOString(),
    });
    store.put(runId, "issue", "snapshot", issue);
    const world: World = {
      tip,
      state: { head: tip, clean: true },
      warnings: [],
    };
    const status = await runsFor(world, new ScriptedPlanner([])).status(runId);
    expect(status.planned_base_sha).toBeUndefined();
  });
});
