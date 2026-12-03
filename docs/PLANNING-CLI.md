# Planning CLI

Agent Orchestrator takes a real GitHub issue through supervised clarification ("Grill Me") and produce a versioned Software Implementation Plan (SIP), using **Claude Code** as the planner. SIP approval goes through the existing verified-evidence boundary.

**Planning stops at approval.** Nothing is implemented until the operator runs `implement` on a verified APPROVED run: an isolated implementer, configured checks, a push to `foundry/<run-id>` and one draft pull request. See [IMPLEMENTATION-OPERATIONS.md](IMPLEMENTATION-OPERATIONS.md). From the draft PR, `review` reads CI, runs the independent Oracle and repairs on REJECT, and `accept` records the owner's ACCEPT comment (see [ORACLE-OPERATIONS.md](ORACLE-OPERATIONS.md)). The Orchestrator never merges.

## Where the Orchestrator runs

| Host                        | Status                                                                                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **Linux (Ubuntu, Node 24)** | **Supported operator host** for the complete workflow, prepared as in [ONBOARDING.md](ONBOARDING.md).                 |
| **macOS**                   | Planning only. Claude Code reads its login from the Keychain, which needs `USER`; the Orchestrator passes it through. |

On macOS only preflight and planning (`start`, `answer`, `resume`, `status`) were verified. Approval capture, implementation, review and acceptance need the Linux host described in [ONBOARDING.md](ONBOARDING.md); the complete MVP workflow is not supported on macOS.

## Requirements

- **Node.js 24**, and `npm ci` in this repository.
- **Claude Code 2.1 or later** on `PATH`, logged in with the method named in the config (default `claude.ai`, the subscription login). Check with `claude auth status`.
- **A local checkout of the target repository**, whose `origin` is the configured GitHub repository.
- **A read-only `GITHUB_TOKEN`** (fine-grained, Issues and Contents read). `start` needs it to read the base branch tip; it is also used for private repositories and approval verification. It is never passed to the planner.

## Configure a target repository

Create a JSON file such as `foundry.config.json`. It holds paths and identities only, never secrets:

```json
{
  "repository": "owner/repo",
  "checkout": "/home/foundry-operator/repos/REPO",
  "base_branch": "main",
  "state_dir": "/home/foundry-operator/foundry-state/REPO",
  "planner": {
    "provider": "claude-code",
    "executable": "claude",
    "auth_method": "claude.ai",
    "timeout_ms": 300000,
    "max_output_bytes": 1048576
  }
}
```

- `state_dir` must be outside the checkout. It holds `foundry.sqlite` (the event journal and the planning records) and the SIP files.
- `planner` is optional. The values above are the defaults, except `timeout_ms` (default 120000).
- `approval` is optional (see [Approval](#approval)). Without it, SIPs stay **awaiting approval**.

Then validate the config:

```bash
npm run cli -- init --config foundry.config.json
```

`init` checks the config, the checkout identity and base branch, the Claude Code version, and the authentication method. It records only the version and the auth method; the raw authentication response is discarded.

## Plan an issue

```bash
npm run cli -- start https://github.com/owner/repo/issues/12 --config foundry.config.json
npm run cli -- answer <run-id> q1.1 "Yes, remember the choice" --config foundry.config.json
npm run cli -- resume <run-id> --config foundry.config.json
npm run cli -- status <run-id> --config foundry.config.json
```

1. **`start`** reads the issue and refuses issues from other repositories. It snapshots the issue, discovers instructions and skills, and runs the first planning round.
2. **Questions:** the planner asks up to five material questions per round, each with why it matters, the options and a recommendation, for at most three rounds. If no questions are needed, it says why.
3. **`answer`** records one human answer. Answers are immutable, and they're stored separately from the planner's recommendations.
4. **`resume`** runs the next round once every open question is answered.
5. **The SIP:** each revision is written once to `state_dir/runs/<run-id>/sip/SIP-r<N>.md` with its SHA-256, and proposed in the journal. The run is then `AWAITING_APPROVAL`.

`status` never does any work.

### Instructions and skills

The planner prompt includes:

- the target repository's `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md`, bounded and treated as untrusted data
- a list of skills (`skills/*`, `.claude/skills/*`, `.github/skills/*`), by name and description only

The planner reads a skill's `SKILL.md` only when it's relevant. The methodology is this repository's tool-neutral `skills/grill-me/SKILL.md`.

### Planner isolation

Each round is a separate `claude -p` subprocess, run with these flags:

- `--restricted --tools Read,Grep,Glob`: no shell, no edits and no web fetch, and repository settings files are ignored
- `--permission-mode dontAsk --no-session-persistence --strict-mcp-config`
- a JSON Schema for structured output

The subprocess runs in the target checkout, with a minimal environment (`PATH`, `HOME`, locale), a timeout, an output cap and cancellation. Failures are classified:

- authentication
- usage limit
- malformed response
- non-zero exit
- timeout
- output limit
- cancelled
- unavailable

A failed round records nothing. Fix the cause, then run `resume`. The Orchestrator never switches provider or authentication method.

**CLI permissions are not an OS security boundary.** Run the planner as a user that cannot write anywhere sensitive.

## Approval

`approve-sip` binds an exact revision, its SHA-256 and the Git commit holding the SIP to an approval comment on the run's issue:

```bash
npm run cli -- approve-sip <run-id> 1 <sha256> --comment-id <id> --git-sha <40-char sha> --sip-path docs/plans/12-example.md --config foundry.config.json
```

1. Commit the SIP file, unchanged, to the target repository.
2. Post an approval comment on the issue whose entire body is the single line `APPROVE SIP revision <revision> commit <full commit SHA> sha256 <SHA-256>`. Any other comment is never captured.
3. Run `approve-sip`.

`approve-sip` reuses the existing verification chain. Every one of these must hold:

- the comment's author is an allowed numeric GitHub ID, and the comment is unedited and on the right repository and issue
- a **signed attestation** exists in the retained store, made with a trusted Ed25519 key
- the SIP bytes fetched at that commit hash to the approved digest

**Stale, forged, mismatched or unverifiable evidence is rejected, and the run stays awaiting approval.** Approvals are reverified every time a run's state is replayed.

Approval needs this config block, plus `GITHUB_TOKEN`:

```json
"approval": {
  "allowed_human_ids": [APPROVER_ID],
  "attestation_dir": "/var/lib/foundry-approvals",
  "trusted_keys_file": "/etc/foundry/trusted-keys.json",
  "signer_dir": "/var/lib/foundry-signer/signer"
}
```

The keys file has the shape `{"trusted_keys": {"<key-id>": "<Ed25519 public key PEM>"}, "revoked_key_ids": []}`.

**Capture and operations:** a separate `foundry-signer` identity captures and signs approvals with `capture-approval`. Setup, the approval flow, revocation and the residual risks are in [APPROVAL-OPERATIONS.md](APPROVAL-OPERATIONS.md).

- `init` reports whether approval is operational, and `approve-sip` refuses unless the preflight passes: the runtime can't write the store or reach the signer's key or token, and its own read-only token works.
- This is a **supervised, pilot-grade mode backed by a local store, not production-grade** (see the approval runbook's residual risks).
- The demo verifier is never used for real runs.

## Recovery

- **Every step is persisted** in SQLite: the issue snapshot, the context, each committed round, the answers, the SIP records and the journal events. Records are append-only and unique per run and key.
- **Restart or interruption:** run `status` to see where a run is, and `resume` to continue. A recorded round, SIP or proposal is never repeated. If a crash happened after a round was recorded, the SIP file and the journal proposal are rebuilt from the recorded round.
- **Concurrency:** only one planner runs per run at a time (a lease in the SQLite database, claimed in a single transaction; a crashed owner's lease is taken over by exactly one process).
- **Failed start:** if `start` fails after creating the run, the run ID is printed so you can `resume` it.
- **Stale or dirty checkout:** `start` reads the base branch tip from GitHub and refuses (exit 1, nothing created) unless the checkout's `HEAD` is that commit and `git status --porcelain` is empty (untracked files count; ignored files do not). The tip is recorded as the run's planning base and shown by `status`. Every planning round, including `resume`, refuses unless the checkout is clean and at that recorded base. This is a check at the start of each round, not a lock: changing the checkout while a planning command runs is unsupported, and the planner would read the changed files (see the operator guide's [known limits](OPERATOR-GUIDE.md#known-limits)). Runs created before this check get only the clean-tree check, with a warning. Bring the checkout to the tip with a per-command credential, as in [ONBOARDING.md B7](ONBOARDING.md).

## Exit codes

| Code | Meaning                                                     |
| ---- | ----------------------------------------------------------- |
| 0    | Success                                                     |
| 1    | Invalid input, configuration or state                       |
| 2    | Planner failed (classified); nothing recorded for the round |
| 3    | Awaiting approval: trusted verification is unavailable      |
| 4    | Transient stop (`implement`, `review`, `accept`); run again |
| 5    | `review`: required checks failed and the pause applies      |
