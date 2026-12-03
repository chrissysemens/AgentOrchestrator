import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileSipAttestationStore } from "../src/file-sip-attestation-store.ts";
import {
  captureApproval,
  generateSigningKey,
  parseApprovalBinding,
  parseSignerConfig,
  publicKeyPemFor,
  readOwnerOnlySecret,
} from "../src/sip-approval-capture.ts";
import type { CaptureDependencies } from "../src/sip-approval-capture.ts";
import { verifySignedSipApprovalAttestation } from "../src/signed-sip-attestation.ts";
import { fakeGitHub, sha256, transport } from "./approval-fixture-github.ts";

const ownerId = 46443589;
const gitSha = "c".repeat(40);
const sipText = "# SIP\n\nRevision: 1\nStatus: Ready for Review\n";
const privateKeyPem = generateKeyPairSync("ed25519")
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const request = {
  repository: "owner/repo",
  issueNumber: 7,
  commentId: 9001,
  sipPath: "docs/plans/sip.md",
};

function setup(
  change: (world: ReturnType<typeof fakeGitHub>) => void = () => {},
) {
  const world = fakeGitHub({ sipText, gitSha, authorId: ownerId });
  change(world);
  const store = new FileSipAttestationStore(
    mkdtempSync(join(tmpdir(), "foundry-store-")),
  );
  const deps: CaptureDependencies = {
    get: transport(world, "signer"),
    store,
    privateKeyPem,
    keyId: "owner-key",
    allowedHumanIds: [ownerId],
    allowedRepositories: ["owner/repo"],
  };
  return { world, store, deps };
}

describe("trusted approval capture", () => {
  it("signs, retains and verifies an authentic, fully bound owner approval", async () => {
    const { store, deps } = setup();
    const attestation = await captureApproval(request, deps);
    expect(attestation).toMatchObject({
      author_id: ownerId,
      sip_revision: "1",
      sip_git_sha: gitSha,
      sip_sha256: sha256(sipText),
    });
    const trust = {
      trusted_keys: { "owner-key": publicKeyPemFor(privateKeyPem) },
    };
    expect(
      await verifySignedSipApprovalAttestation(
        store,
        trust,
        "owner/repo",
        9001,
      ),
    ).toEqual(attestation);
  });

  it.each([
    [
      "an edited comment",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.updatedAt = "2026-11-29T01:00:00Z";
      },
      "not trusted",
    ],
    [
      "an unauthorised author",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.authorId = 1234;
      },
      "not trusted",
    ],
    [
      "a bot author",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.authorType = "Bot";
      },
      "not trusted",
    ],
    [
      "a comment on another issue",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.issue = 8;
      },
      "not on the requested issue",
    ],
    [
      "SIP bytes that differ from the stated digest",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.sipByCommit[gitSha] = `${sipText}extra\n`;
      },
      "do not match the stated SHA-256",
    ],
    [
      "a comment that does not state the digest",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.body = `APPROVE SIP revision 1 commit ${gitSha}`;
      },
      "exactly one line and nothing else",
    ],
    [
      "a comment that names the SIP but does not approve it",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.body = `Please review revision 1 at ${gitSha}, sha256 ${sha256(sipText)}. NOT approved yet.`;
      },
      "exactly one line and nothing else",
    ],
    [
      "an approval line embedded in other text",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.body = `I do not APPROVE SIP revision 1 commit ${gitSha} sha256 ${sha256(sipText)}`;
      },
      "exactly one line and nothing else",
    ],
    [
      "two approval lines",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.body += `APPROVE SIP revision 2 commit ${gitSha} sha256 ${sha256(sipText)}\n`;
      },
      "exactly one line and nothing else",
    ],
    [
      "a comment that also names another commit",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment!.body += `Supersedes ${"d".repeat(40)}`;
      },
      "exactly one line and nothing else",
    ],
    [
      "a missing comment",
      (w: ReturnType<typeof fakeGitHub>) => {
        w.comment = null;
      },
      "404",
    ],
  ])("rejects %s", async (_label, change, message) => {
    const { deps } = setup(change);
    await expect(captureApproval(request, deps)).rejects.toThrow(message);
  });

  it("rejects repositories outside the signer's allow-list", async () => {
    const { deps } = setup();
    await expect(
      captureApproval({ ...request, repository: "owner/other" }, deps),
    ).rejects.toThrow("allowed repositories");
  });

  it("retains records readable by the store group but writable only by the signer", async () => {
    const { store, deps } = setup();
    await captureApproval(request, deps);
    const directory = (store as unknown as { directory: string }).directory;
    const [file] = readdirSync(directory);
    expect(statSync(join(directory, file!)).mode & 0o777).toBe(0o640);
  });

  it("keeps records group-readable even when the signer runs with umask 077", async () => {
    const { store, deps } = setup();
    const previous = process.umask(0o077);
    try {
      await captureApproval(request, deps);
    } finally {
      process.umask(previous);
    }
    const directory = (store as unknown as { directory: string }).directory;
    const [file] = readdirSync(directory);
    expect(statSync(join(directory, file!)).mode & 0o777).toBe(0o640);
  });

  it("refuses to capture the same approval twice and never replaces a record", async () => {
    const { store, deps } = setup();
    const first = await captureApproval(request, deps);
    await expect(captureApproval(request, deps)).rejects.toThrow(
      "already retained",
    );
    const trust = {
      trusted_keys: { "owner-key": publicKeyPemFor(privateKeyPem) },
    };
    expect(
      await verifySignedSipApprovalAttestation(
        store,
        trust,
        "owner/repo",
        9001,
      ),
    ).toEqual(first);
  });

  it("parses a comment that is exactly the approval line, including CRLF and surrounding whitespace", () => {
    const line = `APPROVE SIP revision 1 commit ${gitSha} sha256 ${"e".repeat(64)}`;
    const expected = { revision: "1", gitSha, sha256: "e".repeat(64) };
    expect(parseApprovalBinding(line)).toEqual(expected);
    expect(parseApprovalBinding(`\r\n  ${line}\r\n`)).toEqual(expected);
  });

  it.each([
    ["preceding text", (l: string) => `Reviewed, thanks.\n\n${l}`],
    [
      "a hidden HTML comment",
      (l: string) => `Needs changes, NOT approved.\n<!-- ${l} -->`,
    ],
    ["an HTML comment alone", (l: string) => `<!--\n${l}\n-->`],
    ["a code fence", (l: string) => "```\n" + l + "\n```"],
    [
      "a collapsed details block",
      (l: string) => `<details>\n\n${l}\n\n</details>`,
    ],
    ["a Unicode line separator", (l: string) => `Not approved.\u2028${l}`],
    ["a quoted reply", (l: string) => `> ${l}`],
    ["lowercase", (l: string) => l.replace("APPROVE", "approve")],
    ["uppercase hex", (l: string) => l.replace(gitSha, gitSha.toUpperCase())],
    ["two lines", (l: string) => `${l}\n${l}`],
  ])("refuses an approval line with %s", (_label, wrap) => {
    const line = `APPROVE SIP revision 1 commit ${gitSha} sha256 ${"e".repeat(64)}`;
    expect(() => parseApprovalBinding(wrap(line))).toThrow(
      "exactly one line and nothing else",
    );
  });
});

describe("signer secrets and configuration", () => {
  it("generates an owner-only Ed25519 key and a public trusted-keys file, never overwriting", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-keys-"));
    const files = generateSigningKey(dir, "owner-2026-11");
    expect(statSync(files.privateKeyFile).mode & 0o777).toBe(0o600);
    const trust = JSON.parse(readFileSync(files.trustedKeysFile, "utf8"));
    expect(trust.trusted_keys["owner-2026-11"]).toBe(
      publicKeyPemFor(readFileSync(files.privateKeyFile, "utf8")),
    );
    expect(JSON.stringify(trust)).not.toContain("PRIVATE");
    expect(() => generateSigningKey(dir, "owner-2026-11")).toThrow();
  });

  it("refuses secrets readable by group or others", () => {
    const file = join(mkdtempSync(join(tmpdir(), "foundry-secret-")), "token");
    writeFileSync(file, "secret\n");
    chmodSync(file, 0o644);
    expect(() => readOwnerOnlySecret(file, "Signer GitHub token")).toThrow(
      "chmod 600",
    );
    chmodSync(file, 0o600);
    expect(readOwnerOnlySecret(file, "Signer GitHub token")).toBe("secret");
  });

  it("refuses a secret reached through a symbolic link", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-secret-"));
    const file = join(dir, "token");
    writeFileSync(file, "secret\n", { mode: 0o600 });
    const link = join(dir, "link");
    symlinkSync(file, link);
    expect(() => readOwnerOnlySecret(link, "Signer GitHub token")).toThrow(
      "must not be a symbolic link",
    );
  });

  it("validates the signer configuration", () => {
    const valid = {
      private_key_file: "/home/foundry-signer/signer/signing-key.pem",
      key_id: "owner-2026-11",
      store_dir: "/var/lib/foundry-approvals",
      github_token_file: "/home/foundry-signer/signer/github-token",
      allowed_human_ids: [ownerId],
      repositories: ["owner/repo"],
    };
    expect(parseSignerConfig(valid).key_id).toBe("owner-2026-11");
    expect(() =>
      parseSignerConfig({ ...valid, allowed_human_ids: ["me"] }),
    ).toThrow("numeric");
    expect(() =>
      parseSignerConfig({ ...valid, private_key_file: "relative.pem" }),
    ).toThrow("absolute");
  });
});
