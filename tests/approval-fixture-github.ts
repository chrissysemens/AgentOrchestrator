import { createHash } from "node:crypto";
import type { AuthenticatedGitHubGet } from "../src/github-readonly-gateway.ts";

/**
 * Test-only simulated GitHub: one approval comment and SIP bytes per commit.
 * Each identity (signer, runtime) gets its own transport over shared state,
 * so tests can change GitHub between capture and runtime verification.
 */
export type FakeGitHub = {
  repository: string;
  comment: {
    id: number;
    issue: number;
    authorId: number;
    authorType: string;
    createdAt: string;
    updatedAt: string;
    body: string;
  } | null;
  sipByCommit: Record<string, string>;
  calls: string[];
};

export const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

export function fakeGitHub(input: {
  sipText: string;
  gitSha: string;
  authorId: number;
  commentId?: number;
  issue?: number;
  revision?: string;
}): FakeGitHub {
  const createdAt = "2026-11-29T00:00:00Z";
  const revision = input.revision ?? "1";
  return {
    repository: "owner/repo",
    comment: {
      id: input.commentId ?? 9001,
      issue: input.issue ?? 7,
      authorId: input.authorId,
      authorType: "User",
      createdAt,
      updatedAt: createdAt,
      body: `APPROVE SIP revision ${revision} commit ${input.gitSha} sha256 ${sha256(input.sipText)}\n`,
    },
    sipByCommit: { [input.gitSha]: input.sipText },
    calls: [],
  };
}

export function transport(
  world: FakeGitHub,
  who: string,
): AuthenticatedGitHubGet {
  return async (path) => {
    world.calls.push(`${who} ${path}`);
    const comment = /\/issues\/comments\/(\d+)$/.exec(path);
    if (comment) {
      const c = world.comment;
      if (!c || c.id !== Number(comment[1]))
        throw new Error("GitHub read failed: HTTP 404");
      return {
        id: c.id,
        issue_url: `https://api.github.com/repos/${world.repository}/issues/${c.issue}`,
        user: { id: c.authorId, type: c.authorType },
        created_at: c.createdAt,
        updated_at: c.updatedAt,
        body: c.body,
      };
    }
    const content = /\/contents\/.+\?ref=([a-f0-9]{40})$/.exec(path);
    if (content) {
      const text = world.sipByCommit[content[1]!];
      if (text === undefined) throw new Error("GitHub read failed: HTTP 404");
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      };
    }
    throw new Error(`unexpected GitHub path ${path}`);
  };
}
