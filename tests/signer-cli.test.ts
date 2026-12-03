import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planningCommands, runPlanningCommand } from "../src/planning-cli.ts";
import { validateCaptureArguments } from "../src/signer-cli.ts";

const entry = resolve("src/signer-cli.ts");

/** Every module the signer entrypoint loads, following relative imports. */
function signerModuleGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (graph.has(file)) continue;
    const source = readFileSync(file, "utf8");
    const specifiers = [
      ...source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"/gm),
      ...source.matchAll(/^\s*import\s+"([^"]+)"/gm),
    ].map((m) => m[1]!);
    graph.set(file, specifiers);
    for (const specifier of specifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        pending.push(resolve(dirname(file), specifier));
      }
    }
  }
  return graph;
}

describe("signer entrypoint", () => {
  it("loads no npm packages, only Node built-ins and repository modules", () => {
    const external = [...signerModuleGraph().values()]
      .flat()
      .filter(
        (s) =>
          !s.startsWith("node:") && !s.startsWith("./") && !s.startsWith("../"),
      );
    expect(external).toEqual([]);
  });

  it("loads exactly the reviewed modules, and not SIP-005's base-tip reader (the signer stays unchanged)", () => {
    const modules = [...signerModuleGraph().keys()]
      .map((file) => file.slice(resolve("src").length + 1))
      .sort();
    expect(modules).toEqual([
      "file-sip-attestation-store.ts",
      "github-approval-evidence.ts",
      "github-approval-resolver.ts",
      "github-readonly-gateway.ts",
      "signed-sip-attestation.ts",
      "signer-cli.ts",
      "sip-approval-capture.ts",
      "sip-approval.ts",
      "trusted-github-http.ts",
      "trusted-sip-capture.ts",
    ]);
    expect(modules).not.toContain("checkout-base.ts");
  });

  it("runs under plain Node.js type stripping, without tsx, and never touches the temporary directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-signer-cli-"));
    const result = spawnSync(
      process.execPath,
      [entry, "generate-signing-key", dir, "--key-id", "test-key"],
      {
        // No TMPDIR and no tsx loader: a fresh, empty environment like the wrapper's.
        env: { PATH: "/usr/bin:/bin", TMPDIR: "/nonexistent-tmp" },
        encoding: "utf8",
      },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("signing-key.pem");
  });

  it("reports usage and fails for an unknown command", () => {
    const result = spawnSync(process.execPath, [entry, "sign-anything"], {
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("capture-approval --signer-config");
  });
});

describe("signer capture arguments", () => {
  const ok = [
    "owner/repo",
    "1",
    "7253220178",
    "docs/plans/1-dark-mode.md",
  ] as const;
  it("accepts the expected shapes", () => {
    expect(() => validateCaptureArguments(...ok)).not.toThrow();
  });
  it.each([
    [["owner/repo;id", "1", "2", "docs/a.md"], "owner/name"],
    [["owner/repo", "1 2", "2", "docs/a.md"], "decimal"],
    [["owner/repo", "1", "0x2", "docs/a.md"], "decimal"],
    [["owner/repo", "1", "2", "../a.md"], "SIP path"],
    [["owner/repo", "1", "2", "/etc/a.md"], "SIP path"],
    [["owner/repo", "1", "2", "docs/a.md;rm"], "SIP path"],
    [["owner/repo", "1", "2", "docs/$(id).md"], "SIP path"],
  ])("refuses %j", (args, message) => {
    expect(() =>
      validateCaptureArguments(...(args as [string, string, string, string])),
    ).toThrow(message);
  });
});

describe("runtime CLI", () => {
  it("does not expose the signer commands", async () => {
    expect(planningCommands.has("capture-approval")).toBe(false);
    expect(planningCommands.has("generate-signing-key")).toBe(false);
  });
});

describe("approve-sip CLI", () => {
  const saved = process.env.GITHUB_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  });

  it("refuses with exit code 3 when approval preflight is not operational", async () => {
    delete process.env.GITHUB_TOKEN;
    const base = mkdtempSync(join(tmpdir(), "foundry-cli-"));
    const configFile = join(base, "foundry.config.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        repository: "owner/repo",
        checkout: join(base, "checkout"),
        base_branch: "main",
        state_dir: join(base, "state"),
        approval: {
          allowed_human_ids: [46443589],
          attestation_dir: join(base, "store"),
          trusted_keys_file: join(base, "trusted-keys.json"),
        },
      }),
    );
    const code = await runPlanningCommand([
      "approve-sip",
      "run-1",
      "1",
      "e".repeat(64),
      "--comment-id",
      "9001",
      "--git-sha",
      "c".repeat(40),
      "--sip-path",
      "docs/plans/sip.md",
      "--config",
      configFile,
    ]);
    expect(code).toBe(3);
  });
});
