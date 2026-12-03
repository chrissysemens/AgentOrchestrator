#!/usr/bin/env node
// Test-only stand-in for the Claude Code CLI. Never a real agent.
// Behaviour is chosen by FAKE_CLAUDE_MODE; it records its arguments and
// environment variable names so tests can assert on the invocation.
import { readFileSync, writeFileSync } from "node:fs";

const mode = process.env.FAKE_CLAUDE_MODE ?? "success";
const args = process.argv.slice(2);
// The prompt arrives on stdin, as with the real CLI.
const prompt = mode === "sleep" ? "" : readFileSync(0, "utf8");
if (process.env.FAKE_CLAUDE_RECORD) {
  writeFileSync(
    process.env.FAKE_CLAUDE_RECORD,
    JSON.stringify({
      args,
      envNames: Object.keys(process.env).sort(),
      cwd: process.cwd(),
      promptBytes: Buffer.byteLength(prompt),
      promptStart: prompt.slice(0, 40),
    }),
  );
}
const envelope = (extra) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    ...extra,
  });

switch (mode) {
  case "success":
    process.stdout.write(
      envelope({
        structured_output: JSON.parse(
          process.env.FAKE_CLAUDE_OUTPUT ?? '{"ok":true}',
        ),
      }),
    );
    break;
  case "malformed":
    process.stdout.write("this is not json");
    break;
  case "no-structured":
    process.stdout.write(envelope({ result: "plain text" }));
    break;
  case "nonzero":
    process.stderr.write("something went wrong");
    process.exit(7);
    break;
  case "auth":
    process.stderr.write("Invalid API key · Please run /login");
    process.exit(1);
    break;
  case "usage":
    process.stdout.write(
      envelope({
        subtype: "error_during_execution",
        is_error: true,
        result: "Claude AI usage limit reached",
      }),
    );
    break;
  case "sleep":
    setTimeout(() => {}, 60_000);
    break;
  case "flood":
    process.stdout.write("x".repeat(256 * 1024));
    break;
  default:
    process.exit(9);
}
