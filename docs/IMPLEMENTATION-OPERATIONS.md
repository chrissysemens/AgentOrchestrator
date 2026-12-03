# Implementation dispatch operations

This runbook sets up and runs `implement`: an APPROVED, independently verified SIP is implemented by Claude Code in an isolated sandbox, checked, committed to `foundry/<run-id>`, pushed, and opened as **one draft pull request**. `implement` stops there. From the draft PR, `review` runs the independent Oracle, publishes its verdict and repairs on REJECT, and `accept` records the owner's acceptance (see [ORACLE-OPERATIONS.md](ORACLE-OPERATIONS.md)). The merge stays with the owner.

It builds on [APPROVAL-OPERATIONS.md](APPROVAL-OPERATIONS.md), which must already be operational.

## What runs as whom

| Identity                                   | Holds                                                                                                      | Must never                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Signer (`foundry-signer`)                  | As in the approval runbook                                                                                 | Write to repositories                                                                                   |
| Runtime (the operator, `foundry-operator`) | Trusted keys; the read-only runtime token; the machine user's classic `repo` token; the sudoers rule below | Read signer secrets; push the base branch (blocked by the R1 ruleset)                                   |
| Implementer (`foundry-agent`)              | Its own Claude Code login in `/var/lib/foundry-agent/.claude` (0700)                                       | See any GitHub token, the signing key, the store, the Orchestrator state, `.git` or the operator's home |
| Checks (`foundry-check`)                   | Nothing                                                                                                    | See the implementer's login or any token; write to the implementer's workspace                          |
| The owner (the only approver, with sudo)   | Their GitHub account; the admin password                                                                   | Run `sudo` from an operator shell or tmux session                                                       |

**The boundary, stated precisely.** The operator user is the runtime, so anything with a shell as that user is not contained (see [the approval runbook](APPROVAL-OPERATIONS.md#the-actual-isolation-boundary)). The sandbox users protect the Orchestrator from the **implementer and the code it writes**: an agent that reads untrusted issue and repository text, and checks that run that agent's code.

**The machine user's token is broad.** Fine-grained tokens cannot reach a personal account's repositories when their user is only a collaborator, so the write token is a classic `repo` token for the machine user. On every repository the machine user can reach it can push any branch, merge pull requests, delete branches and tags, write issues, and edit or delete comments. It **cannot forge an approval**: approvals need an author in `allowed_human_ids` and an unedited comment, and every replay checks both. What limits it:

- the **R1 ruleset** on every reachable repository's base branch, so only the owner can update or merge it;
- no `workflow` scope;
- `implement` and `init` refuse unless `GET /user` returns an ID **not** in `allowed_human_ids` and the token's scopes are exactly `repo`;
- the residual risk that anything holding the token could edit or delete an approval comment. That destroys evidence (denial of service); it cannot create an approval, and every replay detects it.

## 1. R1: base-branch rulesets (owner, GitHub)

For **every** repository the machine user can reach, add a branch ruleset (Settings → Rules → Rulesets → New branch ruleset):

1. Name `protect-main`, enforcement **Active**.
2. Bypass list: **Repository admin**, set to **Always allow**. Nobody else.
3. Target: **Include default branch**.
4. Rules: **Restrict updates**, **Restrict deletions**, **Block force pushes**, **Require a pull request before merging** with 1 required approval, **Dismiss stale pull request approvals when new commits are pushed** and **Require approval of the most recent reviewable push**.

`init` reads the active rules (`deletion`, `non_fast_forward`, `update`, `pull_request`) and reports `Implement: NOT ready` if any is missing; `implement` and `review` then refuse. It cannot read the bypass list without admin rights, so **the owner confirms the bypass list** after each change. A PR the owner pushed themselves cannot be approved by them; merge it with the bypass checkbox ("Merge without waiting for requirements to be met").

## 2. Sandbox users, directories and the CLI (admin, own `foundry-admin` session)

Read every block before running it. Run `sudo -k` when finished.

```sh
# Users with no login shell and homes outside /home (ProtectHome hides /home).
sudo groupadd --system foundry-sbx
sudo useradd --system --user-group --no-create-home --home-dir /var/lib/foundry-agent --shell /usr/sbin/nologin foundry-agent
sudo useradd --system --user-group --no-create-home --home-dir /var/lib/foundry-check --shell /usr/sbin/nologin foundry-check

# Homes are root-owned and read-only; only the Claude configuration directory is writable.
sudo install -d -o root -g root -m 0755 /var/lib/foundry-agent /var/lib/foundry-check
sudo install -d -o foundry-agent -g foundry-agent -m 0700 /var/lib/foundry-agent/.claude
sudo install -d -o root -g root -m 0711 /var/lib/foundry-sandbox

# No cron or at for the sandbox users.
for f in /etc/cron.deny /etc/at.deny; do
  printf 'foundry-agent\nfoundry-check\n' | sudo tee -a "$f" >/dev/null
done
ls -ld /var/lib/foundry-agent /var/lib/foundry-agent/.claude /var/lib/foundry-check /var/lib/foundry-sandbox
```

Nobody is added to `foundry-sbx`: the check units receive it as a supplementary group, which gives them read-only access to the implementer's workspace.

**Claude Code, root-owned and checksum-verified.** The implementer runs a root-owned copy, never the one in the operator's home. Pin the version and check the published SHA-256:

```sh
V=2.1.333
B=https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases
D=$(mktemp -d)
curl -fsSL -o "$D/manifest.json" "$B/$V/manifest.json"
curl -fsSL -o "$D/claude" "$B/$V/linux-x64/claude"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["platforms"]["linux-x64"]["checksum"])' "$D/manifest.json"
sha256sum "$D/claude"
```

The two hashes must match (for 2.1.333: `d8b4eb85b7df544a72d690779048ec5eff60c1475f00cdd4f73d0c473634967b`). Then:

```sh
sudo install -d -o root -g root -m 0755 /opt/foundry-claude
sudo install -o root -g root -m 0755 "$D/claude" /opt/foundry-claude/claude
rm -rf "$D"
```

**The implementer's login (once).** Sign in with the owner's Claude account, exactly as for the planner:

```sh
sudo -u foundry-agent env HOME=/var/lib/foundry-agent CLAUDE_CONFIG_DIR=/var/lib/foundry-agent/.claude /opt/foundry-claude/claude auth login
sudo -u foundry-agent env HOME=/var/lib/foundry-agent CLAUDE_CONFIG_DIR=/var/lib/foundry-agent/.claude /opt/foundry-claude/claude auth status --json
sudo -k
```

Open the printed URL in your own browser and paste the code back. Never paste it into a chat or share it with an agent.

## 3. The wrapper, its configuration and the sudoers rule (admin)

The wrapper is `ops/foundry-sandbox` from the merged commit (Python 3, standard library only). Its SHA-256 at this revision is:

```
733d3397576f93e426b520b3ca550550228139d415d33734a959cf82bbbd03c5  ops/foundry-sandbox
```

(a test keeps this line in step with the file). Extract it from the reviewed commit in the root-owned signer repository, without changing that checkout:

```sh
# C = the full SHA of the reviewed commit. This fetches objects only: the
# signer's checkout (which /usr/local/bin/foundry-signer-cli runs) is never
# changed.
C=<full commit SHA>
sudo git -C /opt/agentfoundry-signer fetch -q origin
sudo git -C /opt/agentfoundry-signer cat-file -t "$C"         # must print: commit
T=$(sudo mktemp)                                               # root-owned, so nothing can swap it
sudo sh -c 'git -C /opt/agentfoundry-signer show "$1":ops/foundry-sandbox > "$2"' - "$C" "$T"
sudo sha256sum "$T"                                                 # must equal the line above
# Only if the hash matches:
sudo install -d -o root -g root -m 0755 /usr/local/libexec
sudo install -o root -g root -m 0755 "$T" /usr/local/libexec/foundry-sandbox
sudo rm -f "$T"
sha256sum /usr/local/libexec/foundry-sandbox
sudo -k
```

**Root-owned configuration.** Limits and checks live here, never in user config:

```sh
sudo install -d -o root -g root -m 0755 /etc/foundry/checks
sudo tee /etc/foundry/sandbox.json >/dev/null <<'EOF'
{ "max_budget_usd": 5, "implement_timeout_sec": 3600, "check_timeout_sec": 900, "io_timeout_sec": 300 }
EOF
sudo tee /etc/foundry/checks/OWNER__REPO.json >/dev/null <<'EOF'   # one file per target repository
{ "commands": [ { "name": "unittest", "argv": ["python3", "-m", "unittest", "-v"] } ] }
EOF
sudo chmod 0644 /etc/foundry/sandbox.json /etc/foundry/checks/*.json
```

Checks are argv arrays. Shell strings, extra keys and empty commands are rejected.

**The sudoers rule** (one line, no `SETENV`, no `env_keep`; the wrapper validates every argument):

```sh
echo 'foundry-operator ALL=(root) NOPASSWD: /usr/local/libexec/foundry-sandbox' | sudo tee /etc/sudoers.d/foundry-sandbox >/dev/null
sudo chmod 0440 /etc/sudoers.d/foundry-sandbox
sudo visudo -cf /etc/sudoers.d/foundry-sandbox
sudo -k
```

Then, as the operator: `sudo -n /usr/local/libexec/foundry-sandbox selftest` prints the wrapper version, the CLI's SHA-256, the budget and the configured checks.

### What the wrapper does

`foundry-sandbox <mode> <run-id> [<owner>__<repo>]`, with mode `prepare`, `implement`, `check`, `snapshot`, `cleanup` or `selftest` (the Oracle modes `prepare-review`, `review` and `cleanup-review` work on a separate review root, `/var/lib/foundry-sandbox/review/<run-id>/`, as `foundry-oracle`; see [ORACLE-OPERATIONS.md](ORACLE-OPERATIONS.md)):

- **Arguments** are validated before anything else (`run-id` matches `^run-[0-9a-f-]{36}$`; only `prepare` takes a repository, which needs a checks file and is then bound in a root-owned `meta` file). The caller's environment is ignored (`python3 -IS`, sudo's `env_reset`).
- **Paths** come only from `/var/lib/foundry-sandbox/<run-id>/{meta,work,check,checkhome}`; any symlink in them is refused. `work/` is `foundry-agent:foundry-sbx` `2750`.
- **Every mode** first stops any still-active unit of its own run (`foundry-sbx-<run-id>-*`) and waits, then takes the host-wide lock (an `flock` plus a check that no other run's unit is active). A busy lock exits 75; the runtime retries for `lock_wait_ms` and then stops without charging any budget. `selftest` takes no lock.
- **Work runs in transient systemd units** as `foundry-agent` or `foundry-check` with `PrivateTmp`, `PrivateDevices`, `ProtectSystem=strict`, `ProtectHome`, `ProtectProc=invisible`, `NoNewPrivileges`, `IPAddressDeny=localhost` (no access to services on the host's loopback interface, except the systemd-resolved stub `127.0.0.53` that DNS goes through), `KillMode=control-group` and `RuntimeMaxSec`, and only the run directory (plus the Claude configuration directory for `implement`) writable. When a mode ends or times out, every descendant dies and nothing is left in `/tmp` or `/dev/shm`. Output is read incrementally: check output keeps only a 64 KiB tail, and any other mode is stopped as soon as it exceeds its limit. SIGTERM, SIGHUP and SIGINT still run the cleanup that stops the run's units.
- `prepare` validates the archive (regular files and directories only) and extracts it as `foundry-agent`. `implement` runs Claude Code with fixed flags and the prompt on stdin. `check` copies `work/` to a fresh `check/` as `foundry-check` (regular files only, links never followed) and runs each configured argv in its own unit, with a fresh `HOME`, private `/tmp` and `PYTHONNOUSERSITE=1`; exit codes are collected by the root wrapper, outside the check's reach. `snapshot` streams a tar of `work/`. `cleanup` removes the run directory.

**The implementer's Claude Code flags** (fixed in the wrapper): `-p --output-format json --verbose --restricted --safe-mode --strict-mcp-config --no-session-persistence --tools Read,Grep,Glob,Edit,Write --disallowedTools Bash,Agent,WebFetch,WebSearch,NotebookEdit,TodoWrite,TaskCreate,TaskGet,TaskList,TaskUpdate,TaskStop --permission-mode dontAsk --settings <allow Edit(./**); deny Edit(./.claude/**) and any read or edit under /var/lib/foundry-agent; block reads and writes outside the working directory> --max-budget-usd <sandbox.json>`. `ANTHROPIC_API_KEY` is never set. The runtime checks the session's reported tools, MCP servers and plugins, and refuses the attempt if they differ. Plugins are allowed only if they are built into the CLI (`path: "builtin"`, `source: "<name>@builtin"`) and their name is in `builtinPluginNames` (`src/implementer.ts`), which lists the five built-ins of 2.1.333. When the CLI version changes, review that list: until then, a new built-in plugin escalates the run. Each attempt's session output is kept in the run's `implementation/` directory, at mode 0600. If it exceeds 4 MiB, its first and last halves are kept.

## 4. Runtime configuration (operator)

Add an `implementation` section to the target's config:

```json
"implementation": {
  "write_token_file": "/home/foundry-operator/.config/foundry/machine-user-token",
  "machine_user_id": MACHINE_USER_ID,
  "machine_user_login": "your-machine-user",
  "max_budget_usd": 5,
  "forbidden_paths": []
}
```

- `write_token_file` must be owner-only (`0600`, owned by the operator, not a symlink).
- `machine_user_id` and `machine_user_login` name the machine account. The token must belong to exactly this account. A token of any other account is refused, even one that is not an approver. So is a configured account that appears in `allowed_human_ids`. If the account is renamed, preflight refuses with both names shown. Update `machine_user_login` to fix it.
- `max_budget_usd` must equal the wrapper's `sandbox.json`; `init` reports a mismatch as `NOT ready`, and `implement` refuses.
- `wrapper` may be given but must be `/usr/local/libexec/foundry-sandbox`.
- `forbidden_paths` adds prefixes or names to the built-in list: any `.git` component, `.github/`, `.husky/`, `.githooks/`, `.claude/` at any depth, `.gitattributes`, `.gitmodules`, `AGENTS.md`, `CLAUDE.md` at any depth, `.env*`, `*.pem`, `*.key`.

`npm run cli -- init --config <file>` then reports `Implement: ready as your-machine-user (MACHINE_USER_ID), scopes repo`, the wrapper and checks, and the base branch rules.

## 5. Running it

```sh
npm run cli -- implement <run-id> --config <file>
```

1. Refuses unless the approval preflight is operational, the implementation preflight passes, and the run is verified `APPROVED` (or an Orchestrator implementation of this run is in progress). Every journal write re-verifies the approval; the push and the PR are each preceded by a fresh verification.
2. Fetches `origin/<base_branch>` and records the base commit with a new implementation ID.
3. Exports the base tree (regular files only; symlinks and submodules are never exported and can never be changed) and runs the implementer. Each attempt is journaled **before** the sandbox is called.
4. Validates the snapshot in memory: forbidden paths, at most 50 changed files and 1 MB, no symlinks, special files, executable-bit changes or case collisions, nothing under a base symlink or submodule, and a secret scan for the runtime's own tokens and fixed patterns. A violation escalates with `POLICY_FAILURE`.
5. Runs the checks on exactly that snapshot. On failure, the bounded output goes back to the implementer for at most **2 fix rounds**; an interrupted implementer may be restarted at most **2** times. Either budget exhausted escalates with nothing pushed. Usage limits and lock contention are transient and never charged.
6. Builds the commit with Git plumbing as the machine user, parent the recorded base, with the trailer `Foundry-Implementation: <id>`, never through a working tree, with hooks, filters and global configuration disabled.
7. Pushes only `<commit>:refs/heads/foundry/<run-id>`, expecting the branch to be absent (a repair push from `review` expects it at the recorded head instead), with tag following off. A remote branch at another commit stops the run. A runtime checkout that configures `url.*.insteadOf` or `pushInsteadOf` rewrites is refused before anything starts, because they would send the token elsewhere.
8. Opens one draft PR whose body carries `foundry-run: <run-id>`, the SIP revision and digest.

When the draft PR is recorded, or the run escalates, the run's sandbox directory is removed, so no later check can read this repository's workspace. If the removal fails, `implement` reports it and the run's state stays unchanged. A busy sandbox lock exits 4 (transient): run `implement` again to retry (once the run's PR is recorded, run `review` instead; `implement` refuses once the PR exists). Any other wrapper refusal exits 1. In that case, or if `implement` can't get past preflight (for example, the machine token has been revoked), remove the sandbox directly, as the operator: `sudo -n /usr/local/libexec/foundry-sandbox cleanup <run-id>`.

Exit codes: `0` done (check `status`), `1` stopped (see the message), `3` approval not verifiable, `4` transient (run `implement` again later). `implement` is resumable at every step: run it again after any crash and it reconciles the local branch, the remote branch and the PR (matched by head branch, author, repository and SHA) before acting, so nothing is duplicated. The run's PR is recorded only while it is open, still a draft, and targets the configured `base_branch`. The Orchestrator never opens a second PR for the run.

- **Marked ready for review or retargeted:** `implement` stops (exit 1) and records nothing. Make it a draft against the base branch again and run `implement` to continue. Or close it, and the next `implement` ends the run.
- **Closed or merged outside the Orchestrator:** the run escalates (`POLICY_FAILURE`, with the PR number in the detail), and its sandbox is removed.

**Revoking.** Remove the sudoers file to stop all dispatch at once. Revoke the machine user's token on GitHub (or remove it as a collaborator) to stop all writes. `sudo -u foundry-agent ... claude auth logout` ends the implementer's login.

## 6. Checking the sandbox on your host (owner present)

CI covers the wrapper's argument, archive and checks-file validation with a fake sandbox. These need root, systemd and the real users, so run them on your host after installing, and keep their output:

1. **Wrapper rejection:** unknown modes, malformed run IDs, extra arguments and a missing checks file exit 64/70 with nothing created under `/var/lib/foundry-sandbox`.
2. **Timeouts and processes:** with a 10-second `implement_timeout_sec`, a forked sleeper as `foundry-agent` (and, in a check, as `foundry-check`) is gone after the mode; a file planted in `/tmp` in one mode is absent in the next.
3. **Lock:** a `selftest` during another run's mode returns at once; a second run's mode waits and then fails as transient.
4. **Orphaned units:** SIGKILL the runtime during `implement`, then resume: the old unit is stopped before `cleanup` and `prepare` run.
5. **Isolation probes** as `foundry-agent` and `foundry-check` (each must be denied): `/proc/<runtime pid>/environ`, the machine-user token file, `~foundry-operator/.config/foundry/runtime-token`, `/var/lib/foundry-signer/signer`, `/var/lib/foundry-approvals`, the Orchestrator state directory, the operator's home; and, as `foundry-check`, `/var/lib/foundry-agent/.claude`. A symlink in `work/` pointing at the implementer's credentials must not appear in `check/`, and check code must fail to write into `work/`.
6. **CLI behaviour** (each confirmed on the real CLI, or documented as a known limit): symlink handling under `--restricted`; whether `--safe-mode` drops `CLAUDE.md`; whether `--restricted` blocks edits to tool-configuration files such as `pyproject.toml` under `dontAsk`; that the Read tool cannot read `/var/lib/foundry-agent/.claude/.credentials.json`; that writes to `work/.claude/settings.json` and to the configuration directory are refused and no project or user settings (hooks) are loaded; that `--output-format json --verbose` returns the session list with the `system/init` event; that an edited `0755` file keeps its executable bit; how a subscription usage limit is reported (`api_error_status`); that the implementer reaches the Anthropic API through the resolver stub while other loopback services are refused; and that the `deny` rules passed inline with `--settings` take effect.
7. **End to end** on a test repository: a planning run and approval, `implement` with passing checks, one draft PR by the machine user, a kill and resume after the push with no duplicate PR, an unapproved run refused, and a merge of the draft PR by the machine user refused by the ruleset.

## Residual risks

- The operator user is the runtime: the runtime is not a boundary against anything running as that user.
- Network access is open for the implementer and the checks (no network isolation).
- The classic token's breadth, limited by R1, the identity and scope preflight and replay detection. A GitHub App or organisation would allow a fine-grained token later.
- Checks run agent-written code as `foundry-check`, contained by the user, the unit sandbox and a process kill after each command.
- Implementation spends Claude usage, capped by `--max-budget-usd` and the unit timeout. Dispatch happens only when the operator runs `implement` on a verified approval.
