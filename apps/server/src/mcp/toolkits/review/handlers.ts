// oxlint-disable effecttsgo/node-builtin-import -- Review reads need realpath containment, bounded subprocess pipes, and stdin-only verdict delivery.
import {
  ManagedLaunchReviewPassStdinPayload,
  ManagedLaunchReviewReworkStdinPayload,
  type ManagedLaunchReviewVerdictFinding,
} from "@t3tools/contracts/managedLaunch";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ServerConfig } from "../../../config.ts";
import * as ReviewSandbox from "../../../managedLaunch/ReviewSandbox.ts";
import { ReviewVerdictTokenStore } from "../../../managedLaunch/ReviewVerdictTokenStore.ts";
import * as Signing from "../../../managedLaunch/Signing.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { ProjectionStoreV2 } from "../../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ReviewToolkit } from "./tools.ts";

const DEFAULT_MAX_BYTES = 65_536;
const MAX_BYTES = 131_072;
const GIT_TIMEOUT_MS = 15_000;
const VERDICT_TIMEOUT_MS = 60_000;
const MAX_SEARCH_FILE_BYTES = 1_048_576;
const MAX_SEARCH_FILES = 20_000;
const MAX_MATCH_TEXT = 300;
const MAX_READ_FILE_BYTES = 16 * 1_048_576;
const MAX_STDERR_CHARS = 2_000;

export interface ReviewVerdictCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The verdict JSON. Secrets travel only here, never in argv or the environment. */
  readonly stdin: string;
}

export interface ReviewVerdictCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface BoundedOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const clamp = (value: number | undefined, fallback: number, min: number, max: number) =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.min(max, Math.max(min, Math.trunc(value)));

const cutUtf8 = (text: string, maxBytes: number) => {
  const bytes = NodeBuffer.Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return {
    text: new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }),
    truncated: true,
  };
};

/** Spawns without a shell, writes `stdin` once, and keeps at most `maxBytes` of stdout. */
const runBounded = (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly stdin?: string;
}) =>
  Effect.callback<BoundedOutput, Error>((resume) => {
    const stdout: Array<NodeBuffer.Buffer> = [];
    const stderr: Array<NodeBuffer.Buffer> = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;
    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: [input.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stop = () => {
      child.kill("SIGKILL");
    };
    // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- The subprocess deadline uses wall time and keeps partial output.
    const timer = setTimeout(stop, input.timeoutMs);
    child.stdout?.on("data", (chunk: NodeBuffer.Buffer) => {
      const room = input.maxBytes - stdoutBytes;
      if (chunk.length > room) {
        truncated = true;
        if (room > 0) stdout.push(chunk.subarray(0, room));
        stdoutBytes = input.maxBytes;
        stop();
        return;
      }
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: NodeBuffer.Buffer) => {
      const room = MAX_BYTES - stderrBytes;
      if (room <= 0) return;
      stderr.push(chunk.subarray(0, room));
      stderrBytes += Math.min(room, chunk.length);
    });
    child.once("error", (cause) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resume(Effect.fail(cause));
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resume(
        Effect.succeed({
          exitCode,
          stdout: new TextDecoder().decode(NodeBuffer.Buffer.concat(stdout), { stream: true }),
          stderr: NodeBuffer.Buffer.concat(stderr).toString("utf8"),
          truncated,
        }),
      );
    });
    if (input.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(input.stdin, "utf8");
    }
    return Effect.sync(() => {
      clearTimeout(timer);
      stop();
    });
  });

const defaultVerdictExecutor = (
  command: ReviewVerdictCommand,
): Effect.Effect<ReviewVerdictCommandResult, Error> =>
  runBounded({
    command: command.command,
    args: command.args,
    cwd: NodeOS.tmpdir(),
    env: process.env,
    timeoutMs: VERDICT_TIMEOUT_MS,
    maxBytes: MAX_BYTES,
    stdin: command.stdin,
  });

/** Delivers a verdict to the review ledger. Tests replace it to inspect the exact call. */
export const ReviewVerdictExecutor = Context.Reference<
  (command: ReviewVerdictCommand) => Effect.Effect<ReviewVerdictCommandResult, Error>
>("t3/mcp/review/ReviewVerdictExecutor", { defaultValue: () => defaultVerdictExecutor });

// Git sees no user or system config, never prompts, never lazily fetches, and takes no locks.
const gitEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: NodeOS.tmpdir(),
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_PAGER: "cat",
});

const runGit = (worktreePath: string, args: ReadonlyArray<string>, maxBytes: number) =>
  runBounded({
    command: "git",
    args: [
      "-C",
      worktreePath,
      // Replace refs could show a different tree than the pinned commit checked out.
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    cwd: worktreePath,
    env: gitEnv(),
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes,
  }).pipe(
    Effect.mapError(() => failure("orchestration_error", "Git could not be run.")),
    Effect.filterOrFail(
      (result) => result.exitCode === 0 || result.truncated,
      (result) =>
        failure(
          "invalid_request",
          `git ${args[0]} failed: ${result.stderr.trim().slice(0, MAX_STDERR_CHARS) || `exit ${result.exitCode}`}`,
        ),
    ),
  );

const hasControl = (value: string) => /[\u0000-\u001f\u007f]/u.test(value);

const validRef = (name: string, value: string) =>
  value.length === 0 ||
  value.length > 256 ||
  value.startsWith("-") ||
  hasControl(value) ||
  /\s/u.test(value) ||
  value.includes("..") ||
  value.includes(":")
    ? Effect.fail(failure("invalid_request", `${name} is not an allowed git ref.`))
    : Effect.succeed(value);

/** A worktree-relative path with no `..`, `.git`, absolute root, option prefix, or pathspec magic. */
const relativeSegments = (value: string) => {
  if (
    value.length === 0 ||
    value.length > 4_096 ||
    value.includes("\u0000") ||
    value.startsWith("-") ||
    value.startsWith(":") ||
    NodePath.isAbsolute(value)
  )
    return undefined;
  const segments = value.split(/[\\/]+/u).filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git"))
    return undefined;
  return segments;
};

const validGitPath = (value: string) => {
  const segments = relativeSegments(value);
  return segments === undefined || segments.length === 0
    ? Effect.fail(failure("invalid_request", `Path ${JSON.stringify(value)} is not allowed.`))
    : Effect.succeed(segments.join("/"));
};

const isInside = (root: string, target: string) =>
  target === root || target.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep);

const touchesGitMetadata = (root: string, target: string) =>
  NodePath.relative(root, target)
    .split(NodePath.sep)
    .some((segment) => segment.toLowerCase() === ".git");

const outsideWorktree = (value: string) =>
  failure("invalid_request", `Path ${JSON.stringify(value)} is outside the review worktree.`);

/** Resolves `value` through every symlink and refuses anything outside the worktree or in `.git`. */
const containedPath = Effect.fn("ReviewHandlers.containedPath")(function* (
  worktreePath: string,
  value: string | undefined,
) {
  const segments = value === undefined ? [] : relativeSegments(value);
  if (segments === undefined) return yield* outsideWorktree(value ?? "");
  const root = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(worktreePath),
    catch: () => failure("orchestration_error", "The review worktree is unavailable."),
  });
  const target = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(NodePath.join(root, ...segments)),
    catch: () => failure("invalid_request", `Path ${JSON.stringify(value)} was not found.`),
  });
  if (!isInside(root, target) || touchesGitMetadata(root, target))
    return yield* outsideWorktree(value ?? "");
  return { root, target };
});

const toPosix = (root: string, target: string) =>
  NodePath.relative(root, target).split(NodePath.sep).join("/") || ".";

const readFile = Effect.fn("ReviewHandlers.readFile")(function* (input: {
  readonly worktreePath: string;
  readonly path: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly maxBytes?: number | undefined;
}) {
  const { root, target } = yield* containedPath(input.worktreePath, input.path);
  const content = yield* Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(
        target,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error("not a file");
        if (stat.size > MAX_READ_FILE_BYTES) throw new Error("too large");
        return await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    },
    catch: () =>
      failure("invalid_request", `Path ${JSON.stringify(input.path)} is not a readable file.`),
  });
  const lines = content.split("\n");
  const start = clamp(input.startLine, 1, 1, Math.max(1, lines.length));
  const end = clamp(input.endLine, lines.length, start, Math.max(start, lines.length));
  const selected =
    input.startLine === undefined && input.endLine === undefined
      ? content
      : lines.slice(start - 1, end).join("\n");
  const cut = cutUtf8(selected, clamp(input.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_BYTES));
  return { path: toPosix(root, target), content: cut.text, truncated: cut.truncated };
});

type EntryType = "file" | "directory" | "symlink";

const listFiles = Effect.fn("ReviewHandlers.listFiles")(function* (input: {
  readonly worktreePath: string;
  readonly path?: string | undefined;
  readonly maxEntries?: number | undefined;
}) {
  const { root, target } = yield* containedPath(input.worktreePath, input.path);
  const maxEntries = clamp(input.maxEntries, 200, 1, 1_000);
  return yield* Effect.tryPromise({
    try: async () => {
      const dirents = await NodeFSP.readdir(target, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      const entries: Array<{ name: string; type: EntryType }> = [];
      let truncated = false;
      for (const dirent of dirents) {
        if (dirent.name.toLowerCase() === ".git") continue;
        let type: EntryType;
        if (dirent.isSymbolicLink()) {
          const resolved = await NodeFSP.realpath(NodePath.join(target, dirent.name)).catch(
            () => undefined,
          );
          if (
            resolved === undefined ||
            !isInside(root, resolved) ||
            touchesGitMetadata(root, resolved)
          )
            continue;
          type = "symlink";
        } else if (dirent.isDirectory()) type = "directory";
        else if (dirent.isFile()) type = "file";
        else continue;
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        entries.push({ name: dirent.name, type });
      }
      return { path: toPosix(root, target), entries, truncated };
    },
    catch: () =>
      failure("invalid_request", `Path ${JSON.stringify(input.path ?? ".")} is not a directory.`),
  });
});

const searchFiles = Effect.fn("ReviewHandlers.searchFiles")(function* (input: {
  readonly worktreePath: string;
  readonly query: string;
  readonly path?: string | undefined;
  readonly regex?: boolean | undefined;
  readonly maxMatches?: number | undefined;
}) {
  const { root, target } = yield* containedPath(input.worktreePath, input.path);
  const maxMatches = clamp(input.maxMatches, 50, 1, 200);
  const pattern =
    input.regex === true
      ? yield* Effect.try({
          try: () => new RegExp(input.query, "u"),
          catch: () => failure("invalid_request", "query is not a valid regular expression."),
        })
      : undefined;
  const matchesLine = (line: string) =>
    pattern === undefined
      ? line.includes(input.query)
      : pattern.test(line.length > 4_096 ? line.slice(0, 4_096) : line);
  return yield* Effect.tryPromise({
    try: async () => {
      const matches: Array<{ path: string; line: number; text: string }> = [];
      const pending = [target];
      let scanned = 0;
      let truncated = false;
      const visitFile = async (file: string) => {
        const handle = await NodeFSP.open(
          file,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
        ).catch(() => undefined);
        if (handle === undefined) return;
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return;
          const bytes = await handle.readFile();
          if (bytes.subarray(0, 8_192).includes(0)) return;
          const lines = bytes.toString("utf8").split("\n");
          for (const [index, line] of lines.entries()) {
            if (!matchesLine(line)) continue;
            if (matches.length >= maxMatches) {
              truncated = true;
              return;
            }
            matches.push({
              path: toPosix(root, file),
              line: index + 1,
              text: line.slice(0, MAX_MATCH_TEXT),
            });
          }
        } finally {
          await handle.close();
        }
      };
      const stat = await NodeFSP.lstat(target);
      if (stat.isFile()) {
        await visitFile(target);
        return { matches, truncated };
      }
      while (pending.length > 0 && !truncated) {
        const directory = pending.shift()!;
        const dirents = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(() => []);
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const dirent of dirents) {
          if (truncated) break;
          if (dirent.name.toLowerCase() === ".git" || dirent.isSymbolicLink()) continue;
          const child = NodePath.join(directory, dirent.name);
          if (dirent.isDirectory()) pending.push(child);
          else if (dirent.isFile()) {
            if (++scanned > MAX_SEARCH_FILES) {
              truncated = true;
              break;
            }
            await visitFile(child);
          }
        }
      }
      return { matches, truncated };
    },
    catch: () => failure("orchestration_error", "The review worktree could not be searched."),
  });
});

const isBlocking = (finding: { readonly severity: string }) =>
  finding.severity === "p0" || finding.severity === "p1";

const encodePass = Schema.encodeUnknownEffect(
  Schema.fromJsonString(ManagedLaunchReviewPassStdinPayload),
);
const encodeRework = Schema.encodeUnknownEffect(
  Schema.fromJsonString(ManagedLaunchReviewReworkStdinPayload),
);

const scrubber =
  (secrets: ReadonlyArray<string>) =>
  (text: string): string =>
    secrets
      .filter((secret) => secret.length >= 8)
      .reduce((clean, secret) => clean.split(secret).join("[redacted]"), text);

const build = Effect.gen(function* () {
  const projections = yield* Effect.serviceOption(ProjectionStoreV2);
  const config = yield* Effect.serviceOption(ServerConfig);
  const tokens = yield* Effect.serviceOption(ReviewVerdictTokenStore);
  const submitting = new Set<string>();

  const projects = yield* Effect.serviceOption(ProjectService);
  const restrictedThread = Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread?.reviewOnly !== true || !scope.capabilities.has("review"))
      return yield* failure("capability_denied", "Only a managed review thread can use this tool.");
    if (Option.isNone(projections))
      return yield* failure("orchestration_error", "Thread state is unavailable.");
    const thread = yield* projections.value
      .findThread(scope.thread.threadId)
      .pipe(
        Effect.mapError(() =>
          failure("orchestration_error", "The operation could not be completed."),
        ),
      );
    if (thread === null || thread.deletedAt !== null)
      return yield* failure("thread_not_found", "The calling thread was not found.");
    if (thread.delegationSealedAt != null)
      return yield* failure("delegation_sealed", "This review thread is sealed.");
    return { scope, thread };
  });
  const reviewThread = Effect.gen(function* () {
    const { scope, thread } = yield* restrictedThread;
    const stamp = thread.managedLaunch;
    if (stamp?.launchKind !== "review" || stamp.review === undefined)
      return yield* failure("capability_denied", "This thread is not a managed review.");
    if (thread.worktreePath === null)
      return yield* failure("invalid_request", "This review thread has no worktree.");
    return {
      scope,
      threadId: thread.id,
      stamp,
      review: stamp.review,
      worktreePath: thread.worktreePath,
    };
  });

  const fileRoot = Effect.gen(function* () {
    const { thread } = yield* restrictedThread;
    if (
      thread.managedLaunch?.launchKind === "review" &&
      thread.managedLaunch.review &&
      thread.worktreePath !== null
    )
      return thread.worktreePath;
    if (thread.managedLaunch?.launchKind !== "background" || Option.isNone(projects))
      return yield* failure("capability_denied", "This thread has no read-only checkout.");
    const project = yield* projects.value
      .getById(thread.projectId)
      .pipe(Effect.mapError(() => failure("orchestration_error", "Project lookup failed.")));
    if (Option.isNone(project)) return yield* failure("invalid_request", "Project not found.");
    return project.value.workspaceRoot;
  });

  const submit = Effect.fn("ReviewHandlers.submit")(function* (
    verdict: "pass" | "rework",
    summary: string,
    findings?: ReadonlyArray<ManagedLaunchReviewVerdictFinding>,
  ) {
    const { scope, threadId, stamp, review } = yield* reviewThread;
    if (Option.isNone(tokens))
      return yield* failure("orchestration_error", "Review verdicts are unavailable here.");
    if (submitting.has(threadId))
      return yield* failure("thread_busy", "A verdict for this review is already being submitted.");
    submitting.add(threadId);
    return yield* Effect.gen(function* () {
      const token = yield* tokens.value.getByThread(threadId);
      if (token === undefined || token.dispatchRequestId !== stamp.dispatchRequestId)
        return yield* failure(
          "capability_denied",
          "This review has no verdict token. Its verdict was already submitted or revoked.",
        );
      const keyFile = Option.getOrUndefined(config)?.managedLaunchClaimKeyFile;
      if (keyFile === undefined)
        return yield* failure("orchestration_error", "This host cannot sign review verdicts.");
      const key = yield* Effect.tryPromise({
        try: () =>
          Signing.loadHostClaimSigningKey(
            keyFile,
            Option.getOrUndefined(config)?.managedLaunchClaimKeyId,
          ),
        catch: () => failure("orchestration_error", "The host signing key could not be loaded."),
      });
      const nowMs = yield* Clock.currentTimeMillis;
      const verdictCredential = yield* Effect.try({
        try: () =>
          Signing.issueManagedLaunchReviewVerdictCredential({
            kid: key.kid,
            privateKeySeed: key.privateKeySeed,
            nowMs,
            identity: {
              environmentId: scope.environmentId,
              threadId,
              dispatchRequestId: stamp.dispatchRequestId,
              beadId: stamp.beadId,
              handoffCommit: review.handoffCommit,
              handoffRev: review.handoffRev,
              reviewDepth: review.reviewDepth,
            },
          }),
        catch: () => failure("orchestration_error", "The review verdict could not be signed."),
      });
      const payload = {
        verdictCredential,
        verdictToken: token.verdictToken,
        verdict,
        summary,
        ...(findings === undefined ? {} : { findings }),
      };
      const invalid = () => failure("invalid_request", "The review verdict is not well formed.");
      const stdin = yield* (verdict === "pass" ? encodePass(payload) : encodeRework(payload)).pipe(
        Effect.mapError(invalid),
      );
      const scrub = scrubber([token.verdictToken, verdictCredential.sig]);
      const execute = yield* ReviewVerdictExecutor;
      const result = yield* execute({
        command: "t3-fleet",
        args: ["lease", `review-${verdict}`, "--managed-verdict-stdin"],
        stdin,
      }).pipe(
        Effect.mapError(() =>
          failure("orchestration_error", "t3-fleet could not be run to submit the verdict."),
        ),
      );
      if (result.exitCode !== 0) {
        const detail = scrub(result.stderr.trim() || result.stdout.trim()).slice(
          0,
          MAX_STDERR_CHARS,
        );
        return yield* failure(
          "orchestration_error",
          `t3-fleet refused the ${verdict} verdict (exit ${result.exitCode ?? "signal"})${detail.length > 0 ? `: ${detail}` : "."}`,
        );
      }
      yield* tokens.value.deleteByThread(threadId);
      return {
        accepted: true as const,
        beadId: stamp.beadId,
        handoffCommit: review.handoffCommit,
        reviewDepth: review.reviewDepth,
        output: scrub(result.stdout.trim()).slice(0, MAX_STDERR_CHARS),
      };
    }).pipe(Effect.ensuring(Effect.sync(() => submitting.delete(threadId))));
  });

  return {
    t3_review_git_diff: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { worktreePath, review } = yield* reviewThread;
        const base = yield* validRef("base", input.base ?? review.comparisonBaseSha);
        const head = yield* validRef("head", input.head ?? review.handoffCommit);
        const paths = yield* Effect.forEach(input.paths ?? [], validGitPath);
        const maxBytes = clamp(input.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_BYTES);
        const result = yield* runGit(
          worktreePath,
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            input.statOnly === true ? "--stat" : `--unified=${clamp(input.unified, 3, 0, 100)}`,
            base,
            head,
            "--",
            ...paths,
          ],
          maxBytes,
        );
        return { diff: result.stdout, truncated: result.truncated, base, head };
      }),
    ),
    t3_review_git_show: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { worktreePath, review } = yield* reviewThread;
        const ref = yield* validRef("ref", input.ref ?? review.handoffCommit);
        const object = input.path === undefined ? ref : `${ref}:${yield* validGitPath(input.path)}`;
        const maxBytes = clamp(input.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_BYTES);
        const result = yield* runGit(
          worktreePath,
          [
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            ...(input.statOnly === true ? ["--stat"] : []),
            object,
            "--",
          ],
          maxBytes,
        );
        return { output: result.stdout, truncated: result.truncated, ref };
      }),
    ),
    t3_review_git_log: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { worktreePath, review } = yield* reviewThread;
        const base = yield* validRef("base", input.base ?? review.comparisonBaseSha);
        const head = yield* validRef("head", input.head ?? review.handoffCommit);
        const paths = yield* Effect.forEach(input.paths ?? [], validGitPath);
        const result = yield* runGit(
          worktreePath,
          [
            "log",
            `--max-count=${clamp(input.maxCount, 50, 1, 100)}`,
            "--format=%H%x1f%an%x1f%aI%x1f%s",
            "--no-color",
            `${base}..${head}`,
            "--",
            ...paths,
          ],
          MAX_BYTES,
        );
        const commits = result.stdout
          .split("\n")
          .filter((line) => line.length > 0)
          .flatMap((line) => {
            const [sha, author, date, subject] = line.split("\u001f");
            return sha === undefined || author === undefined || date === undefined
              ? []
              : [{ sha, author, date, subject: subject ?? "" }];
          });
        return { commits, base, head };
      }),
    ),
    t3_review_read_file: McpToolAccess.reads((input) =>
      Effect.flatMap(fileRoot, (worktreePath) => readFile({ ...input, worktreePath })),
    ),
    t3_review_list_files: McpToolAccess.reads((input) =>
      Effect.flatMap(fileRoot, (worktreePath) => listFiles({ ...input, worktreePath })),
    ),
    t3_review_search_files: McpToolAccess.reads((input) =>
      Effect.flatMap(fileRoot, (worktreePath) => searchFiles({ ...input, worktreePath })),
    ),
    t3_review_openspec_validate: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { scope, worktreePath, review } = yield* reviewThread;
        if (!scope.capabilities.has("review-docs") || review.executionProfile !== "read_only_docs")
          return yield* failure(
            "capability_denied",
            "This review's profile does not allow running OpenSpec.",
          );
        const result = yield* ReviewSandbox.runSandboxedOpenspecValidate({
          worktreePath,
          args: input.args ?? ["--specs", "--strict"],
        }).pipe(
          Effect.mapError((error) =>
            error._tag === "ReviewSandboxArgumentsError"
              ? failure("invalid_request", error.reason)
              : failure("orchestration_error", "OpenSpec could not be run in the review sandbox."),
          ),
        );
        return result;
      }),
    ),
    // `reads`, not a thread-control write: `reviewThread` and the verdict token gate submission.
    t3_review_submit_pass: McpToolAccess.reads((input) =>
      Effect.map(submit("pass", input.summary), (result) => ({
        ...result,
        verdict: "pass" as const,
      })),
    ),
    t3_review_submit_rework: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (!input.findings.some(isBlocking))
          return yield* failure(
            "invalid_request",
            "A rework verdict needs at least one p0 or p1 finding. Submit a pass for p2-only notes.",
          );
        const result = yield* submit("rework", input.summary, input.findings);
        return { ...result, verdict: "rework" as const, findingCount: input.findings.length };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof ReviewToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ReviewToolkit, build);
