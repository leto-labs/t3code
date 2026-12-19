// oxlint-disable effecttsgo/node-builtin-import -- Bubblewrap needs a replacement environment and bounded byte streams.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const sandboxArgs = [
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--tmpfs",
  "/tmp",
  "--unshare-net",
  "--new-session",
  "--die-with-parent",
];
const maxOutputBytes = 64 * 1024;
const truncatedMarker = "\n[truncated]";

function sandboxEnv() {
  return {
    PATH: (process.env.PATH ?? "/usr/bin:/bin")
      .split(NodePath.delimiter)
      .filter(NodePath.isAbsolute)
      .join(NodePath.delimiter),
    HOME: "/tmp",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
  };
}

const PROBE_CACHE_TTL_MS = 60_000;
let cachedProbe:
  | {
      readonly ok: boolean;
      readonly path: string;
      readonly checkedAt: number;
      readonly expiresAt: number;
    }
  | undefined;

export const ReviewSandboxProbe = Context.Reference<(() => Effect.Effect<boolean>) | undefined>(
  "t3/managedLaunch/ReviewSandboxProbe",
  { defaultValue: () => undefined },
);
export const probeDocsOpenspecSandbox = Effect.fn("ReviewSandbox.probeDocsOpenspecSandbox")(
  function* () {
    const probe = yield* ReviewSandboxProbe;
    if (probe !== undefined) return yield* probe();
    const env = sandboxEnv();
    const now = yield* Clock.currentTimeMillis;
    if (
      cachedProbe !== undefined &&
      cachedProbe.path === env.PATH &&
      now >= cachedProbe.checkedAt &&
      now < cachedProbe.expiresAt
    ) {
      return cachedProbe.ok;
    }
    const ok = yield* Effect.tryPromise({
      try: async (signal) => {
        const options = {
          cwd: "/",
          env,
          timeout: 5_000,
          killSignal: "SIGKILL" as const,
          signal,
        };
        await exec("openspec", ["--version"], options);
        await exec("bwrap", [...sandboxArgs, "--", "/bin/true"], options);
        return true;
      },
      catch: (cause) => new ReviewSandboxRunError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
    const finishedAt = yield* Clock.currentTimeMillis;
    cachedProbe = {
      ok,
      path: env.PATH,
      checkedAt: finishedAt,
      expiresAt: finishedAt + PROBE_CACHE_TTL_MS,
    };
    return ok;
  },
);

const standaloneFlags = new Set([
  "--specs",
  "--changes",
  "--all",
  "--strict",
  "--json",
  "--no-interactive",
]);

function isSafeItem(value: string): boolean {
  return (
    /^[A-Za-z0-9._-]{1,128}$/.test(value) &&
    value !== "." &&
    !value.includes("..") &&
    !value.startsWith("-")
  );
}

export function validateOpenspecArgs(
  args: ReadonlyArray<string>,
): { ok: true; args: ReadonlyArray<string> } | { ok: false; reason: string } {
  const tokens = args.values();
  let hasItem = false;
  for (const token of tokens) {
    if (standaloneFlags.has(token)) continue;
    if (token === "--change" || token === "--type") {
      const value = tokens.next();
      if (value.done || !isSafeItem(value.value)) {
        return { ok: false, reason: "Expected a safe item name after the option." };
      }
      continue;
    }
    if (!isSafeItem(token) || hasItem) {
      return { ok: false, reason: "Unsupported OpenSpec option or item name." };
    }
    hasItem = true;
  }
  return { ok: true, args: [...args] };
}

export class ReviewSandboxArgumentsError extends Schema.TaggedError<ReviewSandboxArgumentsError>()(
  "ReviewSandboxArgumentsError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ReviewSandboxRunError extends Schema.TaggedError<ReviewSandboxRunError>()(
  "ReviewSandboxRunError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not run OpenSpec in Bubblewrap.";
  }
}

type SandboxOutput = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
};

function captureOutput() {
  const chunks: NodeBuffer.Buffer[] = [];
  let size = 0;
  let truncated = false;

  return {
    append(chunk: NodeBuffer.Buffer) {
      const length = Math.min(chunk.length, maxOutputBytes - size);
      if (length > 0) chunks.push(NodeBuffer.Buffer.from(chunk.subarray(0, length)));
      size += length;
      truncated ||= length < chunk.length;
    },
    finish() {
      const text = NodeBuffer.Buffer.concat(chunks, size).toString("utf8");
      if (!truncated && NodeBuffer.Buffer.byteLength(text) <= maxOutputBytes) {
        return { text, truncated: false };
      }
      const prefix = NodeBuffer.Buffer.from(text).subarray(
        0,
        maxOutputBytes - truncatedMarker.length,
      );
      return {
        text: new TextDecoder().decode(prefix, { stream: true }) + truncatedMarker,
        truncated: true,
      };
    },
  };
}

export const runSandboxedOpenspecValidate = Effect.fn("ReviewSandbox.runSandboxedOpenspecValidate")(
  function* ({
    worktreePath,
    args,
    timeoutMs = 30_000,
  }: {
    readonly worktreePath: string;
    readonly args: ReadonlyArray<string>;
    readonly timeoutMs?: number;
  }) {
    const validated = validateOpenspecArgs(args);
    if (!validated.ok) return yield* new ReviewSandboxArgumentsError({ reason: validated.reason });
    const target = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(worktreePath),
      catch: (cause) => new ReviewSandboxRunError({ cause }),
    });
    // Keep an explicitly configured worktree under /tmp visible after mounting private scratch space.
    const worktreeMount = target.startsWith("/tmp/") ? ["--ro-bind", target, target] : [];
    return yield* Effect.callback<SandboxOutput, ReviewSandboxRunError>((resume) => {
      const stdout = captureOutput();
      const stderr = captureOutput();
      const child = NodeChildProcess.spawn(
        "bwrap",
        [
          ...sandboxArgs,
          ...worktreeMount,
          "--chdir",
          target,
          "--",
          "openspec",
          "validate",
          ...validated.args,
        ],
        { cwd: "/", env: sandboxEnv(), stdio: ["ignore", "pipe", "pipe"] },
      );
      let timedOut = false;
      const stop = () => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      };
      // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- The subprocess deadline uses wall time and retains partial output.
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      child.stdout.on("data", stdout.append);
      child.stderr.on("data", stderr.append);
      child.once("error", (cause) => {
        clearTimeout(timer);
        resume(Effect.fail(new ReviewSandboxRunError({ cause })));
      });
      child.once("close", (exitCode) => {
        clearTimeout(timer);
        const out = stdout.finish();
        const err = stderr.finish();
        resume(
          Effect.succeed({
            exitCode: timedOut ? 124 : exitCode,
            stdout: out.text,
            stderr: err.text,
            truncated: out.truncated || err.truncated,
          }),
        );
      });
      return Effect.sync(() => {
        clearTimeout(timer);
        stop();
      });
    });
  },
);
