import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureApprovalVerification } from "../src/approval-config.ts";
import { preflightApproval } from "../src/approval-preflight.ts";
import { FileSipAttestationStore } from "../src/file-sip-attestation-store.ts";
import { parseFoundryConfig } from "../src/foundry-config.ts";
import type { FoundryConfig } from "../src/foundry-config.ts";
import type {
  PlanningProvider,
  PlanningResult,
} from "../src/planning-provider.ts";
import { ApprovalUnavailableError, PlanningRuns } from "../src/planning-run.ts";
import {
  captureApproval,
  publicKeyPemFor,
} from "../src/sip-approval-capture.ts";
import { sipAttestationSigningBytes } from "../src/signed-sip-attestation.ts";
import { sign } from "node:crypto";
import { fakeGitHub, sha256, transport } from "./approval-fixture-github.ts";
import type { FakeGitHub } from "./approval-fixture-github.ts";

const ownerId = 46443589;
const gitSha = "c".repeat(40);
const sipText = "# SIP — Dark mode\n\nRevision: 1\nStatus: Ready for Review\n";
const sipPath = "docs/plans/7-dark-mode.md";

/** Test-only planner that produces one fixed SIP. */
const planner: PlanningProvider = {
  name: "fixed-test-planner",
  plan: async (): Promise<PlanningResult> => ({
    provider: "fixed-test-planner",
    output: {
      status: "sip",
      questions: [],
      no_questions_reason: "Complete issue",
      sip_markdown: sipText,
    },
  }),
};

const signerKey = generateKeyPairSync("ed25519")
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

let config: FoundryConfig;
let storeDir: string;
let trustedKeysFile: string;
let world: FakeGitHub;

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), "foundry-approval-"));
  storeDir = join(base, "store");
  mkdirSync(storeDir);
  trustedKeysFile = join(base, "trusted-keys.json");
  writeFileSync(
    trustedKeysFile,
    JSON.stringify({
      trusted_keys: { "owner-key": publicKeyPemFor(signerKey) },
      revoked_key_ids: [],
    }),
  );
  config = parseFoundryConfig({
    repository: "owner/repo",
    checkout: mkdtempSync(join(tmpdir(), "foundry-target-")),
    base_branch: "main",
    state_dir: join(base, "state"),
    approval: {
      allowed_human_ids: [ownerId],
      attestation_dir: storeDir,
      trusted_keys_file: trustedKeysFile,
    },
  });
  world = fakeGitHub({ sipText, gitSha, authorId: ownerId });
});

const deps = () => ({
  fetchIssue: async () => ({
    owner: "owner",
    repo: "repo",
    number: 7,
    url: "https://github.com/owner/repo/issues/7",
    title: "Dark mode",
    body: "",
  }),
  discoverContext: () => ({ instructions: [], skills: [] }),
  provider: planner,
  methodology: "Grill Me",
  checkout: {
    baseTip: async () => "f".repeat(40),
    state: () => ({ head: "f".repeat(40), clean: true }),
  },
});

async function capture() {
  return captureApproval(
    { repository: "owner/repo", issueNumber: 7, commentId: 9001, sipPath },
    {
      get: transport(world, "signer"),
      store: new FileSipAttestationStore(storeDir),
      privateKeyPem: signerKey,
      keyId: "owner-key",
      allowedHumanIds: [ownerId],
      allowedRepositories: ["owner/repo"],
    },
  );
}

function runtime(token: string | undefined = "runtime-read-only-token") {
  return configureApprovalVerification(
    config,
    token,
    transport(world, "runtime"),
  );
}

const approval = {
  revision: "1",
  sha256: sha256(sipText),
  commentId: 9001,
  gitSha,
  sipPath,
};

describe("independent runtime verification of captured approvals", () => {
  it("approves only after the runtime re-fetches and matches the evidence itself", async () => {
    const runs = new PlanningRuns(config, deps(), runtime());
    const { run } = await runs.start("https://github.com/owner/repo/issues/7");
    await capture();
    world.calls.length = 0;
    const approved = await runs.approveSip(run.run_id, approval);
    expect(approved.state).toBe("APPROVED");
    expect(
      world.calls.some(
        (c) => c.startsWith("runtime ") && c.includes("/issues/comments/9001"),
      ),
    ).toBe(true);
    expect(
      world.calls.some(
        (c) => c.startsWith("runtime ") && c.includes(`/contents/`),
      ),
    ).toBe(true);
    expect(world.calls.some((c) => c.startsWith("signer "))).toBe(false);
    runs.close();
  });

  it.each([
    [
      "the comment is edited after capture",
      (w: FakeGitHub) => {
        w.comment!.updatedAt = "2026-11-29T02:00:00Z";
      },
      "edit mismatch",
    ],
    [
      "the comment is deleted after capture",
      (w: FakeGitHub) => {
        w.comment = null;
      },
      "404",
    ],
    [
      "the comment is reattributed",
      (w: FakeGitHub) => {
        w.comment!.authorId = 1234;
      },
      "Unauthorized",
    ],
    [
      "the SIP bytes at the commit change",
      (w: FakeGitHub) => {
        w.sipByCommit[gitSha] = `${sipText}more scope\n`;
      },
      "digest mismatch",
    ],
  ])(
    "fails closed when %s, despite a validly signed attestation",
    async (_label, change, message) => {
      const runs = new PlanningRuns(config, deps(), runtime());
      const { run } = await runs.start(
        "https://github.com/owner/repo/issues/7",
      );
      await capture();
      change(world);
      await expect(runs.approveSip(run.run_id, approval)).rejects.toThrow(
        message,
      );
      expect((await runs.status(run.run_id)).state).toBe("AWAITING_APPROVAL");
      runs.close();
    },
  );

  it("re-verifies on replay and fails closed if live evidence later changes", async () => {
    const runs = new PlanningRuns(config, deps(), runtime());
    const { run } = await runs.start("https://github.com/owner/repo/issues/7");
    await capture();
    await runs.approveSip(run.run_id, approval);
    runs.close();
    const restarted = new PlanningRuns(config, deps(), runtime());
    expect((await restarted.status(run.run_id)).state).toBe("APPROVED");
    world.comment!.updatedAt = "2026-11-29T03:00:00Z";
    await expect(restarted.status(run.run_id)).rejects.toThrow("edit mismatch");
    restarted.close();
  });

  it("rejects a revoked signing key and an attestation signed by an untrusted key", async () => {
    const runs = new PlanningRuns(config, deps(), runtime());
    const { run } = await runs.start("https://github.com/owner/repo/issues/7");
    await capture();
    writeFileSync(
      trustedKeysFile,
      JSON.stringify({
        trusted_keys: { "owner-key": publicKeyPemFor(signerKey) },
        revoked_key_ids: ["owner-key"],
      }),
    );
    await expect(
      new PlanningRuns(config, deps(), runtime()).approveSip(
        run.run_id,
        approval,
      ),
    ).rejects.toThrow("Revoked");
    runs.close();
  });

  it("rejects a forged record signed with a key the runtime does not trust", async () => {
    const runs = new PlanningRuns(config, deps(), runtime());
    const { run } = await runs.start("https://github.com/owner/repo/issues/7");
    const attacker = generateKeyPairSync("ed25519").privateKey;
    const payload = {
      repository: "owner/repo",
      issue_number: 7,
      comment_id: 9001,
      author_id: ownerId,
      sip_revision: "1",
      sip_git_sha: gitSha,
      sip_sha256: sha256(sipText),
      approved_at: world.comment!.createdAt,
    };
    await new FileSipAttestationStore(storeDir).putIfAbsent(
      "owner/repo",
      9001,
      {
        payload,
        key_id: "attacker",
        signature_base64: sign(
          null,
          sipAttestationSigningBytes(payload),
          attacker,
        ).toString("base64"),
      },
    );
    await expect(runs.approveSip(run.run_id, approval)).rejects.toThrow(
      "Untrusted SIP attestation key",
    );
    runs.close();
  });

  it("stays awaiting approval without a runtime token", async () => {
    const runs = new PlanningRuns(
      config,
      deps(),
      configureApprovalVerification(
        config,
        undefined,
        transport(world, "runtime"),
      ),
    );
    const { run } = await runs.start("https://github.com/owner/repo/issues/7");
    await capture();
    await expect(runs.approveSip(run.run_id, approval)).rejects.toBeInstanceOf(
      ApprovalUnavailableError,
    );
    runs.close();
  });
});

describe("credential separation", () => {
  it.each([
    "private_key_file",
    "github_token",
    "github_token_file",
    "signer_token",
    "key_id",
    "signing_key",
  ])("rejects a runtime config that references %s", (key) => {
    expect(() =>
      parseFoundryConfig({
        repository: "owner/repo",
        checkout: "/srv/repo",
        base_branch: "main",
        state_dir: "/srv/state",
        approval: {
          allowed_human_ids: [ownerId],
          attestation_dir: "/srv/a",
          trusted_keys_file: "/srv/k.json",
          [key]: "/x",
        },
      }),
    ).toThrow("must not reference signing keys or signer tokens");
  });

  it.each(["privateKeyFile", "signer", "token_path"])(
    "rejects an unknown approval key %s instead of ignoring it",
    (key) => {
      expect(() =>
        parseFoundryConfig({
          repository: "owner/repo",
          checkout: "/srv/repo",
          base_branch: "main",
          state_dir: "/srv/state",
          approval: {
            allowed_human_ids: [ownerId],
            attestation_dir: "/srv/a",
            trusted_keys_file: "/srv/k.json",
            [key]: "/x",
          },
        }),
      ).toThrow("unsupported keys");
    },
  );

  describe("approval preflight", () => {
    const locked: string[] = [];
    afterEach(() => {
      for (const dir of locked.splice(0).reverse()) chmodSync(dir, 0o755);
    });
    const isRoot = process.getuid?.() === 0;
    /** Simulates a runtime user who does not own the test's files. */
    const otherUid = (process.getuid?.() ?? 0) + 1;
    const ok = async () => true;

    /** A signer directory beside the store, plus a config that points at it. */
    function layout() {
      const base = dirname(storeDir);
      const signerDir = join(base, "signer");
      mkdirSync(signerDir);
      const cfg = parseFoundryConfig({
        ...config,
        approval: { ...config.approval!, signer_dir: signerDir },
      });
      return { base, signerDir, cfg };
    }

    /** Lock everything the way the runbook does: read-only to the runtime. */
    function lockDown(base: string, signerDir: string) {
      chmodSync(trustedKeysFile, 0o444);
      chmodSync(storeDir, 0o555);
      chmodSync(signerDir, 0o000);
      chmodSync(base, 0o555);
      locked.push(storeDir, signerDir, base);
    }

    it.skipIf(isRoot)(
      "is operational only when nothing approval-critical is modifiable by, or visible to, the runtime",
      async () => {
        const { base, signerDir, cfg } = layout();
        const open = await preflightApproval(cfg, "token", ok, otherUid);
        expect(open.operational).toBe(false);
        expect(open.problems.join(" ")).toMatch(
          /attestation store (is writable|is group- or world-writable)/,
        );
        expect(open.problems.join(" ")).toContain(
          "accessible to the runtime user",
        );
        lockDown(base, signerDir);
        expect(await preflightApproval(cfg, "token", ok, otherUid)).toEqual({
          operational: true,
          mode: "pilot (local store)",
          problems: [],
        });
      },
    );

    it.skipIf(isRoot)(
      "rejects a store, trusted-keys file or signer directory owned by the runtime user, even when read-only",
      async () => {
        const { base, signerDir, cfg } = layout();
        lockDown(base, signerDir);
        const report = await preflightApproval(cfg, "token", ok);
        const text = report.problems.join(" ");
        expect(report.operational).toBe(false);
        expect(text).toContain(
          "trusted-keys file is owned by the runtime user",
        );
        expect(text).toContain(
          "attestation store is owned by the runtime user",
        );
        expect(text).toContain("signer directory is owned by the runtime user");
      },
    );

    it.skipIf(isRoot)(
      "rejects a trusted-keys file the runtime can write, that is group-writable, or that it can replace",
      async () => {
        const { base, signerDir, cfg } = layout();
        lockDown(base, signerDir);
        chmodSync(trustedKeysFile, 0o664);
        const groupWritable = await preflightApproval(
          cfg,
          "token",
          ok,
          otherUid,
        );
        expect(groupWritable.problems.join(" ")).toContain(
          "trusted-keys file is group- or world-writable",
        );
        chmodSync(trustedKeysFile, 0o644);
        const writable = await preflightApproval(cfg, "token", ok, otherUid);
        expect(writable.problems.join(" ")).toContain(
          "trusted-keys file is writable by the runtime user",
        );
        chmodSync(trustedKeysFile, 0o444);
        chmodSync(base, 0o755);
        const replaceable = await preflightApproval(cfg, "token", ok, otherUid);
        expect(replaceable.operational).toBe(false);
        expect(replaceable.problems.join(" ")).toContain(
          `trusted-keys file can be replaced through ${base}`,
        );
      },
    );

    it.skipIf(isRoot)(
      "rejects trusted-keys and store paths that are, or pass through, a symbolic link",
      async () => {
        const { base, signerDir } = layout();
        const keysLink = join(base, "trusted-link.json");
        symlinkSync(trustedKeysFile, keysLink);
        const storeLink = join(base, "store-link");
        symlinkSync(storeDir, storeLink);
        const linkedDir = join(base, "linked-dir");
        symlinkSync(base, linkedDir);
        const cases: [Record<string, string>, string][] = [
          [{ trusted_keys_file: keysLink }, "trusted-keys path"],
          [
            { trusted_keys_file: join(linkedDir, "trusted-keys.json") },
            "trusted-keys path",
          ],
          [{ attestation_dir: storeLink }, "attestation store path"],
          [
            { attestation_dir: join(linkedDir, "store") },
            "attestation store path",
          ],
          [{ signer_dir: join(linkedDir, "signer") }, "signer directory path"],
        ];
        lockDown(base, signerDir);
        chmodSync(signerDir, 0o700);
        for (const [override, label] of cases) {
          const cfg = parseFoundryConfig({
            ...config,
            approval: {
              ...config.approval!,
              signer_dir: signerDir,
              ...override,
            },
          });
          const report = await preflightApproval(cfg, "token", ok, otherUid);
          expect(report.operational).toBe(false);
          expect(report.problems.join(" ")).toContain(
            `${label} must not be or pass through a symbolic link`,
          );
        }
      },
    );

    it.skipIf(isRoot)(
      "rejects a missing signer directory, including one hidden behind an untraversable parent",
      async () => {
        const { base, signerDir } = layout();
        const missing = parseFoundryConfig({
          ...config,
          approval: {
            ...config.approval!,
            signer_dir: join(base, "no-such-signer"),
          },
        });
        lockDown(base, signerDir);
        const report = await preflightApproval(missing, "token", ok, otherUid);
        expect(report.operational).toBe(false);
        expect(report.problems).toContain(
          "the signer directory does not exist, so key isolation cannot be checked",
        );

        const hidden = parseFoundryConfig({
          ...config,
          approval: {
            ...config.approval!,
            signer_dir: join(signerDir, "no-such-dir"),
          },
        });
        const unverifiable = await preflightApproval(
          hidden,
          "token",
          ok,
          otherUid,
        );
        expect(unverifiable.operational).toBe(false);
        expect(unverifiable.problems.join(" ")).toContain(
          "the signer directory cannot be checked",
        );
      },
    );

    it.skipIf(isRoot)(
      "reports a store the runtime user cannot read (for example before a fresh login picks up the group)",
      async () => {
        const { base, signerDir, cfg } = layout();
        lockDown(base, signerDir);
        chmodSync(storeDir, 0o000);
        const report = await preflightApproval(cfg, "token", ok, otherUid);
        expect(report.operational).toBe(false);
        expect(report.problems.join(" ")).toContain(
          "attestation store is not readable by the runtime user",
        );
      },
    );

    it("is not operational without a runtime token, a working token or a signer directory", async () => {
      const noToken = await preflightApproval(
        config,
        undefined,
        async () => true,
      );
      expect(noToken.problems.join(" ")).toContain("no runtime GITHUB_TOKEN");
      expect(noToken.problems.join(" ")).toContain(
        "signer_dir is not configured",
      );
      const badToken = await preflightApproval(
        config,
        "token",
        async () => false,
      );
      expect(badToken.problems.join(" ")).toContain(
        "cannot read the repository",
      );
      expect(badToken.operational).toBe(false);
    });

    it("reports the pilot mode and never claims production", async () => {
      const report = await preflightApproval(config, "token", async () => true);
      expect(report.mode).toBe("pilot (local store)");
      expect(JSON.stringify(report)).not.toMatch(/production/i);
    });

    it("does not reveal the token in its report", async () => {
      const report = await preflightApproval(
        config,
        "ghp_secret_value",
        async () => false,
      );
      expect(JSON.stringify(report)).not.toContain("ghp_secret_value");
      expect(readFileSync(trustedKeysFile, "utf8")).not.toContain("PRIVATE");
    });
  });
});
