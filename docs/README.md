# Documentation

New to Agent Orchestrator? Read the repository [README](../README.md) first, then the [operator guide](OPERATOR-GUIDE.md).

| Document                                                     | What it covers                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [README.md](README.md)                                       | This index.                                                                                                      |
| [OPERATOR-GUIDE.md](OPERATOR-GUIDE.md)                       | The whole lifecycle, from issue to merge, with every command; credentials, troubleshooting and the known limits. |
| [ONBOARDING.md](ONBOARDING.md)                               | One-time host setup (Part A) and adding a repository (Part B), with who does each step.                          |
| [PLANNING-CLI.md](PLANNING-CLI.md)                           | The configuration file and the planning commands: `init`, `start`, `answer`, `status`, `resume`.                 |
| [APPROVAL-OPERATIONS.md](APPROVAL-OPERATIONS.md)             | The signer, the evidence store and the approval boundary: setup, approving a SIP, key rotation, residual risks.  |
| [IMPLEMENTATION-OPERATIONS.md](IMPLEMENTATION-OPERATIONS.md) | The sandbox, the wrapper and the machine user: setup and running `implement`.                                    |
| [ORACLE-OPERATIONS.md](ORACLE-OPERATIONS.md)                 | CI evidence, the independent Oracle, repairs and acceptance: setup and running `review` and `accept`.            |
| [ORACLE-PROTOCOL.md](ORACLE-PROTOCOL.md)                     | The rules every Oracle review follows. The Orchestrator gives the Oracle this text with every review.            |

Read them in this order to install: ONBOARDING (which links into the three operations runbooks), then the OPERATOR-GUIDE to run your first issue.
