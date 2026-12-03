import { execFile } from "node:child_process";
import { plannerEnvironment } from "./claude-code-planner.ts";

/** Claude Code `-p`, `--json-schema`, `--restricted` and `--tools` are required. */
export const minimumClaudeCodeVersion = [2, 1, 0] as const;

export type PreflightReport = {
  executable: string;
  version: string;
  auth_method: string;
};

export type RunCommand = (
  executable: string,
  args: readonly string[],
) => Promise<{ code: number; stdout: string }>;

const runCommand: RunCommand = (executable, args) =>
  new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args],
      {
        env: plannerEnvironment(process.env),
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new Error("Claude Code executable not found"));
          return;
        }
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout) });
      },
    );
  });

function versionAtLeast(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const parts = match.slice(1, 4).map(Number);
  for (let index = 0; index < 3; index++) {
    const have = parts[index]!;
    const need = minimumClaudeCodeVersion[index]!;
    if (have !== need) return have > need;
  }
  return true;
}

/**
 * Check executable availability, version, noninteractive support and the
 * configured authentication method. Only the version and auth method are
 * returned; the raw authentication response is discarded.
 */
export async function preflightClaudeCode(
  executable: string,
  expectedAuthMethod: string,
  run: RunCommand = runCommand,
): Promise<PreflightReport> {
  const versionResult = await run(executable, ["--version"]);
  const version = versionResult.stdout.trim().split(/\s+/)[0] ?? "";
  if (versionResult.code !== 0 || !versionAtLeast(version)) {
    throw new Error(
      `Claude Code ${minimumClaudeCodeVersion.join(".")} or later is required for noninteractive planning`,
    );
  }
  const authResult = await run(executable, ["auth", "status", "--json"]);
  let status: Record<string, unknown>;
  try {
    status = JSON.parse(authResult.stdout) as Record<string, unknown>;
  } catch {
    throw new Error("Claude Code authentication status could not be read");
  }
  if (status.loggedIn !== true) {
    throw new Error("Claude Code is not logged in");
  }
  if (status.authMethod !== expectedAuthMethod) {
    throw new Error(
      "Claude Code authentication method differs from the configured method; refusing to switch",
    );
  }
  return { executable, version, auth_method: expectedAuthMethod };
}
