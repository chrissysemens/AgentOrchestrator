import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
  ApprovalAttestation,
  GitHubApprovalPolicy,
} from "./github-approval-evidence.ts";
import { createReadOnlyGitHubApprovalGateway } from "./github-readonly-gateway.ts";
import type { AuthenticatedGitHubGet } from "./github-readonly-gateway.ts";
import { verifySignedSipApprovalAttestation } from "./signed-sip-attestation.ts";
import type {
  SignedSipApprovalAttestationStore,
  SipAttestationTrustPolicy,
} from "./signed-sip-attestation.ts";
import { captureSignedSipApproval } from "./trusted-sip-capture.ts";
import type { ImmutableSipAttestationSink } from "./trusted-sip-capture.ts";

/**
 * Signer-side configuration. Readable only by the signer identity
 * (`foundry-signer`); never referenced by the Foundry runtime config.
 */
export type SignerConfig = {
  private_key_file: string;
  key_id: string;
  store_dir: string;
  github_token_file: string;
  allowed_human_ids: number[];
  repositories: string[];
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function absolutePath(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !isAbsolute(value) ||
    value.split("/").includes("..")
  ) {
    throw new Error(`Invalid signer config: ${field} must be an absolute path`);
  }
  return value;
}

export function parseSignerConfig(raw: unknown): SignerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid signer config: object required");
  }
  const data = raw as Record<string, unknown>;
  const ids = data.allowed_human_ids;
  const repositories = data.repositories;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    !ids.every((id) => Number.isSafeInteger(id) && (id as number) > 0)
  ) {
    throw new Error(
      "Invalid signer config: allowed_human_ids must list numeric GitHub user IDs",
    );
  }
  if (
    !Array.isArray(repositories) ||
    repositories.length === 0 ||
    !repositories.every(
      (r) => typeof r === "string" && repositoryPattern.test(r),
    )
  ) {
    throw new Error(
      "Invalid signer config: repositories must list owner/name entries",
    );
  }
  if (
    typeof data.key_id !== "string" ||
    !/^[A-Za-z0-9_.-]{1,64}$/.test(data.key_id)
  ) {
    throw new Error(
      "Invalid signer config: key_id must be 1-64 safe characters",
    );
  }
  return {
    private_key_file: absolutePath(data.private_key_file, "private_key_file"),
    key_id: data.key_id,
    store_dir: absolutePath(data.store_dir, "store_dir"),
    github_token_file: absolutePath(
      data.github_token_file,
      "github_token_file",
    ),
    allowed_human_ids: ids as number[],
    repositories: repositories as string[],
  };
}

/**
 * Secret files must be regular files owned by the current (signer) user with
 * no group or world access. Opened with O_NOFOLLOW and checked on the open
 * descriptor, so a symlink or a swap between check and read is refused.
 */
export function readOwnerOnlySecret(path: string, label: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`${label} must not be a symbolic link`);
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${label} is not a regular file`);
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) {
      throw new Error(`${label} must be owned by the signer user`);
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error(
        `${label} must not be readable by group or others (chmod 600)`,
      );
    }
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

/**
 * An approval comment must consist of exactly one line and nothing else
 * (surrounding whitespace aside):
 *
 *   APPROVE SIP revision <revision> commit <40-hex commit> sha256 <64-hex digest>
 *
 * Requiring the whole body means what GitHub renders is exactly what is
 * signed: no approval can hide in an HTML comment, a code block, a collapsed
 * <details> section or after a Unicode line separator, and a comment that
 * merely mentions the identifiers ("please review…, not approved yet") is
 * never signed.
 */
const approvalBodyPattern =
  /^APPROVE SIP revision ([0-9]+(?:[.-][0-9A-Za-z]+)*) commit ([a-f0-9]{40}) sha256 ([a-f0-9]{64})$/;

/** Extract the exact SIP binding from an approval comment's body. */
export function parseApprovalBinding(body: string): {
  revision: string;
  gitSha: string;
  sha256: string;
} {
  const match = approvalBodyPattern.exec(body.trim());
  if (!match) {
    throw new Error(
      "Approval comment must consist of exactly one line and nothing else: APPROVE SIP revision <revision> commit <full commit SHA> sha256 <SHA-256>",
    );
  }
  const [, revision, gitSha, sha256] = match;
  return { revision: revision!, gitSha: gitSha!, sha256: sha256! };
}

export type CaptureRequest = {
  repository: string;
  issueNumber: number;
  commentId: number;
  sipPath: string;
};

export type CaptureDependencies = {
  get: AuthenticatedGitHubGet;
  store: ImmutableSipAttestationSink & SignedSipApprovalAttestationStore;
  privateKeyPem: string;
  keyId: string;
  allowedHumanIds: readonly number[];
  allowedRepositories: readonly string[];
};

/**
 * Trusted signer operation: authenticate the approval comment, bind it to the
 * exact SIP bytes at the stated commit, sign the attestation, retain it once
 * and verify the read-back. Any mismatch fails closed; nothing is replaced.
 */
export async function captureApproval(
  request: CaptureRequest,
  deps: CaptureDependencies,
): Promise<ApprovalAttestation> {
  if (!deps.allowedRepositories.includes(request.repository)) {
    throw new Error("Repository is not in the signer's allowed repositories");
  }
  if (!Number.isSafeInteger(request.issueNumber) || request.issueNumber <= 0) {
    throw new Error("Invalid issue number");
  }
  const probe = createReadOnlyGitHubApprovalGateway(
    deps.get,
    request.sipPath,
    "unbound",
  );
  const comment = await probe.fetchComment(
    request.repository,
    request.commentId,
  );
  if (comment.issue_number !== request.issueNumber) {
    throw new Error("Approval comment is not on the requested issue");
  }
  const binding = parseApprovalBinding(comment.body);
  const gateway = createReadOnlyGitHubApprovalGateway(
    deps.get,
    request.sipPath,
    binding.revision,
    { [binding.gitSha]: binding.revision },
  );
  const sip = await gateway.fetchSipAtCommit(
    request.repository,
    binding.gitSha,
  );
  const actual = createHash("sha256")
    .update(sip.utf8_content, "utf8")
    .digest("hex");
  if (actual !== binding.sha256) {
    throw new Error(
      "SIP bytes at the stated commit do not match the stated SHA-256",
    );
  }
  const attestation: ApprovalAttestation = {
    repository: request.repository,
    issue_number: request.issueNumber,
    comment_id: request.commentId,
    author_id: comment.author_id,
    sip_revision: binding.revision,
    sip_git_sha: binding.gitSha,
    sip_sha256: binding.sha256,
    approved_at: comment.created_at,
  };
  const policy: GitHubApprovalPolicy = {
    repository: request.repository,
    issue_number: request.issueNumber,
    allowed_human_ids: deps.allowedHumanIds,
  };
  // Re-authenticates the comment (author, edits, binding) before signing.
  await captureSignedSipApproval(policy, attestation, {
    fetchComment: (repository, commentId) =>
      gateway.fetchComment(repository, commentId),
    sink: deps.store,
    privateKeyPem: deps.privateKeyPem,
    keyId: deps.keyId,
  });
  const trust: SipAttestationTrustPolicy = {
    trusted_keys: { [deps.keyId]: publicKeyPemFor(deps.privateKeyPem) },
  };
  const readBack = await verifySignedSipApprovalAttestation(
    deps.store,
    trust,
    request.repository,
    request.commentId,
  );
  if (!readBack || JSON.stringify(readBack) !== JSON.stringify(attestation)) {
    throw new Error(
      "Retained attestation read-back does not match what was signed",
    );
  }
  return attestation;
}

export function publicKeyPemFor(privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Signing key must be Ed25519");
  }
  return createPublicKey(key)
    .export({ type: "spki", format: "pem" })
    .toString();
}

function createOnce(path: string, content: string, mode: number): void {
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Create an Ed25519 signing key (owner-only, create-once) and a public
 * trusted-keys file for the Foundry runtime. Never overwrites either file.
 */
export function generateSigningKey(
  directory: string,
  keyId: string,
): { privateKeyFile: string; trustedKeysFile: string } {
  if (!isAbsolute(directory))
    throw new Error("Absolute output directory required");
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(keyId)) {
    throw new Error("Key ID must be 1-64 safe characters");
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyFile = join(directory, "signing-key.pem");
  const trustedKeysFile = join(directory, "trusted-keys.json");
  createOnce(
    privateKeyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    0o600,
  );
  createOnce(
    trustedKeysFile,
    `${JSON.stringify(
      {
        trusted_keys: {
          [keyId]: publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
        revoked_key_ids: [],
      },
      null,
      2,
    )}\n`,
    0o644,
  );
  return { privateKeyFile, trustedKeysFile };
}
