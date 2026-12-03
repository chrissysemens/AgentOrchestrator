import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/** fsyncSync calls, by whether the descriptor was a directory. */
const synced = vi.hoisted(() => ({ directories: 0, files: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      if (fs.fstatSync(fd).isDirectory()) synced.directories++;
      else synced.files++;
      return fs.fsyncSync(fd);
    },
  };
});

const { loadArtifact, storeArtifact } = await import("../src/run-artifacts.ts");

describe("run artifacts", () => {
  it("fsyncs the file and then its directory, so the published link is durable", () => {
    const runDir = mkdtempSync(join(tmpdir(), "foundry-artifacts-"));
    synced.directories = 0;
    synced.files = 0;
    const digest = storeArtifact(runDir, "oracle", Buffer.from("{}"));
    expect(synced.files).toBe(1);
    expect(synced.directories).toBe(1);
    expect(loadArtifact(runDir, "oracle", digest).toString()).toBe("{}");
    // Idempotent: storing the same bytes again syncs again and keeps them.
    expect(storeArtifact(runDir, "oracle", Buffer.from("{}"))).toBe(digest);
    expect(synced.directories).toBe(2);
  });
});
