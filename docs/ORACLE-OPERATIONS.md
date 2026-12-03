# Oracle, CI evidence and acceptance operations

This runbook sets up and runs `review` and `accept`. It starts where [IMPLEMENTATION-OPERATIONS.md](IMPLEMENTATION-OPERATIONS.md) stops: a run that `implement` took to its one draft pull request. From there the Orchestrator:

1. reads the real CI results for the exact PR head;
2. runs an **independent Oracle** (a fresh, read-only Claude Code session as its own user, with no GitHub credentials) and publishes its verdict on the PR;
3. on REJECT, repairs the candidate up to **three** times on the same branch and PR, re-reading CI and re-reviewing each new head;
4. on ACCEPT, waits for the owner's **ACCEPT comment** and records it with `accept`.

The Orchestrator never merges, never takes the PR out of draft and never uses the merge-authorization machinery. The owner marks the PR ready and merges it in GitHub.

It builds on [APPROVAL-OPERATIONS.md](APPROVAL-OPERATIONS.md) and [IMPLEMENTATION-OPERATIONS.md](IMPLEMENTATION-OPERATIONS.md), which must already be operational.

## What runs as whom

| Identity                                                    | Holds                                                                                                       | Must never                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime (the operator, `foundry-operator`)                  | The journal; the machine user's write token (also used, read-only, for CI evidence); the runtime read token | Run Oracle or implementer code                                                                                                                                                                                |
| Implementer (`foundry-agent`), checks (`foundry-check`)     | As in the implementation runbook                                                                            | As in the implementation runbook                                                                                                                                                                              |
| Oracle (`foundry-oracle`, its own group, not `foundry-sbx`) | Its own Claude Code login in `/var/lib/foundry-oracle/.claude` (0700); read access to the run's review copy | See any GitHub token, `work/`, the implementer's Claude directory, the Orchestrator state, `.git` or the operator's home; write anywhere but its Claude directory; read its own credentials through its tools |
| The owner                                                   | Their GitHub account; the admin password                                                                    | Run `sudo` from an operator shell or tmux session                                                                                                                                                             |

The Oracle uses the same root-owned, checksum-verified Claude Code as the implementer, with a separate login, user and context. It never sees the implementer's conversation, output or prompt. Its prompt holds, as data: the review rules, the approved SIP, the CI evidence, the base commit's instruction files, prior Oracle findings, the repair number and the diff.

## 1. The Oracle user and its login (admin, own `foundry-admin` session)

Read every block before running it. Run `sudo -k` when finished.

```sh
# Its own group (--user-group), never foundry-sbx; home outside /home.
sudo useradd --system --user-group --no-create-home --home-dir /var/lib/foundry-oracle --shell /usr/sbin/nologin foundry-oracle
sudo install -d -o root -g root -m 0755 /var/lib/foundry-oracle
sudo install -d -o foundry-oracle -g foundry-oracle -m 0700 /var/lib/foundry-oracle/.claude

# The review roots: root-owned, traversable only.
sudo install -d -o root -g root -m 0711 /var/lib/foundry-sandbox/review

# No cron or at for the Oracle.
for f in /etc/cron.deny /etc/at.deny; do
  printf 'foundry-oracle\n' | sudo tee -a "$f" >/dev/null
done
id foundry-oracle                       # must not list foundry-sbx
ls -ld /var/lib/foundry-oracle /var/lib/foundry-oracle/.claude /var/lib/foundry-sandbox/review
```

**The Oracle's login (once).** Sign in with the owner's Claude account, as for the implementer:

```sh
sudo -u foundry-oracle env HOME=/var/lib/foundry-oracle CLAUDE_CONFIG_DIR=/var/lib/foundry-oracle/.claude /opt/foundry-claude/claude auth login
sudo -u foundry-oracle env HOME=/var/lib/foundry-oracle CLAUDE_CONFIG_DIR=/var/lib/foundry-oracle/.claude /opt/foundry-claude/claude auth status --json
sudo -k
```

Open the printed URL in your own browser and paste the code back. Never paste it into a chat or share it with an agent. The runtime cannot read this login (by design), so `init` can only report the account's shape; run the `auth status` line above whenever you want to confirm the login. A missing or expired login makes Oracle attempts fail, and the run escalates once the attempt budget is spent.

## 2. The wrapper's review modes (admin)

The wrapper installed in [Implementation operations §3](IMPLEMENTATION-OPERATIONS.md#3-the-wrapper-its-configuration-and-the-sudoers-rule-admin) already contains the review modes `prepare-review`, `review` and `cleanup-review`; the sudoers rule is the same. To install or upgrade it, use the reviewed commit's file, whose SHA-256 at this revision is:

```
733d3397576f93e426b520b3ca550550228139d415d33734a959cf82bbbd03c5  ops/foundry-sandbox
```

(a test keeps this line in step with the file and with IMPLEMENTATION-OPERATIONS.md). Extract it from the reviewed commit in the root-owned signer repository, without changing that checkout:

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
sudo install -o root -g root -m 0755 "$T" /usr/local/libexec/foundry-sandbox
sudo rm -f "$T"
sha256sum /usr/local/libexec/foundry-sandbox
sudo -k
```

Then, as the operator: `sudo -n /usr/local/libexec/foundry-sandbox selftest`. It also refuses unless `foundry-oracle` exists, is not in `foundry-sbx`, and owns its 0700 Claude directory.

**What the review modes do.** Every mode first stops the run's orphaned units, review units included, under the same host-wide lock.

- `prepare-review <run-id> <owner>__<repo>` refuses if the review root exists, validates the tar on stdin with the existing rules (and, itself, refuses with exit 65 any member with a `.claude` or `.git` path segment or a `.mcp.json`, `CLAUDE.local.md`, `.gitattributes` or `.gitmodules` basename, case-insensitively at any depth; `__extract-review` checks this again), extracts it as `foundry-oracle` into `/var/lib/foundry-sandbox/review/<run-id>/review/` (0700), and prints the **review digest** of the extracted tree. The runtime computes the same digest from Git and journals it (`REVIEW_PREPARED`) before any attempt; a different digest fails the attempt.
- `review <run-id>` runs Claude Code as `foundry-oracle` with `-p --output-format json --verbose --restricted --safe-mode --strict-mcp-config --no-session-persistence --tools Read,Grep,Glob`, every other tool disallowed, `--permission-mode dontAsk`, `--json-schema <schemas/v1/oracle-output.schema.json>`, `--max-budget-usd <sandbox.json>` and settings that deny `Edit(**)`, `Write(**)` and reads under `/var/lib/foundry-oracle` and `/var/lib/foundry-agent`. The unit mounts an empty read-only tmpfs over `/var/lib/foundry-sandbox/review` (`TemporaryFileSystem=…:ro`) and binds only this run's review copy back in, read-only, at its own path (`BindReadOnlyPaths=`), so other runs' review copies are invisible. Before printing anything, root scans the output for the login's secret values: the secret-named values of `.credentials.json` and of `.claude.json` (values of at least 16 characters) in the Oracle's config directory, read before and after the session. Each value is looked for plain, reversed, as base64 (standard and URL-safe, at all three offsets) and as hex (also with `0x` or `\x` prefixes and commas between bytes), in the raw output, in a copy with all whitespace and control characters removed (which catches one character per line, MIME-wrapped base64 and spaced hex), and in the output normalised to `[a-z0-9]` (with 24-character windows); if the output is JSON, its decoded strings are scanned the same way, joined with newlines (which the whitespace-free copy removes, so a value split across strings still matches), so JSON escapes do not hide a value. Each of these texts is scanned again in Unicode NFKC form, so fullwidth characters do not hide a value. A match prints nothing and exits **66**. Before exiting, root records the match in `/var/lib/foundry-sandbox/review/<run-id>.credential` (root-owned, 0600, beside the review root so `cleanup-review` keeps it, and hidden from the Oracle by the review unit's empty tmpfs). From then on, every `review` of that run exits 66 without starting a session, so a runtime crash before it journals the outcome cannot turn the match into a retry. When `review` closes an attempt left open by a crash, the runtime first tests the marker's name (the review base's 0711 mode allows this, not listing it); if it exists, the attempt closes as a credential match, and if the runtime cannot tell, it stops without closing the attempt. The wrapper never removes the marker: the run has escalated. After rotating the Oracle's login, the owner may delete it.
- `cleanup-review <run-id>` removes the review root.

## 3. Default workflow permissions (owner, GitHub)

On every target repository: Settings → Actions → General → Workflow permissions → **Read repository contents and packages permissions**, and leave "Allow GitHub Actions to create and approve pull requests" unticked. The machine user cannot read this setting, so the workflow audit below is the enforced check; this is defence in depth.

## 4. Configuration (operator)

Add to the `implementation` section of the target's config:

```json
"implementation": {
  "...": "the keys from the implementation runbook",
  "required_checks": [
    { "name": "test", "workflow": ".github/workflows/ci.yml" }
  ],
  "ci_wait_ms": 900000,
  "pause_on_ci_failure": false,
  "oracle": { "enabled": true }
}
```

- `required_checks`: non-empty. `name` is the check-run name of one job (its `name:` or job key) in the workflow file `workflow`. Only a job of the latest attempt of the newest qualifying `pull_request` run of that workflow counts: for this repository, branch `foundry/<run-id>`, PR and exact head SHA. Commit statuses, check runs created through the API, fork runs and superseded attempts never count.
- `ci_wait_ms`: how long one `review` waits for pending checks (default 15 minutes, at most 24 hours).
- `pause_on_ci_failure`: `false` (default) sends failed CI straight to the Oracle, which normally rejects and a repair follows. `true` stops with exit 5 before the Oracle (see below).
- `oracle.enabled`: `review` refuses without `{ "enabled": true }`, and without `required_checks`.

**Workflow audit.** `init`, and `review` before every CI read and again immediately before recording CI (the base branch can move while CI is awaited; `CI_RECORDED.base_tip` is the tip audited at record time), audit every file in `.github/workflows/`, whatever its triggers, at the run's recorded base and at the current base-branch tip. They refuse unless every workflow declares a top-level `permissions:` block granting only `read`, `none`, `read-all` or `{}` (also at job level), references no `secrets.*` other than `secrets.GITHUB_TOKEN`, and each required workflow runs on every `pull_request` push (no `paths`/`branches` filters, default `types` or ones including `opened`, `synchronize` and `reopened`) with no `if:` or `continue-on-error` on the required job or its steps. A job `name:` must be a string (`name: 1.0` is a number in YAML and is refused; quote it), and a YAML merge key (`<<`) anywhere in any workflow is refused. Keep deployment and other secret-using workflows out of target repositories (a known limit).

`npm run cli -- init --config <file>` then reports, besides the implementation lines, `Oracle: enabled; required checks: ...`, the Oracle account as the wrapper checked it, how to check its login, the CI wait and pause, and the workflow audit at the base tip.

## 5. Running `review`

```sh
npm run cli -- review <run-id> --config <file>
```

It refuses runs created by an older dispatch version (`dispatch_version` 1) and runs without a draft PR (run `implement` first). Then it loops, resumable at every step:

1. **PR check.** The PR must be the Orchestrator's (`foundry/<run-id>`, the machine user, this repository), open, a draft against the base branch, and its head must be the pushed head (or the just-submitted revision, after a crash between push and journal).
2. **CI.** The workflow audit, then the required checks for the exact head, polled with backoff for `ci_wait_ms`. Decided checks are recorded once (`CI_RECORDED`). For failed jobs (at most three), the failed step names and the last 8 KB of the log are kept; a log tail matching the secret scan is replaced by a note. Tails are stored immutably by SHA-256 (0600) under the run's `ci/` directory.
3. **Failed CI.** Without the pause, `review` records `CI_PROCEED` and continues. With it, `review` stops with exit 5.
4. **Review export.** The candidate's regular files from Git, without `.git`, `.claude/`, `.mcp.json`, `CLAUDE.local.md`, `.gitattributes`, `.gitmodules` and the instruction files the prompt carries; `.github/` is included. Its digest is journaled (`REVIEW_PREPARED`).
5. **Oracle attempts.** Each is journaled before the sandbox is touched, then `cleanup-review`, `prepare-review` (the digest must match), `review`, `cleanup-review`. The raw output is stored immutably by SHA-256 (0600) under the run's `oracle/` directory before it is parsed. A session with the wrong tools, MCP servers or plugins, or output that fails the schema, verdict rules or length caps, is a charged failure. Each revision gets three attempts (two restarts).
6. **Review record** (`ORACLE_REVIEWED`, actor `oracle:claude-code:foundry-oracle`): the model's verdict and findings, with CI facts, the SIP binding, the commit, the review digest and the stored output's digest from the runtime. The model never sets `checks_passed`.
7. **Publication.** The review is posted once on the PR by the machine user. Its first line is `foundry-review: <review_id>`, its second names the commit; the model's summary follows inside a fenced `text` block (so markdown, HTML comments, links and cross-references in it are inert), then the JSON record. Before posting, the Orchestrator first checks the comment ID it recorded locally (`comments.json` in the run's state directory) right after an earlier post, then lists the machine user's comments updated since five minutes before the review was recorded (`?since=`), looking for that exact first line, so a resume never posts twice (`REVIEW_PUBLISHED`). The model's output is refused (a charged retry) if the rendered comment would exceed 60,000 characters of record and summary, or if the whole comment, rendered with the run's real CI references, would exceed 65,000 characters, so it always fits GitHub's 65,536-character limit; if GitHub still refuses the comment (HTTP 422), the run escalates with a notice instead of failing on every run.
8. **On REJECT**, `review` repairs: the implementer gets the approved SIP, the findings and the recorded CI evidence (with log tails) as task data, works on the current candidate, and goes through checks and the snapshot policy (limits apply to the **cumulative** change against the base). The repair is committed on the previous revision and pushed with `--force-with-lease=refs/heads/foundry/<run-id>:<previous head>`, to the same PR. Then back to step 1.
9. **On ACCEPT**, `review` prints the exact ACCEPT line to post. On INCONCLUSIVE, or a fourth rejection (after three repairs), the run escalates.

`review --reread-ci` re-reads CI for the revision (after you re-ran a flaky workflow) and records a superseding `CI_RECORDED`. It is refused once an Oracle attempt has started: the evidence is then final. `review --proceed` records `CI_PROCEED` after an exit 5.

**Escalation notices.** Whenever a run escalates without a review record, `review` posts a short notice whose first line is `foundry-escalation: <run-id> <commit>` and records `NOTICE_PUBLISHED`, once. It carries only runtime-authored text: the reason code and a fixed category (for example "snapshot rejected by the change policy (see the run's status)"), never the escalation's detail, which can name implementer-chosen paths. Its wording says whether the commit had no review, was reviewed (REJECT) and then a repair escalated, or was accepted by the Oracle before the run escalated. The full detail is in `status`.

**Sandbox removal.** The implementer's root is removed after the PR is opened and after each repair's push; the review root after each Oracle attempt; both at every terminal state. A failed removal stops `review` (exit 4 for a busy lock, 1 otherwise) and the next `review` retries it. To remove them by hand, as the operator: `sudo -n /usr/local/libexec/foundry-sandbox cleanup <run-id>` and `sudo -n /usr/local/libexec/foundry-sandbox cleanup-review <run-id>`.

`implement` refuses once the run has its PR, and points to `review`.

## 6. Accepting and merging

The order is: **post ACCEPT, run `accept`, then merge.**

1. When `review` ends in `ACCEPTED`, post a comment on the run's PR, from your own GitHub account (in `allowed_human_ids`), whose entire body is the line `review` printed:

   `ACCEPT run <run-id> commit <code_revision> review <review_id>`

   A trailing newline or CRLF from the web UI is fine; nothing else may differ. Do not edit it.

2. Run `npm run cli -- accept <run-id> --comment-id <id> --config <file>`. The comment ID is the number after `#issuecomment-` in the comment's link. It records `HUMAN_ACCEPTED` (actor `human:<your id>`) only if: the comment is on this run's PR; its author is a `User` in `allowed_human_ids` and is not the machine user (the write token's account); it was never edited; its body is exactly the line; the review comment it names still exists unedited with the journaled body hash and is older than the ACCEPT; and the PR targets the base branch and is open at the accepted head (draft or ready) or merged at it after the ACCEPT. The run is then `HANDED_OFF`.

   The plan excludes the "runtime token's ID" from accepting. The Orchestrator reads that as the account whose token the runtime can **write** with: the machine user. Only a token that can post comments could forge an ACCEPT. The runtime read token (`GITHUB_TOKEN`, fine-grained, read-only) cannot post a comment, so it cannot forge one, and it may belong to the owner, who is the only approver. `accept` therefore does not exclude the read token's account and does not look it up.

3. Mark the PR ready and merge it in GitHub. `status` then shows its merged state, read from GitHub, and warns if the merged head is not the accepted revision. It records nothing.

If you merged without posting ACCEPT, run `accept <run-id> --merged-without-acceptance`: the Orchestrator checks that the PR is merged and escalates the run (`POLICY_FAILURE`, "merged without recorded acceptance").

## 7. Exit codes, stops and recovery

`0` done (including an escalation, which is reported), `1` refused or stopped until you act, `3` approval not verifiable, `4` transient (nothing lost; run the same command later), `5` required checks failed and the pause applies.

| Stop                                                                                                                        | Exit | Recorded                                            | Recovery                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub 5xx, 429, a rate-limit 403 or network error                                                                          | 4    | nothing                                             | Run the command again later.                                                                                                                                                                                                                                                                                                                                                  |
| More PR comments since the review or escalation than ten pages (before posting)                                             | 1    | nothing                                             | The Orchestrator cannot tell whether it already posted. Delete the comments on the PR that are not needed (for example spam) until fewer than 1,000 remain since the time the message names, then run the command again.                                                                                                                                                      |
| Required checks still pending after `ci_wait_ms`                                                                            | 4    | `CI_WAIT_EXPIRED`                                   | Run `review` again later. The 6th wait for a revision escalates (`required CI never completed`).                                                                                                                                                                                                                                                                              |
| `mergeable: null` (GitHub still computing)                                                                                  | 4    | `CI_WAIT_EXPIRED` once the wait runs out            | As above.                                                                                                                                                                                                                                                                                                                                                                     |
| Claude usage limit, or the sandbox lock busy                                                                                | 4    | the attempt as `transient` (not charged)            | Run `review` again later.                                                                                                                                                                                                                                                                                                                                                     |
| A sandbox root could not be removed                                                                                         | 4/1  | nothing                                             | Run `review` again; for exit 1, remove it by hand (section 5).                                                                                                                                                                                                                                                                                                                |
| Workflow audit refused                                                                                                      | 1    | nothing                                             | Fix the workflow on the base branch (an owner-reviewed PR), then run `review`.                                                                                                                                                                                                                                                                                                |
| PR head is not the Orchestrator's                                                                                           | 1    | nothing                                             | Restore `foundry/<run-id>` to the head `review` names and run `review`, or close the PR (the next `review` escalates the run).                                                                                                                                                                                                                                                |
| GitHub still shows the previous head right after a push                                                                     | 4    | nothing                                             | Within 10 minutes of the push (`BRANCH_PUSHED`): run `review` again shortly.                                                                                                                                                                                                                                                                                                  |
| GitHub still shows the previous head 10 minutes after                                                                       | 1    | nothing                                             | Check `foundry/<run-id>` and the PR in GitHub (the push may not have reached the PR); then run `review`, or close the PR to end the run.                                                                                                                                                                                                                                      |
| PR marked ready or retargeted before the Oracle's ACCEPT                                                                    | 1    | nothing                                             | Make it a draft against the base branch again and run `review`, or close it to end the run.                                                                                                                                                                                                                                                                                   |
| Remote branch at another commit at a repair push                                                                            | 1    | nothing                                             | Restore the branch to the recorded head and run `review`.                                                                                                                                                                                                                                                                                                                     |
| Required checks failed, `pause_on_ci_failure: true`                                                                         | 5    | `CI_RECORDED`                                       | Re-run a flaky workflow in GitHub with **Re-run all jobs** (not "Re-run failed jobs") and run `review --reread-ci`, or run `review --proceed`.                                                                                                                                                                                                                                |
| Wrapper exit 70: the Oracle's `.claude.json` or `.credentials.json` is unreadable or nested too deeply (also at `selftest`) | 1    | the attempt, counted as failed at the next `review` | The Oracle can write these files. As root, move the named file aside (`mv /var/lib/foundry-oracle/.claude/.claude.json /root/oracle-claude.json.bad`) and keep it for inspection; Claude Code recreates `.claude.json` on the next session. For `.credentials.json`, log the Oracle in again (section 1). Then run `review`; each refused attempt is charged, so reset first. |
| `accept` refused (wrong comment, author, body, edits, head)                                                                 | 1    | nothing                                             | Post a correct ACCEPT comment and run `accept` with its ID. If the review comment was edited or deleted, the run cannot be accepted: escalate it.                                                                                                                                                                                                                             |

**Escalations** (the run ends; `review` posts a notice where there is no review): INCONCLUSIVE; a fourth REJECT; a closed or merged PR before acceptance, or a PR closed without merging after the Oracle's ACCEPT; merge conflicts; the 6th CI wait; a credential in the Oracle's output (exit 66 from the wrapper; nothing is stored or posted; the wrapper's marker keeps this final across a runtime crash: an attempt left open by a crash is closed as a credential match when the marker exists, so the run escalates as POLICY_FAILURE whatever its attempt budget); an Oracle ACCEPT while required checks failed; a diff over 400 KB ("review manually"); the Oracle attempt budget spent (`PROVIDER_FAILURE`); a repair that runs out of fix rounds or restarts, is empty, or breaks the snapshot policy; a runtime defect in the review record; a review comment GitHub refuses (HTTP 422; the notice says the review could not be posted, and the review stays in the journal and `status`. If the run had already escalated for another reason, the notice keeps that reason and adds that the review could not be posted, and `NOTICE_PUBLISHED` records `review_unposted`. The refusal is kept in `comments.json`, so later runs never post that review again); an ACCEPT posted after the merge or a merge of another head; `--merged-without-acceptance`. An escalated run stays escalated. The owner decides what happens next, for example a new SIP revision.

## 8. Checking the Oracle on your host (owner present)

CI covers the runtime with fakes and the wrapper's argument handling, flags, digest and credential scan with Python tests. These need root, systemd, the real users and GitHub, so run them on your host against a test repository after installing, and keep their output:

1. **Probes as `foundry-oracle`**, as in [Implementation operations §6](IMPLEMENTATION-OPERATIONS.md#6-checking-the-sandbox-on-your-host-owner-present). In the review unit, `ls /var/lib/foundry-sandbox/review` must list only this run's directory (another run's review root, prepared beforehand, must be invisible), and the run's review copy must still be readable and the working directory. Then, OS-level, in a unit with the review mode's exact properties, and with the real CLI and a canary planted beside its credentials. Each must be denied: reading the tokens, `work/`, `/var/lib/foundry-agent/.claude`, the Orchestrator state, the signer, the store and the operator's home; writing outside its Claude directory; `Read`, `Grep` (every output mode, with an explicit `path`) and `Glob` on its own credentials and Claude directory, on `/var/lib/foundry-agent` and on `/proc/self/*`. Confirm that `--safe-mode` ignores the candidate's instruction files and settings.
2. **Accept path:** a real run the Oracle accepts, the owner's ACCEPT comment posted from the GitHub web UI, and `accept`, ending in `HANDED_OFF`.
3. **Reject and repair path:** first, the owner approves and adds a required CI workflow on the test repository's base branch that the local checks file deliberately does not run (for example a docstring check). The first candidate passes local checks but fails CI; `review` continues without pausing, and the Oracle must REJECT (or the run escalates on a model ACCEPT). The repair produces a fresh head on the same PR, which is re-reviewed. A second run shows the optional pause: exit 5, then `--proceed`.
4. **CI forgery attempts:** a test in the run that tries to create a passing check run with the workflow token is refused by GitHub (the token is read-only); a check run the owner creates through the API, with the required name on the head SHA, is ignored by `review`.
5. **Kill and resume:** SIGKILL `review` during the Oracle and during a repair push, then run it again: no duplicate review, comment, commit, push or PR.
6. **Refusals:** an ACCEPT comment by a non-approver, and one on another PR; a PR head changed outside the Orchestrator, which stops the run.
7. **CLI behaviour** confirmed on 2.1.333: what `--json-schema` enforces on the structured output (the runtime validates it either way), and that the session reports exactly `Glob, Grep, Read, StructuredOutput`.

## Residual risks

- **Same provider.** Independence rests on a separate context, user and login, no shared state, runtime-derived CI facts, and tree and output binding, not on a different model.
- **Prompt injection through the diff.** Implementer-written content is in the Oracle's prompt and working copy. It can try to steer a verdict on a CI-passing candidate, or leak a secret in an encoding the output scan does not cover. Mitigations: read-only tools with credential reads denied, the root output scan, CI facts the model cannot change, length caps on what is posted, and the owner's acceptance and merge as the final gate.
- **Credential scan limits.** The output scan uses the secret values read just before and just after the session. A token the CLI refreshes more than once within one session (an intermediate value that is neither the first nor the last) is not in either set, so it is not scanned for. An encoding the scan does not cover can also escape: for example the secret's bytes as a list of decimal numbers, base32, a character code list, a cipher such as ROT13, or any encoding the model invents. Both rest on the tool-level denial of credential reads.
- **Proven only on the host.** That `--safe-mode` ignores the candidate's instruction files and settings, and that the tool denials (`--tools`, `--disallowedTools` and the settings' deny rules) hold against the Oracle's own credentials, are proven only by the host probes (section 8), not by CI: CI checks the fixed flags, not the CLI's behaviour.
- **Network.** The Oracle's unit is hardened but not network-isolated (as for the implementer).
- **Usage.** Per run, at most 4 reviews of up to 3 attempts each, and 3 repairs, each with the implementation's own budgets; every attempt is capped by `max_budget_usd`.
- **GitHub semantics.** Check-run, workflow-run and re-run behaviour is handled conservatively: missing evidence blocks; it never passes a candidate. Before `--reread-ci`, re-run **all jobs** of the workflow run, not only the failed ones: only the latest attempt's jobs count, and a "failed jobs" re-run leaves the other required jobs out of that attempt (they are then missing, and the check fails or stays pending).
- **Runners and caches (not enforced by the audit).** Self-hosted runners, and `actions/cache` (or other caches) restored across commits within a PR, can let an earlier revision's code influence a later revision's CI. Target repositories must run their required workflows on GitHub-hosted runners and use no cross-commit caches in required workflows. The workflow audit does not check this.
- **Comment listing.** Publication lists only comments updated since five minutes before the review or escalation was recorded; a host clock more than five minutes ahead of GitHub's could miss an earlier post of the same comment. The recorded comment ID (checked first) covers the usual crash window.
- **The Oracle's login is not visible to `init`.** Check it with `auth status` (section 1).
