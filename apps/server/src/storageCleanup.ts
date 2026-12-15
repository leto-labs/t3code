// oxlint-disable effecttsgo/node-builtin-import -- readdir withFileTypes returns Dirents, which Effect's readDirectory does not
import * as NodeFSP from "node:fs/promises";
import {
  CheckpointScopeId,
  GitCommandError,
  isDelegatedAppThread,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  StorageCleanupReportEntry,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  OrchestrationV2ThreadShell,
  ProjectId,
  ServerSettings,
  ServerSettingsError,
  WorktreeCleanupRules,
  StorageCleanupReport,
  TaskFolder,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { parse as parseYaml } from "yaml";

import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { providerThreadLogPath } from "./provider/EventNdjsonLogger.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/usageLimitRecovery.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "./vcs/GitVcsDriverCore.ts";
import { isLinkedWorktree, removeLinkedWorktree } from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isNetworkPath, isWslSharePath } from "@t3tools/shared/path";

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ adminDir: Schema.String, entry: StorageCleanupReportEntry })),
  ),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

const DAY_MS = 86_400_000;
const formatDays = (count: number | null) => (count === 1 ? "1 day" : `${count} days`);
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;
const LOCAL_CANONICAL_TRUNK_BRANCHES = ["main", "master", "w02-main", "leto"] as const;
const LOCAL_CANONICAL_TRUNK_SET = new Set<string>(LOCAL_CANONICAL_TRUNK_BRANCHES);
const STANDARD_IGNORED_CACHE_DIR_NAMES = new Set([
  "node_modules",
  "target",
  ".venv",
  "__pycache__",
  ".pytest_cache",
]);
const STANDARD_IGNORED_CACHE_DIR =
  /(^|\/)(?:node_modules|target|\.venv|__pycache__|\.pytest_cache)\/$/;

interface ParsedWorktreeEntry {
  readonly path: string;
  readonly headSha: string;
  readonly branch: string | null;
  readonly isMainWorktree: boolean;
}

type LocalMergeTarget =
  | {
      readonly kind: "branch";
      readonly cwd: string;
      readonly ref: string;
      readonly requireSideBranchMerge: boolean;
    }
  | {
      readonly kind: "worktree";
      readonly worktreePath: string;
      readonly expectedBranch: string | null;
      readonly requireSideBranchMerge: boolean;
    };

const IN_PROGRESS_GIT_OPERATIONS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer/todo",
  "sequencer/head",
  "BISECT_LOG",
  "BISECT_START",
] as const;

const withOrderedWorkspaceLeases = <A, E, R>(
  paths: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const unique = [...new Set(paths)].toSorted();
  return unique.reduceRight((inner, cwd) => withWorkspaceLease(cwd, inner), effect);
};

function parseWorktreeListPorcelainZ(stdout: string): ReadonlyArray<ParsedWorktreeEntry> {
  const entries: Array<ParsedWorktreeEntry> = [];
  let stanzaIndex = 0;
  let worktreePath: string | null = null;
  let headSha: string | null = null;
  let branch: string | null = null;
  let skip = false;
  const flush = () => {
    if (worktreePath !== null) {
      const isMainWorktree = stanzaIndex === 0;
      stanzaIndex++;
      if (
        !skip &&
        headSha !== null &&
        /^[0-9a-f]{40,64}$/i.test(headSha) &&
        !/^0+$/.test(headSha)
      ) {
        entries.push({ path: worktreePath, headSha, branch, isMainWorktree });
      }
    }
    worktreePath = null;
    headSha = null;
    branch = null;
    skip = false;
  };
  for (const record of stdout.split("\0")) {
    if (record === "") {
      flush();
      continue;
    }
    if (record === "bare" || record === "prunable" || record.startsWith("prunable ")) {
      skip = true;
    } else if (record.startsWith("worktree ")) {
      // Preserve exact path bytes (including trailing spaces) from NUL-delimited Git records.
      worktreePath = record.slice("worktree ".length);
    } else if (record.startsWith("HEAD ")) {
      headSha = record.slice("HEAD ".length).trim();
    } else if (record.startsWith("branch refs/heads/")) {
      branch = record.slice("branch refs/heads/".length);
    }
  }
  flush();
  return entries;
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
const WORKTREE_BYTES_ENTRY_LIMIT = 2_000_000;
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

function anyWorktreePolicy(
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean {
  return (
    predicate(resolveWorktreeCleanup(settings, null)) ||
    Object.keys(settings.projectSettingsOverrides).some((projectId) =>
      predicate(resolveWorktreeCleanup(settings, projectId as ProjectId)),
    )
  );
}

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every((projectId) =>
    Equal.equals(
      left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
    ),
  );
}

type LimitRecoverySettings = Pick<
  ServerSettings,
  "autoResumeLimitedThreads" | "snoozeLimitedThreads"
>;

export function storageCleanupThreadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now) &&
    !heldForLimitRecovery(thread, now, settings)
  );
}

// A run held for its usage-limit reset has its work still ahead of it, and a
// fresh worktree would otherwise look unchanged and be removed before it runs.
function heldForLimitRecovery(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  const recovery = thread.limitRecovery;
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume || (recovery.snooze === true && resetMs > now);
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) ||
    now - resetMs > MAX_OVERDUE_ARM_MS
  )
    return false;
  return settings.autoResumeLimitedThreads || (settings.snoozeLimitedThreads && resetMs > now);
}

/** PR metadata refreshes must not reset the inactivity clock. */
function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (current.lineage.relationshipToParent !== "subagent" &&
          current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

function worktreeSettlementChain(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
) {
  const chain = [thread];
  let current = thread;
  while (current.settledAt === null) {
    if (
      current.lineage.relationshipToParent !== "subagent" ||
      current.settledOverride === "active" ||
      current.pinnedAt != null
    )
      return [];
    const parent = byId.get(current.lineage.parentThreadId!);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Squash/rebase merges require the merged PR to name this exact head commit. */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
    /** T3 checked this pull request out onto the branch, under a fork-safe name. */
    readonly checkedOut?: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      ((pullRequest.headRef === worktree.branch || worktree.checkedOut === true) &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly runNow: Effect.Effect<StorageCleanupReport, ServerSettingsError>;
    readonly latestReport: Effect.Effect<StorageCleanupReport | null>;
    readonly reports: Stream.Stream<StorageCleanupReport | null>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/storageCleanup") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const orphanSizes = new Map<string, number | null>();

  const isWindows = yield* HostProcess.isWindows;
  const stripTrailingNewline = (value: string) => value.replace(isWindows ? /\r?\n$/ : /\n$/, "");
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      const nodeModules = path.join(root, "node_modules");
      const text = yield* fs.readFileString(path.join(nodeModules, ".modules.yaml"));
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const [store, virtual] = yield* Effect.all([
        fs.stat(manifest.storeDir),
        fs.stat(virtualStore),
      ]);
      return store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" = false,
      /** Relative paths of checkouts inspected and measured on their own; the walk skips them. */
      nestedCheckouts: ReadonlySet<string> = new Set(),
    ) {
      const root = yield* fs.realPath(worktreePath);
      const skipped = yield* sharedPnpmVirtualStore(root);
      const incomplete = { bytes: null, reason: "worktree could not be fully inspected" };
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const ownCheckouts = new Set(
        Array.from(nestedCheckouts, (checkout) => pathKey(path.join(root, checkout))),
      );
      const moduleStores: string[] = [];
      if (inspectRepositories === true && (yield* fs.exists(path.join(root, ".gitmodules")))) {
        const submodules = yield* git.execute({
          operation: "StorageCleanup.nestedRepositories",
          cwd: root,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
          appendTruncationMarker: true,
        });
        if (submodules.stdoutTruncated || submodules.stderrTruncated) return incomplete;
        for (const submodule of submodules.stdout.split("\0").filter(Boolean)) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* fs.lstat(gitPath)).type !== "File") return false;
          const contents = (yield* fs.readFileString(gitPath)).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`));
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [root];
      let entries = 1;
      let directories = 1;
      let bytes = 0;
      let bytesExceeded = false;
      const readDirectoriesOnly = (target: string) =>
        Effect.tryPromise({
          try: () => NodeFSP.readdir(target, { withFileTypes: true }),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(
          Effect.map((dirents) => ({
            target,
            bytes: 0,
            names: dirents.map((entry) => entry.name),
            children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
            directoriesOnly: true,
          })),
        );
      while (pending.length > 0) {
        const inspected = yield* Effect.forEach(
          pending.splice(-64),
          // Untraced: this runs once per entry, and a worktree can hold millions.
          Effect.fnUntraced(function* (target) {
            const empty = {
              target,
              bytes: 0,
              names: [],
              children: [],
              directoriesOnly: false,
              verifyParent: null as string | null,
            };
            const inStore = skipped !== null && (target === skipped || inside(skipped, target));
            if (inStore && !inspectRepositories) return empty;
            const stat = yield* fs.lstat(target);
            if (stat.type === "SymbolicLink") return empty;
            if (stat.type === "Directory") {
              if ((yield* fs.realPath(target)) !== target) return null;
              if (!inStore && !bytesExceeded) {
                const names = yield* fs.readDirectory(target);
                return { ...empty, names, children: names };
              }
              // Excluded from reclaimed bytes; only walk its directories for nested-repo safety.
              return { ...(yield* readDirectoriesOnly(target)), verifyParent: null };
            }
            if (bytesExceeded) return empty;
            // Removing a shared hardlink leaves its blocks allocated.
            if (stat.type !== "File" || Option.getOrElse(stat.nlink, () => 1n) !== 1n) return empty;
            const bytes = Option.match(stat.blocks, {
              onNone: () => Number(stat.size),
              onSome: (blocks) => Number(blocks * 512n),
            });
            return { ...empty, bytes, verifyParent: target === root ? null : path.dirname(target) };
          }),
          { concurrency: "unbounded" },
        );
        const parentsToVerify = new Set<string>();
        for (const result of inspected) {
          if (result === null) return incomplete;
          if (result.verifyParent !== null) parentsToVerify.add(result.verifyParent);
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (isNestedRepository(result.target, names))
              return { bytes: null, reason: "contains a nested Git repository" };
          }
          let children = result.children;
          if (!bytesExceeded) {
            bytes += result.bytes;
            entries += result.names.length;
            if (entries > WORKTREE_BYTES_ENTRY_LIMIT) {
              bytesExceeded = true;
              if (!inspectRepositories) return { bytes: null, reason: null };
            }
          }
          if (bytesExceeded) {
            if (!result.directoriesOnly && children.length > 0) {
              children = (yield* readDirectoriesOnly(result.target)).children;
            }
            directories += children.length;
            if (directories > WORKTREE_BYTES_ENTRY_LIMIT) return incomplete;
          }
          for (const name of children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return incomplete;
            if (ownCheckouts.size === 0 || !ownCheckouts.has(pathKey(child))) pending.push(child);
          }
        }
        // Re-verify each file batch's parent directory so concurrent symlink replacement cannot slip past lstat.
        for (const parent of parentsToVerify) {
          if ((yield* fs.realPath(parent)) !== parent) return incomplete;
        }
      }
      return { bytes: bytesExceeded ? null : bytes, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.orElseSucceed(() => ({ bytes: null, reason: "worktree could not be fully inspected" })),
  );
  // For walks under a workspace lease, which provider startup waits on, or repeated under one.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  // Large snapshots take seconds; use the reader worker instead of blocking the event loop.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
  ) {
    const contains = (projectPath: string) =>
      worktreePaths.some(
        (worktreePath) =>
          pathKey(projectPath) === pathKey(worktreePath) || inside(worktreePath, projectPath),
      );
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      // Touching a WSL share from Windows goes through WSL, and opens its install prompt once WSL is removed.
      if (isWslSharePath(project.workspaceRoot)) continue;
      const realPath = yield* fs
        .realPath(projectPath)
        .pipe(Effect.orElseSucceed(() => projectPath));
      if (contains(realPath)) return true;
    }
    return false;
  });

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
  ) {
    // Matches orchestration_v2_projection_threads_worktree_path_idx (migration 089).
    const rows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
          AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    const referenced = new Set<string>();
    for (const row of rows) {
      const resolved = path.resolve(row.worktreePath);
      referenced.add(pathKey(resolved));
      if (isWslSharePath(row.worktreePath)) continue;
      referenced.add(
        pathKey(yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved))),
      );
    }
    const referencedAncestors = new Set<string>();
    for (let ancestor of referenced) {
      while (roots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const resolvedProjects = yield* Effect.forEach(
      yield* Effect.filter(
        projects.filter((project) => !isWslSharePath(project.workspaceRoot)),
        (project) =>
          fs.exists(path.resolve(project.workspaceRoot)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (project) => {
        const resolved = path.resolve(project.workspaceRoot);
        return fs.realPath(resolved).pipe(
          Effect.orElseSucceed(() => resolved),
          Effect.map((realPath) => ({ resolved, realPath })),
        );
      },
    );
    const projectRoots = resolvedProjects.flatMap(({ resolved, realPath }) => [resolved, realPath]);
    const inProject = (target: string, managedRoot: string) =>
      projectRoots.some(
        (root) =>
          !inside(root, managedRoot) && (pathKey(root) === pathKey(target) || inside(root, target)),
      );
    // The scratch root is itself a project, so its folders skip the project check.
    const directories = Effect.fnUntraced(function* (parent: string, managedRoot: string | null) {
      const skipped = (target: string) => managedRoot !== null && inProject(target, managedRoot);
      if (skipped(parent)) return [];
      const result: string[] = [];
      for (const name of yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []))) {
        const target = path.join(parent, name);
        if (!inside(parent, target) || skipped(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if (pathKey(yield* fs.realPath(target)) !== pathKey(target)) return false;
          return (yield* fs.stat(target)).type === "Directory";
        }).pipe(Effect.orElseSucceed(() => false));
        if (directory) result.push(target);
      }
      return result;
    });
    const now = yield* Clock.currentTimeMillis;
    const reported = new Map<string, { path: string; reason: string }>();
    const report = Effect.fnUntraced(
      function* (worktreePath: string, scratch = false) {
        const key = pathKey(worktreePath);
        if (
          reported.has(key) ||
          referenced.has(key) ||
          referencedAncestors.has(key) ||
          projectRoots.some((root) => pathKey(root) === key || inside(worktreePath, root))
        )
          return;
        const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
        if (modified !== null && modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS) return;
        const gitPath = path.join(worktreePath, ".git");
        const linked = (yield* fs.exists(gitPath)) && (yield* isLinkedWorktree(worktreePath));
        reported.set(key, {
          path: worktreePath,
          reason: linked
            ? "No thread uses this worktree"
            : scratch
              ? "No thread uses this folder"
              : "No thread uses this folder, and it isn't a git worktree",
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    // Git runs with safe.bareRepository=explicit, so a project without a `.git` entry at its
    // root or any ancestor cannot list worktrees and only records not_a_repository failures.
    const gitRepositoryRoot = Effect.fnUntraced(function* (root: string) {
      let current = path.resolve(root);
      while (true) {
        if (yield* fs.exists(path.join(current, ".git")).pipe(Effect.orElseSucceed(() => false))) {
          return current;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    });
    // Linked worktrees can sit deeper inside a plain folder, like <repository>/replay/<n>. Ask
    // the projects' Git for them rather than walking folders that may hold large non-git trees.
    let registered: ReadonlyArray<string> | undefined;
    const nestedWorktrees = Effect.fnUntraced(function* (folder: string, managedRoot: string) {
      if (yield* fs.exists(path.join(folder, ".git"))) return [];
      if (registered === undefined) {
        const gitRoots = new Map<string, string>();
        for (const { realPath } of resolvedProjects) {
          const gitRoot = yield* gitRepositoryRoot(realPath);
          if (gitRoot === null) continue;
          const key = pathKey(gitRoot);
          if (!gitRoots.has(key)) gitRoots.set(key, realPath);
        }
        registered = (yield* Effect.forEach(gitRoots.values(), (root) =>
          git.listWorktreePaths(root).pipe(Effect.orElseSucceed((): string[] => [])),
        )).flat();
      }
      // Locked registrations outlive their directory, whose path may since hold something else.
      return yield* Effect.filter(
        registered.filter(
          (worktree) => inside(folder, worktree) && !inProject(worktree, managedRoot),
        ),
        (worktree) =>
          Effect.gen(function* () {
            if (pathKey(yield* fs.realPath(worktree)) !== pathKey(worktree)) return false;
            return yield* isLinkedWorktree(worktree);
          }).pipe(Effect.orElseSucceed(() => false)),
      );
    });
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if (yield* isLinkedWorktree(projectDirectory)) yield* report(projectDirectory);
            return;
          }
          for (const worktreePath of yield* directories(projectDirectory, root)) {
            const nested = yield* nestedWorktrees(worktreePath, root);
            for (const target of nested.length > 0 ? nested : [worktreePath]) yield* report(target);
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    if (scratchRoot !== null)
      for (const folder of yield* directories(scratchRoot, null)) yield* report(folder, true);

    // Discovery runs git probes, so the measurement budget starts after it.
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 30_000;
    // Give the first new folder a full walk so every sweep can make progress.
    let firstMeasurement = true;
    const refresh = trigger === "manual" ? [...orphanSizes] : [];
    for (const [key, { path }] of reported) {
      if (orphanSizes.has(key)) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (!firstMeasurement && remaining <= 0) break;
      const measured = yield* firstMeasurement
        ? measureWorktreeBounded(path).pipe(Effect.asSome)
        : measureWorktree(path).pipe(Effect.timeoutOption(remaining));
      firstMeasurement = false;
      if (Option.isSome(measured)) orphanSizes.set(key, measured.value.bytes);
    }
    for (const [key, bytes] of refresh) {
      const orphan = reported.get(key);
      if (orphan === undefined || bytes === null) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) break;
      const measured = yield* measureWorktree(orphan.path).pipe(Effect.timeoutOption(remaining));
      // A slow or failed refresh moves to the end too, so it cannot starve the next orphan.
      orphanSizes.delete(key);
      orphanSizes.set(key, Option.getOrUndefined(measured)?.bytes ?? bytes);
    }
    for (const [key, orphan] of reported) {
      entries.push({
        ...orphan,
        kind: "worktree",
        outcome: "kept",
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: orphanSizes.get(key) ?? null,
        files: null,
      });
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Use two small Git reads: statusDetailsLocal also diffs and counts for every worktree.
  // Task-folder checkouts pass undefined to accept any branch: no thread branch follows them,
  // and removal keeps branches. "detached" is a detached HEAD on no branch, which only a merged
  // pull request can hold: `mergedHead` is the commit one was found to hold.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null | undefined,
    mergedHead?: string,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const gitDirResult = yield* read(["rev-parse", "--absolute-git-dir"]);
    if (gitDirResult === null) return true;
    const gitDir = stripTrailingNewline(gitDirResult.stdout);
    if (gitDir === "") return true;
    const index = yield* read(["rev-parse", "--git-path", "index"]);
    if (index === null) return true;
    if (yield* fs.exists(`${path.resolve(cwd, stripTrailingNewline(index.stdout))}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    // A paused rebase, merge, cherry-pick, revert, sequencer, or bisect can hold progress or
    // MERGE_AUTOSTASH even while HEAD remains attached and git status is clean.
    // Check worktree-local markers directly inside --absolute-git-dir so newlines in paths stay intact.
    for (const marker of IN_PROGRESS_GIT_OPERATIONS) {
      if (yield* fs.exists(path.join(gitDir, marker))) return true;
    }
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      if (unreachable === null) return true;
      // The first commit listed is HEAD itself: a reachable HEAD has no unreachable ancestor.
      const detachedHead = unreachable.stdout.trim();
      return detachedHead !== "" && detachedHead !== mergedHead && "detached";
    }
    const ref = trimAsciiWhitespace(head.stdout);
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
    return branch !== undefined && name !== branch;
  });

  // Nothing watches an idle worktree, so its threads still record the branch it left.
  // Record the checked-out one so the next sweep can apply the rules to it.
  const followBranch = Effect.fn("StorageCleanup.followBranch")(
    function* (worktreePath: string) {
      const cwd = yield* fs.realPath(worktreePath);
      yield* reconcileBranch({ cwd, refName: yield* gitWorkflow.currentBranch(cwd) });
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", { cwd: worktreePath, cause }),
        ),
      ),
  );

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{
      readonly tag: string;
      readonly mode: string;
      readonly id: string;
      readonly file: string;
    }> = [];
    let overflow = false;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null || !hiddenTag.test(match[1]!) || match[2] === "160000") return;
            if (flagged.length < 10_000)
              flagged.push({ tag: match[1]!, mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = true;
          }),
      },
    });
    if (overflow) return "hidden tracked files exceed the inspection limit";
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const trackFileMode =
      flagged.length > 0 &&
      (yield* inspect([
        "config",
        "--type=bool",
        "--default=true",
        "core.fileMode",
      ])).stdout.trim() === "true";
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () =>
              fs
                .stat(file)
                .pipe(Effect.map((info) => ({ ...entry, type: info.type, fileMode: info.mode }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed({ ...entry, type: "Missing" as const }),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry.type === "Missing") {
        // Sparse checkouts omit skip-worktree (`S`) files; missing assume-unchanged files are deletions.
        if (entry.tag === "S") continue;
        return reason(entry.file);
      }
      if (entry.type === "File") {
        if (
          entry.mode !== "120000" &&
          trackFileMode &&
          "fileMode" in entry &&
          typeof entry.fileMode === "number" &&
          ((entry.fileMode & 0o100) !== 0) !== (entry.mode === "100755")
        )
          return reason(entry.file);
        (entry.mode === "120000" ? linkFiles : files).push(entry);
      } else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
    /** Paths of checkouts inspected on their own; a gitlink there may differ only on disk. */
    nestedCheckouts: ReadonlySet<string> = new Set(),
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=normal",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      if (record[0] === " " && nestedCheckouts.has(record.slice(3))) continue;
      count++;
      if (/^[RC]|^.[RC]/.test(record)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd);
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const escapeGitGlob = (value: string) => value.replace(/[*?[\]\\]/g, "\\$&");
    const ignoredDotEnvInside = Effect.fnUntraced(function* (relativeDir: string) {
      const escaped = escapeGitGlob(relativeDir.endsWith("/") ? relativeDir : `${relativeDir}/`);
      const envFiles = yield* git
        .execute({
          operation: "StorageCleanup.ignoredCacheEnvCheck",
          cwd,
          args: [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
            `:(glob)${escaped}.env*`,
            `:(glob)${escaped}.env*/**`,
            `:(glob)${escaped}**/.env*`,
            `:(glob)${escaped}**/.env*/**`,
          ],
          maxOutputBytes: 64 * 1024,
          appendTruncationMarker: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (envFiles === null || envFiles.stdoutTruncated) return relativeDir;
      const match = envFiles.stdout.split("\0").find((name) => name !== "");
      return match ?? null;
    });
    // Git collapses an untracked parent directory that contains only ignored cache subdirs (e.g.
    // `pkg/` holding only `pkg/__pycache__/`). Inspect bounded directory wrappers fail-closed,
    // and still protect ignored `.env*` secrets placed inside cache-named directories.
    const blockingIgnoredEntry = Effect.fnUntraced(function* (entry: string) {
      if (STANDARD_IGNORED_CACHE_DIR.test(entry)) {
        return yield* ignoredDotEnvInside(entry);
      }
      if (!entry.endsWith("/")) return entry;
      const pending = [path.join(cwd, entry)];
      let inspected = 0;
      while (pending.length > 0) {
        if (++inspected > 64) return entry;
        const dir = pending.pop()!;
        const stat = yield* fs.lstat(dir).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type !== "Directory") return entry;
        const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => null));
        if (names === null || names.length === 0) return entry;
        for (const name of names) {
          const child = path.join(dir, name);
          const childStat = yield* fs.lstat(child).pipe(Effect.orElseSucceed(() => null));
          if (childStat === null || childStat.type !== "Directory") return entry;
          if (!STANDARD_IGNORED_CACHE_DIR_NAMES.has(name)) {
            pending.push(child);
          }
        }
      }
      return yield* ignoredDotEnvInside(entry);
    });
    const file = yield* Effect.scoped(
      Effect.gen(function* () {
        const found = yield* Deferred.make<string | null, GitCommandError>();
        const fiber = yield* git
          .execute({
            operation: "StorageCleanup.ignoredFiles",
            cwd,
            args: [
              "-c",
              "core.quotePath=false",
              "ls-files",
              "--others",
              "--ignored",
              "--exclude-standard",
              "--directory",
            ],
            maxOutputBytes: 64 * 1024,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            progress: {
              onStdoutLine: (line) => {
                const entry = line.startsWith('"') ? unquoteGitPatchPath(line) : line;
                if (entry === "") return Effect.void;
                return blockingIgnoredEntry(entry).pipe(
                  Effect.flatMap((blocked) =>
                    blocked === null
                      ? Effect.void
                      : Deferred.succeed(found, blocked).pipe(Effect.asVoid),
                  ),
                );
              },
            },
          })
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Deferred.succeed(found, null)
                : Deferred.failCause(found, exit.cause),
            ),
            Effect.forkScoped,
          );
        const firstIgnored = yield* Deferred.await(found);
        yield* Fiber.interrupt(fiber);
        return firstIgnored;
      }),
    );
    return file === null ? null : `has ignored files (${file})`;
  });

  // Git removes a worktree whose nested checkout's gitlink is gone only with force. Force only
  // then: status cannot see files inside any other gitlink directory.
  const nestedGitlinksOnly = Effect.fn("StorageCleanup.nestedGitlinksOnly")(function* (
    cwd: string,
    nestedCheckouts: ReadonlySet<string>,
  ) {
    if (nestedCheckouts.size === 0) return false;
    const index = yield* git.execute({
      operation: "StorageCleanup.nestedGitlinks",
      cwd,
      args: ["ls-files", "--stage", "-z"],
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    });
    if (index.stdoutTruncated) return false;
    let nested = false;
    for (const entry of index.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const file = entry.slice(entry.indexOf("\t") + 1);
      if (nestedCheckouts.has(file)) nested = true;
      else if (yield* fs.exists(path.join(cwd, file))) return false;
    }
    return nested;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (cwd: string, rules: WorktreeCleanupRules) {
      const inspect = (args: string[], maxOutputBytes = 64 * 1024) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes,
          appendTruncationMarker: true,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      if (!stored && !(yield* fs.exists(path.join(cwd, ".gitmodules"))))
        return { force: false, reason: null };
      const populated = yield* inspect([
        "submodule",
        "foreach",
        "--recursive",
        "--quiet",
        'printf "%s\\0" "$toplevel/$sm_path"',
      ]);
      if (populated.stdoutTruncated || populated.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const paths = populated.stdout.split("\0").filter(Boolean);
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
      while (pending.length > 0) {
        const directory = pending.pop()!;
        if (!(yield* fs.exists(directory))) continue;
        const canonical = yield* fs.realPath(directory);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        if (visited.size > 10_000)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        if ((yield* fs.stat(directory)).type !== "Directory")
          return { force: false, reason: "submodule repository could not be inspected" };
        if (yield* fs.exists(path.join(directory, "HEAD"))) {
          for (const marker of IN_PROGRESS_GIT_OPERATIONS) {
            if (yield* fs.exists(path.join(directory, marker))) {
              return { force: false, reason: "submodule has a Git operation in progress" };
            }
          }
          const unpushed = yield* inspect([
            "--git-dir",
            directory,
            "--work-tree",
            cwd,
            "rev-list",
            "--max-count=1",
            "HEAD",
            // Checkpoint refs hold workspace snapshots, not commits a user could lose.
            "--exclude=refs/t3/*",
            "--all",
            "--reflog",
            "--not",
            "--remotes",
          ]);
          if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          if (unpushed.stdout.trim() !== "")
            return { force: false, reason: "submodule has commits not on a remote-tracking ref" };
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const smGitDirResult = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (smGitDirResult.stdoutTruncated || smGitDirResult.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        const smGitDir = stripTrailingNewline(smGitDirResult.stdout);
        if (smGitDir === "")
          return { force: false, reason: "submodule repository could not be inspected" };
        for (const marker of IN_PROGRESS_GIT_OPERATIONS) {
          if (yield* fs.exists(path.join(smGitDir, marker)))
            return { force: false, reason: "submodule has a Git operation in progress" };
        }
        const changes = yield* localChangesReason(submodule, rules);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (force && rules.worktreeKeepWhen !== "tracked-changes") {
        const root = yield* fs.realPath(cwd);
        // Git status and foreach omit files inside deinitialized gitlink directories.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const repository of [root, ...paths]) {
          const index = yield* inspect(
            ["-C", repository, "ls-files", "--stage", "-z"],
            16 * 1024 * 1024,
          );
          if (index.stdoutTruncated || index.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const entry of index.stdout.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const submodule = path.resolve(repository, entry.slice(entry.indexOf("\t") + 1));
            if (!inside(root, submodule))
              return { force: false, reason: "submodules could not be inspected" };
            if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
              unchecked.push(submodule);
          }
        }
        let inspected = unchecked.length;
        while (unchecked.length > 0) {
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          const target = unchecked.pop()!;
          if (
            (yield* fs.realPath(target)) !== path.resolve(target) ||
            (yield* fs.stat(target)).type !== "Directory"
          )
            return { force: false, reason: "submodule has local files" };
          if (path.basename(target) === "node_modules") {
            if (rules.worktreeKeepWhen !== "any-local-files") continue;
            const envPending = [target];
            while (envPending.length > 0) {
              const dir = envPending.pop()!;
              const names = yield* fs.readDirectory(dir);
              inspected += names.length;
              if (inspected > 10_000)
                return { force: false, reason: "submodule inspection exceeded the limit" };
              for (const name of names) {
                if (name.startsWith(".env"))
                  return { force: false, reason: "submodule has local files" };
                const childPath = path.join(dir, name);
                if ((yield* fs.lstat(childPath)).type === "Directory") envPending.push(childPath);
              }
            }
            continue;
          }
          const names = yield* fs.readDirectory(target);
          inspected += names.length;
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const name of names) unchecked.push(path.join(target, name));
        }
      }
      return { force, reason: null };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    cwd: string,
    args: string[],
    command: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: 300_000,
      appendTruncationMarker: true,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command,
        cwd,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      });
  });

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is written down here and retried until it is gone.
  const leftoversPath = path.join(config.stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (
    leftovers: ReadonlyArray<{
      readonly adminDir: string;
      readonly entry: StorageCleanupReportEntry;
    }>,
  ) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    });
    return gitDir.stdout.trim();
  });
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (adminDir: string, entry: StorageCleanupReportEntry) {
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { adminDir, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* (adminDir: string) {
    // Pruning by hand frees the name, and a worktree recreated since may have taken it.
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trim())),
      Effect.option,
    );
    if (Option.isSome(gitFile) && (yield* fs.exists(gitFile.value))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile.value));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return false;
    }
    yield* fs.remove(adminDir, { recursive: true });
    return true;
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) continue;
      const failure = yield* removeLeftover(adminDir).pipe(
        Effect.map((removed) => {
          if (removed)
            entries.push({
              ...entry,
              outcome: "removed",
              reason: "Deleted git metadata an earlier cleanup left behind",
            });
          return null;
        }),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failure === null) continue;
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "failed",
        reason: `Git metadata at ${adminDir} could not be deleted: ${cleanupFailureReason(failure)}`,
      });
      yield* Effect.logWarning("storage cleanup failed for leftover git metadata", {
        threadId: entry.threadId,
        error: failure,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
    trigger: StorageCleanupReport["trigger"],
  ) {
    if (!anyWorktreePolicy(serverSettings, worktreeCleanupEnabled))
      return { waiting: false, kept: [] };
    let waiting = false;
    const kept: string[] = [];
    const roots: Array<string> = [];
    // A git worktree's dev home is seeded from real data, so its threads and any
    // copied settings can point at the developer's real worktrees.
    const isWorktreeDevHome =
      (yield* resolveWorktreeT3Home(config.baseDir)) === path.resolve(config.baseDir);
    for (const directory of isWorktreeDevHome
      ? [config.worktreesDir]
      : managedWorktreesDirectories(
          serverSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        )) {
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path)) roots.push(root);
    }
    const scratchRoot = yield* fs
      .realPath(scratchFolderRoot(config.baseDir, path))
      .pipe(Effect.orElseSucceed(() => null));
    // Nothing can bring a scratch folder's files back, so these hold whatever the retention says.
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
    ) {
      const realParent = yield* fs.realPath(path.dirname(folder));
      if ((yield* fs.realPath(folder)) !== path.join(realParent, path.basename(folder)))
        return "folder is a symbolic link";
      // Every file here is untracked, and only "tracked-changes" lets cleanup delete those.
      if (rules.worktreeKeepWhen !== "tracked-changes") {
        const file = (yield* fs.readDirectory(folder)).find((name) => name !== "node_modules");
        if (file !== undefined) return `has local files (${file})`;
      }
      // Each run of a scheduled task works on what its earlier runs left in the folder.
      const scheduled = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM scheduled_tasks
        WHERE enabled = 1 AND thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      if (scheduled.some((task) => threadIds.includes(task.threadId)))
        return "thread has a scheduled task";
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const linked = yield* isLinkedWorktree(worktreePath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The project checkout passed the rule at `projectHead`; any other checkout's commits must
    // be on a remote or on its repository's own branch, or removing it loses them.
    const unshippedReason = Effect.fn("StorageCleanup.unshippedReason")(function* (
      taskFolder: TaskFolder,
      checkout: { readonly worktreePath: string; readonly repositoryPath: string },
      projectHead: string,
    ) {
      const checkoutHead = (yield* git.resolveCommit({
        cwd: checkout.worktreePath,
        revision: "HEAD",
      })).commitSha;
      if (checkout.worktreePath === taskFolder.projectPath)
        return checkoutHead === projectHead ? null : "commit changed since check";
      const pushed = yield* git.execute({
        operation: "StorageCleanup.checkoutPushed",
        cwd: checkout.worktreePath,
        args: [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)",
          "--contains",
          checkoutHead,
          "refs/remotes",
        ],
      });
      if (pushed.stdout.trim() !== "") return null;
      const merged = yield* git.execute({
        operation: "StorageCleanup.checkoutMerged",
        cwd: checkout.repositoryPath,
        args: ["merge-base", "--is-ancestor", checkoutHead, "HEAD"],
        allowNonZeroExit: true,
      });
      return merged.exitCode === 0 ? null : "has commits that are not merged or pushed";
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        phase: "teardown" | "remove",
        rules: WorktreeCleanupRules,
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
        /** Under the merge and unchanged rules, why this checkout's commits would be lost. */
        unshippedReason: Effect.Effect<string | null, GitCommandError>,
        nestedCheckouts: ReadonlySet<string> = new Set(),
        mergedHead?: string,
      ) {
        const reason =
          (yield* worktreePathReason(checkoutPath)) ??
          ((yield* branchChanged(checkoutPath, undefined, mergedHead))
            ? "repository or branch changed"
            : null) ??
          (yield* localChangesReason(checkoutPath, rules, nestedCheckouts)) ??
          (yield* unshippedReason);
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        const { bytes, reason: measureReason } = yield* measureWorktreeBounded(
          checkoutPath,
          true,
          phase === "teardown" ? nestedCheckouts : undefined,
        );
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        // Measuring takes time, and what follows deletes ignored files under these rules.
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const submodules = yield* submoduleRemoval(checkoutPath, rules);
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        const force =
          submodules.force || (yield* nestedGitlinksOnly(checkoutPath, nestedCheckouts));
        if (phase === "remove" && rules.worktreeKeepWhen === "tracked-changes" && !force)
          yield* cleanupGit(checkoutPath, ["clean", "-ffdx", "-q"], "git clean");
        return {
          keep: force ? yield* localChangesReason(checkoutPath, rules, nestedCheckouts) : null,
          force,
          bytes,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({ keep: cleanupFailureReason(error), force: false, bytes: null }),
      ),
    );
    // Threads may store one checkout through different symlinked spellings; compare real paths.
    // Keys are only compared, never opened, so they take pathKey's Windows case folding.
    const canonicalPaths = new Map<string, string>();
    const canonical = Effect.fnUntraced(function* (target: string) {
      if (isWslSharePath(target)) return pathKey(target);
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
      const key = pathKey(realPath);
      canonicalPaths.set(resolved, key);
      return key;
    });
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
    // A deleted thread without a branch owns only a scratch folder; any other path is not its own.
    const deletedThreads = yield* Effect.filter(
      yield* Effect.forEach(deletedRows, (row) =>
        decodeCleanupThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
        ),
      ),
      (thread) =>
        thread.worktreePath === null
          ? Effect.succeed(false)
          : thread.branch !== null
            ? Effect.succeed(true)
            : canonical(thread.worktreePath).pipe(
                Effect.map(
                  (key) =>
                    scratchRoot !== null && pathKey(path.dirname(key)) === pathKey(scratchRoot),
                ),
              ),
    );
    const snapshot = yield* readThreads();
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const repositoryRemotes = new Map<
      string,
      { readonly remoteNames: ReadonlyArray<string>; readonly primaryRemote: string | null }
    >();
    const defaultTargets = new Map<
      string,
      { readonly remote: string; readonly branch: string } | null
    >();
    const commonDirCache = new Map<string, string | null>();
    const checkoutRootCache = new Map<string, string | null>();
    const localBranchCommitCache = new Map<string, string | null>();
    const localTrunkCache = new Map<
      string,
      ReadonlyArray<{
        readonly ref: string;
        readonly branch: string;
        readonly commitSha: string;
        readonly isProjectHead: boolean;
        readonly isCanonicalTrunk: boolean;
      }>
    >();
    const repoWorktreeListCache = new Map<string, ReadonlyArray<ParsedWorktreeEntry>>();
    const firstParentSpineCache = new Map<
      string,
      { readonly commits: ReadonlySet<string>; readonly reachedRoot: boolean } | null
    >();
    const resolveCommonDir = Effect.fnUntraced(function* (cwd: string, bypassCache = false) {
      const resolved = path.resolve(cwd);
      if (!bypassCache && commonDirCache.has(resolved)) return commonDirCache.get(resolved) ?? null;
      const result = yield* git
        .execute({
          operation: "StorageCleanup.resolveCommonDir",
          cwd: resolved,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result === null || result.exitCode !== 0) {
        if (!bypassCache) commonDirCache.set(resolved, null);
        return null;
      }
      const raw = stripTrailingNewline(result.stdout);
      const real = yield* fs.realPath(raw).pipe(Effect.orElseSucceed(() => path.resolve(raw)));
      const key = pathKey(real);
      if (!bypassCache) commonDirCache.set(resolved, key);
      return key;
    });
    const resolveCheckoutRoot = Effect.fnUntraced(function* (cwd: string) {
      const resolved = path.resolve(cwd);
      if (checkoutRootCache.has(resolved)) return checkoutRootCache.get(resolved) ?? null;
      const result = yield* git
        .execute({
          operation: "StorageCleanup.resolveCheckoutRoot",
          cwd: resolved,
          args: ["rev-parse", "--show-toplevel"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const raw =
        result !== null && result.exitCode === 0 ? stripTrailingNewline(result.stdout) : "";
      const root =
        raw !== ""
          ? yield* fs.realPath(raw).pipe(Effect.orElseSucceed(() => path.resolve(raw)))
          : null;
      checkoutRootCache.set(resolved, root);
      return root;
    });
    const resolveLocalBranchCommit = Effect.fnUntraced(function* (
      repositoryCwd: string,
      branchName: string,
      bypassCache = false,
    ) {
      const cacheKey = `${repositoryCwd}\0${branchName}`;
      if (!bypassCache && localBranchCommitCache.has(cacheKey)) {
        return localBranchCommitCache.get(cacheKey) ?? null;
      }
      const resolved = yield* git
        .execute({
          operation: "StorageCleanup.resolveLocalBranchCommit",
          cwd: repositoryCwd,
          args: ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}^{commit}`],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const sha = resolved !== null && resolved.exitCode === 0 ? resolved.stdout.trim() : null;
      if (!bypassCache) localBranchCommitCache.set(cacheKey, sha);
      return sha;
    });
    const resolveLocalCanonicalTrunks = Effect.fnUntraced(function* (
      repositoryCwd: string,
      configuredDefaultBranch: string | null,
      remoteConfigured: boolean,
    ) {
      const cacheKey = `${repositoryCwd}\0${configuredDefaultBranch ?? ""}\0${remoteConfigured ? "1" : "0"}`;
      const cached = localTrunkCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const entries: Array<{
        readonly ref: string;
        readonly branch: string;
        readonly commitSha: string;
        readonly isProjectHead: boolean;
        readonly isCanonicalTrunk: boolean;
      }> = [];
      const seen = new Set<string>();
      const addBranch = Effect.fnUntraced(function* (
        branchName: string,
        isProjectHead: boolean,
        isCanonicalTrunk: boolean,
      ) {
        const ref = `refs/heads/${branchName}`;
        if (seen.has(ref)) return;
        const commitSha = yield* resolveLocalBranchCommit(repositoryCwd, branchName);
        if (commitSha === null) return;
        seen.add(ref);
        entries.push({ ref, branch: branchName, commitSha, isProjectHead, isCanonicalTrunk });
      });
      const projectHead = yield* git
        .execute({
          operation: "StorageCleanup.resolveProjectBranch",
          cwd: repositoryCwd,
          args: ["symbolic-ref", "--quiet", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const projectBranch =
        projectHead !== null &&
        projectHead.exitCode === 0 &&
        projectHead.stdout.trim().startsWith("refs/heads/")
          ? projectHead.stdout.trim().slice("refs/heads/".length)
          : null;
      const existingCanonicalNames: Array<string> = [];
      for (const candidate of LOCAL_CANONICAL_TRUNK_BRANCHES) {
        if ((yield* resolveLocalBranchCommit(repositoryCwd, candidate)) !== null) {
          existingCanonicalNames.push(candidate);
        }
      }
      if (projectBranch !== null) {
        // Avoid treating an arbitrary experiment branch or unverified local main as canonical trunk.
        const projectBranchIsCanonical =
          (configuredDefaultBranch !== null && projectBranch === configuredDefaultBranch) ||
          (LOCAL_CANONICAL_TRUNK_SET.has(projectBranch) &&
            (!remoteConfigured ||
              (configuredDefaultBranch !== null &&
                LOCAL_CANONICAL_TRUNK_SET.has(configuredDefaultBranch)))) ||
          (!remoteConfigured && existingCanonicalNames.length === 0);
        yield* addBranch(projectBranch, true, projectBranchIsCanonical);
      }
      if (configuredDefaultBranch !== null && configuredDefaultBranch !== "") {
        yield* addBranch(configuredDefaultBranch, false, true);
      }
      if (
        !remoteConfigured ||
        (configuredDefaultBranch !== null && LOCAL_CANONICAL_TRUNK_SET.has(configuredDefaultBranch))
      ) {
        for (const candidate of existingCanonicalNames) {
          yield* addBranch(candidate, false, true);
        }
      }
      localTrunkCache.set(cacheKey, entries);
      return entries;
    });
    const listRepoWorktrees = Effect.fnUntraced(function* (
      repositoryCwd: string,
      commonDirKey: string,
    ) {
      const cached = repoWorktreeListCache.get(commonDirKey);
      if (cached !== undefined) return cached;
      let listed = yield* git
        .execute({
          operation: "StorageCleanup.listWorktreesPorcelain",
          cwd: repositoryCwd,
          args: ["worktree", "list", "--porcelain", "-z"],
          allowNonZeroExit: true,
          maxOutputBytes: 4 * 1024 * 1024,
          appendTruncationMarker: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (listed === null || listed.exitCode !== 0) {
        const lineListed = yield* git
          .execute({
            operation: "StorageCleanup.listWorktreesPorcelain",
            cwd: repositoryCwd,
            args: ["worktree", "list", "--porcelain"],
            allowNonZeroExit: true,
            maxOutputBytes: 4 * 1024 * 1024,
            appendTruncationMarker: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        listed =
          lineListed === null
            ? null
            : { ...lineListed, stdout: lineListed.stdout.replace(/\r?\n/g, "\0") };
      }
      const parsed =
        listed !== null && listed.exitCode === 0 && !listed.stdoutTruncated
          ? parseWorktreeListPorcelainZ(listed.stdout)
          : [];
      repoWorktreeListCache.set(commonDirKey, parsed);
      return parsed;
    });
    const branchesContainingCommit = Effect.fnUntraced(function* (
      repositoryCwd: string,
      commitSha: string,
    ) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchesContaining",
          cwd: repositoryCwd,
          args: ["for-each-ref", "--contains", commitSha, "--format=%(refname)", "refs/heads/"],
          allowNonZeroExit: true,
          maxOutputBytes: 4 * 1024 * 1024,
          appendTruncationMarker: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result === null || result.exitCode !== 0 || result.stdoutTruncated) return null;
      const branches = new Set<string>();
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line.startsWith("refs/heads/")) {
          branches.add(line.slice("refs/heads/".length));
        }
      }
      return branches;
    });
    const worktreeStartCommit = Effect.fnUntraced(function* (cwd: string) {
      const logPathResult = yield* git
        .execute({
          operation: "StorageCleanup.worktreeStartCommit",
          cwd,
          args: ["rev-parse", "--git-path", "logs/HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (logPathResult === null || logPathResult.exitCode !== 0) return null;
      const rawLogPath = stripTrailingNewline(logPathResult.stdout);
      if (rawLogPath === "") return null;
      const logPath = path.resolve(cwd, rawLogPath);
      const headChunk = yield* Effect.scoped(
        fs.open(logPath, { flag: "r" }).pipe(
          Effect.flatMap((file) => {
            const buffer = new Uint8Array(512);
            return file
              .read(buffer)
              .pipe(
                Effect.map((bytes) => new TextDecoder().decode(buffer.subarray(0, Number(bytes)))),
              );
          }),
        ),
      ).pipe(Effect.orElseSucceed(() => null));
      if (headChunk === null) return null;
      const firstLine = headChunk.split(/\r?\n/, 1)[0] ?? "";
      const match = /^0{40,64} ([0-9a-f]{40,64}) /i.exec(firstLine);
      return match?.[1] ?? null;
    });
    const isCommitAncestor = Effect.fnUntraced(function* (
      cwd: string,
      ancestorSha: string,
      descendantSha: string,
    ) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.integratedBranch",
          cwd,
          args: ["merge-base", "--is-ancestor", ancestorSha, descendantSha],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      return result !== null && result.exitCode === 0;
    });
    // Proves `commitSha` entered `targetSha` via a non-first merge parent rather than `targetSha`
    // simply being branched off `commitSha` (which keeps `commitSha` on `targetSha`'s first-parent spine).
    const isSideBranchMerge = Effect.fnUntraced(function* (
      cwd: string,
      commitSha: string,
      targetSha: string,
    ) {
      if (commitSha === targetSha) return false;
      const walk = yield* git
        .execute({
          operation: "StorageCleanup.sideBranchMerge",
          cwd,
          args: ["rev-list", "--first-parent", "--parents", `${commitSha}..${targetSha}`],
          allowNonZeroExit: true,
          maxOutputBytes: 1024 * 1024,
          appendTruncationMarker: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (walk === null || walk.exitCode !== 0 || walk.stdoutTruncated) return false;
      for (const line of walk.stdout.split(/\r?\n/)) {
        if (line === "") continue;
        const parts = line.split(" ");
        if (parts[1] === commitSha) return false;
      }
      return true;
    });
    const mergeLeasePaths = Effect.fnUntraced(function* (
      worktreePath: string,
      localMergeTarget: LocalMergeTarget | null,
    ) {
      const worktreeRealPath = yield* fs
        .realPath(worktreePath)
        .pipe(Effect.orElseSucceed(() => worktreePath));
      const leasePaths = [worktreePath, worktreeRealPath];
      if (localMergeTarget !== null) {
        const targetRawPath = path.resolve(
          localMergeTarget.kind === "branch" ? localMergeTarget.cwd : localMergeTarget.worktreePath,
        );
        const targetCheckoutRoot = yield* resolveCheckoutRoot(targetRawPath);
        const targetRealPath = yield* fs
          .realPath(targetRawPath)
          .pipe(Effect.orElseSucceed(() => targetRawPath));
        leasePaths.push(targetRawPath, targetRealPath);
        if (targetCheckoutRoot !== null) leasePaths.push(targetCheckoutRoot);
      }
      return leasePaths;
    });
    // Recheck identity, checkout state and ancestry under the ordered source and target leases.
    const localMergeStillValid = Effect.fnUntraced(function* (
      worktreePath: string,
      sourceCommitSha: string,
      localMergeTarget: LocalMergeTarget,
    ) {
      const targetRepoCwd =
        localMergeTarget.kind === "branch" ? localMergeTarget.cwd : localMergeTarget.worktreePath;
      const liveWorktreeCommonDir = yield* resolveCommonDir(worktreePath, true);
      const liveTargetCommonDir = yield* resolveCommonDir(targetRepoCwd, true);
      let latestTargetSha: string | null = null;
      if (
        liveWorktreeCommonDir !== null &&
        liveTargetCommonDir !== null &&
        liveWorktreeCommonDir === liveTargetCommonDir
      ) {
        if (localMergeTarget.kind === "branch") {
          const branchName = localMergeTarget.ref.startsWith("refs/heads/")
            ? localMergeTarget.ref.slice("refs/heads/".length)
            : localMergeTarget.ref;
          latestTargetSha = yield* resolveLocalBranchCommit(localMergeTarget.cwd, branchName, true);
        } else {
          const targetHead = yield* git
            .execute({
              operation: "StorageCleanup.revalidateMergeTarget",
              cwd: localMergeTarget.worktreePath,
              args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
          const targetRef = yield* git
            .execute({
              operation: "StorageCleanup.revalidateMergeTargetBranch",
              cwd: localMergeTarget.worktreePath,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
          const branchMatches =
            localMergeTarget.expectedBranch === null
              ? targetRef !== null && targetRef.exitCode === 1
              : targetRef !== null &&
                targetRef.exitCode === 0 &&
                targetRef.stdout.trim() === `refs/heads/${localMergeTarget.expectedBranch}`;
          if (branchMatches && targetHead !== null && targetHead.exitCode === 0) {
            latestTargetSha = targetHead.stdout.trim();
          }
        }
      }
      return (
        latestTargetSha !== null &&
        (yield* isCommitAncestor(worktreePath, sourceCommitSha, latestTargetSha)) &&
        (!localMergeTarget.requireSideBranchMerge ||
          (yield* isSideBranchMerge(worktreePath, sourceCommitSha, latestTargetSha)))
      );
    });
    const isSideBranchMergeCached = Effect.fnUntraced(function* (
      repositoryCwd: string,
      commonDirKey: string,
      commitSha: string,
      targetSha: string,
      fallbackBudget: { count: number },
    ) {
      if (commitSha === targetSha) return false;
      const cacheKey = `${commonDirKey}\0${targetSha}`;
      let spine = firstParentSpineCache.get(cacheKey);
      if (spine === undefined) {
        const walk = yield* git
          .execute({
            operation: "StorageCleanup.firstParentSpine",
            cwd: repositoryCwd,
            args: ["rev-list", "--first-parent", "--max-count=256", "--parents", targetSha],
            allowNonZeroExit: true,
            maxOutputBytes: 512 * 1024,
            appendTruncationMarker: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (walk === null || walk.exitCode !== 0 || walk.stdoutTruncated) {
          spine = null;
        } else {
          const lines = walk.stdout.split(/\r?\n/).filter(Boolean);
          const commits = new Set<string>();
          for (const line of lines) {
            const parts = line.split(" ");
            if (parts[0] !== undefined) commits.add(parts[0]);
            if (parts[1] !== undefined) commits.add(parts[1]);
          }
          const lastLine = lines.at(-1);
          const reachedRoot =
            lines.length < 256 && (lastLine === undefined || lastLine.split(" ").length === 1);
          spine = { commits, reachedRoot };
        }
        firstParentSpineCache.set(cacheKey, spine);
      }
      if (spine !== null) {
        if (spine.commits.has(commitSha)) return false;
        if (spine.reachedRoot) return true;
      }
      if (++fallbackBudget.count > 16) return false;
      return yield* isSideBranchMerge(repositoryCwd, commitSha, targetSha);
    });
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
    ) {
      const targets = [path.resolve(target), yield* canonical(target)];
      return worktreePaths.some((worktree) =>
        targets.some((cwd) => pathKey(cwd) === pathKey(worktree) || inside(worktree, cwd)),
      );
    });
    const hasTerminal = Effect.fnUntraced(function* (worktreePaths: ReadonlyArray<string>) {
      for (const terminal of yield* terminals.listMetadata) {
        if (terminal.status !== "starting" && terminal.status !== "running") continue;
        if (
          (terminal.worktreePath !== null &&
            (yield* occupies(worktreePaths, terminal.worktreePath))) ||
          (yield* occupies(worktreePaths, terminal.cwd))
        )
          return true;
      }
      return false;
    });
    const liveThreads = snapshot.threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(liveThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
    const deletedKeys = yield* Effect.forEach(deletedThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const deletedByPath = Map.groupBy(deletedThreads, (_thread, index) => deletedKeys[index]!);
    const candidates = [
      ...[...groups].map(
        ([worktreeKey, group]) =>
          // A deleted thread still owns the worktree its remaining subagents share,
          // but only deletion cleanup acts on it; otherwise the live rules apply.
          deletedByPath
            .get(worktreeKey)
            ?.find(
              (deleted) =>
                resolveWorktreeCleanup(serverSettings, deleted.projectId).worktreeOnDelete &&
                worktreeOwner([deleted, ...group]) === deleted,
            ) ??
          worktreeOwner(group) ??
          group[0]!,
      ),
      ...deletedThreads.filter((_thread, index) => !groups.has(deletedKeys[index]!)),
    ];
    let projectCheckoutKeys: Set<string> | null = null;
    const getProjectCheckoutKeys = Effect.fnUntraced(function* () {
      if (projectCheckoutKeys !== null) return projectCheckoutKeys;
      const keys = new Set<string>();
      for (const project of snapshot.projects) {
        keys.add(yield* canonical(project.workspaceRoot));
        const checkoutRoot = yield* resolveCheckoutRoot(project.workspaceRoot);
        if (checkoutRoot !== null) keys.add(yield* canonical(checkoutRoot));
      }
      projectCheckoutKeys = keys;
      return keys;
    });
    for (const thread of candidates) {
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings) || isWslSharePath(thread.worktreePath!)) continue;
      const worktreePath = path.resolve(thread.worktreePath!);
      const worktreeKey = yield* canonical(worktreePath);
      const worktreePaths = [worktreePath, worktreeKey];
      const group = groups.get(worktreeKey) ?? [];
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        scratchRoot !== null &&
        pathKey(path.dirname(worktreeKey)) === pathKey(scratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const members = deleted ? [thread, ...group] : group;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : snapshot.projects.find((entry) => entry.id === thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const keep = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
        entries.push({ ...entry, reason: sentence(reason) });
      };
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        const guardedPaths =
          taskFolder === null ? worktreePaths : [guardedPath, yield* canonical(guardedPath)];
        const exists = yield* fs.exists(guardedPath).pipe(
          // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.succeed(false),
          ),
        );
        // Threads bound to another checkout or a subdirectory inside the removed folder share it.
        const threadsElsewhereInFolder = (keys: ReadonlyArray<string>) =>
          Effect.filter(keys, (key) =>
            key === worktreeKey ? Effect.succeed(false) : occupies(guardedPaths, key),
          ).pipe(Effect.map((nested) => nested.length));
        if (!exists) return;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        const elsewhere = yield* threadsElsewhereInFolder(liveKeys);
        if (elsewhere > 0 || (members.length > 1 && worktreeOwner(members) === undefined))
          return keep(`shared by ${members.length + elsewhere} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) return keep("thread has no branch");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        if (yield* hasTerminal(guardedPaths)) return keep(waitForStop("open terminal"));
        if (members.some((member) => pendingSettleScripts.has(member.id)))
          return keep(waitForStop("settle script is queued"));
        if (
          [...group, ...settlementChain.slice(1)].some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep(waitForStop("settled moments ago"));
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          settledThread?.settledAt == null
            ? null
            : now - Math.max(DateTime.toEpochMillis(settledThread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = deleted || old || settled;
        let removalReason = deleted
          ? "thread was deleted"
          : old
            ? `inactive for ${formatDays(Math.floor((now - activityAt) / DAY_MS))}`
            : `settled for ${formatDays(settledDays)}`;
        const prOnMerge =
          settings.worktreeOnMerge && serverSettings.backgroundPullRequestRefreshEnabled;
        const settledOrArchived = settledThread !== undefined || thread.archivedAt !== null;
        const completedSubagent =
          !deleted &&
          thread.lineage.relationshipToParent === "subagent" &&
          thread.status === "completed" &&
          thread.pinnedAt == null &&
          thread.settledOverride !== "active" &&
          now - activityAt >= SETTLE_SCRIPT_GRACE_MS;
        const delegatedFinished =
          settings.worktreeOnMerge &&
          !deleted &&
          isDelegatedAppThread(thread) &&
          settledThread !== undefined;
        const localMergeEnabled =
          settings.worktreeOnMerge && !deleted && (settledOrArchived || completedSubagent);
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${formatDays(settings.worktreeAfterDays)}`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${formatDays(settings.worktreeSettledAfterDays)}`
              : prOnMerge || delegatedFinished || localMergeEnabled
                ? "not merged"
                : unchangedApplies
                  ? "has commits beyond the default branch"
                  : settings.worktreeUnchanged
                    ? "not settled"
                    : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null || settings.worktreeSettledAfterDays !== null
              ? notDueReason
              : "no rules apply",
          );
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (
          !eligible &&
          !unchangedApplies &&
          !prOnMerge &&
          !delegatedFinished &&
          !localMergeEnabled
        )
          return keep(notDueReason);
        // Re-read this path's threads and sessions so new activity cancels removal; full per-worktree snapshots take seconds.
        const blockedSinceCheck = Effect.fnUntraced(function* () {
          const latestProjects = yield* projectStore.listShells();
          if (yield* containsProjectRoot(guardedPaths, [project, ...latestProjects]))
            return "contains a project checkout";
          const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
          const bindingKeys = yield* Effect.forEach(bindings, (binding) =>
            canonical(binding.worktreePath),
          );
          const latest = bindings.filter((_binding, index) => bindingKeys[index] === worktreeKey);
          const latestElsewhere = yield* threadsElsewhereInFolder(bindingKeys);
          if (latestElsewhere > 0) return `shared by ${members.length + latestElsewhere} threads`;
          if (yield* hasTerminal(guardedPaths)) return waitForStop("open terminal");
          if (latest.some((binding) => pendingSettleScripts.has(binding.threadId)))
            return waitForStop("settle script is queued");
          if (deleted) {
            if (
              !resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId)
                .worktreeOnDelete
            )
              return "thread or cleanup settings changed since check";
            // Durable deletion cleanup must succeed or be explicitly cancelled before removing its checkout.
            const pendingCleanup = yield* sql<{ status: string }>`
              SELECT status FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled')
            `.pipe(NodeSqliteClient.readOnly);
            // Failed effects never retry, so only running work can finish and free the path.
            if (pendingCleanup.some((row) => row.status !== "failed"))
              return waitForStop("thread deletion is still pending");
            if (pendingCleanup.length > 0) return "thread deletion is still pending";
          }
          const latestShells = yield* Effect.forEach(latest, (entry) =>
            projections.getThreadShell(entry.threadId),
          );
          const latestGroup = latestShells.filter((shell) => shell !== null);
          const latestKeys = yield* Effect.forEach(latestGroup, (shell) =>
            shell.worktreePath === null ? Effect.succeed(null) : canonical(shell.worktreePath),
          );
          const latestOwner = worktreeOwner(deleted ? [thread, ...latestGroup] : latestGroup);
          if (
            latestGroup.length !== group.length ||
            latestOwner?.id !== thread.id ||
            latestOwner?.branch !== thread.branch ||
            latestGroup.some((shell, index) => {
              const previous = group.find((member) => member.id === shell.id);
              return (
                previous === undefined ||
                shell.branch !== thread.branch ||
                !Equal.equals(shell.settledAt, previous.settledAt) ||
                (shell.settledAt !== null && !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                !storageCleanupThreadIdle(shell, now, serverSettings) ||
                latestKeys[index] !== worktreeKey ||
                storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
              );
            })
          )
            return waitForStop("thread activity or shared worktree changed since check");
          if (settlementChain.length > 1) {
            const ancestors = yield* Effect.forEach(settlementChain.slice(1), (ancestor) =>
              projections.getThreadShell(ancestor.id),
            );
            const latestSettlement = worktreeSettlementChain(
              latestGroup.find((shell) => shell.id === thread.id)!,
              new Map(
                [...latestGroup, ...ancestors.filter((ancestor) => ancestor !== null)].map(
                  (ancestor) => [ancestor.id, ancestor],
                ),
              ),
              now,
              serverSettings,
            ).at(-1);
            if (
              latestSettlement?.id !== settledThread?.id ||
              !Equal.equals(latestSettlement?.settledAt, settledThread?.settledAt) ||
              !Equal.equals(latestSettlement?.updatedAt, settledThread?.updatedAt)
            )
              return "parent settlement changed since check";
          }
          if (
            latestGroup.some((shell) => {
              const previous = group.find((member) => member.id === shell.id);
              return (
                previous === undefined ||
                shell.status !== previous.status ||
                !Equal.equals(shell.archivedAt, previous.archivedAt) ||
                !Equal.equals(shell.pinnedAt, previous.pinnedAt) ||
                shell.settledOverride !== previous.settledOverride
              );
            })
          )
            return waitForStop("thread activity or shared worktree changed since check");
          // Sessions can outlive their run and can be shared across app threads.
          const sessionRows = yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_provider_sessions
            WHERE status != 'stopped'
          `.pipe(NodeSqliteClient.readOnly);
          const sessions = yield* Effect.forEach(sessionRows, (row) =>
            decodeCleanupSession(row.payload_json),
          );
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return waitForStop("provider session is still open");
          }
          return null;
        });
        const settingsChangedSinceCheck = Effect.gen(function* () {
          const currentSettings = yield* settingsService.getSettings;
          const current = resolveWorktreeCleanup(currentSettings, thread.projectId);
          return (
            currentSettings.autoResumeLimitedThreads !== serverSettings.autoResumeLimitedThreads ||
            currentSettings.snoozeLimitedThreads !== serverSettings.snoozeLimitedThreads ||
            Object.keys(settings).some(
              (key) =>
                current[key as keyof typeof settings] !== settings[key as keyof typeof settings],
            )
          );
        });
        if (scratch) {
          const threadIds = group.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
            (yield* blockedSinceCheck());
          if (blocked !== null) return keep(blocked);
          const inspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
          if (inspection.reason !== null) return keep(inspection.reason);
          return yield* withWorkspaceLease(
            worktreePath,
            Effect.gen(function* () {
              // Walked again under the lease: a repository deleted with the folder is gone for good.
              const finalInspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
              if (finalInspection.reason !== null) return keep(finalInspection.reason);
              // The walk takes time, so the cheap checks run last, right before removal.
              const blockedWhileMeasuring =
                (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
                (yield* blockedSinceCheck());
              if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              yield* fs.remove(worktreePath, { recursive: true });
              entries.push({
                ...entry,
                outcome: "removed",
                reason: sentence(removalReason),
                bytes: inspection.bytes,
              });
              // The stored path stays so the next turn recreates the folder, empty.
              yield* Effect.logInfo("storage cleanup removed scratch folder", {
                threadId: thread.id,
              });
            }),
          );
        }
        // Age, settling and deletion rules remove folders without a commit check. For a detached
        // checkout, `mergedHead` is the commit held by a merged pull request.
        const removeTaskFolder = Effect.fnUntraced(function* (
          taskFolder: TaskFolder,
          mergeCheck?: {
            readonly projectHead: string;
            readonly mergedHead: string | undefined;
            readonly localMergeTarget: LocalMergeTarget | null;
          },
        ) {
          const blockedTaskFolder = yield* blockedSinceCheck();
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          const target = mergeCheck?.localMergeTarget ?? null;
          const leasePaths =
            target === null ? [worktreePath] : yield* mergeLeasePaths(worktreePath, target);
          return yield* withOrderedWorkspaceLeases(
            leasePaths,
            Effect.gen(function* () {
              const blockedSinceLease = yield* blockedSinceCheck();
              if (blockedSinceLease !== null) return keep(blockedSinceLease);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              if (
                mergeCheck !== undefined &&
                target !== null &&
                !(yield* localMergeStillValid(worktreePath, mergeCheck.projectHead, target))
              )
                return keep("merge target changed since check");
              const checkoutBytes = new Map<string, number | null>();
              const adminDirs = new Map<string, string>();
              // Each checkout passes the checks a single worktree does, or it stays.
              const result = yield* taskFolders.remove({
                root: taskFolder.root,
                force: false,
                forget: deleted,
                projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
                inspect: (checkout, phase) =>
                  worktreeAdminDir(checkout.worktreePath).pipe(
                    Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                    Effect.ignore,
                    Effect.andThen(
                      inspectCheckout(
                        checkout.worktreePath,
                        phase,
                        settings,
                        settingsChangedSinceCheck,
                        mergeCheck === undefined
                          ? Effect.succeed(null)
                          : unshippedReason(taskFolder, checkout, mergeCheck.projectHead),
                        // Removed before the checkout holding them, which then sees their gitlinks gone.
                        new Set(
                          taskFolder.repositories
                            .filter((nested) => inside(checkout.worktreePath, nested.worktreePath))
                            .map((nested) =>
                              path
                                .relative(checkout.worktreePath, nested.worktreePath)
                                .split(path.sep)
                                .join("/"),
                            ),
                        ),
                        checkout.worktreePath === taskFolder.projectPath
                          ? mergeCheck?.mergedHead
                          : undefined,
                      ),
                    ),
                    Effect.tap(({ bytes }) =>
                      Effect.sync(() => checkoutBytes.set(checkout.worktreePath, bytes)),
                    ),
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  ),
              });
              for (const removedPath of result.removed)
                entries.push({
                  ...entry,
                  path: removedPath,
                  outcome: "removed",
                  reason: sentence(removalReason),
                  bytes: checkoutBytes.get(removedPath) ?? null,
                });
              for (const keptCheckout of result.kept) {
                entries.push({
                  ...entry,
                  path: keptCheckout.path,
                  reason: sentence(keptCheckout.reason),
                });
                const adminDir = adminDirs.get(keptCheckout.path);
                if (adminDir !== undefined)
                  yield* noteLeftover(adminDir, { ...entry, path: keptCheckout.path });
              }
              if (result.kept.length > 0 && deleted && settings.worktreeOnDelete)
                kept.push(worktreePath);
              yield* gitManager.invalidateStatus(project.workspaceRoot);
              yield* Effect.logInfo("storage cleanup removed task folder", {
                threadId: thread.id,
                removed: result.removed.length,
                kept: result.kept.length,
              });
            }),
          );
        });
        if (taskFolder !== null && eligible) return yield* removeTaskFolder(taskFolder);
        // The merge and unchanged rules read the thread's branch in the project checkout.
        if (taskFolder !== null && !taskFolder.projectIsWorktree) return keep(notDueReason);
        // Only the task folder's root was checked above; its checkout may already be gone.
        if (taskFolder !== null && !(yield* fs.exists(worktreePath))) return;
        const pathReason = yield* worktreePathReason(worktreePath);
        if (pathReason !== null) return keep(pathReason);
        if (yield* containsProjectRoot(worktreePaths, [project, ...snapshot.projects]))
          return keep("contains a project checkout");
        const changed = yield* branchChanged(worktreePath, thread.branch);
        // Only the merge rule can show that a detached commit on no branch survives removal.
        const detached = changed === "detached" && !eligible && prOnMerge;
        const keepChanged = Effect.gen(function* () {
          // A deleted owner cannot follow, so its remaining subagents stay on its branch.
          if (!deleted) yield* followBranch(worktreePath);
          return keep("repository or branch changed");
        });
        if (changed !== false && !detached) return yield* keepChanged;
        const keepNotDue = (reason: string) =>
          detached ? keepChanged : Effect.sync(() => keep(reason));
        const localMergeApplies = localMergeEnabled && !detached;
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        let localMergeTarget: LocalMergeTarget | null = null;
        if (!eligible) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const groupThreadIds = new Set(group.map((member) => member.id));
          const isDescendantOfCandidate = (candidate: OrchestrationV2ThreadShell): boolean => {
            const seen = new Set<string>();
            let current: OrchestrationV2ThreadShell | undefined = candidate;
            while (current !== undefined && !seen.has(current.id)) {
              seen.add(current.id);
              if (
                (current.lineage.parentThreadId !== null &&
                  groupThreadIds.has(current.lineage.parentThreadId)) ||
                groupThreadIds.has(current.lineage.rootThreadId) ||
                (current.delegatedFrom !== undefined &&
                  groupThreadIds.has(current.delegatedFrom.threadId))
              ) {
                return true;
              }
              const nextParentId: ThreadId | null =
                current.lineage.parentThreadId ?? current.delegatedFrom?.threadId ?? null;
              current = nextParentId === null ? undefined : threadsById.get(nextParentId);
            }
            return false;
          };
          // Unsettled completed subagents must prove they committed work beyond their starting
          // commit so an unchanged leaf at a historically merged commit is never removed early.
          const requireUnsettledLeafAdvancement = !settledOrArchived && completedSubagent;
          let unsettledLeafAdvanced: boolean | undefined;
          const hasUnsettledLeafAdvanced = Effect.fnUntraced(function* () {
            if (!requireUnsettledLeafAdvancement) return true;
            if (unsettledLeafAdvanced !== undefined) return unsettledLeafAdvanced;
            const startSha = yield* worktreeStartCommit(worktreePath);
            if (startSha === null || startSha === head.commitSha) {
              unsettledLeafAdvanced = false;
              return false;
            }
            unsettledLeafAdvanced = !(yield* isCommitAncestor(
              worktreePath,
              head.commitSha,
              startSha,
            ));
            return unsettledLeafAdvanced;
          });
          let sameRepoChecked: boolean | undefined;
          let repoCommonDirValue: string | null = null;
          let containingBranchesLoaded = false;
          let containingBranches: Set<string> | null = null;
          const ensureSameRepo = Effect.fnUntraced(function* () {
            if (sameRepoChecked !== undefined) return sameRepoChecked;
            const worktreeCommonDir = yield* resolveCommonDir(worktreePath);
            repoCommonDirValue = yield* resolveCommonDir(repositoryCwd);
            sameRepoChecked =
              worktreeCommonDir !== null &&
              repoCommonDirValue !== null &&
              worktreeCommonDir === repoCommonDirValue;
            return sameRepoChecked;
          });
          const getContainingBranches = Effect.fnUntraced(function* () {
            if (containingBranchesLoaded) return containingBranches;
            containingBranchesLoaded = true;
            if (!(yield* ensureSameRepo())) return null;
            containingBranches = yield* branchesContainingCommit(repositoryCwd, head.commitSha);
            return containingBranches;
          });
          const checkEpicOrIntegrationWorktree = Effect.fnUntraced(function* () {
            if (!localMergeApplies || !(yield* ensureSameRepo()) || repoCommonDirValue === null) {
              return null;
            }
            if (!(yield* hasUnsettledLeafAdvanced())) {
              return null;
            }
            const repoWorktrees = yield* listRepoWorktrees(repositoryCwd, repoCommonDirValue);
            const worktreeByKey = new Map<string, ParsedWorktreeEntry>();
            for (const wt of repoWorktrees) {
              worktreeByKey.set(yield* canonical(wt.path), wt);
            }
            const projectCheckoutKey = yield* canonical(repositoryCwd);
            const projectCheckoutRoot = yield* resolveCheckoutRoot(repositoryCwd);
            const projectCheckoutRootKey =
              projectCheckoutRoot === null ? null : yield* canonical(projectCheckoutRoot);
            const containing = yield* getContainingBranches();
            // Tier 1: explicit parent / epic ancestor chain (subagent lineage or local delegatedFrom).
            const seenParents = new Set<string>([thread.id]);
            const inspectedParentWorktreeKeys = new Set<string>();
            let cursor: OrchestrationV2ThreadShell | undefined = thread;
            while (cursor !== undefined) {
              const parentId: ThreadId | null =
                cursor.lineage.parentThreadId ?? cursor.delegatedFrom?.threadId ?? null;
              if (parentId === null || seenParents.has(parentId)) break;
              seenParents.add(parentId);
              const parent = threadsById.get(parentId);
              if (parent === undefined) break;
              cursor = parent;
              if (parent.projectId !== thread.projectId) continue;
              const parentWorktreeKey =
                parent.worktreePath === null ? null : yield* canonical(parent.worktreePath);
              if (parentWorktreeKey !== null) {
                inspectedParentWorktreeKeys.add(parentWorktreeKey);
                const parentCheckoutRoot = yield* resolveCheckoutRoot(parent.worktreePath!);
                if (parentCheckoutRoot !== null) {
                  inspectedParentWorktreeKeys.add(yield* canonical(parentCheckoutRoot));
                }
                if (parentWorktreeKey === worktreeKey) continue;
              }
              let parentSha: string | null = null;
              let parentLabel: string | null = null;
              let parentTarget: LocalMergeTarget | null = null;
              if (parentWorktreeKey !== null) {
                const parentWt = worktreeByKey.get(parentWorktreeKey);
                if (parentWt === undefined) continue;
                if (parent.branch !== null && parentWt.branch !== parent.branch) continue;
                if (parentWt.branch !== null && parentWt.branch === thread.branch) continue;
                parentSha = parentWt.headSha;
                parentLabel = parentWt.branch;
                parentTarget = {
                  kind: "worktree",
                  worktreePath: parentWt.path,
                  expectedBranch: parentWt.branch,
                  requireSideBranchMerge: false,
                };
              } else if (parent.branch !== null && parent.branch !== thread.branch) {
                const parentBranchSha = yield* resolveLocalBranchCommit(
                  repositoryCwd,
                  parent.branch,
                );
                if (parentBranchSha !== null) {
                  parentSha = parentBranchSha;
                  parentLabel = parent.branch;
                  parentTarget = {
                    kind: "branch",
                    cwd: repositoryCwd,
                    ref: `refs/heads/${parent.branch}`,
                    requireSideBranchMerge: false,
                  };
                }
              }
              if (parentSha === null || parentTarget === null) continue;
              const isAnc =
                parentLabel !== null && containing !== null
                  ? containing.has(parentLabel)
                  : yield* isCommitAncestor(worktreePath, head.commitSha, parentSha);
              if (!isAnc) continue;
              return {
                reason:
                  parentLabel !== null
                    ? `merged into parent branch (${parentLabel})`
                    : "merged into parent worktree",
                target: parentTarget,
              } as const;
            }
            // Tier 2: active non-self linked integration worktrees in the same repository.
            // Excludes project/main checkouts (governed by canonical trunk checks) and any parent
            // worktree already checked by Tier 1, and requires side-branch merge commit proof.
            const allProjectCheckoutKeys = yield* getProjectCheckoutKeys();
            let detachedChecks = 0;
            const sideBranchFallbackBudget = { count: 0 };
            for (const [wtKey, wt] of worktreeByKey) {
              if (
                wt.isMainWorktree ||
                wtKey === worktreeKey ||
                wtKey === projectCheckoutKey ||
                (projectCheckoutRootKey !== null && wtKey === projectCheckoutRootKey) ||
                allProjectCheckoutKeys.has(wtKey) ||
                inspectedParentWorktreeKeys.has(wtKey)
              ) {
                continue;
              }
              if (wt.branch !== null && wt.branch === thread.branch) continue;
              const wtGroup = groups.get(wtKey);
              if (wtGroup !== undefined && wtGroup.length > 0) {
                if (wtGroup.some(isDescendantOfCandidate)) continue;
                if (wtGroup.every((member) => member.archivedAt !== null)) continue;
              } else if (deletedByPath.has(wtKey)) {
                continue;
              }
              let isAnc: boolean;
              if (wt.branch !== null) {
                if (containing === null) continue;
                isAnc = containing.has(wt.branch);
              } else {
                if (++detachedChecks > 16) continue;
                isAnc = yield* isCommitAncestor(worktreePath, head.commitSha, wt.headSha);
              }
              if (!isAnc) continue;
              if (
                yield* isSideBranchMergeCached(
                  repositoryCwd,
                  repoCommonDirValue,
                  head.commitSha,
                  wt.headSha,
                  sideBranchFallbackBudget,
                )
              ) {
                return {
                  reason:
                    wt.branch !== null
                      ? `merged into worktree branch (${wt.branch})`
                      : "merged into active worktree",
                  target: {
                    kind: "worktree",
                    worktreePath: wt.path,
                    expectedBranch: wt.branch,
                    requireSideBranchMerge: true,
                  } as LocalMergeTarget,
                } as const;
              }
            }
            return null;
          });
          const epicProof = yield* Effect.cached(checkEpicOrIntegrationWorktree());
          const checkLocalFallback = Effect.fnUntraced(function* ({
            defaultBranch,
            remoteConfigured,
            allowUnchangedProjectHead,
          }: {
            readonly defaultBranch: string | null;
            readonly remoteConfigured: boolean;
            readonly allowUnchangedProjectHead: boolean;
          }) {
            if (detached || !(yield* ensureSameRepo())) {
              return { proof: null, trunkCount: 0 };
            }
            const trunks =
              !remoteConfigured || defaultBranch !== null
                ? yield* resolveLocalCanonicalTrunks(repositoryCwd, defaultBranch, remoteConfigured)
                : [];
            const containing = trunks.length > 0 ? yield* getContainingBranches() : null;
            for (const trunk of trunks) {
              if (trunk.branch === thread.branch) continue;
              const unchanged = allowUnchangedProjectHead && trunk.isProjectHead;
              if (!unchanged && !(localMergeApplies && trunk.isCanonicalTrunk)) continue;
              const ancestor =
                containing !== null
                  ? containing.has(trunk.branch)
                  : yield* isCommitAncestor(worktreePath, head.commitSha, trunk.commitSha);
              if (!ancestor || (!unchanged && !(yield* hasUnsettledLeafAdvanced()))) continue;
              return {
                proof: {
                  reason: unchanged
                    ? "no commits beyond the project branch"
                    : `merged into local branch (${trunk.branch})`,
                  target: {
                    kind: "branch",
                    cwd: repositoryCwd,
                    ref: trunk.ref,
                    requireSideBranchMerge: false,
                  } satisfies LocalMergeTarget,
                },
                trunkCount: trunks.length,
              };
            }
            return { proof: yield* epicProof, trunkCount: trunks.length };
          });
          const isIntegrated = Effect.fnUntraced(function* (baseSha: string) {
            const ancestor = yield* git.execute({
              operation: "StorageCleanup.integratedBranch",
              cwd: worktreePath,
              args: ["merge-base", "--is-ancestor", head.commitSha, baseSha],
              allowNonZeroExit: true,
            });
            // A rebase or cherry-pick land rewrites SHAs; patch-equivalent commits still count.
            // Merge commits have no patch id, so `--cherry-pick` never drops them.
            return (
              ancestor.exitCode === 0 ||
              (yield* git
                .execute({
                  operation: "StorageCleanup.integratedPatches",
                  cwd: worktreePath,
                  args: [
                    "rev-list",
                    "--cherry-pick",
                    "--right-only",
                    `${baseSha}...${head.commitSha}`,
                  ],
                  allowNonZeroExit: true,
                  appendTruncationMarker: true,
                })
                .pipe(
                  Effect.map(
                    (result) =>
                      result.exitCode === 0 &&
                      !result.stdoutTruncated &&
                      trimAsciiWhitespace(result.stdout) === "",
                  ),
                ))
            );
          });
          let repoRemotes = repositoryRemotes.get(repositoryCwd);
          if (repoRemotes === undefined) {
            const remotes = yield* git.execute({
              operation: "StorageCleanup.listRemotes",
              cwd: repositoryCwd,
              args: ["remote"],
            });
            const remoteNames = remotes.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            const primaryRemote =
              remoteNames.length === 0 ? null : yield* git.resolvePrimaryRemoteName(repositoryCwd);
            repoRemotes = { remoteNames, primaryRemote };
            repositoryRemotes.set(repositoryCwd, repoRemotes);
          }
          const remote = repoRemotes.primaryRemote;
          const defaultTargetKey = `${repositoryCwd}\0${remote}`;
          let target = defaultTargets.get(defaultTargetKey);
          if (remote !== null && target === undefined) {
            const branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
            if (branch !== null) {
              target = { remote, branch };
              defaultTargets.set(defaultTargetKey, target);
            }
          }
          // Local proof avoids fetching or querying PRs when neither finished-work rule needs it.
          const preferLocal =
            remote === null || (localMergeApplies && !delegatedFinished && !unchangedApplies);
          const localFallback = (defaultBranch: string | null) =>
            checkLocalFallback({
              defaultBranch,
              remoteConfigured: remote !== null,
              allowUnchangedProjectHead: remote === null && unchangedApplies,
            });
          const local = preferLocal ? yield* localFallback(target?.branch ?? null) : null;
          let proof = local?.proof ?? null;
          if (proof === null && remote === null) {
            if (unchangedApplies && !detached) {
              const projectBranch = yield* git.execute({
                operation: "StorageCleanup.resolveProjectBranch",
                cwd: repositoryCwd,
                args: ["symbolic-ref", "--quiet", "HEAD"],
                allowNonZeroExit: true,
              });
              if (projectBranch.exitCode !== 0)
                return yield* keepNotDue("project branch is unavailable");
              const base = yield* git
                .resolveCommit({
                  cwd: repositoryCwd,
                  revision: trimAsciiWhitespace(projectBranch.stdout),
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (base === null) return yield* keepNotDue("project branch is unavailable");
              if (!(yield* isIntegrated(base.commitSha)))
                return yield* keepNotDue("has commits beyond the project branch");
              eligible = true;
              removalReason = "no commits beyond the project branch";
            } else if (local?.trunkCount === 0) {
              return yield* keepNotDue("project branch is unavailable");
            }
          }

          if (proof === null && remote !== null) {
            const needsRemoteDefault = unchangedApplies || delegatedFinished || prOnMerge;
            const canUseDiscoveredTrunk = Effect.gen(function* () {
              if (target?.branch !== undefined) return false;
              const containing = yield* getContainingBranches();
              return containing === null || [...containing].some((name) => name !== thread.branch);
            });
            if (needsRemoteDefault || (yield* canUseDiscoveredTrunk)) {
              if (target === undefined) {
                // Conventional branch names cannot establish the remote's default.
                const lsRemote = yield* Effect.exit(
                  git.execute({
                    operation: "StorageCleanup.resolveDefaultBranch",
                    cwd: repositoryCwd,
                    args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                    timeoutMs: 20_000,
                  }),
                );
                const output = Exit.isSuccess(lsRemote) ? lsRemote.value.stdout : null;
                const branch = /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(output ?? "")?.[1];
                target = branch === undefined ? null : { remote, branch };
                // Only an empty origin can fall back to another remote's known default.
                if (target === null && output?.trim() === "" && remote === "origin") {
                  for (const otherRemote of repoRemotes.remoteNames) {
                    if (otherRemote === remote) continue;
                    const fallback = yield* git.resolveDefaultBranchName(
                      repositoryCwd,
                      otherRemote,
                    );
                    if (fallback !== null) {
                      target = { remote: otherRemote, branch: fallback };
                      break;
                    }
                  }
                }
                defaultTargets.set(defaultTargetKey, target);
                if (preferLocal && target !== null)
                  proof = (yield* localFallback(target.branch)).proof;
              }

              let remoteFailure: Exit.Failure<unknown, GitCommandError> | null = null;
              if (proof === null && needsRemoteDefault && target !== null) {
                const { branch, remote: remoteName } = target;
                const defaultRef = `refs/remotes/${remoteName}/${branch}`;
                const refreshed =
                  refreshedDefaultRefs.get(repositoryCwd) ??
                  new Map<string, Exit.Exit<void, GitCommandError>>();
                let refresh = refreshed.get(defaultRef);
                if (refresh === undefined) {
                  refresh = yield* Effect.exit(
                    git.fetchRemoteTrackingBranch({
                      cwd: repositoryCwd,
                      remoteName,
                      remoteBranch: branch,
                    }),
                  );
                  refreshed.set(defaultRef, refresh);
                  refreshedDefaultRefs.set(repositoryCwd, refreshed);
                }
                const base = Exit.isFailure(refresh)
                  ? refresh
                  : yield* Effect.exit(
                      git.resolveCommit({ cwd: repositoryCwd, revision: defaultRef }),
                    );
                if (base._tag === "Failure") {
                  remoteFailure = base;
                } else {
                  const integrated = !detached && (yield* isIntegrated(base.value.commitSha));
                  const readBranchPullRequest = (name: string) =>
                    gitManager.branchPullRequest(
                      { cwd: worktreePath, branch: name },
                      {
                        refresh: true,
                        retryFailure: trigger === "manual",
                        includeHeadRepository: true,
                      },
                    );
                  const integratedForCleanup =
                    integrated && (unchangedApplies || delegatedFinished);
                  if (integratedForCleanup) {
                    eligible = true;
                    removalReason = unchangedApplies
                      ? "no commits beyond the default branch"
                      : "work is on the default branch";
                  } else if (detached) {
                    const pullRequest = yield* gitManager.commitPullRequest({
                      cwd: worktreePath,
                      commit: head.commitSha,
                    });
                    eligible = storageCleanupPullRequestMerged(pullRequest, {
                      branch: pullRequest?.headRef ?? "",
                      defaultBranch: branch,
                      headSha: head.commitSha,
                      integrated: false,
                    });
                  } else if (prOnMerge && thread.branch !== null) {
                    const pullRequest = yield* readBranchPullRequest(thread.branch);
                    const checkedOut =
                      pullRequest?.state === "merged" &&
                      pullRequest.headRef !== thread.branch &&
                      (yield* gitManager.checkedOutPullRequest({
                        cwd: worktreePath,
                        branch: thread.branch,
                        url: pullRequest.url,
                      }));
                    eligible = storageCleanupPullRequestMerged(pullRequest, {
                      branch: thread.branch,
                      defaultBranch: branch,
                      headSha: head.commitSha,
                      integrated,
                      checkedOut,
                    });
                  }
                  if (eligible && !integratedForCleanup) {
                    removalReason = "pull request was merged";
                  }
                  // A squash or rebase can put a child's work on default via its parent's PR.
                  if (!eligible && !detached && delegatedFinished && prOnMerge) {
                    const seen = new Set<string>([thread.id]);
                    let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
                    while (child.lineage.relationshipToParent === "subagent") {
                      const parent = threadsById.get(child.lineage.parentThreadId!);
                      if (parent === undefined || seen.has(parent.id)) break;
                      seen.add(parent.id);
                      child = parent;
                      if (parent.branch === null || parent.branch === thread.branch) continue;
                      const pullRequest = yield* readBranchPullRequest(parent.branch);
                      const headSha = pullRequest?.headSha;
                      if (
                        pullRequest?.state === "merged" &&
                        pullRequest.baseRef === branch &&
                        typeof headSha === "string" &&
                        /^[0-9a-f]{40,64}$/i.test(headSha) &&
                        (yield* isCommitAncestor(worktreePath, head.commitSha, headSha))
                      ) {
                        eligible = true;
                        removalReason = "parent's pull request was merged";
                        break;
                      }
                    }
                  }
                }
              }

              if (!eligible && proof === null && !preferLocal && localMergeApplies) {
                proof = (yield* localFallback(target?.branch ?? null)).proof;
              }
              if (!eligible && proof === null) {
                if (target === null) return yield* keepNotDue("default branch is unavailable");
                if (remoteFailure !== null) yield* remoteFailure;
              }
            }
          }
          if (proof !== null) {
            eligible = true;
            removalReason = proof.reason;
            localMergeTarget = proof.target;
          }
        }
        if (!eligible) return yield* keepNotDue(notDueReason);
        const mergedHead = detached ? head.commitSha : undefined;
        if (taskFolder !== null)
          return yield* removeTaskFolder(taskFolder, {
            projectHead: head.commitSha,
            mergedHead,
            localMergeTarget,
          });
        // A full status walks the whole checkout, so only a removable worktree pays for it.
        const changes = yield* localChangesReason(worktreePath, settings);
        if (changes !== null) return keep(changes);
        const blocked = yield* blockedSinceCheck();
        if (blocked !== null) return keep(blocked);
        // Inspect before the lease; provider startup must not wait for directory traversal.
        const inspection = yield* measureWorktree(worktreePath, true);
        if (inspection.reason !== null) return keep(inspection.reason);
        const bytes = inspection.bytes;
        const leasePaths = yield* mergeLeasePaths(worktreePath, localMergeTarget);
        yield* withOrderedWorkspaceLeases(
          leasePaths,
          Effect.gen(function* () {
            const pathReason = yield* worktreePathReason(worktreePath);
            if (pathReason !== null) return keep(pathReason);
            const blockedWhileMeasuring = yield* blockedSinceCheck();
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (yield* branchChanged(worktreePath, thread.branch, mergedHead))
              return keep("repository or branch changed since check");
            if (
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
              head.commitSha
            )
              return keep("commit changed since check");
            const finalChanges = yield* localChangesReason(worktreePath, settings);
            if (finalChanges !== null) return keep(finalChanges);
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const submodules = yield* submoduleRemoval(worktreePath, settings);
            if (submodules.reason !== null) return keep(submodules.reason);
            if (submodules.force) {
              const changes = yield* localChangesReason(worktreePath, settings);
              if (changes !== null) return keep(changes);
            }
            const repository = yield* worktreeRepository(worktreePath);
            if (
              localMergeTarget !== null &&
              !(yield* localMergeStillValid(worktreePath, head.commitSha, localMergeTarget))
            )
              return keep("merge target changed since check");
            // Forced removal already discards local files; do not widen its final-check window.
            if (settings.worktreeKeepWhen === "tracked-changes" && !submodules.force)
              yield* cleanupGit(worktreePath, ["clean", "-ffdx", "-q"], "git clean");
            const adminDir = yield* worktreeAdminDir(worktreePath);
            yield* removeLinkedWorktree({
              operation: "StorageCleanup.cleanupGit",
              cwd: repository,
              worktreePath,
              // Git requires force for submodules; recursive checks above cannot make removal atomic.
              force: submodules.force,
              execute: git.execute,
              run: (args, cwd) => cleanupGit(cwd, [...args], "git worktree remove"),
            }).pipe(Effect.tapError(() => noteLeftover(adminDir, entry)));
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            // Preserve branch/path so ProviderTurnStartService can recreate the checkout on resume.
            yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
          }),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
    }
    yield* reportOrphanWorktrees(
      roots,
      yield* projectStore.list({ includeDeleted: true }),
      entries,
      scratchRoot,
      trigger,
    );
    return { waiting, kept };
  });

  // A deleted thread's base provider log is never rotated, so only its tombstone marks it as expired.
  const deletedThreadProviderLogs = Effect.fn("StorageCleanup.deletedThreadProviderLogs")(
    function* (logsRoot: string) {
      const rows = yield* sql<{ threadId: string; deleted: number }>`
        SELECT thread_id AS "threadId", deleted_at IS NOT NULL AS deleted
        FROM orchestration_v2_projection_threads
      `.pipe(NodeSqliteClient.readOnly);
      const relative = (threadId: string) =>
        path.relative(logsRoot, providerThreadLogPath(config.providerEventLogPath, threadId));
      // Thread ids that normalize to the same file name keep it while any of them is live.
      const live = new Set(rows.filter((row) => !row.deleted).map((row) => relative(row.threadId)));
      return new Set(
        rows
          .filter((row) => row.deleted)
          .map((row) => relative(row.threadId))
          .filter((file) => !live.has(file)),
      );
    },
  );

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    const deletedThreadLogs = rotatedLogs ? yield* deletedThreadProviderLogs(root) : new Set();
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError | ServerSettingsError> {
      for (const name of yield* fs.readDirectory(directory)) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (
          stat.type === "File" &&
          (!rotatedLogs ||
            /\.(?:log|ndjson)\.\d+$/.test(name) ||
            deletedThreadLogs.has(path.relative(realRoot, target)))
        ) {
          const modified = Option.getOrNull(stat.mtime);
          if (modified !== null && modified.getTime() < now - days * DAY_MS) {
            const current = (yield* settingsService.getSettings).storageCleanup;
            if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
              return;
            yield* fs.remove(target);
            removed.files++;
            removed.bytes += Number(stat.size);
          }
        }
      }
    });
    yield* visit(realRoot);
    return removed;
  });

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* () {
    // Forks display their source history even after its thread is deleted. Keep
    // that ancestry, including deleted intermediate forks and archived children.
    const rows = yield* sql<{
      threadId: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
    }>`
      WITH RECURSIVE retained_checkpoint_threads(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        UNION
        SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
        WHERE json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
      )
      SELECT t.thread_id AS "threadId",
        json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s ON s.thread_id = t.thread_id
      WHERE t.deleted_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM retained_checkpoint_threads WHERE thread_id = t.thread_id)
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
        )
    `.pipe(NodeSqliteClient.readOnly);
    const targets = new Map<string, Set<string>>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another T3 home can own refs in the same Git repository.
      const prefixes = [`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        prefixes.push(
          (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(row.scopeId),
            ordinalWithinScope: 0,
          })).slice(0, -1),
        );
      }
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null || isWslSharePath(cwd)) continue;
        const key = path.resolve(cwd);
        const owned = targets.get(key) ?? new Set<string>();
        for (const prefix of prefixes) owned.add(prefix);
        targets.set(key, owned);
      }
    }
    const repositories = new Map<string, { cwd: string; prefixes: Set<string> }>();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(cwd))) return;
        const result = yield* git.execute({
          operation: "StorageCleanup.checkpointRepository",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        });
        if (result.exitCode !== 0) return;
        const commonDir = yield* fs.realPath(result.stdout.trim());
        const repository = repositories.get(commonDir) ?? { cwd, prefixes: new Set<string>() };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const [commonDir, { cwd, prefixes }] of repositories) {
      yield* Effect.gen(function* () {
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        // Small sets of deleted scopes need not enumerate active threads' refs.
        // For large sets, retain the single broad query rather than spawning
        // multiple Git processes or building an unbounded command line.
        const patterns =
          prefixes.size <= 64
            ? [...prefixes].map((prefix) => prefix.slice(0, -1))
            : ["refs/t3/checkpoints/", "refs/t3/orchestration-v2/checkpoints/"];
        const result = yield* git.execute({
          operation: "StorageCleanup.listCheckpointRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)", ...patterns],
          maxOutputBytes: 16 * 1024 * 1024,
        });
        const refs = result.stdout.split("\n").filter((ref) => {
          const ordinalStart = ref.lastIndexOf("/") + 1;
          return (
            prefixes.has(ref.slice(0, ordinalStart)) &&
            /^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart))
          );
        });
        if (refs.length === 0) return;
        yield* git.execute({
          operation: "StorageCleanup.deleteCheckpointRefs",
          cwd,
          // Remove a symbolic checkpoint itself, never its branch/tag target.
          args: ["update-ref", "--no-deref", "-z", "--stdin"],
          stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
        });
        yield* Effect.logInfo("storage cleanup removed checkpoint refs", { refCount: refs.length });
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
  });
  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
  ) {
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    yield* cleanCheckpointRefs().pipe(
      Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
    );
    yield* retryLeftovers(entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: `Could not read the record of leftover git metadata: ${cleanupFailureReason(error)}`,
            path: leftoversPath,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("storage cleanup could not read leftover git metadata", {
            error,
          });
        }),
      ),
    );
    const deletedWorktrees = yield* cleanWorktrees(serverSettings, now, entries, trigger).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("worktree cleanup failed", { error });
          return { waiting: true, kept: [] };
        }),
      ),
    );
    deletedWorktreeWaits = deletedWorktrees.waiting;
    keptDeletedWorktrees = deletedWorktrees.kept;
    sweptDeletions = deletionsAtStart;
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
        singularLabel: "browser artifact",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
        singularLabel: "rotated log",
      },
    ]) {
      if (category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason:
              files === 0
                ? "No expired files"
                : `Removed ${files} ${files === 1 ? category.singularLabel : category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      if (entry.outcome !== "kept") bytesFreed += entry.bytes ?? 0;
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed"
          ? 1
          : entry.kind === "worktree" && entry.threadId === null
            ? 2
            : 3;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });
  const automaticSweepQueued = yield* Ref.make(false);
  const worker = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined) =>
      (completion === undefined ? Ref.set(automaticSweepQueued, false) : Effect.void).pipe(
        Effect.andThen(sweep(completion === undefined ? "automatic" : "manual")),
        Effect.exit,
        Effect.flatMap((exit) =>
          completion === undefined
            ? exit.pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("storage cleanup failed", { cause }),
                ),
              )
            : Deferred.done(completion, exit).pipe(Effect.asVoid),
        ),
      ),
  );
  const requestSweep = Ref.getAndSet(automaticSweepQueued, true).pipe(
    Effect.flatMap((queued) => (queued ? Effect.void : worker.enqueue(undefined))),
  );
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamDomainEvents;
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    yield* forkParked(
      requestSweep.pipe(
        Effect.andThen(worker.drain),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (event.type === "thread.deleted") deletions++;
        else if (
          event.type !== "provider-session.updated" ||
          (event.payload.status !== "stopped" && event.payload.status !== "error")
        )
          return Effect.void;
        else if (!deletedWorktreeWaits && deletions === sweptDeletions) {
          const cwd = pathKey(event.payload.cwd);
          if (
            !keptDeletedWorktrees.some(
              (worktreePath) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd),
            )
          )
            return Effect.void;
        }
        if (event.type === "thread.deleted") return requestSweep;
        if (!anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)) return Effect.void;
        return event.type === "provider-session.updated" && event.payload.status === "error"
          ? providerSessions
              .isLive(event.payload.id)
              .pipe(Effect.flatMap((live) => (live ? Effect.void : requestSweep)))
          : requestSweep;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
  });
  yield* start();
  return StorageCleanup.of({
    runNow,
    latestReport: SubscriptionRef.get(reportRef),
    reports: SubscriptionRef.changes(reportRef),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(StorageCleanup, make);
