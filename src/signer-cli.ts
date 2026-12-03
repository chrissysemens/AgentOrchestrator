/**
 * Trusted signer entrypoint (SIP-002). Run as the signer identity with plain
 * Node.js (built-in type stripping), never through tsx: tsx keeps a compiled
 * module cache in the shared temporary directory, which another local user
 * could pre-create and fill with code that would then run as the signer.
 *
 * Keep this module graph free of npm dependencies and of TypeScript syntax
 * that type stripping cannot run (enums, parameter properties, namespaces).
 */
import { pathToFileURL } from "node:url";
import { FileSipAttestationStore } from "./file-sip-attestation-store.ts";
import {
  captureApproval,
  generateSigningKey,
  parseSignerConfig,
  readOwnerOnlySecret,
} from "./sip-approval-capture.ts";
import { createTrustedGitHubGet } from "./trusted-github-http.ts";

export const signerCommands = new Set([
  "generate-signing-key",
  "capture-approval",
]);

export const signerUsage = `Trusted approval capture (run as the signer identity, e.g. sudo -u foundry-signer foundry-signer-cli):
  generate-signing-key <output-dir> --key-id <id>
  capture-approval --signer-config <path> <owner/repo> <issue-number> <comment-id> --sip-path <path>`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--"))
    throw new Error(`${name} needs a value`);
  args.splice(index, 2);
  return value;
}

/**
 * Strict argument shapes, so a pasted command cannot smuggle anything
 * unexpected into the signer: repository owner/name, decimal IDs and a
 * plain relative SIP path.
 */
export function validateCaptureArguments(
  repository: string,
  issue: string,
  commentId: string,
  sipPath: string,
): void {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Repository must be owner/name");
  }
  if (
    !/^[1-9][0-9]{0,15}$/.test(issue) ||
    !/^[1-9][0-9]{0,15}$/.test(commentId)
  ) {
    throw new Error(
      "Issue number and comment ID must be positive decimal numbers",
    );
  }
  if (
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.md$/.test(sipPath) ||
    sipPath.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error(
      "SIP path must be a relative path to a .md file using only letters, digits, '.', '_', '-' and '/'",
    );
  }
}

/** Throws on failure; the caller reports the message and sets the exit code. */
export async function runSignerCommand(input: string[]): Promise<void> {
  const args = [...input];
  if (args[0] === "generate-signing-key") {
    const keyId = option(args, "--key-id") ?? "";
    if (args.length !== 2) {
      throw new Error("Usage: generate-signing-key <output-dir> --key-id <id>");
    }
    const files = generateSigningKey(args[1]!, keyId);
    console.log(
      [
        `Private key (signer only, keep 0600): ${files.privateKeyFile}`,
        `Trusted keys (public, for the runtime): ${files.trustedKeysFile}`,
      ].join("\n"),
    );
    return;
  }
  if (args[0] === "capture-approval") {
    const signerConfigPath = option(args, "--signer-config");
    const sipPath = option(args, "--sip-path") ?? "";
    if (!signerConfigPath || args.length !== 4) {
      throw new Error(
        "Usage: capture-approval --signer-config <path> <owner/repo> <issue-number> <comment-id> --sip-path <path>",
      );
    }
    validateCaptureArguments(args[1]!, args[2]!, args[3]!, sipPath);
    const signer = parseSignerConfig(
      JSON.parse(readOwnerOnlySecret(signerConfigPath, "Signer config")),
    );
    const attestation = await captureApproval(
      {
        repository: args[1]!,
        issueNumber: Number(args[2]),
        commentId: Number(args[3]),
        sipPath,
      },
      {
        get: createTrustedGitHubGet(
          readOwnerOnlySecret(signer.github_token_file, "Signer GitHub token"),
        ),
        store: new FileSipAttestationStore(signer.store_dir),
        privateKeyPem: readOwnerOnlySecret(
          signer.private_key_file,
          "Signing key",
        ),
        keyId: signer.key_id,
        allowedHumanIds: signer.allowed_human_ids,
        allowedRepositories: signer.repositories,
      },
    );
    console.log(
      [
        "Approval captured, signed, retained and verified on read-back.",
        `  Repository: ${attestation.repository}  issue #${attestation.issue_number}  comment ${attestation.comment_id}`,
        `  Approver:   GitHub user ${attestation.author_id} at ${attestation.approved_at}`,
        `  SIP:        revision ${attestation.sip_revision} at ${attestation.sip_git_sha}`,
        `  SHA-256:    ${attestation.sip_sha256}`,
      ].join("\n"),
    );
    return;
  }
  throw new Error(signerUsage);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await runSignerCommand(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
