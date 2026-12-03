import {
  accessSync,
  constants,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { createPublicKey } from "node:crypto";
import type { FoundryConfig } from "./foundry-config.ts";

export type ApprovalPreflight = {
  operational: boolean;
  mode: "pilot (local store)" | "not configured";
  problems: string[];
};

export type TokenProbe = (
  token: string,
  repository: string,
) => Promise<boolean>;

/** Read-only probe: the runtime token can read the repository's issues and contents. */
export const probeRuntimeToken: TokenProbe = async (token, repository) => {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  for (const path of [`issues?per_page=1`, `contents/`]) {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/${path}`,
      { headers, redirect: "error", signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) return false;
  }
  return true;
};

const canAccess = (path: string, mode: number): boolean => {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
};

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * True when the path, or any directory on the way to it, is a symbolic link.
 * A link could be repointed later by whoever controls the directory it sits
 * in, so approval paths must be fully resolved already.
 */
const viaSymlink = (path: string): boolean =>
  realpathSync(path) !== resolve(path);

/**
 * Why the runtime user could change what lives at `path`, or undefined.
 * A user can change a path it owns (chmod), one it can write, or one that is
 * group/world-writable; it can also replace the path by renaming or
 * recreating it through any writable ancestor directory. A writable
 * sticky-bit ancestor (such as /tmp) only lets the runtime rename entries it
 * owns, so it counts only when the runtime owns the next path component.
 */
function runtimeCanModify(
  path: string,
  uid: number | undefined,
): string | undefined {
  const real = realpathSync(path);
  const info = statSync(real);
  if (uid !== undefined && info.uid === uid)
    return "is owned by the runtime user";
  if ((info.mode & 0o022) !== 0) return "is group- or world-writable";
  if (canAccess(real, constants.W_OK)) return "is writable by the runtime user";
  let childUid = info.uid;
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    const parent = statSync(dir);
    const sticky = (parent.mode & 0o1000) !== 0;
    const owned = uid !== undefined && parent.uid === uid;
    if (owned || canAccess(dir, constants.W_OK)) {
      if (owned || !sticky || childUid === uid) {
        return `can be replaced through ${dir}, which the runtime user can modify`;
      }
    }
    if (dir === dirname(dir)) return undefined;
    childUid = parent.uid;
  }
}

/**
 * Report whether trusted approval verification is operational for the
 * current (runtime) user. "Operational" here is always the supervised pilot
 * mode backed by a local store; it is never reported as production.
 */
export async function preflightApproval(
  config: FoundryConfig,
  runtimeToken: string | undefined,
  probe: TokenProbe = probeRuntimeToken,
  /** The runtime user's uid. A test seam; defaults to the current process. */
  uid: number | undefined = process.getuid?.(),
): Promise<ApprovalPreflight> {
  const approval = config.approval;
  if (!approval) {
    return {
      operational: false,
      mode: "not configured",
      problems: ["no approval configuration"],
    };
  }
  const problems: string[] = [];
  try {
    const trust = JSON.parse(
      readFileSync(approval.trusted_keys_file, "utf8"),
    ) as {
      trusted_keys?: Record<string, string>;
    };
    const keys = Object.values(trust.trusted_keys ?? {});
    if (keys.length === 0) problems.push("trusted-keys file lists no keys");
    for (const pem of keys) {
      if (createPublicKey(pem).asymmetricKeyType !== "ed25519") {
        problems.push("trusted-keys file contains a non-Ed25519 key");
      }
    }
  } catch {
    problems.push("trusted-keys file is missing or unreadable");
  }
  try {
    if (viaSymlink(approval.trusted_keys_file)) {
      problems.push(
        "trusted-keys path must not be or pass through a symbolic link",
      );
    } else if (!statSync(approval.trusted_keys_file).isFile()) {
      problems.push("trusted-keys file is not a regular file");
    } else {
      const reason = runtimeCanModify(approval.trusted_keys_file, uid);
      if (reason) {
        problems.push(
          `trusted-keys file ${reason} (it must be root-owned and read-only to the runtime)`,
        );
      }
    }
  } catch {
    // Missing or unreadable: already reported above.
  }
  try {
    const info = statSync(approval.attestation_dir);
    if (!info.isDirectory()) {
      problems.push("attestation store is not a directory");
    } else if (viaSymlink(approval.attestation_dir)) {
      problems.push(
        "attestation store path must not be or pass through a symbolic link",
      );
    } else {
      const reason = runtimeCanModify(approval.attestation_dir, uid);
      if (reason) {
        problems.push(`attestation store ${reason} (must be signer-only)`);
      }
      if (
        !canAccess(approval.attestation_dir, constants.R_OK | constants.X_OK)
      ) {
        problems.push(
          "attestation store is not readable by the runtime user (add it to the store group, then start a fresh login session)",
        );
      }
    }
  } catch {
    problems.push("attestation store directory is missing");
  }
  if (!approval.signer_dir) {
    problems.push(
      "approval.signer_dir is not configured, so key isolation cannot be checked",
    );
  } else {
    problems.push(...signerDirectoryProblems(approval.signer_dir, uid));
  }
  if (!runtimeToken) {
    problems.push("no runtime GITHUB_TOKEN (read-only) is set");
  } else if (
    !(await probe(runtimeToken, config.repository).catch(() => false))
  ) {
    problems.push(
      "the runtime token cannot read the repository's issues and contents",
    );
  }
  return {
    operational: problems.length === 0,
    mode: "pilot (local store)",
    problems,
  };
}

/**
 * The signer directory must exist and be inaccessible to the runtime. This
 * is a proxy for key isolation, not proof of it: the signer config decides
 * where the key really lives, and capture separately refuses secrets that are
 * not owner-only. A missing directory proves nothing, and neither does one
 * the runtime cannot even look up (its parent may hide a missing directory),
 * so both are problems. The parent must be traversable by the runtime.
 */
function signerDirectoryProblems(
  signerDir: string,
  uid: number | undefined,
): string[] {
  let info;
  try {
    info = statSync(signerDir);
  } catch (error) {
    if (errorCode(error) === "EACCES") {
      return [
        "the signer directory cannot be checked: the runtime user cannot look it up (make its parent directory traversable, e.g. 0750 with group foundry-approvals)",
      ];
    }
    return [
      "the signer directory does not exist, so key isolation cannot be checked",
    ];
  }
  if (!info.isDirectory()) return ["the signer directory is not a directory"];
  if (viaSymlink(signerDir)) {
    return [
      "the signer directory path must not be or pass through a symbolic link",
    ];
  }
  if (uid !== undefined && info.uid === uid) {
    return ["the signer directory is owned by the runtime user"];
  }
  if (
    canAccess(signerDir, constants.R_OK) ||
    canAccess(signerDir, constants.X_OK)
  ) {
    return [
      "the signer directory (private key, signer token) is accessible to the runtime user",
    ];
  }
  return [];
}
