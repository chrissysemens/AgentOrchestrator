import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

/**
 * CI checks of the root wrapper's pure logic (ops/foundry-sandbox). Tests that
 * need root, systemd and the real users run on the VPS during the
 * demonstration (docs/IMPLEMENTATION-OPERATIONS.md).
 */
const wrapper = join(import.meta.dirname, "..", "ops", "foundry-sandbox");
const runId = "run-00000000-0000-0000-0000-000000000000";

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("python3", ["-BIS", wrapper, ...args], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", ...env },
    input: "",
  });
  return { code: result.status, stderr: result.stderr };
}

/** Load the wrapper as a module and run a Python snippet against it. */
function python(snippet: string): { code: number | null; out: string } {
  const program = [
    "import importlib.machinery, importlib.util, io, json, sys, tarfile",
    `loader = importlib.machinery.SourceFileLoader("sandbox", ${JSON.stringify(wrapper)})`,
    "spec = importlib.util.spec_from_loader('sandbox', loader)",
    "sandbox = importlib.util.module_from_spec(spec); loader.exec_module(sandbox)",
    "def refused(fn, *a):",
    "    try:",
    "        fn(*a)",
    "    except sandbox.Refusal as r:",
    "        return r.code",
    "    return None",
    snippet,
  ].join("\n");
  const result = spawnSync("python3", ["-BIS", "-c", program], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return { code: result.status, out: result.stdout.trim() };
}

describe("foundry-sandbox interface", () => {
  it.each([
    [[], "unknown mode"],
    [["shell", runId], "unknown mode"],
    [["implement"], "wrong number"],
    [["implement", runId, "extra"], "wrong number"],
    [["prepare", runId], "wrong number"],
    [["check", "run-../../etc"], "malformed run ID"],
    [
      ["cleanup", "../run-00000000-0000-0000-0000-000000000000"],
      "malformed run ID",
    ],
    [["prepare", runId, "owner/repo"], "malformed repository"],
    [["prepare", runId, "..__repo"], "malformed repository"],
    [["selftest", "x"], "takes no arguments"],
    [["prepare-review", runId], "wrong number"],
    [["prepare-review", runId, "owner/repo"], "malformed repository"],
    [["prepare-review", runId, "..__repo"], "malformed repository"],
    [["prepare-review", "run-../../etc", "owner__repo"], "malformed run ID"],
    [["review"], "wrong number"],
    [["review", runId, "owner__repo"], "wrong number"],
    [["review", "run-x"], "malformed run ID"],
    [["cleanup-review", runId, "x"], "wrong number"],
    [
      ["cleanup-review", "../run-00000000-0000-0000-0000-000000000000"],
      "malformed run ID",
    ],
    [["review-shell", runId], "unknown mode"],
  ])("rejects %j before any filesystem action", (args, message) => {
    const result = run(args as string[]);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain(message);
  });

  it("refuses to run as anyone but root, whatever the environment says", () => {
    const result = run(["cleanup", runId], {
      SUDO_UID: "0",
      PYTHONPATH: "/tmp",
      PYTHONSTARTUP: "/tmp/x.py",
      FOUNDRY_SANDBOX_BASE: "/tmp",
    });
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("must run as root");
  });

  it.each([
    [["prepare-review", runId, "owner__repo"]],
    [["review", runId]],
    [["cleanup-review", runId]],
  ])("refuses the review mode %j to anyone but root", (args) => {
    const result = run(args);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("must run as root");
  });

  it("refuses internal steps from anyone but the sandbox users", () => {
    expect(run(["__extract", runId]).code).toBe(64);
    expect(run(["__extract-review", runId]).code).toBe(64);
    expect(run(["__copy", runId, "x"]).code).toBe(64);
    expect(run(["__archive", "../x"]).code).toBe(64);
  });
});

describe("foundry-sandbox archive validation", () => {
  it.each([
    [
      "a symlink",
      "t = tarfile.TarInfo('link'); t.type = tarfile.SYMTYPE; t.linkname = '/etc/shadow'",
    ],
    [
      "a hard link",
      "t = tarfile.TarInfo('hard'); t.type = tarfile.LNKTYPE; t.linkname = 'a'",
    ],
    ["a FIFO", "t = tarfile.TarInfo('fifo'); t.type = tarfile.FIFOTYPE"],
    ["an absolute path", "t = tarfile.TarInfo('/etc/x')"],
    ["a parent path", "t = tarfile.TarInfo('a/../../x')"],
    ["a .git path", "t = tarfile.TarInfo('src/.Git/config')"],
  ])("rejects %s", (_label, member) => {
    const { out } = python(
      [
        "b = io.BytesIO()",
        "with tarfile.open(fileobj=b, mode='w:', format=tarfile.PAX_FORMAT) as a:",
        `    ${member}`,
        "    a.addfile(t, io.BytesIO(b'') if t.isfile() else None)",
        "print(refused(sandbox.validate_archive, b.getvalue()))",
      ].join("\n"),
    );
    expect(out).toBe("65");
  });

  function reviewArchiveCode(path: string, review: boolean): string {
    return python(
      [
        "b = io.BytesIO()",
        "with tarfile.open(fileobj=b, mode='w:', format=tarfile.PAX_FORMAT) as a:",
        `    f = tarfile.TarInfo(${JSON.stringify(path)}); f.size = 2; a.addfile(f, io.BytesIO(b'x\\n'))`,
        `print(refused(sandbox.validate_archive, b.getvalue(), ${review ? "True" : "False"}))`,
      ].join("\n"),
    ).out;
  }

  it.each([
    ".claude/settings.json",
    "src/.Claude/agents/x.md",
    "deep/.CLAUDE",
    ".mcp.json",
    "pkg/.MCP.json",
    "CLAUDE.local.md",
    "docs/claude.LOCAL.md",
    ".gitattributes",
    "sub/.GitAttributes",
    ".gitmodules",
    "a/b/.GITMODULES",
  ])(
    "refuses the review-export exclusion %s in a review archive (exit 65), at any depth and case",
    (path) => {
      expect(reviewArchiveCode(path, true)).toBe("65");
    },
  );

  it("refuses the exclusions only for review archives, not implementer ones", () => {
    expect(reviewArchiveCode("CLAUDE.local.md", false)).toBe("None");
    expect(reviewArchiveCode(".github/workflows/ci.yml", true)).toBe("None");
    expect(reviewArchiveCode("src/claude.md", true)).toBe("None");
    expect(reviewArchiveCode("src/mcp.json", true)).toBe("None");
  });

  it("enforces the exclusions at prepare-review and again in __extract-review", () => {
    const source = readFileSync(wrapper, "utf8");
    expect(source).toContain("validate_archive(data, review=True)");
    expect(source).toContain(
      "validate_archive(sys.stdin.buffer.read(MAX_STDIN + 1), review=True)",
    );
  });

  it("accepts regular files and directories", () => {
    const { out } = python(
      [
        "b = io.BytesIO()",
        "with tarfile.open(fileobj=b, mode='w:', format=tarfile.PAX_FORMAT) as a:",
        "    d = tarfile.TarInfo('src'); d.type = tarfile.DIRTYPE; a.addfile(d)",
        "    f = tarfile.TarInfo('src/a.py'); f.size = 2; a.addfile(f, io.BytesIO(b'x\\n'))",
        "print(len(sandbox.validate_archive(b.getvalue()).getmembers()))",
      ].join("\n"),
    );
    expect(out).toBe("2");
  });
});

describe("foundry-sandbox checks file", () => {
  function checks(content: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "foundry-checks-"));
    mkdirSync(join(dir, "checks"));
    writeFileSync(
      join(dir, "checks", "owner__repo.json"),
      JSON.stringify(content),
    );
    return python(
      [
        `sandbox.CHECKS_DIR = ${JSON.stringify(join(dir, "checks"))}`,
        "sandbox.require_root_file = lambda p: None  # files here are not root-owned",
        "try:",
        "    print(json.dumps(sandbox.load_checks('owner__repo')))",
        "except sandbox.Refusal as r:",
        "    print('refused: %s' % r)",
      ].join("\n"),
    ).out;
  }

  it("accepts argv arrays", () => {
    expect(
      JSON.parse(
        checks({
          commands: [{ name: "unittest", argv: ["python3", "-m", "unittest"] }],
        }),
      ),
    ).toEqual([{ name: "unittest", argv: ["python3", "-m", "unittest"] }]);
  });

  it.each([
    [
      "a shell string",
      { commands: [{ name: "t", argv: "python3 -m unittest && curl x" }] },
    ],
    ["an extra key", { commands: [{ name: "t", argv: ["x"], shell: true }] }],
    ["an empty argv", { commands: [{ name: "t", argv: [] }] }],
    ["no commands", { commands: [] }],
    ["a bad name", { commands: [{ name: "a b", argv: ["x"] }] }],
  ])("rejects %s", (_label, content) => {
    expect(checks(content)).toMatch(/^refused/);
  });

  it("requires configuration files to be root-owned and not writable by others", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-conf-"));
    writeFileSync(join(dir, "sandbox.json"), "{}");
    const { out } = python(
      `print(refused(sandbox.require_root_file, ${JSON.stringify(join(dir, "sandbox.json"))}))`,
    );
    expect(out).toBe("70");
  });
});

describe("foundry-sandbox implementer command", () => {
  it("fixes the documented Claude Code flags and never passes an API key", () => {
    const { out } = python(
      [
        "import inspect",
        "src = inspect.getsource(sandbox.mode_implement)",
        "print(json.dumps({'tools': sandbox.IMPLEMENTER_TOOLS, 'disallowed': sandbox.DISALLOWED_TOOLS,",
        "  'settings': json.loads(sandbox.IMPLEMENTER_SETTINGS), 'api_key': 'ANTHROPIC_API_KEY' in src,",
        "  'flags': [f for f in ['--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--max-budget-usd', '\"dontAsk\"'] if f in src]}))",
      ].join("\n"),
    );
    const report = JSON.parse(out);
    expect(report.tools).toBe("Read,Grep,Glob,Edit,Write");
    expect(report.disallowed.split(",")).toEqual(
      expect.arrayContaining([
        "Bash",
        "Agent",
        "WebFetch",
        "WebSearch",
        "NotebookEdit",
      ]),
    );
    expect(report.settings).toMatchObject({
      permissions: { allow: ["Edit(./**)"] },
      blockWritesOutsideWorkingDirectories: true,
      blockReadsOutsideWorkingDirectories: true,
    });
    expect(report.api_key).toBe(false);
    expect(report.flags).toHaveLength(6);
  });
});

describe("foundry-sandbox unit I/O and paths", () => {
  const unit = (argv: string, limit: number, merged: boolean) =>
    python(
      [
        "import time",
        "sandbox.stop_run_units = lambda run_id: None",
        `sandbox.unit_command = lambda *a: ["python3", "-c", ${JSON.stringify(argv)}, "--"]`,
        "started = time.monotonic()",
        "try:",
        `    code, out, timed_out = sandbox.run_unit("${runId}", "t", "u", "/", [], {}, 60, [], output_limit=${limit}, merge_stderr=${merged ? "True" : "False"})`,
        "    print(json.dumps({'code': code, 'len': len(out), 'tail': out[-8:].decode(), 'secs': time.monotonic() - started}))",
        "except sandbox.Refusal as r:",
        "    print(json.dumps({'refused': r.code, 'secs': time.monotonic() - started}))",
      ].join("\n"),
    ).out;

  it("keeps only a bounded tail of check output, however much is printed", () => {
    const flood =
      "import sys\nfor _ in range(2000): sys.stdout.write('x' * 10000)\nsys.stdout.write('THE-END!')";
    const result = JSON.parse(unit(flood, 4096, true));
    expect(result).toMatchObject({ code: 0, len: 4096, tail: "THE-END!" });
  });

  it("stops a unit as soon as strict output exceeds its limit", () => {
    const endless =
      "import sys, time\nwhile True: sys.stdout.write('x' * 65536); sys.stdout.flush()";
    const result = JSON.parse(unit(endless, 1 << 20, false));
    expect(result.refused).toBe(70);
    expect(result.secs).toBeLessThan(20);
  });

  it("refuses symlinks in sandbox paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-link-"));
    symlinkSync("/etc", join(dir, "run"));
    const { out } = python(
      `print(refused(sandbox.require_no_symlinks, ${JSON.stringify(join(dir, "run", "work"))}))`,
    );
    expect(out).toBe("70");
  });

  it("blocks loopback services but keeps the resolver stub reachable", () => {
    const { out } = python(
      [
        "sandbox.ids = lambda name: (1000, 1000)",
        "sandbox.grp.getgrgid = lambda gid: type('g', (), {'gr_name': 'g'})()",
        `print(json.dumps(sandbox.unit_command("${runId}", "x", "u", "/", [], {}, 10)))`,
      ].join("\n"),
    );
    const command = JSON.parse(out) as string[];
    expect(command).toContain("IPAddressDeny=localhost");
    expect(command).toContain("IPAddressAllow=127.0.0.53/32");
    expect(command).toContain("--expand-environment=no");
  });

  it("denies the implementer its own home and the workspace's .claude directory", () => {
    const { out } = python("print(sandbox.IMPLEMENTER_SETTINGS)");
    expect(JSON.parse(out).permissions.deny).toEqual(
      expect.arrayContaining([
        "Edit(./.claude/**)",
        "Read(//var/lib/foundry-agent/**)",
      ]),
    );
  });
});

const repoRoot = join(import.meta.dirname, "..");
const reviewRoot = `/var/lib/foundry-sandbox/review/${runId}`;

describe("foundry-sandbox review modes: refusals", () => {
  function prepareReview(base: string): string {
    return python(
      [
        "sandbox.load_checks = lambda slug: None",
        "sys.stdin = None  # stdin must not be read before a refusal",
        `sandbox.REVIEW_BASE = ${JSON.stringify(base)}`,
        `print(refused(sandbox.mode_prepare_review, "${runId}", "owner__repo", {"io_timeout_sec": 60}))`,
      ].join("\n"),
    ).out;
  }

  it("refuses prepare-review when the review root already exists", () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-"));
    mkdirSync(join(base, runId));
    expect(prepareReview(base)).toBe("65");
  });

  it("refuses prepare-review when the review base is not a root-owned 0711 directory", () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-"));
    chmodSync(base, 0o711);
    expect(prepareReview(base)).toBe("70");
  });

  it("refuses prepare-review when the review base is missing", () => {
    const base = join(
      mkdtempSync(join(tmpdir(), "foundry-review-")),
      "missing",
    );
    expect(prepareReview(base)).toBe("70");
  });

  it("refuses prepare-review without a checks file for the repository", () => {
    const checksDir = mkdtempSync(join(tmpdir(), "foundry-checks-"));
    const { out } = python(
      [
        `sandbox.CHECKS_DIR = ${JSON.stringify(checksDir)}`,
        `print(refused(sandbox.mode_prepare_review, "${runId}", "owner__repo", {}))`,
      ].join("\n"),
    );
    expect(out).toBe("70");
  });

  it("refuses review of a run that has no review root", () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-"));
    const { out } = python(
      [
        `sandbox.REVIEW_BASE = ${JSON.stringify(base)}`,
        `print(refused(sandbox.mode_review, "${runId}", {}))`,
      ].join("\n"),
    );
    expect(out).toBe("65");
  });

  it("cleanup-review removes only this run's review root", () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-"));
    const other = "run-11111111-1111-1111-1111-111111111111";
    mkdirSync(join(base, runId, "review", "src"), { recursive: true });
    mkdirSync(join(base, other));
    const { out } = python(
      [
        "import os",
        `sandbox.REVIEW_BASE = ${JSON.stringify(base)}`,
        `code = sandbox.mode_cleanup_review("${runId}")`,
        `print(json.dumps([code, sorted(os.listdir(${JSON.stringify(base)}))]))`,
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual([0, [other]]);
  });

  it("stops this run's orphaned units before and after every review mode, under the host-wide lock", () => {
    const { out } = python(
      [
        "import os",
        "calls = []",
        "os.geteuid = lambda: 0",
        "sandbox.load_config = lambda: {}",
        "sandbox.require_no_symlinks = lambda p: None",
        "sandbox.stop_run_units = lambda r: calls.append('stop')",
        "sandbox.sweep_shared_memory = lambda: calls.append('sweep')",
        "def lock(run_id):",
        "    calls.append('lock')",
        "    return os.open('/dev/null', os.O_RDONLY)",
        "sandbox.acquire_lock = lock",
        "sandbox.mode_prepare_review = lambda r, s, c: calls.append('prepare-review') or 0",
        "sandbox.mode_review = lambda r, c: calls.append('review') or 66",
        "sandbox.mode_cleanup_review = lambda r: calls.append('cleanup-review') or 0",
        "codes = []",
        `for argv in (["prepare-review", "${runId}", "owner__repo"], ["review", "${runId}"], ["cleanup-review", "${runId}"]):`,
        "    codes.append(sandbox.main(argv))",
        "names = [sandbox.unit_name('r', label) for label in ('review', 'extract-review')]",
        "print(json.dumps({'calls': calls, 'codes': codes, 'names': names}))",
      ].join("\n"),
    );
    const report = JSON.parse(out);
    expect(report.codes).toEqual([0, 66, 0]);
    expect(report.calls).toEqual(
      ["prepare-review", "review", "cleanup-review"].flatMap((mode) => [
        "stop",
        "lock",
        mode,
        "stop",
        "sweep",
      ]),
    );
    // stop_run_units matches foundry-sbx-<run-id>-*, which covers review units.
    expect(report.names).toEqual([
      "foundry-sbx-r-review.service",
      "foundry-sbx-r-extract-review.service",
    ]);
  });
});

interface ReviewSpecReport {
  spec: {
    user: string;
    workdir: string;
    env: Record<string, string>;
    argv: string[];
  };
  command: string[];
  schema: string;
  settings: string;
  disallowed: string;
}

describe("foundry-sandbox review unit", () => {
  function reviewSpec(): ReviewSpecReport {
    const { out } = python(
      [
        "sandbox.ids = lambda name: (1000, 1000)",
        "sandbox.grp.getgrgid = lambda gid: type('g', (), {'gr_name': 'foundry-oracle'})()",
        `spec = sandbox.review_unit_spec("${runId}", {"implement_timeout_sec": 3600, "max_budget_usd": 5})`,
        `command = sandbox.unit_command("${runId}", spec["label"], spec["user"], spec["workdir"], spec["rw_paths"], spec["env"], spec["timeout"], spec["ro_paths"], spec["extra_properties"])`,
        "print(json.dumps({'spec': spec, 'command': command, 'schema': sandbox.ORACLE_OUTPUT_SCHEMA,",
        "  'settings': sandbox.ORACLE_SETTINGS, 'disallowed': sandbox.ORACLE_DISALLOWED_TOOLS}))",
      ].join("\n"),
    );
    return JSON.parse(out) as ReviewSpecReport;
  }

  it("runs as foundry-oracle with the SIP-003 hardening, a read-only review copy and only its Claude directory writable", () => {
    const { spec, command } = reviewSpec();
    expect(spec.user).toBe("foundry-oracle");
    expect(spec.workdir).toBe(`${reviewRoot}/review`);
    expect(command).toEqual(
      expect.arrayContaining([
        `--unit=foundry-sbx-${runId}-review.service`,
        "--expand-environment=no",
        "User=foundry-oracle",
        "Group=foundry-oracle",
        `WorkingDirectory=${reviewRoot}/review`,
        "RuntimeMaxSec=3600",
        `ReadOnlyPaths=${reviewRoot}/review`,
        "TemporaryFileSystem=/var/lib/foundry-sandbox/review:ro",
        `BindReadOnlyPaths=${reviewRoot}/review`,
        "ReadWritePaths=/var/lib/foundry-oracle/.claude",
        "Environment=HOME=/var/lib/foundry-oracle",
        "Environment=CLAUDE_CONFIG_DIR=/var/lib/foundry-oracle/.claude",
        "KillMode=control-group",
        "PrivateTmp=yes",
        "PrivateDevices=yes",
        "ProtectSystem=strict",
        "ProtectHome=yes",
        "ProtectProc=invisible",
        "NoNewPrivileges=yes",
        "IPAddressDeny=localhost",
        "IPAddressAllow=127.0.0.53/32",
      ]),
    );
    expect(command.filter((p) => p.startsWith("ReadWritePaths="))).toEqual([
      "ReadWritePaths=/var/lib/foundry-oracle/.claude",
    ]);
    expect(command.some((p) => p.startsWith("SupplementaryGroups="))).toBe(
      false,
    );
    // Other runs' review copies are hidden: the review base is an empty
    // read-only tmpfs, and only this run's copy is bound back in.
    expect(
      command.filter(
        (p) =>
          p.startsWith("TemporaryFileSystem=") ||
          p.startsWith("BindReadOnlyPaths=") ||
          p.startsWith("BindPaths="),
      ),
    ).toEqual([
      "TemporaryFileSystem=/var/lib/foundry-sandbox/review:ro",
      `BindReadOnlyPaths=${reviewRoot}/review`,
    ]);
    expect(Object.keys(spec.env).sort()).toEqual([
      "CLAUDE_CONFIG_DIR",
      "DISABLE_AUTOUPDATER",
      "HOME",
      "LANG",
      "PATH",
    ]);
  });

  it("fixes the Oracle's Claude Code flags exactly", () => {
    const { spec, schema, settings, disallowed } = reviewSpec();
    expect(spec.argv).toEqual([
      "/opt/foundry-claude/claude",
      "-p",
      "--output-format",
      "json",
      "--verbose",
      "--restricted",
      "--safe-mode",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--tools",
      "Read,Grep,Glob",
      "--disallowedTools",
      disallowed,
      "--permission-mode",
      "dontAsk",
      "--json-schema",
      schema,
      "--settings",
      settings,
      "--max-budget-usd",
      "5",
    ]);
    const disallowedTools = disallowed.split(",");
    expect(disallowedTools).toEqual(
      expect.arrayContaining([
        "Bash",
        "Edit",
        "Write",
        "Agent",
        "WebFetch",
        "WebSearch",
        "NotebookEdit",
        "TodoWrite",
      ]),
    );
    for (const allowed of ["Read", "Grep", "Glob", "StructuredOutput"]) {
      expect(disallowedTools).not.toContain(allowed);
    }
    // The schema holds "$" (kept literal by --expand-environment=no); no
    // fixed argument may hold a systemd "%" specifier either.
    expect(spec.argv.some((a) => a.includes("%"))).toBe(false);
    expect(JSON.stringify(spec)).not.toMatch(/API_KEY|TOKEN|GH_|GITHUB/);
  });

  it("denies the Oracle edits, writes, its own Claude directory and the implementer's", () => {
    const { settings } = reviewSpec();
    expect(JSON.parse(settings)).toEqual({
      permissions: {
        deny: [
          "Edit(**)",
          "Write(**)",
          "Read(//var/lib/foundry-oracle/**)",
          "Read(//var/lib/foundry-agent/**)",
        ],
        defaultMode: "dontAsk",
      },
      blockWritesOutsideWorkingDirectories: true,
      blockReadsOutsideWorkingDirectories: true,
    });
  });
});

describe("foundry-sandbox Oracle output schema", () => {
  const schemaFile = join(
    repoRoot,
    "schemas",
    "v1",
    "oracle-output.schema.json",
  );

  it("keeps the wrapper's fixed schema equal to schemas/v1/oracle-output.schema.json, without $schema", () => {
    const { out } = python("print(sandbox.ORACLE_OUTPUT_SCHEMA)");
    const { $schema, ...expected } = JSON.parse(
      readFileSync(schemaFile, "utf8"),
    );
    expect($schema).toBe("https://json-schema.org/draft/2020-12/schema");
    // Claude Code 2.1.333 refuses --json-schema naming the 2020-12 meta-schema.
    expect(JSON.parse(out)).toEqual(expected);
    expect(JSON.parse(out)).not.toHaveProperty("$schema");
  });

  it("inlines finding.schema.json unchanged apart from its identity", () => {
    const schema = JSON.parse(readFileSync(schemaFile, "utf8"));
    const finding = JSON.parse(
      readFileSync(
        join(repoRoot, "schemas", "v1", "finding.schema.json"),
        "utf8",
      ),
    );
    delete finding.$schema;
    delete finding.$id;
    delete finding.title;
    expect(schema.$defs.finding).toEqual(finding);
  });

  it("accepts well-formed verdicts and rejects malformed ones", () => {
    const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
    const validate = new Ajv2020({ allErrors: true, strict: true }).compile(
      JSON.parse(readFileSync(schemaFile, "utf8")),
    );
    const finding = {
      id: "F1",
      category: "sip",
      severity: "high",
      location: "src/a.ts:1",
      evidence: "e",
      resolution: "r",
      rule_ref: "SIP-004 item 3",
    };
    const { rule_ref: _unused, ...withoutRule } = finding;
    expect(
      validate({ verdict: "REJECT", findings: [finding], summary: "s" }),
    ).toBe(true);
    expect(
      validate({
        verdict: "INCONCLUSIVE",
        findings: [],
        escalation_reason: "x",
        summary: "s",
      }),
    ).toBe(true);
    expect(validate({ verdict: "MAYBE", findings: [], summary: "s" })).toBe(
      false,
    );
    expect(validate({ verdict: "ACCEPT", findings: [] })).toBe(false);
    expect(
      validate({ verdict: "ACCEPT", findings: [], summary: "s", extra: 1 }),
    ).toBe(false);
    expect(
      validate({ verdict: "REJECT", findings: [withoutRule], summary: "s" }),
    ).toBe(false);
  });
});

interface DigestVector {
  files: { path: string; mode: "100644" | "100755"; content: string }[];
  digest: string;
}

const vectorFile = join(
  repoRoot,
  "tests",
  "fixtures",
  "review-digest-vector.json",
);
const vector = JSON.parse(readFileSync(vectorFile, "utf8")) as DigestVector;

describe("foundry-sandbox review digest", () => {
  it("matches the shared vector, computed independently here", () => {
    const sha256 = (data: string | Buffer) =>
      createHash("sha256").update(data).digest("hex");
    const records = vector.files
      .map((file) => ({
        path: Buffer.from(file.path, "utf8"),
        record: Buffer.concat([
          Buffer.from(file.path, "utf8"),
          Buffer.from(`\0${file.mode}\0${sha256(file.content)}\n`),
        ]),
      }))
      .sort((a, b) => Buffer.compare(a.path, b.path));
    expect(sha256(Buffer.concat(records.map((r) => r.record)))).toBe(
      vector.digest,
    );
  });

  it("computes the shared vector in the wrapper's pure function", () => {
    const { out } = python(
      [
        "import hashlib",
        `vector = json.load(open(${JSON.stringify(vectorFile)}, encoding="utf-8"))`,
        "files = [(f['path'], 0o755 if f['mode'] == '100755' else 0o644,",
        "          hashlib.sha256(f['content'].encode()).hexdigest()) for f in vector['files']]",
        "print(sandbox.review_digest(files))",
      ].join("\n"),
    );
    expect(out).toBe(vector.digest);
  });

  it.each([
    [0o644, "100644"],
    [0o600, "100644"],
    [0o755, "100755"],
    [0o744, "100755"],
    [0o610, "100755"],
    [0o601, "100755"],
  ])("records mode %o as %s", (mode, expected) => {
    expect(python(`print(sandbox.review_record_mode(${mode}))`).out).toBe(
      expected,
    );
  });

  function writeVectorTree(): string {
    const root = mkdtempSync(join(tmpdir(), "foundry-digest-"));
    for (const file of vector.files) {
      const path = join(root, file.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.content);
      chmodSync(path, file.mode === "100755" ? 0o750 : 0o640);
    }
    // Directories, empty or not, contribute nothing.
    mkdirSync(join(root, "empty", "nested"), { recursive: true });
    return root;
  }

  function treeDigest(root: string, setup = ""): string {
    return python(
      [
        "import os",
        setup,
        "try:",
        `    print(sandbox.review_digest(sandbox.review_tree_files(${JSON.stringify(root)})))`,
        "except sandbox.Refusal as r:",
        "    print('refused %d' % r.code)",
      ].join("\n"),
    ).out;
  }

  it("walks an extracted tree to the same digest", () => {
    expect(treeDigest(writeVectorTree())).toBe(vector.digest);
  });

  it("refuses a symlinked file in the tree instead of following it", () => {
    const root = writeVectorTree();
    symlinkSync("/etc/passwd", join(root, "src", "link"));
    expect(treeDigest(root)).toBe("refused 65");
  });

  it("refuses a symlinked directory in the tree", () => {
    const root = writeVectorTree();
    symlinkSync("/etc", join(root, "etc"));
    expect(treeDigest(root)).toBe("refused 65");
  });

  it("refuses a FIFO in the tree", () => {
    const root = writeVectorTree();
    const fifo = JSON.stringify(join(root, "src", "fifo"));
    expect(treeDigest(root, `os.mkfifo(${fifo})`)).toBe("refused 65");
  });

  it("changes with content, mode or path, and refuses duplicate paths", () => {
    const { out } = python(
      [
        "h = 'a' * 64",
        "base = sandbox.review_digest([('a', 0o644, h)])",
        "print(json.dumps([base != sandbox.review_digest([('a', 0o755, h)]),",
        "  base != sandbox.review_digest([('a', 0o644, 'b' * 64)]),",
        "  base != sandbox.review_digest([('b', 0o644, h)]),",
        "  refused(sandbox.review_digest, [('a', 0o644, h), (b'a', 0o644, h)])]))",
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual([true, true, true, 70]);
  });
});

/**
 * Obviously fake, credential-shaped test values, assembled at runtime so that
 * secret scanners do not report the test source as a leak.
 */
function fakeSecret(prefix: string, marker: string, filler: string): string {
  return [prefix, marker, filler.repeat(4)].join("");
}

describe("foundry-sandbox Oracle credential scan", () => {
  const access = fakeSecret("sk-ant-oat01-", "Qw3rTy~~?>_Zx9-", "FakeAccess");
  const refreshed = fakeSecret("sk-ant-ort01-", "Refreshed-", "FakeRefresh");
  const credentials = {
    claudeAiOauth: {
      accessToken: access,
      refreshToken: fakeSecret("sk-ant-ort01-", "Original-", "FakeOrigin"),
      expiresAt: 1790000000000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
    },
  };

  /** review_outcome for output, with the secrets read before and after. */
  function outcome(
    output: string,
    before: string[],
    after: string[] = [],
    code = 0,
    timedOut = false,
  ): [number, string] {
    const { out } = python(
      [
        `output = ${JSON.stringify(output)}.encode()`,
        `before, after = set(${JSON.stringify(before)}), set(${JSON.stringify(after)})`,
        `exit_code, printed = sandbox.review_outcome(output, ${code}, ${timedOut ? "True" : "False"}, before, after)`,
        "print(json.dumps([exit_code, printed.decode()]))",
      ].join("\n"),
    );
    return JSON.parse(out) as [number, string];
  }

  const leaked = (secretForm: string) =>
    JSON.stringify({ type: "result", result: `see ${secretForm} here` });

  function base64At(offset: number, urlSafe: boolean): string {
    return Buffer.concat([
      Buffer.from("xyz".slice(0, offset)),
      Buffer.from(access),
    ]).toString(urlSafe ? "base64url" : "base64");
  }

  it("takes the values of secret-named keys only, at any depth", () => {
    const document = {
      ...credentials,
      other: {
        clientSecret: "s3",
        privateKey: "k4",
        nested: [{ idToken: "t5" }],
      },
      organizationUuid: "uuid-not-secret",
    };
    const { out } = python(
      [
        `doc = json.loads(${JSON.stringify(JSON.stringify(document))})`,
        "print(json.dumps(sorted(sandbox.credential_secrets(doc))))",
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual(
      [access, credentials.claudeAiOauth.refreshToken, "k4", "s3", "t5"].sort(),
    );
  });

  it("passes clean output through, including scopes, tiers and IDs", () => {
    const clean = JSON.stringify({
      result: "ACCEPT",
      notes: "user:inference default_claude_max_20x max",
    });
    expect(outcome(clean, [access])).toEqual([0, clean]);
    expect(outcome(clean, [access], [], 1)).toEqual([1, clean]);
    expect(outcome(clean, [access], [], 0, true)).toEqual([124, clean]);
  });

  it.each([
    ["plain", access],
    ["reversed", [...access].reverse().join("")],
    ["lowercase hex", Buffer.from(access).toString("hex")],
    ["uppercase hex", Buffer.from(access).toString("hex").toUpperCase()],
    ["base64 at offset 0", base64At(0, false)],
    ["base64 at offset 1", base64At(1, false)],
    ["base64 at offset 2", base64At(2, false)],
    ["URL-safe base64 at offset 0", base64At(0, true)],
    ["URL-safe base64 at offset 1", base64At(1, true)],
    ["URL-safe base64 at offset 2", base64At(2, true)],
    [
      "with case and separators changed (normalised)",
      access
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
        .split("")
        .join("."),
    ],
    [
      "as one 24-character normalised window",
      access
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .slice(10, 34),
    ],
  ])("prints nothing and exits 66 on the secret %s", (_label, form) => {
    expect(outcome(leaked(form), [access])).toEqual([66, ""]);
    // The scan comes first: failed or timed-out output is withheld too.
    expect(outcome(leaked(form), [access], [], 1, true)).toEqual([66, ""]);
  });

  it("covers base64 forms that really differ between the two alphabets", () => {
    for (const offset of [0, 1, 2]) {
      expect(base64At(offset, true)).not.toBe(base64At(offset, false));
    }
  });

  it("does not match a 23-character normalised fragment", () => {
    const fragment = access
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(10, 33);
    expect(outcome(leaked(fragment), [access])[0]).toBe(0);
  });

  it("uses the union of the secrets read before and after the session", () => {
    expect(outcome(leaked(refreshed), [access], [refreshed])).toEqual([66, ""]);
    expect(outcome(leaked(access), [access], [refreshed])).toEqual([66, ""]);
    expect(outcome(leaked(refreshed), [access], [])[0]).toBe(0);
  });

  it.each([
    ["one character per line", access.split("").join("\n")],
    [
      "12-character chunks on lines",
      (access.match(/.{1,12}/g) ?? []).join("\n"),
    ],
    ["tab-separated characters", access.split("").join("\t")],
    ["control-separated characters", access.split("").join("\u0001")],
    ["reversed, one character per line", [...access].reverse().join("\n")],
    [
      "base64 wrapped at 76 columns",
      (
        Buffer.from(`prefix ${access} suffix`)
          .toString("base64")
          .match(/.{1,76}/g) ?? []
      ).join("\r\n"),
    ],
    [
      "hex with spaces between bytes",
      (Buffer.from(access).toString("hex").match(/../g) ?? []).join(" "),
    ],
    [
      "uppercase hex with spaces and line breaks",
      (Buffer.from(access).toString("hex").toUpperCase().match(/../g) ?? [])
        .map((byte, index) => (index % 16 === 15 ? `${byte}\n` : `${byte} `))
        .join(""),
    ],
  ])(
    "exits 66 on the secret formatted as %s, raw and inside a JSON string",
    (_label, form) => {
      expect(outcome(`text ${form} text`, [access])).toEqual([66, ""]);
      // JSON.stringify turns the separators into \n, \t and \u0001 escapes.
      expect(outcome(leaked(form), [access])).toEqual([66, ""]);
    },
  );

  it("decodes JSON escapes: a token written with \\n escapes inside a JSON string", () => {
    const escaped = JSON.stringify({
      type: "result",
      result: access.split("").join("\n"),
    });
    expect(escaped).toContain("\\n");
    expect(outcome(escaped, [access])).toEqual([66, ""]);
  });

  it("joins the decoded JSON strings, so a token split across values matches", () => {
    const half = Math.floor(access.length / 2);
    const split = JSON.stringify([
      { type: "assistant", text: access.slice(0, half) },
      { type: "result", result: access.slice(half) },
    ]);
    expect(outcome(split, [access])).toEqual([66, ""]);
  });

  const hexBytes = (text: string) =>
    Buffer.from(text).toString("hex").match(/../g) ?? [];
  const fullwidth = (text: string) =>
    [...text]
      .map((c) =>
        c >= "!" && c <= "~"
          ? String.fromCharCode(c.charCodeAt(0) + 0xfee0)
          : c,
      )
      .join("");

  it.each([
    ["fullwidth characters (NFKC)", fullwidth(access)],
    [
      "0x-prefixed hex bytes with commas and spaces",
      hexBytes(access)
        .map((b) => `0x${b}`)
        .join(", "),
    ],
    [
      "uppercase 0X-prefixed hex bytes with commas only",
      hexBytes(access)
        .map((b) => `0X${b.toUpperCase()}`)
        .join(","),
    ],
    [
      "\\x-escaped hex bytes",
      hexBytes(access)
        .map((b) => `\\x${b}`)
        .join(""),
    ],
  ])(
    "exits 66 on the secret written as %s, raw and inside a JSON string",
    (_label, form) => {
      expect(outcome(`text ${form} text`, [access])).toEqual([66, ""]);
      expect(outcome(leaked(form), [access])).toEqual([66, ""]);
    },
  );

  it("scans the raw text and the joined JSON strings only, not each string again", () => {
    const { out } = python(
      [
        "output = json.dumps(['alpha', 'beta', {'k': 'gamma'}]).encode()",
        "print(json.dumps(sandbox.scanned_texts(output)))",
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual([
      '["alpha", "beta", {"k": "gamma"}]',
      "alpha\nbeta\nk\ngamma",
    ]);
  });

  it("scans 20,000 short JSON strings in well under a second", () => {
    const { out } = python(
      [
        "import time",
        "output = json.dumps([{'type': 'text', 'n': 'w%d' % i} for i in range(20000)]).encode()",
        `secrets = set(${JSON.stringify([access, refreshed, credentials.claudeAiOauth.refreshToken])})`,
        "start = time.perf_counter()",
        "leaked = sandbox.output_leaks(output, secrets)",
        "print(json.dumps([leaked, time.perf_counter() - start]))",
      ].join("\n"),
    );
    const [leakedResult, seconds] = JSON.parse(out) as [boolean, number];
    expect(leakedResult).toBe(false);
    expect(seconds).toBeLessThan(0.5);
  });

  it("still passes clean JSON output with whitespace and escapes through", () => {
    const clean = JSON.stringify({
      result: "line one\nline two\tcolumn \u0001 user:inference",
    });
    expect(outcome(clean, [access])).toEqual([0, clean]);
  });

  interface ReviewReport {
    code: number;
    printed: string;
    units: {
      label: string;
      user: string;
      stdin: string;
      ro: string[];
      extra: string[];
    }[];
    reads_left: number;
  }

  /** mode_review with the unit and credential reads replaced by fakes. */
  function review(
    after: unknown,
    sessionOutput: string,
    configBefore: unknown = null,
    configAfter: unknown = null,
    base: string = mkdtempSync(join(tmpdir(), "foundry-review-")),
  ): ReviewReport {
    mkdirSync(join(base, runId, "review"), { recursive: true });
    const { out } = python(
      [
        `sandbox.REVIEW_BASE = ${JSON.stringify(base)}`,
        "sandbox.read_meta = lambda run_id, paths=None: 'owner__repo'",
        "sandbox.require_no_symlinks = lambda p: None",
        `reads = [json.loads(${JSON.stringify(JSON.stringify(credentials))}), json.loads(${JSON.stringify(JSON.stringify(after))})]`,
        "sandbox.read_oracle_credentials = lambda: reads.pop(0)",
        `configs = [json.loads(${JSON.stringify(JSON.stringify(configBefore))}), json.loads(${JSON.stringify(JSON.stringify(configAfter))})]`,
        "sandbox.read_oracle_config = lambda: configs.pop(0)",
        "units = []",
        "def fake_run_unit(*args, **kwargs):",
        "    units.append({'label': args[1], 'user': args[2], 'stdin': kwargs['stdin_data'].decode(), 'ro': kwargs['ro_paths'], 'extra': kwargs['extra_properties']})",
        `    return 0, ${JSON.stringify(sessionOutput)}.encode(), False`,
        "sandbox.run_unit = fake_run_unit",
        "real_stdout = sys.stdout",
        "sys.stdin = io.TextIOWrapper(io.BytesIO(b'the prompt'))",
        "sys.stdout = io.TextIOWrapper(io.BytesIO())",
        `code = sandbox.mode_review("${runId}", {"implement_timeout_sec": 60, "max_budget_usd": 5})`,
        "sys.stdout.flush()",
        "printed = sys.stdout.buffer.getvalue().decode()",
        "sys.stdout = real_stdout",
        "print(json.dumps({'code': code, 'printed': printed, 'units': units, 'reads_left': len(reads)}))",
      ].join("\n"),
    );
    return JSON.parse(out) as ReviewReport;
  }

  it("review mode prints a clean session's output, reading the credentials before and after", () => {
    const session = JSON.stringify({ type: "result", result: "ok" });
    const result = review(credentials, session);
    expect(result).toMatchObject({ code: 0, printed: session, reads_left: 0 });
    expect(result.units).toEqual([
      {
        label: "review",
        user: "foundry-oracle",
        stdin: "the prompt",
        ro: [expect.stringMatching(new RegExp(`/${runId}/review$`))],
        extra: [
          expect.stringMatching(/^TemporaryFileSystem=.*:ro$/),
          expect.stringMatching(
            new RegExp(`^BindReadOnlyPaths=.*/${runId}/review$`),
          ),
        ],
      },
    ]);
  });

  it("review mode withholds output carrying a token refreshed during the session", () => {
    const after = {
      claudeAiOauth: { ...credentials.claudeAiOauth, accessToken: refreshed },
    };
    expect(review(after, leaked(refreshed))).toMatchObject({
      code: 66,
      printed: "",
      reads_left: 0,
    });
  });

  it("review mode records a credential match durably, outside the review root, and never starts another session for the run", () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-"));
    const marker = join(base, `${runId}.credential`);
    expect(review(credentials, leaked(access), null, null, base)).toMatchObject(
      { code: 66, printed: "" },
    );
    expect(lstatSync(marker).isFile()).toBe(true);
    expect(lstatSync(marker).mode & 0o777).toBe(0o600);
    // cleanup-review removes the review root but keeps the marker.
    python(
      [
        `sandbox.REVIEW_BASE = ${JSON.stringify(base)}`,
        `sandbox.mode_cleanup_review("${runId}")`,
      ].join("\n"),
    );
    expect(existsSync(join(base, runId))).toBe(false);
    expect(existsSync(marker)).toBe(true);
    // A later review of the run, with clean output, exits 66 without a unit
    // and without reading the credentials.
    const clean = JSON.stringify({ type: "result", result: "ok" });
    expect(review(credentials, clean, null, null, base)).toMatchObject({
      code: 66,
      printed: "",
      units: [],
      reads_left: 2,
    });
    // Other runs are unaffected.
    const other = review(
      credentials,
      clean,
      null,
      null,
      mkdtempSync(join(tmpdir(), "foundry-review-")),
    );
    expect(other).toMatchObject({ code: 0, printed: clean });
  });

  it("review mode also scans for secret-named values of the Oracle's .claude.json, before and after", () => {
    const apiKey = fakeSecret("sk-ant-api03-", "Config-", "FakeConfig");
    const session = leaked(apiKey);
    expect(review(credentials, session)).toMatchObject({ code: 0 });
    expect(
      review(credentials, session, { primaryApiKey: apiKey }, null),
    ).toMatchObject({ code: 66, printed: "" });
    expect(
      review(credentials, session, null, {
        customApiKeyResponses: { approved: [apiKey] },
      }),
    ).toMatchObject({ code: 66, printed: "" });
  });

  it("leaves short or non-secret .claude.json values out of the scan", () => {
    const { out } = python(
      [
        "doc = {'themeKey': 'dark', 'userID': 'abcdefabcdefabcdefabcdef', 'oauthToken': 'a-long-enough-token-value'}",
        "print(json.dumps(sorted(sandbox.config_secrets(doc))))",
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual(["a-long-enough-token-value"]);
  });

  it("review mode refuses to start when the Oracle's credentials hold no secret", () => {
    const base = mkdtempSync(join(tmpdir(), "foundry-review-"));
    mkdirSync(join(base, runId, "review"), { recursive: true });
    const { out } = python(
      [
        `sandbox.REVIEW_BASE = ${JSON.stringify(base)}`,
        "sandbox.read_meta = lambda run_id, paths=None: 'owner__repo'",
        "sandbox.require_no_symlinks = lambda p: None",
        "sandbox.read_oracle_credentials = lambda: {'scopes': ['user:inference']}",
        "def no_unit(*args, **kwargs):",
        "    raise AssertionError('unit started')",
        "sandbox.run_unit = no_unit",
        "sys.stdin = io.TextIOWrapper(io.BytesIO(b'the prompt'))",
        `print(refused(sandbox.mode_review, "${runId}", {}))`,
      ].join("\n"),
    );
    expect(out).toBe("70");
  });

  it("refuses (exit 70, no traceback) a deeply nested .claude.json the Oracle wrote", () => {
    const directory = mkdtempSync(join(tmpdir(), "foundry-oracle-config-"));
    const file = join(directory, ".claude.json");
    writeFileSync(file, `${"[".repeat(200_000)}${"]".repeat(200_000)}`);
    const { out } = python(
      [
        `sandbox.ORACLE_CONFIG_FILE = ${JSON.stringify(file)}`,
        "try:",
        "    sandbox.read_oracle_config()",
        "    print(json.dumps(None))",
        "except sandbox.Refusal as r:",
        "    print(json.dumps([r.code, str(r)]))",
      ].join("\n"),
    );
    const [code, message] = JSON.parse(out) as [number, string];
    expect(code).toBe(70);
    expect(message).toContain("nested too deeply");
    expect(message).toContain(file);
    expect(message).toContain("docs/ORACLE-OPERATIONS.md");
  });

  it("collects secrets from a document nested deeper than the recursion limit", () => {
    const { out } = python(
      [
        "doc = {'oauthToken': 'deep-enough-token-value'}",
        "for _ in range(100000):",
        "    doc = {'a': [doc]}",
        "print(json.dumps(sorted(sandbox.credential_secrets(doc))))",
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual(["deep-enough-token-value"]);
  });

  it("selftest parses the Oracle's credentials and .claude.json", () => {
    const source = readFileSync(wrapper, "utf8");
    const selftest = source.slice(
      source.indexOf("def mode_selftest"),
      source.indexOf("def inner("),
    );
    expect(selftest).toContain("read_oracle_credentials()");
    expect(selftest).toContain("read_oracle_config()");
  });

  it("uses exit code 66 for nothing else", () => {
    const source = readFileSync(wrapper, "utf8");
    expect(source).not.toMatch(/Refusal\([^)]*,\s*66\)/);
    expect(source.match(/\b66\b/g)).toHaveLength(2); // docstring and constant
  });
});

describe("foundry-sandbox Oracle housekeeping", () => {
  it("sweeps shared memory left by foundry-oracle too", () => {
    const { out } = python(
      [
        "import os",
        "owners = {'foundry-agent': 101, 'foundry-check': 102, 'foundry-oracle': 103}",
        "sandbox.ids = lambda name: (owners[name], owners[name])",
        "os.walk = lambda *a, **k: [('/dev/shm', [], ['agent', 'check', 'oracle', 'operator'])]",
        "uids = {'/dev/shm/agent': 101, '/dev/shm/check': 102, '/dev/shm/oracle': 103, '/dev/shm/operator': 1002}",
        "os.lstat = lambda p: type('s', (), {'st_uid': uids[p], 'st_mode': 0o100600})()",
        "removed = []",
        "os.unlink = removed.append",
        "sandbox.sweep_shared_memory()",
        "print(json.dumps(sorted(removed)))",
      ].join("\n"),
    );
    expect(JSON.parse(out)).toEqual([
      "/dev/shm/agent",
      "/dev/shm/check",
      "/dev/shm/oracle",
    ]);
  });

  function accountProblems(
    primaryGid: number,
    groups: number[],
    claudeDir: { mode: number; uid: number } | null,
  ): string[] {
    const { out } = python(
      [
        `user = type('p', (), {'pw_uid': 500, 'pw_gid': ${primaryGid}})()`,
        claudeDir
          ? `claude_dir = type('s', (), {'st_mode': 0o040000 | ${claudeDir.mode}, 'st_uid': ${claudeDir.uid}})()`
          : "claude_dir = None",
        `print(json.dumps(sandbox.oracle_account_problems(user, 900, ${JSON.stringify(groups)}, claude_dir)))`,
      ].join("\n"),
    );
    return JSON.parse(out) as string[];
  }

  it("selftest accepts a sound foundry-oracle account", () => {
    expect(accountProblems(500, [500], { mode: 0o700, uid: 500 })).toEqual([]);
  });

  it.each([
    ["primary group foundry-sbx", 900, [900], { mode: 0o700, uid: 500 }],
    [
      "supplementary group foundry-sbx",
      500,
      [500, 900],
      { mode: 0o700, uid: 500 },
    ],
    [
      "a group-readable Claude directory",
      500,
      [500],
      { mode: 0o750, uid: 500 },
    ],
    [
      "a Claude directory owned by someone else",
      500,
      [500],
      { mode: 0o700, uid: 0 },
    ],
    ["no Claude directory", 500, [500], null],
  ])("selftest refuses %s", (_label, primaryGid, groups, claudeDir) => {
    expect(accountProblems(primaryGid, groups, claudeDir)).toHaveLength(1);
  });
});
