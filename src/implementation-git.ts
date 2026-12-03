import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TarEntry } from "./sandbox-tar.ts";
import type { BaseEntry, FileChange } from "./snapshot-policy.ts";
import { exportedBaseFiles } from "./snapshot-policy.ts";

/**
 * Hardened Git for the runtime (SIP-003 step 4). Every command ignores system
 * and global configuration, disables hooks and fsmonitor, and never runs
 * through the working tree: agent content reaches Git only as blobs written
 * with `hash-object --no-filters --stdin`.
 */
export const hardenedGitEnvironment = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
} as const;

const hardenedConfig = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
];

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    /** Bounded, token-redacted stderr; for classification only. */
    readonly detail: string,
  ) {
    super(message);
    this.name = "GitCommandError";
  }
}

export type GitRunOptions = {
  input?: Buffer | string;
  /** Extra environment (only the askpass variables are ever added). */
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Values to redact from any error detail. */
  redact?: readonly string[];
};

/** Environment for every runtime Git process: no inherited secrets. */
export function gitEnvironment(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = { ...hardenedGitEnvironment };
  for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "TZ"]) {
    const value = source[name];
    if (typeof value === "string") env[name] = value;
  }
  return { ...env, ...extra };
}

export type HardenedGitOptions = {
  /** Tests only: allow file:// remotes (production allows HTTPS only). */
  allowFileProtocol?: boolean;
  /** Tests only: observe every spawned argv and environment. */
  onSpawn?: (argv: readonly string[], env: Record<string, string>) => void;
};

export class HardenedGit {
  constructor(
    private readonly repository: string,
    private readonly options: HardenedGitOptions = {},
  ) {}

  run(args: readonly string[], options: GitRunOptions = {}): Promise<Buffer> {
    const argv = [
      "-C",
      this.repository,
      ...hardenedConfig,
      ...(this.options.allowFileProtocol
        ? ["-c", "protocol.file.allow=always"]
        : []),
      ...args,
    ];
    const env = gitEnvironment(process.env, options.env);
    this.options.onSpawn?.(argv, env);
    return new Promise((resolve, reject) => {
      const child = spawn("git", argv, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      let outBytes = 0;
      let err = "";
      const limit = options.maxOutputBytes ?? 256 * 1024 * 1024;
      const timer = setTimeout(
        () => child.kill("SIGKILL"),
        options.timeoutMs ?? 120_000,
      );
      child.stdout.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > limit) child.kill("SIGKILL");
        else out.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (err.length < 8192) err += chunk.toString("utf8");
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(
          new GitCommandError(
            `git could not start: ${error.message}`,
            null,
            "",
          ),
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && outBytes <= limit) return resolve(Buffer.concat(out));
        let detail = err;
        for (const secret of options.redact ?? [])
          if (secret) detail = detail.split(secret).join("[redacted]");
        reject(
          new GitCommandError(
            `git ${args[0]} failed (exit ${String(code)})`,
            code,
            detail.slice(0, 2000),
          ),
        );
      });
    });
  }

  async text(
    args: readonly string[],
    options?: GitRunOptions,
  ): Promise<string> {
    return (await this.run(args, options)).toString("utf8").trim();
  }

  /**
   * Refuse URL rewrites in the checkout's own configuration: they would send
   * the token wherever they point. (System and global config are ignored.)
   */
  async assertNoUrlRewrites(): Promise<void> {
    let rewrites = "";
    try {
      rewrites = await this.text([
        "config",
        "--get-regexp",
        "^url\\..*\\.(pushinsteadof|insteadof)$",
      ]);
    } catch (error) {
      // Exit 1 means no matching key: the expected case.
      if (error instanceof GitCommandError && error.exitCode === 1) return;
      throw error;
    }
    if (rewrites)
      throw new Error(
        "The runtime checkout configures url.*.insteadOf rewrites; remove them before implementing",
      );
  }

  /** `git ls-tree -r` at a commit: every tracked path with its mode and blob. */
  async baseManifest(commit: string): Promise<BaseEntry[]> {
    const raw = await this.run(["ls-tree", "-r", "-z", "--full-tree", commit]);
    const entries: BaseEntry[] = [];
    for (const record of raw.toString("utf8").split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      const [mode, , blob] = record.slice(0, tab).split(" ");
      entries.push({ path: record.slice(tab + 1), mode: mode!, blob: blob! });
    }
    return entries;
  }

  async blob(sha: string): Promise<Buffer> {
    return this.run(["cat-file", "blob", sha]);
  }

  /**
   * The base archive exported to the sandbox: regular files only, built from
   * the object database (not `git archive`, so export-ignore and export-subst
   * cannot distort it). Symlinks and gitlinks are never exported.
   */
  async baseArchiveEntries(
    manifest: readonly BaseEntry[],
  ): Promise<TarEntry[]> {
    const entries: TarEntry[] = [];
    const directories = new Set<string>();
    for (const file of exportedBaseFiles(manifest)) {
      const parts = file.path.split("/");
      for (let i = 1; i < parts.length; i++)
        directories.add(parts.slice(0, i).join("/"));
    }
    for (const directory of [...directories].sort())
      entries.push({ type: "directory", path: directory, mode: 0o755 });
    for (const file of exportedBaseFiles(manifest)) {
      entries.push({
        type: "file",
        path: file.path,
        mode: file.mode === "100755" ? 0o755 : 0o644,
        content: await this.blob(file.blob),
      });
    }
    return entries;
  }

  /**
   * Stage changes on a private temporary index that starts from the base
   * commit, and return the resulting tree. Only plumbing is used.
   */
  async buildTree(
    base: string,
    changes: readonly FileChange[],
  ): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "foundry-index-"));
    const index = join(dir, "index");
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.run(["read-tree", base], { env });
      for (const change of changes) {
        if (change.kind === "delete") {
          await this.run(
            ["update-index", "--force-remove", "--", change.path],
            { env },
          );
          continue;
        }
        const blob = await this.text(
          ["hash-object", "-w", "--no-filters", "--stdin"],
          { input: change.content },
        );
        await this.run(
          [
            "update-index",
            "--add",
            "--cacheinfo",
            `${change.mode},${blob},${change.path}`,
          ],
          { env },
        );
      }
      return await this.text(["write-tree"], { env });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async commitTree(input: {
    tree: string;
    parent: string;
    message: string;
    name: string;
    email: string;
  }): Promise<string> {
    const identity = {
      GIT_AUTHOR_NAME: input.name,
      GIT_AUTHOR_EMAIL: input.email,
      GIT_COMMITTER_NAME: input.name,
      GIT_COMMITTER_EMAIL: input.email,
    };
    return this.text(["commit-tree", input.tree, "-p", input.parent], {
      input: input.message,
      env: identity,
    });
  }

  /** Commit metadata used to accept or discard a local branch on resume. */
  async describeCommit(
    commit: string,
  ): Promise<{ tree: string; parents: string[]; message: string }> {
    const raw = await this.text(["cat-file", "commit", commit]);
    const [head, ...body] = raw.split("\n\n");
    const lines = head!.split("\n");
    return {
      tree: lines.find((l) => l.startsWith("tree "))!.slice(5),
      parents: lines
        .filter((l) => l.startsWith("parent "))
        .map((l) => l.slice(7)),
      message: body.join("\n\n"),
    };
  }

  async resolveRef(ref: string): Promise<string | undefined> {
    try {
      return await this.text([
        "rev-parse",
        "--verify",
        "--quiet",
        `${ref}^{commit}`,
      ]);
    } catch {
      return undefined;
    }
  }

  /** Create or move a local ref, only from the expected old value ("" = absent). */
  async updateRef(
    ref: string,
    value: string,
    expectedOld: string,
  ): Promise<void> {
    await this.run(["update-ref", ref, value, expectedOld || "0".repeat(40)]);
  }
}

/**
 * Credentials for network Git commands: the token travels in an environment
 * variable read by a fixed askpass script, never in argv, URLs or config.
 */
export class AskPass {
  private readonly dir: string;
  readonly script: string;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "foundry-askpass-"));
    this.script = join(this.dir, `askpass-${randomUUID()}.sh`);
    writeFileSync(
      this.script,
      '#!/bin/sh\ncase "$1" in\n  Username*) printf "%s\\n" x-access-token ;;\n  *) printf "%s\\n" "$FOUNDRY_GIT_TOKEN" ;;\nesac\n',
      { mode: 0o700 },
    );
    chmodSync(this.script, 0o700);
  }

  env(token: string): Record<string, string> {
    return { GIT_ASKPASS: this.script, FOUNDRY_GIT_TOKEN: token };
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export const githubRemote = (repository: string) =>
  `https://github.com/${repository}.git`;

/** Look up one remote branch by exact ref; undefined when it does not exist. */
export async function remoteBranchHead(
  git: HardenedGit,
  remote: string,
  branch: string,
  token: string,
  askpass: AskPass,
): Promise<string | undefined> {
  const out = await git.text(
    ["ls-remote", "--heads", remote, `refs/heads/${branch}`],
    { env: askpass.env(token), redact: [token], timeoutMs: 60_000 },
  );
  const line = out
    .split("\n")
    .find((l) => l.endsWith(`\trefs/heads/${branch}`));
  return line?.split("\t")[0];
}
