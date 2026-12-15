// oxlint-disable effecttsgo/node-builtin-import -- A direct argv process enforces a SIGKILL deadline and bounded output for each Git read.
import * as NodeChildProcess from "node:child_process";

import type { OrchestrationV2DelegatedCompletionOutcome } from "@t3tools/contracts/orchestrationV2";

type Input = Omit<
  OrchestrationV2DelegatedCompletionOutcome,
  "headCommitSha" | "commitsProduced" | "changedFilesCount" | "dirtyWorktree"
> & { readonly cwd: string; readonly signal?: AbortSignal };

function readGit(
  cwd: string,
  args: ReadonlyArray<string>,
  timeout: number,
  signal?: AbortSignal,
): Promise<string | null> {
  if (timeout <= 0 || cwd.length === 0 || signal?.aborted) return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    NodeChildProcess.execFile(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
      { timeout, signal, killSignal: "SIGKILL", encoding: "utf8" },
      (error, stdout) => resolve(error ? null : stdout.trim()),
    );
  }).catch(() => null);
}

export async function resolveDelegatedWorktreeHead(cwd: string, signal: AbortSignal) {
  const head = await readGit(cwd, ["rev-parse", "HEAD"], 2_000, signal);
  return head !== null && /^[0-9a-f]{40}$/i.test(head) ? head : undefined;
}

export async function buildDelegatedCompletionOutcome({
  cwd,
  signal,
  ...metadata
}: Input): Promise<OrchestrationV2DelegatedCompletionOutcome> {
  const deadline = performance.now() + 2_000;
  const git = (args: ReadonlyArray<string>) =>
    readGit(cwd, args, Math.floor(deadline - performance.now()), signal);
  const sha = (value: string | null) =>
    value !== null && /^[0-9a-f]{40}$/i.test(value) ? value : null;
  const [head, branch, status, base] = await Promise.all([
    git(["rev-parse", "HEAD"]),
    metadata.branch?.trim() || git(["rev-parse", "--abbrev-ref", "HEAD"]),
    git(["status", "--porcelain"]),
    metadata.baseRef?.trim()
      ? git(["rev-parse", "--verify", "--end-of-options", `${metadata.baseRef}^{commit}`])
      : null,
  ]);
  const resolvedBase = sha(base);
  const [count, files] =
    resolvedBase === null
      ? [null, null]
      : await Promise.all([
          git(["rev-list", "--count", `${resolvedBase}..HEAD`]),
          git(["diff", "--no-ext-diff", "--name-only", `${resolvedBase}..HEAD`]),
        ]);
  return {
    ...metadata,
    errorCode: metadata.status === "completed" ? null : metadata.errorCode,
    branch: branch && branch !== "HEAD" ? branch : null,
    headCommitSha: sha(head),
    commitsProduced:
      count !== null && /^\d+$/.test(count) && Number.isSafeInteger(Number(count))
        ? Number(count)
        : null,
    changedFilesCount: files === null ? null : files.split("\n").filter(Boolean).length,
    dirtyWorktree: status === null ? null : status.length > 0,
  };
}
