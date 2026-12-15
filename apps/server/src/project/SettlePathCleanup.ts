// oxlint-disable-next-line effecttsgo/node-builtin-import -- O_NOFOLLOW directory verification requires node:fs constants.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- O_NOFOLLOW directory handles require node:fs/promises.
import * as NodeFSP from "node:fs/promises";

import { T3_PROJECT_FILE_NAME, type ThreadId } from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;
const NOFOLLOW_DIR_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_DIRECTORY ?? 0) |
  (NodeFS.constants.O_NOFOLLOW ?? 0);

/**
 * Accepts only clean relative paths inside a worktree: no absolute paths, drive prefixes,
 * parent traversals, null bytes, or `.git` segments.
 */
export function isSafeWorktreeRelativePath(declaredPath: string): boolean {
  const trimmed = declaredPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX.test(trimmed)
  ) {
    return false;
  }
  const segments = trimmed.split(/[/\\]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.every(
    (segment) => segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git",
  );
}

function isWithinDirectory(
  path: Path.Path,
  root: string,
  target: string,
  allowEqual: boolean,
): boolean {
  const relative = path.relative(root, target);
  if (relative === "") return allowEqual;
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isErrnoWithCode(error: unknown, codes: ReadonlyArray<string>): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return typeof error.code === "string" && codes.includes(error.code);
}

type RemoveOutcome = "removed" | "missing" | "unsafe" | "failed";

async function supportsProcFdTraversal(handle: NodeFSP.FileHandle): Promise<boolean> {
  try {
    const stat = await NodeFSP.stat(`/proc/self/fd/${handle.fd}`);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function dirChildRef(
  path: Path.Path,
  dirHandle: NodeFSP.FileHandle,
  dirPath: string,
  childName: string,
  useProcFd: boolean,
): string {
  return useProcFd ? `/proc/self/fd/${dirHandle.fd}/${childName}` : path.join(dirPath, childName);
}

async function verifyParentHandle(
  dirPath: string,
  expected: NodeFS.BigIntStats,
  useProcFd: boolean,
): Promise<boolean> {
  if (useProcFd) return true;
  const live = await NodeFSP.lstat(dirPath, { bigint: true });
  return !live.isSymbolicLink() && live.dev === expected.dev && live.ino === expected.ino;
}

/**
 * Recursively removes every entry inside an already-verified directory handle without ever
 * following symlinks. On Linux (`/proc/self/fd`), every open/lstat/readdir/unlink/rmdir is
 * anchored directly to the open directory descriptor so concurrent ancestor swaps cannot redirect it.
 */
async function removeDirectoryContentsByHandle(
  path: Path.Path,
  dirHandle: NodeFSP.FileHandle,
  dirPath: string,
  dirStat: NodeFS.BigIntStats,
  useProcFd: boolean,
): Promise<void> {
  const dirRef = useProcFd ? `/proc/self/fd/${dirHandle.fd}` : dirPath;
  const entries = await NodeFSP.readdir(dirRef, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    const entryRef = dirChildRef(path, dirHandle, dirPath, entry.name, useProcFd);
    if (!(await verifyParentHandle(dirPath, dirStat, useProcFd))) {
      throw Object.assign(new Error("Directory identity changed during cleanup"), {
        code: "ELOOP",
      });
    }
    let isDir = entry.isDirectory();
    if (!entry.isSymbolicLink() && !isDir && !entry.isFile()) {
      const stat = await NodeFSP.lstat(entryRef, { bigint: true });
      isDir = !stat.isSymbolicLink() && stat.isDirectory();
    }
    if (isDir) {
      const subHandle = await NodeFSP.open(entryRef, NOFOLLOW_DIR_FLAGS);
      try {
        const subStat = await subHandle.stat({ bigint: true });
        await removeDirectoryContentsByHandle(path, subHandle, entryPath, subStat, useProcFd);
      } finally {
        await subHandle.close().catch(() => undefined);
      }
      if (!(await verifyParentHandle(dirPath, dirStat, useProcFd))) {
        throw Object.assign(new Error("Directory identity changed during cleanup"), {
          code: "ELOOP",
        });
      }
      await NodeFSP.rmdir(entryRef);
    } else {
      await NodeFSP.unlink(entryRef);
    }
  }
}

/**
 * Walks every path segment from `realWorktreeRoot` with O_NOFOLLOW directory handles and performs
 * handle-anchored deletion (via `/proc/self/fd/<fd>/<name>` when supported) so concurrent ancestor
 * replacement or symlinks cannot redirect deletion outside the verified worktree root.
 */
async function removeNoFollowWithinRoot(
  path: Path.Path,
  realWorktreeRoot: string,
  segments: ReadonlyArray<string>,
  onBeforeLeafRemove?: () => Promise<void>,
): Promise<RemoveOutcome> {
  const openedParents: Array<NodeFSP.FileHandle> = [];
  let parentPath = realWorktreeRoot;

  try {
    const rootHandle = await NodeFSP.open(realWorktreeRoot, NOFOLLOW_DIR_FLAGS);
    openedParents.push(rootHandle);
    const useProcFd = await supportsProcFdTraversal(rootHandle);
    let parentHandle = rootHandle;
    let parentStat = await rootHandle.stat({ bigint: true });

    for (const segment of segments.slice(0, -1)) {
      const nextPath = path.join(parentPath, segment);
      const nextRef = dirChildRef(path, parentHandle, parentPath, segment, useProcFd);
      let handle: NodeFSP.FileHandle;
      try {
        handle = await NodeFSP.open(nextRef, NOFOLLOW_DIR_FLAGS);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT"])) return "missing";
        if (isErrnoWithCode(error, ["ELOOP", "ENOTDIR"])) return "unsafe";
        return "failed";
      }
      openedParents.push(handle);
      const handleStat = await handle.stat({ bigint: true });
      if (!useProcFd) {
        const liveLstat = await NodeFSP.lstat(nextPath, { bigint: true });
        if (
          liveLstat.isSymbolicLink() ||
          liveLstat.dev !== handleStat.dev ||
          liveLstat.ino !== handleStat.ino
        ) {
          return "unsafe";
        }
        const realDir = await NodeFSP.realpath(nextPath);
        if (!isWithinDirectory(path, realWorktreeRoot, realDir, false)) {
          return "unsafe";
        }
      }
      parentHandle = handle;
      parentPath = nextPath;
      parentStat = handleStat;
    }

    if (onBeforeLeafRemove !== undefined) {
      await onBeforeLeafRemove();
    }

    const leafName = segments.at(-1)!;
    const leafPath = path.join(parentPath, leafName);
    const leafRef = dirChildRef(path, parentHandle, parentPath, leafName, useProcFd);
    let leafLstat: NodeFS.BigIntStats;
    try {
      leafLstat = await NodeFSP.lstat(leafRef, { bigint: true });
    } catch (error) {
      return isErrnoWithCode(error, ["ENOENT"]) ? "missing" : "failed";
    }
    if (leafLstat.isSymbolicLink()) return "unsafe";

    if (!(await verifyParentHandle(parentPath, parentStat, useProcFd))) {
      return "unsafe";
    }

    if (leafLstat.isDirectory()) {
      let leafHandle: NodeFSP.FileHandle;
      try {
        leafHandle = await NodeFSP.open(leafRef, NOFOLLOW_DIR_FLAGS);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT"])) return "missing";
        if (isErrnoWithCode(error, ["ELOOP", "ENOTDIR"])) return "unsafe";
        return "failed";
      }
      try {
        const handleStat = await leafHandle.stat({ bigint: true });
        if (handleStat.dev !== leafLstat.dev || handleStat.ino !== leafLstat.ino) {
          return "unsafe";
        }
        if (!useProcFd) {
          const realLeaf = await NodeFSP.realpath(leafPath);
          if (!isWithinDirectory(path, realWorktreeRoot, realLeaf, false)) {
            return "unsafe";
          }
        }
        await removeDirectoryContentsByHandle(path, leafHandle, leafPath, handleStat, useProcFd);
      } finally {
        await leafHandle.close().catch(() => undefined);
      }
      if (!(await verifyParentHandle(parentPath, parentStat, useProcFd))) {
        return "unsafe";
      }
      await NodeFSP.rmdir(leafRef);
      return "removed";
    }

    await NodeFSP.unlink(leafRef);
    return "removed";
  } catch (error) {
    if (isErrnoWithCode(error, ["ENOENT"])) return "missing";
    if (isErrnoWithCode(error, ["ELOOP", "ENOTDIR"])) return "unsafe";
    return "failed";
  } finally {
    for (const handle of openedParents.reverse()) {
      await handle.close().catch(() => undefined);
    }
  }
}

const readProjectFileFrom = Effect.fn("SettlePathCleanup.readProjectFileFrom")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  const filePath = path.join(directory, T3_PROJECT_FILE_NAME);
  const exists = yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return null;
  const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
  return raw === null ? null : parseT3ProjectFile(raw);
});

/**
 * Removes paths declared under `t3.json` `onSettle.removePaths` inside a settled or archived
 * linked worktree. Canonicalizes roots before comparison, refuses main checkouts (`.git`
 * directory or canonical match with project root), and walks every segment with O_NOFOLLOW.
 */
export const cleanUpDeclaredOnSettlePaths = Effect.fn(
  "SettlePathCleanup.cleanUpDeclaredOnSettlePaths",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly projectWorkspaceRoot: string | null;
  readonly onBeforeLeafRemove?: () => Promise<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { threadId, worktreePath, projectWorkspaceRoot, onBeforeLeafRemove } = input;

  const realWorktreeRoot = yield* fileSystem
    .realPath(worktreePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (realWorktreeRoot === null) {
    return [] as ReadonlyArray<string>;
  }
  if (projectWorkspaceRoot !== null) {
    const realProjectRoot = yield* fileSystem
      .realPath(projectWorkspaceRoot)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      realProjectRoot === null ||
      realWorktreeRoot === realProjectRoot ||
      path.resolve(worktreePath) === path.resolve(projectWorkspaceRoot)
    ) {
      return [] as ReadonlyArray<string>;
    }
  }

  // A main checkout has a `.git` directory; linked worktrees have a `.git` file.
  const gitEntry = yield* fileSystem
    .lstat(path.join(realWorktreeRoot, ".git"))
    .pipe(Effect.orElseSucceed(() => null));
  if (gitEntry?.type === "Directory") {
    yield* Effect.logWarning(
      "Skipping t3.json onSettle.removePaths in main repository checkout (.git directory)",
      { threadId, worktreePath: realWorktreeRoot },
    );
    return [] as ReadonlyArray<string>;
  }

  const projectFile =
    (yield* readProjectFileFrom(fileSystem, path, realWorktreeRoot)) ??
    (projectWorkspaceRoot === null
      ? null
      : yield* readProjectFileFrom(fileSystem, path, projectWorkspaceRoot));
  const declaredPaths = projectFile?.onSettle?.removePaths;
  if (declaredPaths === undefined || declaredPaths.length === 0) {
    return [] as ReadonlyArray<string>;
  }

  const removed: string[] = [];
  for (const declaredPath of declaredPaths) {
    if (!isSafeWorktreeRelativePath(declaredPath)) {
      yield* Effect.logWarning("Skipping unsafe t3.json onSettle.removePaths entry", {
        threadId,
        worktreePath: realWorktreeRoot,
        declaredPath,
      });
      continue;
    }
    const segments = declaredPath
      .trim()
      .split(/[/\\]+/)
      .filter((segment) => segment.length > 0);
    const candidate = path.resolve(realWorktreeRoot, ...segments);
    if (!isWithinDirectory(path, realWorktreeRoot, candidate, false)) {
      yield* Effect.logWarning("Skipping out-of-worktree t3.json onSettle.removePaths entry", {
        threadId,
        worktreePath: realWorktreeRoot,
        declaredPath,
      });
      continue;
    }
    const outcome = yield* Effect.tryPromise({
      try: () => removeNoFollowWithinRoot(path, realWorktreeRoot, segments, onBeforeLeafRemove),
      catch: () => "failed" as const,
    }).pipe(Effect.orElseSucceed(() => "failed" as const));

    if (outcome === "removed") {
      removed.push(declaredPath);
    } else if (outcome === "unsafe") {
      yield* Effect.logWarning("Skipping symlink or unsafe path in t3.json onSettle.removePaths", {
        threadId,
        worktreePath: realWorktreeRoot,
        declaredPath,
      });
    } else if (outcome === "failed") {
      yield* Effect.logWarning("Failed to remove t3.json onSettle.removePaths entry", {
        threadId,
        worktreePath: realWorktreeRoot,
        declaredPath,
      });
    }
  }

  if (removed.length > 0) {
    yield* Effect.logInfo("Removed t3.json onSettle worktree paths", {
      threadId,
      worktreePath: realWorktreeRoot,
      removed,
    });
  }
  return removed as ReadonlyArray<string>;
});
