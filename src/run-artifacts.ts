import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Immutable, runtime-private artifacts beside a run's state (SIP-004): the
 * Oracle's raw output and failed-job log tails, each stored under its
 * SHA-256 before anything uses it. Written to a fresh temporary file
 * (0600), fsynced, then published with link(), which never replaces an
 * existing file, and the directory is fsynced so the link survives a crash.
 */

export const sha256Hex = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");

export type ArtifactKind = "oracle" | "ci";

const extension: Record<ArtifactKind, string> = {
  oracle: "json",
  ci: "log",
};

export function artifactPath(
  runDir: string,
  kind: ArtifactKind,
  digestHex: string,
): string {
  if (!/^[a-f0-9]{64}$/.test(digestHex))
    throw new Error("Artifact digest must be 64-hex");
  return join(runDir, kind, `${digestHex}.${extension[kind]}`);
}

/** Store `content` under its SHA-256 and return the digest. Idempotent. */
export function storeArtifact(
  runDir: string,
  kind: ArtifactKind,
  content: Buffer,
): string {
  const digestHex = sha256Hex(content);
  const path = artifactPath(runDir, kind, digestHex);
  mkdirSync(join(runDir, kind), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temporary);
  }
  // The new name is durable only once its directory is synced (as writeSip).
  const dirFd = openSync(
    join(runDir, kind),
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  // An existing file must hold exactly these bytes.
  loadArtifact(runDir, kind, digestHex);
  return digestHex;
}

/** Read a stored artifact back, refusing one that no longer matches. */
export function loadArtifact(
  runDir: string,
  kind: ArtifactKind,
  digestHex: string,
): Buffer {
  const path = artifactPath(runDir, kind, digestHex);
  let content: Buffer;
  try {
    content = readFileSync(path);
  } catch {
    throw new Error(`Stored ${kind} artifact ${digestHex} is missing`);
  }
  if (sha256Hex(content) !== digestHex)
    throw new Error(
      `Stored ${kind} artifact ${digestHex} no longer matches its digest`,
    );
  return content;
}
