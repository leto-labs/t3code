// oxlint-disable effecttsgo/node-builtin-import -- Git needs an isolated environment, and chmod must inspect links without following them.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const commitShaPattern = /^[0-9a-f]{40}$/;
const gitTimeoutMs = 15_000;
const checkoutConfig = [
  "-c",
  "submodule.recurse=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "lfs.fetchexclude=*",
];

export class ReviewWorktreeError extends Schema.TaggedError<ReviewWorktreeError>()(
  "ReviewWorktreeError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} the review worktree.`;
  }
}

function gitEnv(config: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    ...config,
  };
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  timeout = gitTimeoutMs,
  config: NodeJS.ProcessEnv = {},
) {
  return Effect.tryPromise({
    try: (signal) =>
      exec(
        "git",
        ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", ...args],
        {
          timeout,
          signal,
          killSignal: "SIGKILL",
          env: gitEnv(config),
        },
      ),
    catch: (cause) => new ReviewWorktreeError({ operation: "run Git for", cause }),
  });
}

export function isSafeApprovedGitSourceUrl(url: string): boolean {
  return url.length > 0 && !url.startsWith("-") && !/^ext::/i.test(url) && !/[\s\p{Cc}]/u.test(url);
}

export interface ResolvePinnedReviewObjectsInput {
  readonly cwd: string;
  readonly requiredShas: ReadonlyArray<string>;
  readonly approvedGitSources?: Readonly<Record<string, string>> | undefined;
  readonly fetchSourceIds?: ReadonlyArray<string> | undefined;
}

export type ResolvePinnedReviewObjectsResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly missingShas: ReadonlyArray<string> };

export const ReviewObjectResolver = Context.Reference<
  | ((input: ResolvePinnedReviewObjectsInput) => Effect.Effect<ResolvePinnedReviewObjectsResult>)
  | undefined
>("t3/managedLaunch/ReviewObjectResolver", { defaultValue: () => undefined });

const isCommitPresent = Effect.fn("ReviewWorktree.isCommitPresent")(
  function* (cwd: string, sha: string) {
    yield* runGit(cwd, ["cat-file", "-e", `${sha}^{commit}`]);
    // Peeling also accepts annotated tags. Require the exact object to be a commit.
    const { stdout } = yield* runGit(cwd, ["cat-file", "-t", sha]);
    return stdout.trim() === "commit";
  },
  Effect.orElseSucceed(() => false),
);

export const resolvePinnedReviewObjects = Effect.fn("ReviewWorktree.resolvePinnedReviewObjects")(
  function* (
    input: ResolvePinnedReviewObjectsInput,
  ): Effect.fn.Return<ResolvePinnedReviewObjectsResult> {
    const requiredShas = [...new Set(input.requiredShas)];
    const invalidShas = requiredShas.filter((sha) => !commitShaPattern.test(sha));
    if (invalidShas.length > 0) return { ok: false, missingShas: invalidShas };

    const resolve = yield* ReviewObjectResolver;
    if (resolve !== undefined) return yield* resolve({ ...input, requiredShas });

    const { cwd, approvedGitSources, fetchSourceIds } = input;
    const findMissing = (shas: ReadonlyArray<string>) =>
      Effect.filter(shas, (sha) =>
        isCommitPresent(cwd, sha).pipe(Effect.map((present) => !present)),
      );

    const fetchFrom = (url: string, shas: ReadonlyArray<string>) =>
      runGit(
        cwd,
        [...checkoutConfig, "fetch", "--no-tags", "--no-recurse-submodules", "--", url, ...shas],
        60_000,
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

    let missingShas = yield* findMissing(requiredShas);
    if (approvedGitSources !== undefined && fetchSourceIds !== undefined) {
      for (const id of new Set(fetchSourceIds)) {
        if (missingShas.length === 0) break;
        if (!Object.hasOwn(approvedGitSources, id)) continue;
        const url = approvedGitSources[id];
        if (url === undefined || !isSafeApprovedGitSourceUrl(url)) continue;
        // One object a source lacks fails its whole fetch, and pins may be spread across sources.
        if (!(yield* fetchFrom(url, missingShas)) && missingShas.length > 1) {
          for (const sha of missingShas) yield* fetchFrom(url, [sha]);
        }
        missingShas = yield* findMissing(missingShas);
      }
    }
    return missingShas.length === 0 ? { ok: true } : { ok: false, missingShas };
  },
);

async function setTreeWritable(
  target: string,
  writable: boolean,
  directoriesOnly = false,
): Promise<void> {
  try {
    const info = await NodeFSP.lstat(target);
    if (!info.isDirectory() && (directoriesOnly || !info.isFile())) return;
    const mode = info.mode & 0o7777;
    const nextMode = writable ? mode | 0o200 : mode & ~0o222;
    if (writable && mode !== nextMode) await NodeFSP.chmod(target, nextMode);
    if (info.isDirectory()) {
      for (const name of await NodeFSP.readdir(target)) {
        await setTreeWritable(NodePath.join(target, name), writable, directoriesOnly);
      }
    }
    if (!writable && mode !== nextMode) await NodeFSP.chmod(target, nextMode);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export const makeTreeWritable = Effect.fn("ReviewWorktree.makeTreeWritable")(function* (
  rootPath: string,
) {
  yield* Effect.tryPromise({
    try: () => setTreeWritable(rootPath, true),
    catch: (cause) => new ReviewWorktreeError({ operation: "restore write permissions on", cause }),
  });
});

interface RegisteredWorktree {
  path: string;
  head: string | undefined;
  detached: boolean;
  branch: boolean;
  locked: boolean;
}

function parseWorktreeList(porcelain: string): ReadonlyArray<Readonly<RegisteredWorktree>> {
  const entries: Array<RegisteredWorktree> = [];
  let current: RegisteredWorktree | undefined;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length),
        head: undefined,
        detached: false,
        branch: false,
        locked: false,
      };
      entries.push(current);
    } else if (current === undefined) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line === "detached") {
      current.detached = true;
    } else if (line.startsWith("branch ")) {
      current.branch = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    }
  }
  return entries;
}

const refuseRemoval = (operation: string, reason: string) =>
  new ReviewWorktreeError({ operation, cause: new Error(reason) });

/**
 * Verifies that `worktreePath` is an existing, unlocked, detached `review-*` linked checkout
 * registered by Git (at `expectedCommitSha` when given). Returns `undefined` if already absent.
 */
export const verifyDetachedReviewWorktree = Effect.fn(
  "ReviewWorktree.verifyDetachedReviewWorktree",
)(function* (worktreePath: string, options?: { readonly expectedCommitSha?: string | undefined }) {
  const target = NodePath.resolve(worktreePath);
  if (!NodePath.basename(target).startsWith("review-")) {
    return yield* refuseRemoval("locate", "The path is not a review worktree.");
  }
  const stat = yield* Effect.tryPromise({
    try: () =>
      NodeFSP.lstat(target).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
        return undefined;
      }),
    catch: (cause) => new ReviewWorktreeError({ operation: "locate", cause }),
  });
  if (stat === undefined) return undefined;
  if (!stat.isDirectory()) return yield* refuseRemoval("locate", "The path is not a directory.");
  // Read before removal: the checkout's `.git` file is the only link back to its repository.
  const { stdout } = yield* runGit(target, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ]).pipe(Effect.mapError((cause) => new ReviewWorktreeError({ operation: "locate", cause })));
  const [toplevel, gitDir, commonDir] = stdout.trimEnd().split("\n");
  const realTarget = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(target),
    catch: (cause) => new ReviewWorktreeError({ operation: "locate", cause }),
  });
  // Only a linked checkout rooted exactly here; never a main checkout or a parent repository.
  if (
    toplevel === undefined ||
    gitDir === undefined ||
    commonDir === undefined ||
    !NodePath.basename(realTarget).startsWith("review-") ||
    NodePath.resolve(toplevel) !== realTarget ||
    NodePath.resolve(gitDir) === NodePath.resolve(commonDir)
  ) {
    return yield* refuseRemoval("locate", "The path is not a linked review worktree.");
  }
  // The checkout's own files can claim anything; Git's registration is the record to trust.
  const { stdout: listing } = yield* runGit(commonDir, [
    `--git-dir=${commonDir}`,
    "worktree",
    "list",
    "--porcelain",
  ]).pipe(Effect.mapError((cause) => new ReviewWorktreeError({ operation: "verify", cause })));
  const registered = parseWorktreeList(listing).filter(
    (entry) => entry.path === target || entry.path === realTarget,
  );
  const entry = registered.length === 1 ? registered[0] : undefined;
  if (
    entry === undefined ||
    !entry.detached ||
    entry.branch ||
    entry.locked ||
    (options?.expectedCommitSha !== undefined && entry.head !== options.expectedCommitSha)
  ) {
    return yield* refuseRemoval(
      "verify",
      "The path is not an unlocked, detached review worktree at its pinned commit.",
    );
  }
  return { commonDir, target, realTarget, registeredPath: entry.path };
});

/**
 * The linked checkout is retired before this returns. A cleanup scope lets the file removal
 * continue after the caller releases its admission permit.
 */
interface RemoveReviewWorktreeOptions {
  readonly expectedCommitSha?: string | undefined;
  readonly cleanupScope?: Scope.Scope;
}

const removeVerifiedWorktree = Effect.fn("ReviewWorktree.removeVerifiedWorktree")(function* (
  worktreePath: string,
  options?: RemoveReviewWorktreeOptions,
  repoRoot?: string,
) {
  const verified = yield* verifyDetachedReviewWorktree(worktreePath, options);
  if (verified === undefined) return;
  const { commonDir, registeredPath, realTarget } = verified;
  if (repoRoot !== undefined) {
    const { stdout } = yield* runGit(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (NodePath.resolve(stdout.trimEnd()) !== NodePath.resolve(commonDir)) {
      return yield* refuseRemoval("verify", "The checkout belongs to another repository.");
    }
  }
  const trash = NodePath.join(
    NodePath.dirname(realTarget),
    `.trash-review-${NodeCrypto.randomUUID()}`,
  );
  const renamed = yield* Effect.tryPromise({
    try: async () => {
      try {
        await NodeFSP.rename(realTarget, trash);
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    catch: (cause) => new ReviewWorktreeError({ operation: "retire", cause }),
  });
  if (!renamed) return;
  // The old path is gone, so Git removes only its registration without traversing the checkout.
  yield* runGit(commonDir, [
    `--git-dir=${commonDir}`,
    "worktree",
    "remove",
    "--force",
    "--",
    registeredPath,
  ]).pipe(
    Effect.tapError(() =>
      Effect.tryPromise({
        try: () => NodeFSP.rename(trash, realTarget),
        catch: (cause) => new ReviewWorktreeError({ operation: "restore", cause }),
      }).pipe(Effect.ignoreCause({ log: true })),
    ),
  );
  const removeTrash = Effect.tryPromise({
    try: async () => {
      const rm = () => NodeFSP.rm(trash, { recursive: true, force: true, maxRetries: 3 });
      try {
        await rm();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EACCES" && code !== "EPERM") throw error;
        await setTreeWritable(trash, true, true);
        await rm();
      }
    },
    catch: (cause) => new ReviewWorktreeError({ operation: "delete retired", cause }),
  });
  if (options?.cleanupScope === undefined) return yield* removeTrash;
  yield* removeTrash.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not delete a retired review worktree.", {
        trash,
        error: error.message,
      }),
    ),
    Effect.forkIn(options.cleanupScope, { startImmediately: true, uninterruptible: true }),
  );
}, Effect.uninterruptible);

export const removeDetachedReviewWorktreeByPath = (
  worktreePath: string,
  options?: RemoveReviewWorktreeOptions,
) => removeVerifiedWorktree(worktreePath, options);

export const removeDetachedReviewWorktree = ({
  repoRoot,
  worktreePath,
  cleanupScope,
}: {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly cleanupScope?: Scope.Scope;
}) =>
  removeVerifiedWorktree(
    worktreePath,
    cleanupScope === undefined ? undefined : { cleanupScope },
    repoRoot,
  );

function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+|\.+$/g, "") || "_";
}

// Checkout attributes can select any configured filter, including external smudge commands.
const disabledCheckoutFilters = Effect.fn("ReviewWorktree.disabledCheckoutFilters")(function* (
  cwd: string,
) {
  const { stdout } = yield* runGit(cwd, ["config", "--null", "--name-only", "--list"]);
  const names = new Set(
    stdout.split("\0").filter((key) => /^filter\..+\.(smudge|process|required)$/is.test(key)),
  );
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(names.size) };
  let index = 0;
  for (const key of names) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = key.toLowerCase().endsWith(".required") ? "false" : "";
    index++;
  }
  return env;
});

export interface CreateDetachedReviewWorktreeInput {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly worktreesRoot: string;
  readonly projectSlug: string;
  readonly reviewId: string;
  readonly readOnly?: boolean;
}

export const createDetachedReviewWorktree = Effect.fn(
  "ReviewWorktree.createDetachedReviewWorktree",
)(function* ({
  repoRoot,
  commitSha,
  worktreesRoot,
  projectSlug,
  reviewId,
  readOnly = true,
}: CreateDetachedReviewWorktreeInput) {
  if (!commitShaPattern.test(commitSha)) {
    return yield* new ReviewWorktreeError({
      operation: "create",
      cause: new Error("Expected a lowercase 40-character commit SHA."),
    });
  }
  const reservePath = Effect.tryPromise({
    try: async () => {
      const root = NodePath.resolve(worktreesRoot);
      await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
      const parent = NodePath.join(await NodeFSP.realpath(root), safePathSegment(projectSlug));
      await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
      if (!(await NodeFSP.lstat(parent)).isDirectory()) {
        throw new Error("The project worktree directory must not be a symlink.");
      }
      const target = NodePath.join(parent, `review-${safePathSegment(reviewId)}`);
      await NodeFSP.mkdir(target, { mode: 0o700 });
      return target;
    },
    catch: (cause) => new ReviewWorktreeError({ operation: "reserve a path for", cause }),
  });
  return yield* Effect.acquireUseRelease(
    reservePath,
    (worktreePath) =>
      Effect.gen(function* () {
        yield* runGit(repoRoot, [
          ...checkoutConfig,
          "worktree",
          "add",
          "--detach",
          "--no-checkout",
          "--",
          worktreePath,
          commitSha,
        ]).pipe(Effect.uninterruptible);
        const filterEnv = yield* disabledCheckoutFilters(worktreePath);
        yield* runGit(
          worktreePath,
          [...checkoutConfig, "checkout", "--detach", "--force", commitSha],
          60_000,
          filterEnv,
        ).pipe(Effect.uninterruptible);
        if (readOnly) {
          yield* Effect.tryPromise({
            try: () => setTreeWritable(worktreePath, false),
            catch: (cause) =>
              new ReviewWorktreeError({ operation: "set read-only permissions on", cause }),
          }).pipe(Effect.uninterruptible);
        }
        return { worktreePath };
      }).pipe(Effect.mapError((cause) => new ReviewWorktreeError({ operation: "create", cause }))),
    (worktreePath, exit) =>
      Exit.isFailure(exit)
        ? Effect.tryPromise({
            try: () => NodeFSP.rmdir(worktreePath),
            catch: (cause) =>
              new ReviewWorktreeError({ operation: "release reserved path for", cause }),
          }).pipe(Effect.catch(() => removeDetachedReviewWorktree({ repoRoot, worktreePath })))
        : Effect.void,
  );
});
