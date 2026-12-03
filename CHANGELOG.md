# Changelog

## v1.0.0 (supervised MVP)

The first complete release of Agent Orchestrator: one GitHub issue to one reviewed, human-accepted pull request, on a single prepared Linux host. It is **supervised, pilot-grade and single-host**.

- **Planning:** a read-only Claude Code planner asks clarifying questions and writes a versioned SIP. `start` refuses unless the checkout is clean and at the base branch's tip, and every later round checks that it is still at that base (checked, not locked; see the operator guide's known limits).
- **Approval:** the owner's exact APPROVE comment is captured and signed by a separate `foundry-signer` user, then verified again by the runtime (signature, comment, SIP bytes). The evidence store is local and pilot-grade.
- **Implementation:** Claude Code implements in a sandbox as `foundry-agent`, with no Git and no token. The snapshot is policy-checked, the checks run as `foundry-check`, and the Orchestrator pushes one branch and opens one draft PR.
- **Review and acceptance:** real CI for the exact head, an independent read-only Oracle as `foundry-oracle`, up to three repairs, and the owner's exact ACCEPT comment recorded before the owner merges. The Orchestrator never merges.
- **Recovery:** every step is journaled; an interrupted command is run again without duplicating a branch, PR or comment.
- **Documentation:** an onboarding procedure, an operator guide and runbooks for each stage.

**Supported:** Linux with systemd, GitHub and GitHub Actions, Claude Code, Node.js 24.

**Known limits:** see [the operator guide](docs/OPERATOR-GUIDE.md#known-limits). Approval is not production-grade. The runtime is not a boundary against its operator. There is no network isolation, and the AI provider is the same for the implementer and the Oracle.

The development records behind this release (the design plans and review history) are kept privately by the owner.
