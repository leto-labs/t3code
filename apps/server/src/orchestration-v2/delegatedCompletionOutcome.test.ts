// oxlint-disable effecttsgo/node-builtin-import -- The temporary repository fixture uses synchronous Git commands and native file paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { buildDelegatedCompletionOutcome } from "./delegatedCompletionOutcome.ts";

it("reports commit and worktree facts and handles unresolved bases and checkouts", async () => {
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "delegated-outcome-"));
  try {
    const cwd = NodePath.join(temp, "repo");
    const noGit = NodePath.join(temp, "no-git");
    await Promise.all([NodeFSP.mkdir(cwd), NodeFSP.mkdir(noGit)]);
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        [
          "-C",
          cwd,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { encoding: "utf8" },
      ).trim();
    git("init", "--initial-branch=main");
    git("commit", "--allow-empty", "-m", "Base");
    const baseRef = git("rev-parse", "HEAD");
    await NodeFSP.writeFile(NodePath.join(cwd, "change.txt"), "change");
    git("add", "change.txt");
    git("commit", "-m", "Change");
    const headCommitSha = git("rev-parse", "HEAD");
    const input = {
      cwd,
      worktreePath: cwd,
      branch: null,
      baseRef,
      status: "completed",
      completedAt: "2026-01-01T00:00:00.000Z",
      childThreadId: ThreadId.make("thread:child"),
      beadId: "bead-123",
      dispatchRequestId: "dispatch-1",
      errorCode: null,
    } as const;

    expect(await buildDelegatedCompletionOutcome(input)).toMatchObject({
      branch: "main",
      headCommitSha,
      commitsProduced: 1,
      changedFilesCount: 1,
      dirtyWorktree: false,
    });
    git("checkout", "--detach", headCommitSha);
    await NodeFSP.writeFile(NodePath.join(cwd, "change.txt"), "dirty");
    for (const invalidBase of [null, "missing", "--help"]) {
      expect(
        await buildDelegatedCompletionOutcome({ ...input, baseRef: invalidBase }),
      ).toMatchObject({
        branch: null,
        headCommitSha,
        commitsProduced: null,
        changedFilesCount: null,
        dirtyWorktree: true,
      });
    }
    expect(
      await buildDelegatedCompletionOutcome({ ...input, cwd: noGit, worktreePath: null }),
    ).toMatchObject({
      branch: null,
      headCommitSha: null,
      commitsProduced: null,
      changedFilesCount: null,
      dirtyWorktree: null,
    });
  } finally {
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
});
