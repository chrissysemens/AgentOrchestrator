import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildTar, parseTar, TarFormatError } from "../src/sandbox-tar.ts";
import type { TarEntry } from "../src/sandbox-tar.ts";
import {
  diffSnapshot,
  isForbiddenPath,
  maxChangedBytes,
  scanForSecrets,
  SnapshotPolicyError,
} from "../src/snapshot-policy.ts";
import type { BaseEntry, FileChange } from "../src/snapshot-policy.ts";

const blobs: Record<string, Buffer> = {
  b1: Buffer.from("readme\n"),
  b2: Buffer.from("#!/bin/sh\n"),
  b3: Buffer.from("on: push\n"),
};
const base: BaseEntry[] = [
  { path: "README.md", mode: "100644", blob: "b1" },
  { path: "tools/run.sh", mode: "100755", blob: "b2" },
  { path: ".github/workflows/ci.yml", mode: "100644", blob: "b3" },
  { path: "lib", mode: "120000", blob: "s1" },
  { path: "vendor/sub", mode: "160000", blob: "g1" },
];
const file = (
  path: string,
  content: string | Buffer,
  mode = 0o640,
): TarEntry => ({
  type: "file",
  path,
  mode,
  content: Buffer.isBuffer(content) ? content : Buffer.from(content),
});
const unchanged = (): TarEntry[] => [
  file("README.md", "readme\n"),
  file("tools/run.sh", "#!/bin/sh\n", 0o750),
  file(".github/workflows/ci.yml", "on: push\n"),
];
const diff = (entries: TarEntry[], extra: string[] = []) =>
  diffSnapshot(entries, base, (blob) => blobs[blob]!, extra);

describe("forbidden paths", () => {
  it.each([
    ".git/config",
    "src/.GIT/hooks/x",
    ".github/workflows/x.yml",
    "pkg/.github/x",
    ".husky/pre-commit",
    "a/.githooks/x",
    ".claude/settings.json",
    "docs/.claude/agents/x.md",
    ".gitattributes",
    "src/.gitattributes",
    ".gitmodules",
    "AGENTS.md",
    "src/claude.md",
    ".env",
    ".env.production",
    "certs/server.pem",
    "id.key",
  ])("rejects %s", (path) => {
    expect(isForbiddenPath(path)).toBe(true);
  });

  it.each(["src/app.py", "docs/agents-guide.md", "environment.py", "keys.txt"])(
    "allows %s",
    (path) => {
      expect(isForbiddenPath(path)).toBe(false);
    },
  );

  it("adds configured extras by prefix or name", () => {
    expect(isForbiddenPath("infra/main.tf", ["infra"])).toBe(true);
    expect(isForbiddenPath("a/Makefile", ["Makefile"])).toBe(true);
    expect(isForbiddenPath("src/app.py", ["infra"])).toBe(false);
  });
});

describe("snapshot validation", () => {
  it("reports additions, modifications and deletions with committed modes", () => {
    const entries = unchanged().filter((e) => e.path !== "README.md");
    entries[0] = file("tools/run.sh", "#!/bin/sh\necho hi\n", 0o750);
    entries.push(file("src/new.py", "x = 1\n"));
    const result = diff(entries);
    expect(
      result.changes.map((c) => [c.kind, c.path, "mode" in c ? c.mode : "-"]),
    ).toEqual([
      ["delete", "README.md", "-"],
      ["add", "src/new.py", "100644"],
      ["modify", "tools/run.sh", "100755"],
    ]);
  });

  it("leaves unchanged forbidden files alone but rejects changing or deleting them", () => {
    expect(diff(unchanged()).changes).toEqual([]);
    const changed = unchanged();
    changed[2] = file(".github/workflows/ci.yml", "on: pull_request\n");
    expect(() => diff(changed)).toThrow(SnapshotPolicyError);
    expect(() => diff(unchanged().slice(0, 2))).toThrow("was deleted");
  });

  it("rejects executable-bit changes and executable new files", () => {
    const entries = unchanged();
    entries[1] = file("tools/run.sh", "#!/bin/sh\n", 0o640);
    expect(() => diff(entries)).toThrow("Executable bit");
    expect(() => diff([...unchanged(), file("new.sh", "x", 0o750)])).toThrow(
      "executable",
    );
  });

  it("rejects paths at or under base symlinks and submodules", () => {
    expect(() => diff([...unchanged(), file("lib/x.py", "x")])).toThrow(
      "base symlink",
    );
    expect(() => diff([...unchanged(), file("lib", "x")])).toThrow(
      "base symlink",
    );
    expect(() => diff([...unchanged(), file("vendor/sub/x", "x")])).toThrow(
      "base symlink",
    );
  });

  it("rejects case variants of base symlinks and submodules", () => {
    expect(() => diff([...unchanged(), file("LIB/x", "x")])).toThrow(
      "base symlink",
    );
    expect(() => diff([...unchanged(), file("Vendor/sub/evil", "x")])).toThrow(
      "base symlink",
    );
  });

  it("rejects file/directory conflicts with the base", () => {
    // A file named like the directory holding a submodule or base file.
    expect(() => diff([...unchanged(), file("vendor", "x")])).toThrow(
      "conflicts",
    );
    expect(() => diff([...unchanged(), file("tools", "x")])).toThrow(
      "conflicts",
    );
    // A file under a base file.
    expect(() => diff([...unchanged(), file("README.md/x", "x")])).toThrow(
      "conflicts",
    );
  });

  it("rejects invisible code points and Windows-equivalent names", () => {
    expect(() =>
      diff([...unchanged(), file(".git\u200c/config", "x")]),
    ).toThrow("invalid characters");
    expect(() => diff([...unchanged(), file("a\ufeffb.py", "x")])).toThrow(
      "invalid characters",
    );
    expect(isForbiddenPath(".gitattributes ")).toBe(true);
    expect(isForbiddenPath(".gitmodules.")).toBe(true);
    expect(isForbiddenPath(".git./config")).toBe(true);
    expect(isForbiddenPath(".mcp.json")).toBe(true);
    expect(isForbiddenPath("docs/CLAUDE.local.md")).toBe(true);
  });

  it("compares Unicode-normalised names", () => {
    const withCafe: BaseEntry[] = [
      ...base,
      { path: "caf\u00e9", mode: "120000", blob: "s2" },
    ];
    expect(() =>
      diffSnapshot(
        [...unchanged(), file("cafe\u0301/x", "x")],
        withCafe,
        (blob) => blobs[blob]!,
      ),
    ).toThrow("base symlink");
  });

  it("rejects NTFS stream and 8.3 short-name aliases", () => {
    expect(() => diff([...unchanged(), file("CLAUDE.md:x", "x")])).toThrow(
      "Windows alias",
    );
    expect(() => diff([...unchanged(), file("AGENTS~1.MD", "x")])).toThrow(
      "Windows alias",
    );
  });

  it("accepts unusual names and collisions the base already tracks", () => {
    const owned: BaseEntry[] = [
      ...base,
      { path: "docs/backup~1.txt", mode: "100644", blob: "o1" },
      { path: "logs/12:00.txt", mode: "100644", blob: "o2" },
      { path: "Foo/x", mode: "100644", blob: "o3" },
      { path: "foo", mode: "100644", blob: "o4" },
      { path: "README", mode: "100644", blob: "o5" },
      { path: "readme", mode: "100644", blob: "o6" },
    ];
    const content: Record<string, Buffer> = { ...blobs };
    for (const id of ["o1", "o2", "o3", "o4", "o5", "o6"])
      content[id] = Buffer.from(id);
    const entries = [
      ...unchanged(),
      file("docs/backup~1.txt", "o1"),
      file("logs/12:00.txt", "o2"),
      { type: "directory", path: "Foo", mode: 0o750 } as TarEntry,
      file("Foo/x", "o3"),
      file("foo", "o4"),
      file("README", "o5"),
      file("readme", "o6"),
      file("src/new.py", "x = 1\n"),
    ];
    const result = diffSnapshot(entries, owned, (blob) => content[blob]!);
    expect(result.changes.map((c) => c.path)).toEqual(["src/new.py"]);
    // A new path colliding with them is still refused.
    expect(() =>
      diffSnapshot(
        [...entries, file("FOO", "x")],
        owned,
        (blob) => content[blob]!,
      ),
    ).toThrow(SnapshotPolicyError);
  });

  it("stays fast on large trees", () => {
    const big: BaseEntry[] = [];
    const entries: TarEntry[] = [];
    const content: Record<string, Buffer> = {};
    for (let i = 0; i < 30000; i++) {
      const path = `d${i % 300}/sub${i % 7}/f${i}.txt`;
      big.push({ path, mode: "100644", blob: `b${i}` });
      content[`b${i}`] = Buffer.from(String(i));
      entries.push(file(path, String(i)));
    }
    entries.push(file("new.txt", "x"));
    const started = Date.now();
    const result = diffSnapshot(entries, big, (blob) => content[blob]!);
    expect(result.changes).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("rejects case collisions, with each other and with the base", () => {
    expect(() =>
      diff([...unchanged(), file("a.txt", "1"), file("A.txt", "2")]),
    ).toThrow("Case-colliding");
    expect(() => diff([...unchanged(), file("readme.MD", "x")])).toThrow(
      "Case-colliding",
    );
  });

  it("rejects unsafe or control-character paths", () => {
    for (const path of [
      "/etc/passwd",
      "../x",
      "a//b",
      "a/./b",
      "a\\b",
      "a\u0007b",
    ])
      expect(() => diff([...unchanged(), file(path, "x")])).toThrow(
        SnapshotPolicyError,
      );
  });

  it("enforces the 50-file and 1 MB limits", () => {
    const many = [...unchanged()];
    for (let i = 0; i < 51; i++) many.push(file(`f${i}.txt`, "x"));
    expect(() => diff(many)).toThrow("exceed the limit of 50");
    const big = [
      ...unchanged(),
      file("big.bin", Buffer.alloc(maxChangedBytes + 1)),
    ];
    expect(() => diff(big)).toThrow("changed bytes exceed");
    const fifty = [...unchanged()];
    for (let i = 0; i < 50; i++) fifty.push(file(`f${i}.txt`, "x"));
    expect(diff(fifty).changes).toHaveLength(50);
  });

  it("applies configured forbidden paths", () => {
    expect(() =>
      diff([...unchanged(), file("infra/x.tf", "x")], ["infra"]),
    ).toThrow("Forbidden path");
  });
});

describe("secret scan", () => {
  const change = (text: string): FileChange => ({
    kind: "add",
    path: "x.txt",
    mode: "100644",
    content: Buffer.from(text),
  });
  it.each([
    ["GitHub token", `ghp_${"a".repeat(36)}`],
    ["GitHub token", `ghs_${"B".repeat(36)}`],
    ["GitHub fine-grained token", `github_pat_${"A1_".repeat(10)}`],
    ["AWS access key", "AKIAABCDEFGHIJKLMNOP"],
    ["PEM private key", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["PEM private key", "-----BEGIN PRIVATE KEY-----"],
    ["Anthropic API key", `sk-ant-api03-${"x".repeat(30)}`],
  ])("finds a %s", (name, text) => {
    expect(scanForSecrets([change(`value = "${text}"`)], [])).toEqual([
      `${name} in x.txt`,
    ]);
  });

  it("finds the runtime's own token values, without echoing them", () => {
    const found = scanForSecrets(
      [change("abc my-secret-value xyz")],
      ["my-secret-value"],
    );
    expect(found).toEqual(["runtime token in x.txt"]);
    expect(found.join()).not.toContain("my-secret-value");
  });

  it("ignores deletions and clean content", () => {
    expect(
      scanForSecrets([{ kind: "delete", path: "x" }, change("hello")], []),
    ).toEqual([]);
  });
});

describe("in-memory tar", () => {
  it("round-trips files, directories and long paths", () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/file.txt`;
    const entries: TarEntry[] = [
      { type: "directory", path: "src", mode: 0o750 },
      file("src/a.py", "a\n"),
      file(long, "long\n", 0o750),
    ];
    const parsed = parseTar(buildTar(entries));
    expect(parsed.map((e) => [e.type, e.path, e.mode])).toEqual([
      ["directory", "src", 0o750],
      ["file", "src/a.py", 0o640],
      ["file", long, 0o750],
    ]);
    expect((parsed[2] as { content: Buffer }).content.toString()).toBe(
      "long\n",
    );
  });

  it("parses Python tarfile PAX archives, as the wrapper writes them", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-tar-"));
    const work = join(dir, "work");
    mkdirSync(join(work, `${"n".repeat(120)}`), { recursive: true });
    writeFileSync(join(work, `${"n".repeat(120)}`, "x.py"), "x = 1\n");
    writeFileSync(join(work, "run.sh"), "#!/bin/sh\n", { mode: 0o750 });
    const archive = execFileSync("python3", [
      "-c",
      [
        "import io, os, sys, tarfile",
        "b = io.BytesIO()",
        "t = tarfile.open(fileobj=b, mode='w:', format=tarfile.PAX_FORMAT)",
        "for d, ds, fs in os.walk(sys.argv[1]):",
        "    for n in sorted(ds + fs):",
        "        p = os.path.join(d, n); t.add(p, arcname=os.path.relpath(p, sys.argv[1]), recursive=False)",
        "t.close(); sys.stdout.buffer.write(b.getvalue())",
      ].join("\n"),
      work,
    ]);
    const parsed = parseTar(archive);
    expect(parsed.map((e) => e.path).sort()).toEqual(
      ["n".repeat(120), `${"n".repeat(120)}/x.py`, "run.sh"].sort(),
    );
    const script = parsed.find((e) => e.path === "run.sh")!;
    expect(script.mode & 0o111).not.toBe(0);
  });

  it("rejects symlinks, hard links and special files", () => {
    const dir = mkdtempSync(join(tmpdir(), "foundry-tar-"));
    symlinkSync(
      "/var/lib/foundry-agent/.claude/.credentials.json",
      join(dir, "link"),
    );
    const archive = execFileSync("tar", [
      "-C",
      dir,
      "--format=pax",
      "-cf",
      "-",
      "link",
    ]);
    expect(() => parseTar(archive)).toThrow(TarFormatError);
    expect(() => parseTar(archive)).toThrow("not a regular file or directory");
  });

  it("rejects corrupt and truncated archives", () => {
    const good = buildTar([file("a", "x")]);
    const corrupt = Buffer.from(good);
    corrupt[10] = corrupt[10]! ^ 0xff;
    expect(() => parseTar(corrupt)).toThrow("checksum");
    expect(() => parseTar(good.subarray(0, 600))).toThrow(TarFormatError);
  });
});
