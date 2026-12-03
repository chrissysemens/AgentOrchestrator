import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeCodePlanningProvider,
  parseClaudeResult,
  plannerArguments,
  plannerEnvironment,
} from "../src/claude-code-planner.ts";
import { PlanningProviderError } from "../src/planning-provider.ts";

const fake = new URL("./fixtures/fake-claude.mjs", import.meta.url).pathname;
const workdir = mkdtempSync(join(tmpdir(), "foundry-planner-"));
const schema = { type: "object" };

function provider(
  mode: string,
  extra: Record<string, string> = {},
  limits = { timeoutMs: 10_000, maxOutputBytes: 64 * 1024 },
) {
  return new ClaudeCodePlanningProvider({
    executable: fake,
    limits,
    extraEnv: { FAKE_CLAUDE_MODE: mode, ...extra },
  });
}

async function failure(
  promise: Promise<unknown>,
): Promise<PlanningProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PlanningProviderError);
    return error as PlanningProviderError;
  }
  throw new Error("Expected the planner to fail");
}

describe("Claude Code planning adapter", () => {
  it("returns validated structured output from a successful run", async () => {
    const result = await provider("success", {
      FAKE_CLAUDE_OUTPUT: '{"status":"sip"}',
    }).plan({ cwd: workdir, prompt: "plan", outputSchema: schema });
    expect(result).toEqual({
      output: { status: "sip" },
      provider: "claude-code",
    });
  });

  it("invokes Claude Code read-only, non-interactively, in the given directory, without secrets", async () => {
    const record = join(workdir, "invocation.json");
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "must-not-leak";
    try {
      await provider("success", { FAKE_CLAUDE_RECORD: record }).plan({
        cwd: workdir,
        prompt: "plan",
        outputSchema: schema,
      });
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
    }
    const seen = JSON.parse(readFileSync(record, "utf8")) as {
      args: string[];
      envNames: string[];
      cwd: string;
      promptStart: string;
    };
    expect(seen.cwd).toBe(workdir);
    expect(seen.args).toEqual(plannerArguments(schema));
    expect(seen.args).not.toContain("plan");
    expect(seen.promptStart).toBe("plan");
    expect(seen.args).toContain("--restricted");
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(seen.envNames).not.toContain("GITHUB_TOKEN");
  });

  it("sends prompts larger than the Linux argument limit through stdin", async () => {
    const record = join(workdir, "large.json");
    const prompt = "x".repeat(200 * 1024);
    await provider("success", { FAKE_CLAUDE_RECORD: record }).plan({
      cwd: workdir,
      prompt,
      outputSchema: schema,
    });
    const seen = JSON.parse(readFileSync(record, "utf8")) as {
      promptBytes: number;
    };
    expect(seen.promptBytes).toBe(prompt.length);
  });

  it("passes only allow-listed environment variables", () => {
    expect(
      plannerEnvironment({
        PATH: "/bin",
        HOME: "/home/x",
        USER: "owner",
        LOGNAME: "owner",
        GITHUB_TOKEN: "t",
        GH_TOKEN: "t",
        ANTHROPIC_API_KEY: "k",
        CLAUDE_CODE_OAUTH_TOKEN: "o",
        AWS_SECRET_ACCESS_KEY: "s",
      }),
    ).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      USER: "owner",
      LOGNAME: "owner",
    });
  });

  it.each([
    ["malformed", "MALFORMED_RESPONSE"],
    ["no-structured", "MALFORMED_RESPONSE"],
    ["nonzero", "NONZERO_EXIT"],
    ["auth", "AUTHENTICATION_FAILED"],
    ["usage", "USAGE_EXHAUSTED"],
  ])("classifies the %s failure as %s", async (mode, code) => {
    const error = await failure(
      provider(mode).plan({
        cwd: workdir,
        prompt: "plan",
        outputSchema: schema,
      }),
    );
    expect(error.code).toBe(code);
    expect(error.message).not.toContain("something went wrong");
  });

  it("stops a run that exceeds the time limit", async () => {
    const error = await failure(
      provider("sleep", {}, { timeoutMs: 300, maxOutputBytes: 1024 }).plan({
        cwd: workdir,
        prompt: "plan",
        outputSchema: schema,
      }),
    );
    expect(error.code).toBe("TIMEOUT");
  });

  it("stops a run that exceeds the output limit", async () => {
    const error = await failure(
      provider("flood", {}, { timeoutMs: 10_000, maxOutputBytes: 1024 }).plan({
        cwd: workdir,
        prompt: "plan",
        outputSchema: schema,
      }),
    );
    expect(error.code).toBe("OUTPUT_LIMIT");
  });

  it("supports cancellation", async () => {
    const controller = new AbortController();
    const pending = provider("sleep").plan({
      cwd: workdir,
      prompt: "plan",
      outputSchema: schema,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    expect((await failure(pending)).code).toBe("CANCELLED");
  });

  it("reports a missing executable and refuses relative working directories", async () => {
    const missing = new ClaudeCodePlanningProvider({
      executable: join(workdir, "no-such-claude"),
    });
    expect(
      (
        await failure(
          missing.plan({ cwd: workdir, prompt: "p", outputSchema: schema }),
        )
      ).code,
    ).toBe("UNAVAILABLE");
    await expect(
      provider("success").plan({
        cwd: "relative",
        prompt: "p",
        outputSchema: schema,
      }),
    ).rejects.toThrow("absolute");
  });

  it("rejects result envelopes of the wrong type", () => {
    expect(() => parseClaudeResult('{"type":"assistant"}')).toThrow(
      "wrong type",
    );
    expect(() => parseClaudeResult("[]")).toThrow("unexpected result envelope");
  });
});
