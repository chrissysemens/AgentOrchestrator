# Onboarding

How to set up a host for Agent Orchestrator once (Part A), then add a repository (Part B). Each step names who does it:

- **owner**: the repository owner and host administrator. Only the owner creates or changes credentials, security settings, infrastructure and merges.
- **operator**: the unprivileged runtime user who runs the Orchestrator CLI.

**Names used in these docs.** Replace them with your own:

| Name in the docs                       | What it stands for                                               |
| -------------------------------------- | ---------------------------------------------------------------- |
| `foundry-operator`                     | the operator's Unix account                                      |
| `foundry-admin`                        | the administrator's Unix account (the one with `sudo`)           |
| `OWNER/REPO`, `OWNER__REPO`            | a target repository, and the same name joined by two underscores |
| `your-machine-user`, `MACHINE_USER_ID` | the machine user's GitHub login and numeric ID                   |
| `APPROVER_ID`                          | the owner's GitHub numeric ID (`gh api users/<login> --jq .id`)  |
| `OWNER/AGENT-ORCHESTRATOR-REPO`        | this repository, wherever you cloned it from                     |

The fixed service accounts (`foundry-signer`, `foundry-agent`, `foundry-check`, `foundry-oracle` and the groups `foundry-approvals` and `foundry-sbx`) are real names: the wrapper and the runtime expect them.

Day-to-day use is in the [operator guide](OPERATOR-GUIDE.md). The numbered runbooks linked below hold the exact commands; this page puts them in order and does not repeat them.

**Supported platform:** a Linux host with systemd (transient units) and sudo, GitHub with GitHub Actions, Claude Code (**2.1.333**, pinned by checksum, for the sandboxed implementer and Oracle; the planner uses the operator's own Claude Code 2.1 or later), Node.js **24** and Python 3 (for the root-owned sandbox wrapper). Other platforms, source hosts, CI services and AI backends are not supported.

## Part A: one-time host setup

Do these once per host, in order. Each runbook section is written for an administrator in a separate admin session (`foundry-admin`); finish each session with `sudo -k`.

| #   | Step                                                                                                                    | Who      | Where                                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A1  | Install Node.js 24 and this repository for the operator; `npm ci`                                                       | operator | [Planning CLI: Requirements](PLANNING-CLI.md#requirements)                                                                           |
| A2  | Log the operator into Claude Code (the planner uses the operator's own login)                                           | operator | [Planning CLI: Requirements](PLANNING-CLI.md#requirements)                                                                           |
| A3  | Signer user, approval store group, root-owned signer code and Node.js                                                   | owner    | [Approval operations §1–2](APPROVAL-OPERATIONS.md#one-time-setup-an-admin-with-sudo)                                                 |
| A4  | Signing key and `/etc/foundry/trusted-keys.json`                                                                        | owner    | [Approval operations §3](APPROVAL-OPERATIONS.md#3-signing-key)                                                                       |
| A5  | Two fine-grained **read-only** tokens: the signer token and the runtime token (`~/.config/foundry/runtime-token`, 0600) | owner    | [Approval operations §4](APPROVAL-OPERATIONS.md#4-two-separate-read-only-github-tokens)                                              |
| A6  | Signer configuration (`signer.json`, with `allowed_human_ids`)                                                          | owner    | [Approval operations §5](APPROVAL-OPERATIONS.md#5-signer-configuration)                                                              |
| A7  | The machine user account and its classic `repo` token, stored for the operator (0600)                                   | owner    | [Implementation operations: What runs as whom](IMPLEMENTATION-OPERATIONS.md#what-runs-as-whom)                                       |
| A8  | Sandbox users (`foundry-agent`, `foundry-check`), directories, pinned Claude Code at `/opt/foundry-claude/claude`       | owner    | [Implementation operations §2](IMPLEMENTATION-OPERATIONS.md#2-sandbox-users-directories-and-the-cli-admin-own-foundry-admin-session) |
| A9  | The wrapper `/usr/local/libexec/foundry-sandbox` (checksum-verified), `/etc/foundry/sandbox.json`, the sudoers rule     | owner    | [Implementation operations §3](IMPLEMENTATION-OPERATIONS.md#3-the-wrapper-its-configuration-and-the-sudoers-rule-admin)              |
| A10 | The implementer's Claude login (`foundry-agent`)                                                                        | owner    | [Implementation operations §2](IMPLEMENTATION-OPERATIONS.md#2-sandbox-users-directories-and-the-cli-admin-own-foundry-admin-session) |
| A11 | The Oracle user (`foundry-oracle`), its login and the review directory                                                  | owner    | [Oracle operations §1](ORACLE-OPERATIONS.md#1-the-oracle-user-and-its-login-admin-own-foundry-admin-session)                         |
| A12 | **A fresh operator session** after the operator is added to a group (A3 adds `foundry-approvals`)                       | operator | below                                                                                                                                |

**A12: fresh operator session.** Group membership is read when a login session starts, and a running tmux server keeps the groups it started with, so a new tmux window or session is not enough, and neither is restarting Claude Code inside tmux. Run these **as the operator user**, not the admin; the admin's tmux is a different server:

```sh
tmux kill-server        # as the operator; ends every tmux session
exit                    # log out of SSH
# log in again over SSH as the operator
id                      # must list foundry-approvals
```

**Renewals.** Claude Code logins and tokens expire. Check them before a run:

- the operator's planner login: `claude auth status` (as the operator);
- the implementer's and the Oracle's logins: the `auth status` lines in [Implementation operations §2](IMPLEMENTATION-OPERATIONS.md#2-sandbox-users-directories-and-the-cli-admin-own-foundry-admin-session) and [Oracle operations §1](ORACLE-OPERATIONS.md#1-the-oracle-user-and-its-login-admin-own-foundry-admin-session) (owner, interactive login; paste the code into the terminal, never into chat);
- the GitHub tokens: their expiry dates on GitHub (owner). Replace a token by repeating its storage step in A5 or A7.

A missing or expired login makes that stage fail: the planner stops, and implementer or Oracle attempts fail, each charged as a restart, until the run escalates.

## Part B: add a repository

Do these for each repository, in order. Replace `OWNER/REPO` with the repository and `OWNER__REPO` with the same name joined by two underscores.

**B1 (owner, then operator): give the machine user write access.** The owner adds the machine user under Repository → Settings → Collaborators with **Write**. The operator then accepts the invitation as the machine user: `env -u GITHUB_TOKEN gh api user/repository_invitations` lists it, and `env -u GITHUB_TOKEN gh api -X PATCH user/repository_invitations/<id>` accepts it.

**B2 (owner): protect the default branch.** Add the `protect-main` ruleset exactly as in [Implementation operations §1](IMPLEMENTATION-OPERATIONS.md#1-r1-base-branch-rulesets-owner-github): Restrict updates, Restrict deletions, Block force pushes and Require a pull request (1 approval, dismiss stale approvals, approve the most recent push); bypass list **Repository admin, Always allow**, nobody else. If `update`, `deletion`, `non_fast_forward` or `pull_request` is missing, `init` reports `Implement: NOT ready` and `implement` and `review` refuse.

**B3 (owner): read-only workflow token.** Settings → Actions → General → Workflow permissions → **Read repository contents and packages permissions**; leave "Allow GitHub Actions to create and approve pull requests" unticked.

**B4 (owner): a CI workflow the Orchestrator can trust.** The Orchestrator reads CI only from the workflow files and jobs named in `implementation.required_checks`, and audits **every** workflow file in `.github/workflows/` at the implementation's recorded base and at the current base tip (`src/workflow-audit.ts`). The machine user cannot add workflow files (its token deliberately has no `workflow` scope), so the owner commits them.

Every workflow file must:

- be a regular file (not a symlink or directory) at `.github/workflows/<name>.yml` or `.yaml`, where `<name>` uses only letters, digits, `_`, `.` and `-`;
- be valid YAML that is a mapping, with no duplicate keys, no unresolvable aliases and no `<<` merge keys;
- declare a top-level `permissions:` block (mandatory) that is `read-all`, `{}`, or scopes (named like `contents`) set only to `read` or `none`; job-level `permissions:` follow the same rule;
- reference no secret other than `secrets.GITHUB_TOKEN`, and never `secrets: inherit`.

Each workflow named in `required_checks` must also:

- exist at the named path;
- trigger on `pull_request` with no `paths`, `paths-ignore`, `branches` or `branches-ignore` filters and no other keys; if it lists `types`, they include `opened`, `synchronize` and `reopened`;
- have `jobs` as a mapping in which every job is a mapping whose check name (its `name:`, or the job key without one) is plain text with no `${{`; quote a name YAML would read as a number (`name: "1.0"`);
- have exactly one job producing each required check name, and those jobs have no `strategy.matrix`, no reusable-workflow `uses:`, and no `if:` or `continue-on-error` on the job or its steps.

Not audited, and the owner's responsibility: use GitHub-hosted runners only, and no caches shared across commits in required workflows. Keep deployment and other secret-using workflows out of target repositories.

A minimal workflow that passes:

```yaml
name: CI
on:
  pull_request:
permissions:
  contents: read
jobs:
  test:
    name: test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - run: python3 -m unittest -v
```

**B5 (owner): approval scope.** Add `OWNER/REPO` to `repositories` in the signer's `signer.json` ([Approval operations §5](APPROVAL-OPERATIONS.md#5-signer-configuration)), and add the repository to the **runtime** and **signer** fine-grained tokens' repository access on GitHub (Issues: Read, Contents: Read). These two tokens are the only ones scoped per repository. The machine user's classic `repo` token reaches the repository through B1, not through a token setting; its breadth is a known limit.

**B6 (owner): the sandbox checks.** Create `/etc/foundry/checks/OWNER__REPO.json` (root-owned, 0644) with the commands the sandbox runs after each implementation, as argv arrays ([Implementation operations §3](IMPLEMENTATION-OPERATIONS.md#3-the-wrapper-its-configuration-and-the-sudoers-rule-admin)). For a Python project:

```sh
sudo tee /etc/foundry/checks/OWNER__REPO.json >/dev/null <<'EOF'
{ "commands": [ { "name": "unittest", "argv": ["python3", "-m", "unittest", "-v"] } ] }
EOF
sudo chmod 0644 /etc/foundry/checks/OWNER__REPO.json
sudo -k
```

**B7 (operator): a credential-free checkout.** The planner can read the whole checkout, so no credential may be stored anywhere in it: not in the remote URL, not in `.git/config`, not in any file. Clone and fetch with the read-only runtime token supplied for one command only. The `-c` options go **before** the subcommand (after it, `clone` would write them into `.git/config`); the empty first `credential.helper=` switches off any global `store` or `cache` helper:

```sh
REPO=OWNER/REPO
DIR=$HOME/repos/$(basename "$REPO")
git -c credential.helper= -c 'credential.helper=!f(){ echo username=x-access-token; printf "password=%s\n" "$(cat ~/.config/foundry/runtime-token)"; }; f' \
  clone "https://github.com/$REPO.git" "$DIR"
```

Fetch the same way before each `start` ([operator guide](OPERATOR-GUIDE.md#1-plan)). Check that the checkout holds no credential (none of these print the token):

```sh
git -C "$DIR" config --local --get-regexp '^credential\.' ; echo "credential entries: exit $? (1 = none)"
git -C "$DIR" remote get-url origin                       # must be https://github.com/OWNER/REPO.git, no user@
grep -rFqf ~/.config/foundry/runtime-token "$DIR"; echo "token in checkout: exit $? (1 = not found; 2 = scan failed)"
```

The Orchestrator's own Git calls (the base fetch in `implement`, push, ls-remote) pass their credentials per command and override `credential.helper`.

**B8 (operator): the configuration.** Copy [`foundry.config.example.json`](../foundry.config.example.json) to a file outside the checkout and fill it in. Its placeholders (`OWNER/REPO`, `OPERATOR`, `MACHINE-USER`, and `0` for the numeric IDs) must all be replaced: `init` rejects the zeros. The state directory (`state_dir`) is created by `init`; it is per repository, so it is not part of Part A. It holds paths and identities only, never secrets. `state_dir` must be outside the checkout and should be one per repository. Each `implementation.required_checks` entry is `{ "name": <check name>, "workflow": <workflow file path> }` and must match B4. `implementation.max_budget_usd` must equal `/etc/foundry/sandbox.json`. Field reference: [Planning CLI](PLANNING-CLI.md#configure-a-target-repository), [Approval operations §6](APPROVAL-OPERATIONS.md#6-runtime-configuration), [Implementation operations §4](IMPLEMENTATION-OPERATIONS.md#4-runtime-configuration-operator), [Oracle operations §4](ORACLE-OPERATIONS.md#4-configuration-operator).

**B9 (operator): check it.** From the Orchestrator repository:

```sh
sudo -n /usr/local/libexec/foundry-sandbox selftest      # lists OWNER__REPO under "checks"
GITHUB_TOKEN="$(cat ~/.config/foundry/runtime-token)" npm run -s cli -- init --config /path/to/the/config.json
```

`init` always ends with `Ready.`, so check each line: its `Approval:`, `Implement:` and `Oracle:` lines must show `operational, pilot (local store)`, `ready as <machine user>` and `workflow audit at <base> <sha>: passed`. Fix whatever it lists, then run it again.

The repository is onboarded. Plan an issue with the [operator guide](OPERATOR-GUIDE.md).
