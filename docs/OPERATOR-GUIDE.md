# Operator guide

Agent Orchestrator takes one GitHub issue to one reviewed, human-accepted pull request, with two human decisions on the way: **the owner approves the exact plan (SIP)**, and **the owner accepts and merges the result**. AI agents plan, implement and review; they never approve, accept or merge.

**What it is:** a supervised, single-host, pilot-grade MVP (v1.0.0). One CLI, run by an unprivileged operator user, on a Linux host prepared as in [ONBOARDING.md](ONBOARDING.md).

**What it is not:** an autonomous agent, a hosted service, a production approval system, or a merge bot. There is no dashboard, installer or GitHub App, and the Orchestrator never merges, never takes a PR out of draft and never deploys.

**Supported platform:** Linux with systemd and sudo, GitHub and GitHub Actions, Claude Code (2.1.333 pinned for the sandboxed implementer and Oracle; 2.1 or later for the planner), Node.js 24.

This page is the whole lifecycle in one place. Each step links to the runbook with the detail.

## Who does what

| Role            | Who                                                                                 | Does                                                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner**       | the repository owner (an `allowed_human_ids` GitHub account) and host administrator | writes issues; merges plan PRs; posts APPROVE and ACCEPT comments; captures approvals as `foundry-signer`; merges the result; all credentials, security settings and infrastructure |
| **Operator**    | the runtime user (`foundry-operator`), acting through the machine user on GitHub    | runs the CLI; commits SIPs and opens plan PRs; relays the exact lines the owner must post                                                                                           |
| **Planner**     | Claude Code as the operator, read-only tools, in the checkout                       | asks questions, writes the SIP                                                                                                                                                      |
| **Implementer** | Claude Code as `foundry-agent` in a sandbox, no Git, no token                       | writes the code                                                                                                                                                                     |
| **Oracle**      | Claude Code as `foundry-oracle` in a sandbox, read-only, no token                   | reviews the exact commit against the SIP and CI                                                                                                                                     |

Every command below runs from the Orchestrator repository as the operator, with the runtime read token:

```sh
export GITHUB_TOKEN="$(cat ~/.config/foundry/runtime-token)"
CFG=/path/to/the/repository/config.json      # see ONBOARDING.md B8
DIR=/path/to/the/checkout                    # the config's "checkout" (ONBOARDING.md B7)
BASE_BRANCH=main                             # the config's "base_branch"
```

`gh` prefers `GITHUB_TOKEN` over its own login, so with the read token exported, run the operator's `gh` commands (which act as the machine user) as `env -u GITHUB_TOKEN gh …`. The examples below do.

## The lifecycle

### 1. Plan

The owner opens an issue in the target repository. The operator brings the checkout to the base tip (credential per command, [ONBOARDING.md B7](ONBOARDING.md)), then starts:

```sh
git -C "$DIR" -c credential.helper= -c 'credential.helper=!f(){ echo username=x-access-token; printf "password=%s\n" "$(cat ~/.config/foundry/runtime-token)"; }; f' fetch origin
git -C "$DIR" checkout --detach "origin/$BASE_BRANCH"
npm run -s cli -- start https://github.com/OWNER/REPO/issues/N --config "$CFG"
```

`start` refuses (exit 1, nothing created) unless the checkout is clean and at the base branch's tip on GitHub, and records that commit as the run's planning base (`status` shows it as `Base:`). Every later planning round requires the checkout to be at that same commit.

The planner asks questions. Relay them to the owner and record each answer, then continue:

```sh
npm run -s cli -- status RUN-ID --config "$CFG"
npm run -s cli -- answer RUN-ID QUESTION-ID "the owner's answer" --config "$CFG"
npm run -s cli -- resume RUN-ID --config "$CFG"
```

When the run reaches `AWAITING_APPROVAL`, `status` prints the SIP's file and SHA-256. Detail: [Planning CLI](PLANNING-CLI.md).

### 2. Plan PR and approval

1. **Operator:** commit the SIP file byte-for-byte to `docs/plans/N-SHORT-TITLE.md` (the SIP names its plan file) on a new branch `plan/issue-N-RUNSHORT` (the first 8 hex digits of the run ID), from the base tip, as the machine user, and open a PR. Do it through the GitHub API, so the configured checkout stays untouched and clean (`gh` is logged in as the machine user):
   ```sh
   R=OWNER/REPO; B=plan/issue-N-RUNSHORT; P=docs/plans/N-SHORT-TITLE.md
   SIP=<state_dir>/runs/RUN-ID/sip/SIP-r1.md        # the File line of status
   BASE=$(env -u GITHUB_TOKEN gh api repos/$R/git/ref/heads/$BASE_BRANCH --jq .object.sha)
   env -u GITHUB_TOKEN gh api -X POST repos/$R/git/refs -f ref=refs/heads/$B -f sha=$BASE
   env -u GITHUB_TOKEN gh api -X PUT repos/$R/contents/$P -f branch=$B -f message="Add the SIP for issue #N" -f content="$(base64 -w0 "$SIP")"
   env -u GITHUB_TOKEN gh api "repos/$R/contents/$P?ref=$B" --jq .content | base64 -d | sha256sum   # must equal the SIP's SHA-256
   env -u GITHUB_TOKEN gh pr create --repo $R --base $BASE_BRANCH --head $B --title "Plan: SIP for #N"
   ```
   CI on a plan PR may fail if the repository's tests need code; that does not matter for the plan.
2. **Owner:** review the plan PR and merge it with a merge commit (with the ruleset bypass: Restrict updates lets only bypass actors update the base branch).
3. **Operator:** read the merge commit and check that the file there is the SIP:
   ```sh
   env -u GITHUB_TOKEN gh pr view PLAN-PR --repo OWNER/REPO --json mergeCommit --jq .mergeCommit.oid
   git -C "$DIR" -c credential.helper= -c 'credential.helper=!f(){ echo username=x-access-token; printf "password=%s\n" "$(cat ~/.config/foundry/runtime-token)"; }; f' fetch origin
   git -C "$DIR" show MERGE-SHA:docs/plans/N-SHORT-TITLE.md | sha256sum   # must equal the SIP's SHA-256
   ```
   Send the owner the exact line to post.
4. **Owner:** post, **on the run's issue (issue #N, not the plan PR)**, a comment whose entire body is the line, and never edit it:
   `APPROVE SIP revision 1 commit MERGE-SHA sha256 SIP-SHA256`
5. **Operator:** find its ID: `env -u GITHUB_TOKEN gh api repos/OWNER/REPO/issues/N/comments --jq '.[] | [.id, .user.login, .body] | @tsv'`.
6. **Owner** (admin session): capture and sign it:
   ```sh
   sudo -u foundry-signer /usr/local/bin/foundry-signer-cli capture-approval --signer-config /var/lib/foundry-signer/signer/signer.json OWNER/REPO N COMMENT-ID --sip-path docs/plans/N-SHORT-TITLE.md; sudo -k
   ```
7. **Operator:** record the approval. The Orchestrator verifies the signature, the comment and the SIP bytes again:
   ```sh
   npm run -s cli -- approve-sip RUN-ID 1 SIP-SHA256 --comment-id COMMENT-ID --git-sha MERGE-SHA --sip-path docs/plans/N-SHORT-TITLE.md --config "$CFG"
   ```

Detail: [Approval operations: Approving a SIP](APPROVAL-OPERATIONS.md#approving-a-sip).

### 3. Implement

```sh
npm run -s cli -- implement RUN-ID --config "$CFG"
```

The Orchestrator fetches the base, runs the implementer in the sandbox, runs the checks, commits as the machine user, pushes `foundry/RUN-ID` and opens **one draft PR**. If it is interrupted, run `implement` again; once the draft PR is recorded, continue with `review` instead (`implement` then refuses). Detail: [Implementation operations §5](IMPLEMENTATION-OPERATIONS.md#5-running-it).

### 4. Review

```sh
npm run -s cli -- review RUN-ID --config "$CFG"
```

The Orchestrator reads the real CI for the exact head, runs the Oracle, posts its review on the PR, and on REJECT repairs the PR (at most three times) and reviews again. It stops at an Oracle ACCEPT, an escalation, or a transient stop (run it again). On ACCEPT it prints the exact ACCEPT line. Detail: [Oracle operations §5](ORACLE-OPERATIONS.md#5-running-review).

### 5. Accept and merge

1. **Owner:** test the PR as you see fit, then post on the PR, from your own account, a comment whose entire body is the printed line, and never edit it:
   `ACCEPT run RUN-ID commit HEAD-SHA review REVIEW-ID`
2. **Operator:** `npm run -s cli -- accept RUN-ID --comment-id COMMENT-ID --config "$CFG"` → `HANDED_OFF`.
3. **Owner:** mark the PR ready and merge it in GitHub.

**If the owner merged right after posting ACCEPT,** before the operator ran `accept`, run `accept` exactly as in step 2. It records the acceptance when the PR was merged at the accepted head **after** the ACCEPT comment, and the run is handed off. The recommended order is still ACCEPT, `accept`, merge, because `accept` then checks the PR while it is open. If the PR was merged with no ACCEPT comment at all, run `accept RUN-ID --merged-without-acceptance` instead; the run escalates.

Detail: [Oracle operations §6](ORACLE-OPERATIONS.md#6-accepting-and-merging).

## Exit codes

| Code | Meaning                                                          | What to do                                                          |
| ---- | ---------------------------------------------------------------- | ------------------------------------------------------------------- |
| 0    | Done (an escalation counts as done, and is reported)             | Run `status`                                                        |
| 1    | Refused, or stopped until someone acts                           | Read the message; it names the fix                                  |
| 2    | The planner failed (classified); nothing recorded for the round  | Fix the cause (login, usage), then `resume`                         |
| 3    | Approval cannot be verified                                      | Run `init`; fix the approval setup                                  |
| 4    | Transient (`implement`, `review`, `accept`); nothing lost        | Run the same command again later                                    |
| 5    | `review`: required checks failed and `pause_on_ci_failure` is on | Re-run the workflow and `review --reread-ci`, or `review --proceed` |

## Credentials

| Credential         | Kind                                                     | Who holds it                                                            | Used for                                                                                                                       |
| ------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Runtime read token | fine-grained, Issues + Contents **Read**, per repository | operator (`~/.config/foundry/runtime-token`, 0600)                      | issue intake, base branch tip, approval verification, the operator's clone and fetch                                           |
| Signer token       | fine-grained, Issues + Contents **Read**, per repository | `foundry-signer` only                                                   | capturing approvals                                                                                                            |
| Machine user token | classic `repo`                                           | operator (`write_token_file`, 0600)                                     | the base fetch in `implement`, pushes, PRs, review comments, CI and workflow reads, the ACCEPT comment read, `status` PR reads |
| Signing key        | Ed25519                                                  | `foundry-signer` only                                                   | signing approvals                                                                                                              |
| Claude logins      | subscription logins                                      | the operator (planner), `foundry-agent`, `foundry-oracle`, each its own | the three agents                                                                                                               |

No token is ever passed to an agent. Renewals: [ONBOARDING.md, Renewals](ONBOARDING.md#part-a-one-time-host-setup).

## Troubleshooting

- **`start` refuses: not the tip / not clean.** Fetch and check out the base tip as in step 1, and remove stray files (`git status`).
- **`resume` refuses: not this run's planning base.** Check out the commit the message names; a run keeps planning from the commit it started on. To plan from a newer base, start a new run.
- **`init` lists problems.** Fix each one with the matching step in [ONBOARDING.md](ONBOARDING.md), then run `init` again. `init` prints `Ready.` even when a line says `NOT ready`, so read every line.
- **`approve-sip` exits 3.** Approval verification is not operational on this host (for example the operator session predates the `foundry-approvals` group, or the store or keys are misconfigured). Run `init` and fix what it lists.
- **`approve-sip` exits 1.** The evidence did not verify: the comment was edited or deleted, is not the exact line, is on the wrong issue, the capture is missing, or the SIP bytes at the commit differ. See [Approval operations](APPROVAL-OPERATIONS.md#approving-a-sip). An edited approval comment can never be used: post a new one and capture it. A run whose approval comment is edited later fails replay the same way (exit 1).
- **`implement` or `review` stops.** See the stop tables: [Implementation operations §5](IMPLEMENTATION-OPERATIONS.md#5-running-it) and [Oracle operations §7](ORACLE-OPERATIONS.md#7-exit-codes-stops-and-recovery).
- **A flaky CI job.** In GitHub, use **Re-run all jobs** (not "Re-run failed jobs"), then `review --reread-ci`.
- **A login expired.** For the planner, renew it ([ONBOARDING.md, Renewals](ONBOARDING.md#part-a-one-time-host-setup)) and run `resume`. For the implementer or the Oracle, each failed attempt is charged against the run's restart budget and the run escalates when that is spent; an escalated run stays escalated. Check those logins before `implement` or `review`.
- **Don't change the checkout while a planning command runs.** `start` and `resume` check that the checkout is clean and at the run's base before each planner round, but nothing locks it afterwards. Fetching, checking out or editing files in it during a round could make the planner read a different tree from the recorded base.
- **A process was killed.** Run the same command again (`implement`, or `review` once the PR exists). Every step is journaled: a push, the PR and review comments are not repeated. An interrupted implementer or Oracle attempt runs again and counts against its restart budget.

## Known limits

These are accepted for the supervised MVP. They are stated no more strongly than the evidence supports; the runbooks' residual-risk sections have the detail.

- **Approval is pilot-grade.** It is backed by a local signed store on the same host, not a production approval system. Root or the administrator can alter records and the trust policy. ([Approval operations](APPROVAL-OPERATIONS.md#residual-risks))
- **The operator is trusted.** The runtime runs as the operator user, so it is not a boundary against the operator's own shell, which holds the runtime read token and the machine user's broad classic `repo` token.
- **The planner is isolated by tool restrictions only.** It runs as the operator user with read-only tools; CLI permissions are not an OS boundary. It can read ignored files in the checkout (for example caches), which `start` does not count as changes. ([Planning CLI: Planner isolation](PLANNING-CLI.md#planner-isolation))
- **The checkout is checked, not locked.** Planning verifies the checkout's commit and cleanliness before each round, but does not lock it; changing it during a round is unsupported (see Troubleshooting).
- **Single host.** Signer, runtime and sandboxes share one machine, separated by Unix users and file modes. The Orchestrator provides no backup or recovery of the host or its state; the manual backup in [Approval operations](APPROVAL-OPERATIONS.md) is the owner's job.
- **No network isolation** for the implementer, the checks or the Oracle.
- **Same AI provider** for implementer and Oracle; independence rests on separate users, logins and contexts, not a different model. Implementer-written content reaches the Oracle and can try to steer it.
- **The Oracle's credential scan has gaps** (tokens refreshed more than once in a session; encodings the scan does not cover). ([Oracle operations](ORACLE-OPERATIONS.md#residual-risks))
- **Sandbox and Oracle protections are proven by probes on the host** ([Implementation operations §6](IMPLEMENTATION-OPERATIONS.md#6-checking-the-sandbox-on-your-host-owner-present), [Oracle operations §8](ORACLE-OPERATIONS.md#8-checking-the-oracle-on-your-host-owner-present)), not by CI.
- **The planner's Claude Code is not pinned.** It is the operator's own installation, which may auto-update. Only the sandboxed implementer and Oracle use the checksum-pinned 2.1.333.
- **CI trust needs owner discipline.** The audit does not check runners or caches: required workflows must run on GitHub-hosted runners with no caches shared across commits.
- **GitHub comments are the evidence.** An edited or deleted approval comment fails verification at every later replay. The ACCEPT comment must be unedited when `accept` runs; it is not checked again after the run is handed off.
- **Usage is capped, not free.** Each implementation and Oracle attempt is capped by `max_budget_usd`; a run can use up to 4 reviews of 3 attempts and 3 repairs, each repair with the implementation's own budgets.
- **`status` labels every pull request "Draft PR".** After the owner merges, the `Draft PR: #N` line still says "Oracle review and the owner's merge are still required"; the `PR state:` line below it, read from GitHub, is the accurate one.
- **Built but not deployed:** the trusted merge-authorization service and trusted writer in `src/` are not used by the MVP; merging is the owner's action in GitHub.
