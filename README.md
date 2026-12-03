# Agent Orchestrator

**A supervised AI software-development workflow for GitHub repositories.**

Agent Orchestrator takes one GitHub issue to one reviewed pull request. AI agents ask the clarifying questions, write the plan, write the code and review it. **A human approves the exact plan, accepts the result and merges it.** No agent can approve, accept or merge.

**Status: v1.0.0, a supervised MVP.** You run each step from the command line on a Linux host you prepare. It is single-host and pilot-grade, not an app you point at a repository and leave running.

## Contents

- [What it does, and what it doesn't](#what-it-does-and-what-it-doesnt)
- [How it works](#how-it-works)
- [What you need](#what-you-need)
- [Installing: one-time host setup](#installing-one-time-host-setup)
- [Adding a repository](#adding-a-repository)
- [A complete example: issue to merge](#a-complete-example-issue-to-merge)
- [Known limits](#known-limits)
- [Trying it without a host](#trying-it-without-a-host)
- [Documentation](#documentation)
- [Maintenance and license](#maintenance-and-license)

## What it does, and what it doesn't

**The problem.** AI coding agents are fast, but it is easy to lose track of what was actually agreed, what was built, who checked it and who said it could ship. Agent Orchestrator puts the agents inside a fixed process. Every decision that matters is a recorded, verifiable human action.

**What v1.0.0 does:**

- **Plans.** A read-only Claude Code planner reads a GitHub issue and the repository. It asks clarifying questions ("Grill Me") and writes a versioned **Software Implementation Plan (SIP)** with a SHA-256 fingerprint.
- **Verifies approval.** The owner approves that exact SIP with a one-line GitHub comment. A separate `foundry-signer` account captures and signs it. The runtime checks the signature, the comment and the SIP's bytes again before anything is built.
- **Implements in a sandbox.** Claude Code implements the SIP as a separate Unix user, with file tools only, no Git and no token. Your configured checks then run as another user. The Orchestrator validates the result and pushes one branch, and opens **one draft pull request**.
- **Reviews independently.** The Orchestrator reads the real CI results for the exact commit. Then it runs an **Oracle**: a separate, read-only Claude Code session as its own user, with no credentials, which reviews the change against the SIP. On REJECT, the Orchestrator repairs the PR up to three times and reviews it again.
- **Hands off to you.** On an Oracle ACCEPT, you post an exact ACCEPT comment and the Orchestrator records it. Then you merge in GitHub.
- **Survives interruptions.** Every step is journaled in SQLite. After a crash you run the same command again, and nothing external (branch, PR, comment) is duplicated.

**What it deliberately does not do:**

- merge, deploy, or take a pull request out of draft;
- run unattended: there is no daemon, queue, dashboard, installer or GitHub App;
- treat "the plan is approved", "the tests passed" or "the reviewer likes it" as permission to merge;
- support other platforms, source hosts, CI services or AI backends (v1.0.0 is Linux, GitHub, GitHub Actions and Claude Code only).

## How it works

### Roles

| Role                     | Who or what                                                                                         | Responsible for                                                                                                                        | Cannot                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **Owner**                | You: the repository owner and host administrator, the only approver                                 | Requirements and answers; approving the exact SIP; capturing the approval; final acceptance; the merge; all credentials and host setup | Be replaced by an agent: approval and acceptance are your own GitHub comments         |
| **Operator and runtime** | An unprivileged Unix user running the Orchestrator CLI, acting on GitHub through a **machine user** | Running each step; keeping the journal (SQLite); collecting and checking evidence; opening the plan and implementation PRs             | Sign approvals, merge to the base branch, or read the signer's secrets                |
| **Planner**              | Claude Code as the operator, read-only tools                                                        | Clarifying requirements ("Grill Me") and writing the SIP                                                                               | Approve its own plan, or change files                                                 |
| **Trusted signer**       | The `foundry-signer` system user, run only by the owner through `sudo`                              | Capturing the owner's APPROVE comment and signing it into a local evidence store                                                       | Write to repositories; be run or read by the operator                                 |
| **Implementer**          | Claude Code as `foundry-agent`, in a root-owned systemd sandbox                                     | Writing the code and tests for the approved SIP                                                                                        | See any token, Git, the journal or the signer                                         |
| **Checks**               | Your build and test commands, run as `foundry-check`                                                | Validating each implementation before it is pushed                                                                                     | Change the implementer's workspace or see its login                                   |
| **Oracle**               | Claude Code as `foundry-oracle`, read-only, in its own sandbox                                      | Reviewing the exact commit against the SIP, the CI evidence and the repository's rules                                                 | Edit anything, see any token, or turn its verdict into merge permission               |
| **CI**                   | The repository's GitHub Actions workflows                                                           | Building and testing the exact pull-request head; the Orchestrator reads the results itself                                            | Be faked by the agents: workflows must be read-only, and the Orchestrator audits them |

### The workflow

```mermaid
flowchart TD
    A[Owner opens a GitHub issue] --> B[Operator: start]
    B --> C[Planner asks questions]
    C -->|owner answers, operator records them| C
    C --> D[Planner writes the SIP]
    D --> E[Plan PR with the SIP, merged by the owner]
    E --> F{{"OWNER: APPROVE comment on the issue"}}
    F --> G[Signer captures and signs the approval]
    G --> H[Runtime verifies it: approve-sip]
    H --> I[Implementer in the sandbox, checks run]
    I --> J[One draft PR]
    J --> K[CI on the exact head]
    K --> L[Oracle reviews]
    L -->|REJECT, up to 3 repairs| I
    L -->|ACCEPT| M{{"OWNER: ACCEPT comment on the PR"}}
    L -->|INCONCLUSIVE or limits reached| X[Escalated to the owner]
    M --> N[Runtime records it: accept]
    N --> O{{"OWNER: merge in GitHub"}}
```

The three hexagons are the human gates. Approving the plan is not permission to merge, and an Oracle ACCEPT is not either. Each is a separate decision.

## What you need

**Platform:** a Linux host with systemd and `sudo` (Ubuntu is the tested distribution), with GitHub and GitHub Actions for your repositories.

**Software:**

| Software          | Version                                                                                               | Used by                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Node.js and npm   | Node.js 24                                                                                            | the CLI (operator) and a root-owned copy for the signer |
| Git               | any current version                                                                                   | the operator's checkouts and the signer's code          |
| GitHub CLI (`gh`) | any current version, logged in as the machine user                                                    | the operator's plan-PR and lookup commands              |
| Claude Code       | 2.1.333, root-owned and checksum-pinned, for the implementer and Oracle; 2.1 or later for the planner | the agents                                              |
| Python 3          | the distribution's                                                                                    | the root-owned sandbox wrapper                          |

**Unix accounts:**

- **an admin account** with `sudo`, used only by the owner;
- **the operator**: an unprivileged account that runs the CLI, never in `sudo`;
- **fixed service accounts**, created during setup: `foundry-signer`, `foundry-agent`, `foundry-check` and `foundry-oracle`, plus the groups `foundry-approvals` and `foundry-sbx`.

**GitHub identities:**

- **the owner's account**, the only approver (`allowed_human_ids`);
- **a machine user**: a separate GitHub account with **Write** access to each target repository. It pushes branches, opens PRs and posts reviews. It must never be an approver.

**Credentials, and who holds them:**

| Credential          | Kind                                                       | Held by                                                   | Used for                                                          |
| ------------------- | ---------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------- |
| Runtime read token  | fine-grained, Issues and Contents **read**, per repository | operator (0600)                                           | issues, the base branch tip, approval verification, fetches       |
| Signer token        | fine-grained, Issues and Contents **read**, per repository | `foundry-signer` only                                     | capturing approvals                                               |
| Machine-user token  | classic `repo`                                             | operator (0600)                                           | pushes, PRs, review comments, CI reads                            |
| Signing key         | Ed25519                                                    | `foundry-signer` only                                     | signing approvals; the public key is root-owned in `/etc/foundry` |
| Three Claude logins | subscription logins                                        | operator, `foundry-agent`, `foundry-oracle`, each its own | the planner, implementer and Oracle                               |

No token is ever passed to an agent. Signed approvals are kept in a local, signer-owned evidence store (`/var/lib/foundry-approvals`), which the runtime can read but not write. The full table is in the [operator guide](docs/OPERATOR-GUIDE.md#credentials).

## Installing: one-time host setup

Setup is a documented manual procedure: there is no installer. [Onboarding, Part A](docs/ONBOARDING.md#part-a-one-time-host-setup) lists every step in order, with who does it, and links to the exact commands. In outline:

1. **Operator:** install Node.js 24, clone this repository, run `npm ci`, and log in to Claude Code.
2. **Owner:** create the signer user, the evidence store and a root-owned copy of the signer code ([Approval operations](docs/APPROVAL-OPERATIONS.md)).
3. **Owner:** generate the signing key, create the two read-only tokens, and write the signer configuration.
4. **Owner:** create the machine user and its token.
5. **Owner:** create the sandbox users, install the pinned Claude Code and the checksum-verified sandbox wrapper, and add the one sudoers rule ([Implementation operations](docs/IMPLEMENTATION-OPERATIONS.md)).
6. **Owner:** log in the implementer and the Oracle, and create the Oracle user ([Oracle operations](docs/ORACLE-OPERATIONS.md)).
7. **Operator:** start a fresh login session so the new group membership applies.

The host side keeps the project's earlier short name, `foundry`: the `foundry-agent`, `foundry-check`, `foundry-oracle` and `foundry-signer` users, `/etc/foundry`, `foundry.config.json`, `ops/foundry-sandbox` and the `foundry/<run-id>` branches. Those names are part of the runtime and are unchanged.

## Adding a repository

Each repository is added with [Onboarding, Part B](docs/ONBOARDING.md#part-b-add-a-repository). Nothing about one repository's setup grants anything on another. You need:

- **GitHub access:** the machine user as a collaborator with **Write**.
- **Branch protection:** the `protect-main` ruleset on the default branch, so that only the owner can update or merge it.
- **Actions:** workflow permissions set to **read-only**.
- **CI workflow:** required workflows, committed by the owner, that run on GitHub-hosted runners on every `pull_request` and pass the Orchestrator's workflow audit: read-only `permissions:`, no secret other than `GITHUB_TOKEN`, one plain job per required check ([the rules](docs/ONBOARDING.md)).
- **Approval scope:** the repository added to the signer's configuration and to both read-only tokens.
- **Build and test commands:** the checks the sandbox runs after each implementation, in a root-owned file `/etc/foundry/checks/OWNER__REPO.json`.
- **Repository instructions (optional but recommended):** an `AGENTS.md` (or `CLAUDE.md`) in the target repository. The planner and the Oracle read it as the repository's rules, and the implementer may not change it.
- **A checkout and a configuration file:** a credential-free clone for the operator, and a JSON config based on [`foundry.config.example.json`](foundry.config.example.json).
- **Preflight:** `npm run cli -- init --config <file>` checks all of the above. Read every line: `init` prints `Ready.` even when a line says `NOT ready`.

## A complete example: issue to merge

The [operator guide](docs/OPERATOR-GUIDE.md) has every command in full. Here is the whole lifecycle. `RUN-ID`, `N` and the SHAs come from the previous step's output.

| #   | Step                              | Who             | Command or action                                                                                                                     | Result                                                       |
| --- | --------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 1   | Create a GitHub issue             | owner           | in GitHub                                                                                                                             | issue #N                                                     |
| 2   | Start a run                       | operator        | bring the checkout to the base tip, then `npm run cli -- start <issue URL> --config "$CFG"`                                           | a run ID; `GRILLING` while there are questions               |
| 3   | Answer the planner's questions    | owner, operator | `status RUN-ID`, then `answer RUN-ID QUESTION-ID "<answer>"` for each, then `resume RUN-ID`                                           | more questions, or a SIP                                     |
| 4   | Generate the SIP                  | planner         | (inside `resume`)                                                                                                                     | `AWAITING_APPROVAL`; `status` shows the SIP file and SHA-256 |
| 5   | Review and commit the SIP         | operator, owner | the operator opens a plan PR with the SIP file; the owner reviews and merges it                                                       | the SIP at a merge commit                                    |
| 6   | Record explicit approval          | owner           | comment on issue #N: `APPROVE SIP revision 1 commit <merge SHA> sha256 <SIP SHA-256>`                                                 | a comment ID                                                 |
| 7   | Capture and sign the approval     | owner           | `sudo -u foundry-signer /usr/local/bin/foundry-signer-cli capture-approval …`                                                         | a signed record in the evidence store                        |
| 8   | Verify the approval independently | operator        | `approve-sip RUN-ID 1 <SHA-256> --comment-id … --git-sha … --sip-path …`                                                              | `APPROVED`                                                   |
| 9   | Dispatch the implementer          | operator        | `implement RUN-ID`                                                                                                                    | `IMPLEMENTING`                                               |
| 10  | Run the validation checks         | sandbox         | (inside `implement`; up to 2 fix rounds)                                                                                              | a validated snapshot                                         |
| 11  | Create the draft pull request     | runtime         | (inside `implement`)                                                                                                                  | branch `foundry/RUN-ID`, one draft PR; `REVIEW_PENDING`      |
| 12  | Collect CI evidence               | runtime         | `review RUN-ID`                                                                                                                       | CI results recorded for the exact head                       |
| 13  | Run the independent Oracle        | Oracle          | (inside `review`)                                                                                                                     | a verdict posted on the PR                                   |
| 14  | Handle findings or escalation     | runtime         | (inside `review`) on REJECT, repair and review again, up to 3 times                                                                   | `ACCEPTED` (Oracle), or `ESCALATED` for the owner to decide  |
| 15  | Record final human acceptance     | owner, operator | the owner comments on the PR with the printed `ACCEPT run … commit … review …` line; the operator runs `accept RUN-ID --comment-id …` | `HANDED_OFF`                                                 |
| 16  | Merge manually                    | owner           | mark the PR ready and merge it in GitHub                                                                                              | merged; `status` shows the PR state from GitHub              |

Every CLI command runs as `npm run -s cli -- <command> … --config "$CFG"`, with the runtime read token in `GITHUB_TOKEN`. Exit codes: `0` done, `1` refused or stopped (the message says why), `2` planner failure (run `resume`), `3` approval not verifiable, `4` transient (run the same command again), `5` CI failed with the pause option on.

## Known limits

v1.0.0 is honest about what it is. The main limits:

- **Approval is pilot-grade.** The signed evidence store is local to the host. Root can alter it, and it is not a production approval system.
- **The operator is trusted.** The runtime runs as the operator user, so it is not a boundary against that account's own shell.
- **Single host, no network isolation** for the agents and checks.
- **One AI provider.** The implementer and the Oracle are separate users, logins and contexts, but the same model family.

The complete list is in the [operator guide](docs/OPERATOR-GUIDE.md#known-limits).

## Trying it without a host

You can build and test the code, and see a simulated run, with Node.js 24, npm and Git alone:

```bash
git clone https://github.com/chrissysemens/AgentOrchestrator.git
cd AgentOrchestrator
npm ci
npm run verify
npm run cli -- demo
```

The demo is **simulated**. It does not call an AI model, create a PR or merge anything.

| Command                 | What it does                                                      |
| ----------------------- | ----------------------------------------------------------------- |
| `npm run cli -- demo`   | runs the simulated workflow                                       |
| `npm run cli -- --help` | lists the CLI commands                                            |
| `npm run verify`        | runtime check, formatting, lint, typecheck, tests and smoke tests |
| `npm test`              | the automated tests                                               |

The repository also holds components that v1.0.0 does **not** use: a trusted merge-authorization service and a trusted journal writer (`src/trusted-*`, `src/*merge*`), with a manual GitHub Actions isolation test (`.github/workflows/manual-cross-uid-isolation.yml`). They are built and tested but not deployed. In v1.0.0 the owner merges in GitHub.

## Documentation

Start with the [operator guide](docs/OPERATOR-GUIDE.md). The [docs index](docs/README.md) lists every document.

| Document                                                       | Read it to                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [Operator guide](docs/OPERATOR-GUIDE.md)                       | run the lifecycle; troubleshooting; the known limits                     |
| [Onboarding](docs/ONBOARDING.md)                               | set up a host (Part A) and add a repository (Part B)                     |
| [Planning CLI](docs/PLANNING-CLI.md)                           | configure planning and use `init`, `start`, `answer`, `resume`, `status` |
| [Approval operations](docs/APPROVAL-OPERATIONS.md)             | install the signer and understand the approval boundary                  |
| [Implementation operations](docs/IMPLEMENTATION-OPERATIONS.md) | install the sandbox and run `implement`                                  |
| [Oracle operations](docs/ORACLE-OPERATIONS.md)                 | install the Oracle and run `review` and `accept`                         |
| [Oracle protocol](docs/ORACLE-PROTOCOL.md)                     | see the rules every Oracle review follows                                |
| [AGENTS.md](AGENTS.md)                                         | contribute to Agent Orchestrator itself                                  |

## Maintenance and license

v1.0.0 is frozen. After it, changes are limited to security, compatibility and demonstrated bug fixes, each through an approved SIP with a regression test and an independent review. See the [changelog](CHANGELOG.md).

**License:** none is chosen yet. Being able to view a public repository does not give you permission to redistribute, modify or reuse its code.
