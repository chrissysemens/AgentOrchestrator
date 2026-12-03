# SIP approval operations

This runbook sets up SIP approval evidence on a single supervised host. The approval chain is:

1. A human posts an approval comment.
2. A separate **signer** identity captures it and signs an attestation.
3. The Orchestrator **runtime** independently re-fetches the evidence and checks it before anything reaches `APPROVED`.

> **Pilot-grade.** The local create-once store is a supervised-MVP compromise. It is not production-grade tamper-resistant storage: root and admins can delete or replace records. It does stop an agent forging approvals, because an agent can neither sign nor write the store, and every record is signature-verified and checked against live GitHub evidence. Production use would need, in addition, an external store that enforces write-once, no deletion and a retention period independently of this host; the Orchestrator does not provide one.

## Identities

| Identity                                                | Holds                                                                                                                      | Must never                                                                |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `foundry-signer` (system user, no login shell)          | Ed25519 private key; signer GitHub token (read-only); signer config                                                        | Write to repositories; be readable by any other user                      |
| Runtime (the operator user, `foundry-operator` here)    | Public trusted-keys file; separate runtime GitHub token (read-only); membership of `foundry-approvals` (store read access) | Read the private key, signer config or signer token; write the store      |
| Agent subprocesses (the planner, later the implementer) | Nothing: they get a scrubbed environment with no token                                                                     | See either token, the key or the store                                    |
| The owner (the only allowed approver, with sudo)        | Their GitHub account; the admin password                                                                                   | Share a credential that can comment as them with any agent or the runtime |

**The signer must never run code the agent can modify.** It runs a root-owned copy of Agent Orchestrator at a reviewed commit, with a root-owned Node.js. It never runs the runtime user's checkout or Node. It runs `src/signer-cli.ts` with plain Node.js type stripping, **never through `tsx`**: tsx keeps a compiled-code cache in the shared temporary directory (`/tmp/tsx-<uid>`), which another local user could create in advance and fill with code that would then run as the signer. The signer's modules use only Node built-ins (a test enforces this), so it needs no `node_modules` at all.

## The actual isolation boundary

The runtime runs as the operator user. Anyone with a shell as that user, including an AI assistant you let work in that account, **is** the runtime, so the runtime is not a boundary against them. Be precise about what holds.

**Holds against anything running as the operator user:**

- It cannot read the private key, signer config or signer token: `/var/lib/foundry-signer/signer` is `0700` `foundry-signer`.
- It cannot run code as `foundry-signer`: the operator user is not in `sudo`, capture needs the owner's admin password, and the signer loads only root-owned code (no tsx cache, no `node_modules`, a fixed environment and a signer-owned `TMPDIR`). This holds only if:
  - the owner types `sudo` in **their own login session**, never in a shell or tmux session running as the operator user, where anything running as that user could capture the password (a `sudo` alias, `tmux pipe-pane`, ptrace); and
  - the owner **reads every command before running it**. The password is not the boundary on its own: sudo caches it per terminal (15 minutes by default), so a pasted block could run anything as the signer without a further prompt. For capture, type the fixed wrapper command yourself and take only the numeric IDs and the SIP path from the operator; the signer rejects any argument that is not a plain `owner/name`, a decimal number or a simple relative `.md` path. Run `sudo -k` when finished (or set `Defaults timestamp_timeout=0` for this account).
- It cannot write, replace or delete store records, and it cannot change the trust policy: the store and `/etc/foundry/trusted-keys.json` are owned by other users and not writable by the operator user. Preflight refuses if any of these is owned by, writable by or replaceable by the runtime user.
- It cannot post a comment as the owner on a signer-allowed repository, provided the rule below holds.

So the operator user cannot produce a validly signed attestation for an approval the owner did not post. Capture signs only a comment whose entire body is the single line `APPROVE SIP revision … commit … sha256 …`. What GitHub renders is therefore exactly what is signed: nothing can hide in an HTML comment, a code block or a collapsed section, and a comment that merely mentions the identifiers (for example "please review…, not approved yet") is never signed, whatever capture command is run. The store holds the authoritative record of approvals.

**Does not hold against the operator user:**

- It can read the runtime token. That token is read-only (Issues and Contents) on the target repositories, so the exposure is limited to reading them.
- It owns the runtime's code, config and SQLite state. It could patch its checkout or write `SIP_APPROVED` into the state database directly. A runtime `APPROVED` state is therefore **not** proof of approval against the operator user. It is a check on honest operation, not a security boundary.
- The "agents hold nothing" guarantee covers agent **subprocesses** started by the Orchestrator (scrubbed environment, file tools confined to the checkout). It does not cover the operator's own shell.

**Comment-forgery rule.** The signer trusts any unedited comment whose author ID is on the allow-list. A token that can comment as the owner can therefore forge an approval, and the API cannot tell a token-posted comment from a hand-typed one. This is why the operator acts on GitHub through a separate **machine user**, which is never in `allowed_human_ids`, and why no owner token is kept on the host. **Never add a repository to the signer's `repositories` while any agent holds an owner token with Issues or Pull requests write access to it.** The same applies to any GitHub App or OAuth app (for example Copilot or Claude integrations) that can post comments that show as the owner's.

### Smallest safe supervised arrangement

1. Signer `repositories` lists only the target repositories, and no token on the host can comment as the owner on them.
2. The operator user stays out of `sudo`. Only the owner runs capture.
3. The operator never sees the signer token. The owner creates both tokens and stores the signer token directly through `sudo`. The runtime token may live in the operator's home, accepting the limited read-only exposure above.
4. Treat a runtime `APPROVED` state as authoritative only together with the matching signer-owned record. Capture prints the repository, issue, comment, approver, revision, commit and digest it signed; the owner compares these with the run (`status`). Record filenames in the store are hashes, so listing the store shows only that records exist. The runtime re-verifies the signature and live evidence against the root-owned trusted keys.
5. Nothing unattended acts on `APPROVED`. Work is dispatched only when the operator runs `implement`, and the implementer runs as the separate `foundry-agent` user, which cannot modify the runtime's code, config or state ([IMPLEMENTATION-OPERATIONS.md](IMPLEMENTATION-OPERATIONS.md)).

## One-time setup (an admin with sudo)

Replace `REVIEWED_COMMIT` with the merged commit that contains this runbook, and adjust the paths if you need to.

### 1. Users, groups and directories

```sh
sudo groupadd --system foundry-approvals
sudo useradd --system --user-group --home-dir /var/lib/foundry-signer --create-home \
  --shell /usr/sbin/nologin foundry-signer
sudo usermod -aG foundry-approvals foundry-signer
# Home traversable (read and search only) by the store group, so preflight can
# confirm the signer directory exists and is closed to the runtime:
sudo chown foundry-signer:foundry-approvals /var/lib/foundry-signer
sudo chmod 0750 /var/lib/foundry-signer
sudo install -d -o foundry-signer -g foundry-signer -m 0700 /var/lib/foundry-signer/signer
sudo install -d -o foundry-signer -g foundry-signer -m 0700 /var/lib/foundry-signer/tmp
sudo install -d -o foundry-signer -g foundry-approvals -m 2750 /var/lib/foundry-approvals
sudo install -d -o root -g root -m 0755 /etc/foundry
sudo usermod -aG foundry-approvals foundry-operator   # the operator user: store READ access only
```

The store is owned by `foundry-signer`, with mode `2750`: the group can read, and nobody else can write. Records are created as `0640`. The runtime user only needs group read access. **It needs a fresh login session** before the new group applies. A new tmux session is not enough: end the operator's tmux server and log in again, as in [ONBOARDING.md A12](ONBOARDING.md).

### 2. Root-owned Node.js and code for the signer

```sh
d="$(mktemp -d)" && cd "$d"   # a private download directory, not shared /tmp
curl -fsSLO https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz
curl -fsSLO https://nodejs.org/dist/v24.22.3/SHASUMS256.txt
grep ' node-v24.22.3-linux-x64.tar.xz$' SHASUMS256.txt | sha256sum -c -
sudo tar --no-same-owner -xJf node-v24.22.3-linux-x64.tar.xz -C /opt
sudo chown -R root:root /opt/node-v24.22.3-linux-x64
cd / && rm -rf "$d"

sudo git clone https://github.com/OWNER/AGENT-ORCHESTRATOR-REPO.git /opt/agentfoundry-signer   # this repository
cd /opt/agentfoundry-signer
sudo git checkout REVIEWED_COMMIT
sudo chown -R root:root /opt/agentfoundry-signer
```

No `npm ci`: the signer needs no packages. Verify the Node checksum before extracting. For a stronger check, also verify `SHASUMS256.txt.asc` against the Node.js release keys with `gpg`. To upgrade later, check out a new reviewed commit the same way. Never point the signer at the runtime user's checkout.

A wrapper keeps every invocation identical (root-owned, `0755`):

```sh
sudo tee /usr/local/bin/foundry-signer-cli >/dev/null <<'EOF'
#!/bin/sh
cd /opt/agentfoundry-signer || exit 1
exec env -i HOME=/var/lib/foundry-signer TMPDIR=/var/lib/foundry-signer/tmp \
  PATH=/opt/node-v24.22.3-linux-x64/bin:/usr/bin:/bin \
  /opt/node-v24.22.3-linux-x64/bin/node src/signer-cli.ts "$@"
EOF
sudo chmod 0755 /usr/local/bin/foundry-signer-cli
```

### 3. Signing key

```sh
sudo -u foundry-signer /usr/local/bin/foundry-signer-cli generate-signing-key \
  /var/lib/foundry-signer/signer --key-id owner-2026-11
sudo install -o root -g root -m 0644 \
  /var/lib/foundry-signer/signer/trusted-keys.json /etc/foundry/trusted-keys.json
```

The private key stays in `/var/lib/foundry-signer/signer/signing-key.pem` (`0600`). Only the public `trusted-keys.json` is copied out, root-owned, so neither identity can alter the trust policy.

### 4. Two separate read-only GitHub tokens

Create two **fine-grained** personal access tokens on GitHub (Settings → Developer settings → Fine-grained tokens).

| Token       | Repository access            | Permissions                                        | Stored at                                                                      |
| ----------- | ---------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Signer**  | only the target repositories | Issues: **Read**, Contents: **Read**. Nothing else | `/var/lib/foundry-signer/signer/github-token` (`0600`, owner `foundry-signer`) |
| **Runtime** | the same target repositories | Issues: **Read**, Contents: **Read**. Nothing else | `~/.config/foundry/runtime-token` (`0600`, runtime user)                       |

Neither token may have write access, and neither is the machine user's token. To store the signer token without it appearing on screen or in shell history:

```sh
sudo -u foundry-signer bash -c 'umask 077; read -rsp "Signer token: " t; echo; printf "%s\n" "$t" > /var/lib/foundry-signer/signer/github-token'
# paste the token at the prompt (nothing is shown) and press Enter
```

### 5. Signer configuration

```sh
sudo -u foundry-signer sh -c 'umask 077; cat > /var/lib/foundry-signer/signer/signer.json' <<'EOF'
{
  "private_key_file": "/var/lib/foundry-signer/signer/signing-key.pem",
  "key_id": "owner-2026-11",
  "store_dir": "/var/lib/foundry-approvals",
  "github_token_file": "/var/lib/foundry-signer/signer/github-token",
  "allowed_human_ids": [APPROVER_ID],
  "repositories": ["OWNER/REPO"]
}
EOF
```

### 6. Runtime configuration

Add this block to the runtime's Orchestrator config:

```json
"approval": {
  "allowed_human_ids": [APPROVER_ID],
  "attestation_dir": "/var/lib/foundry-approvals",
  "trusted_keys_file": "/etc/foundry/trusted-keys.json",
  "signer_dir": "/var/lib/foundry-signer/signer"
}
```

The runtime config must never reference the private key, the key ID or any token. It is rejected if it does. `signer_dir` is used only to check that the runtime **cannot** access it. This is a proxy for key isolation, not proof of it: the signer config decides where the key really lives, so keep the key, token and signer config inside that directory. Capture separately refuses any secret that is a symlink, not owned by the signer, or readable by group or others.

Then run, as the runtime user:

```sh
GITHUB_TOKEN="$(cat ~/.config/foundry/runtime-token)" npm run cli -- init --config foundry.config.json
```

`init` reports `Approval: operational, pilot (local store)` only when all of these hold:

- the trusted keys load, are a regular file (not a symlink), and are not owned by, writable by or replaceable by the runtime user (no runtime-writable ancestor directory)
- the store is likewise not owned by, writable by or replaceable by the runtime user, and not group- or world-writable
- the signer directory exists (its parent is traversable, so this can be checked), is not owned by the runtime user, and is inaccessible to it
- none of these paths is, or passes through, a symbolic link
- the runtime token can read the repository

Otherwise it lists each problem, and `approve-sip` refuses (exit 3).

## Approving a SIP

1. **Commit the SIP.** Commit the exact SIP file (the path `status` shows) to the target repository. Note the full commit SHA and the SIP's SHA-256.
2. **Post the approval.** The approver posts a comment on the run's issue whose **entire body** is this one line:

   ```text
   APPROVE SIP revision <revision> commit <full commit SHA> sha256 <SHA-256>
   ```

   Nothing else may be in the comment: no other text, quoting, code formatting or HTML. Capture refuses anything else. They must not edit it afterwards; an edit invalidates it.

3. **Capture** (admin, from the owner's own login session, never an operator shell or tmux):

   ```sh
   sudo -u foundry-signer /usr/local/bin/foundry-signer-cli capture-approval \
     --signer-config /var/lib/foundry-signer/signer/signer.json \
     OWNER/REPO <issue> <comment-id> --sip-path <path-in-repo>
   ```

4. **Approve** (runtime):

   ```sh
   GITHUB_TOKEN="$(cat ~/.config/foundry/runtime-token)" npm run cli -- approve-sip <run-id> <revision> <sha256> \
     --comment-id <comment-id> --git-sha <commit> --sip-path <path-in-repo> --config foundry.config.json
   ```

   The runtime re-fetches the comment and the SIP at the commit with its own token, verifies the signature against the root-owned trusted keys, and only then records `SIP_APPROVED`. Every later `status` or `resume` re-verifies the approval. If the comment is edited or deleted, or the SIP changes, the run stops being trusted.

## Revocation, rotation and backup

- **Revoke a key:** add its ID to `revoked_key_ids` in `/etc/foundry/trusted-keys.json` (as root). Every attestation signed with it immediately fails verification.
- **Rotate:** generate a new key with a new ID, add its public key to the trusted keys file and update `key_id` in the signer config. Every `status` and `resume` re-verifies the signature, so revoking the old ID drops **every** run approved under it, including historical `APPROVED` runs, not only pending ones. Keep the old ID trusted (unrevoked) while those runs matter, or accept that they stop verifying. Revoke immediately if the key may be compromised.
- **Back up:** regularly copy `/var/lib/foundry-approvals` (records are append-only) and `/etc/foundry/trusted-keys.json`. The private key can be backed up encrypted, or simply regenerated and rotated.
- **Investigate, never replace:** a partial or invalid record fails closed. Investigate it; never edit records in place.

## Residual risks

- **Root/admin tampering:** root or admin can delete, replace or roll back records and the trust policy. There's no independent retention or audit trail.
- **Comment trust:** GitHub comments can be edited or deleted. The runtime detects this on every replay, but a deleted comment also removes the evidence.
- **Same host:** the signer, runtime and agent share one host. Separation relies on Unix users and file modes, not separate machines.
- **The operator is the runtime:** anything running as the operator user can alter the runtime's code and state, so its `APPROVED` state is not proof against it (see [the actual isolation boundary](#the-actual-isolation-boundary)).
