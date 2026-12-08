import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_ROLLOUT_PREFIX_BYTES = 512 * 1024;
const ROLLOUT_READ_TIMEOUT = "500 millis";
// Stay below libuv's default 4-thread pool so stalled rollout opens cannot starve other I/O.
const MAX_CONCURRENT_ROLLOUT_READS = 2;

const inFlightRolloutReads = new Map<string, Deferred.Deferred<string | undefined>>();
let activeNativeRolloutReads = 0;

const decodeRolloutEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isSessionMeta = Schema.is(Schema.Struct({ type: Schema.Literal("session_meta") }));
const hasBaseInstructions = Schema.is(
  Schema.Struct({
    payload: Schema.Struct({
      base_instructions: Schema.Struct({ text: Schema.String }),
    }),
  }),
);

function hashBaseInstructions(digest: Digest.Digest["Service"], meta: unknown) {
  if (!hasBaseInstructions(meta)) return Effect.undefined;
  const normalized = meta.payload.base_instructions.text
    .split(/\p{White_Space}+/u)
    .filter(Boolean)
    .join(" ");
  return normalized === ""
    ? Effect.undefined
    : digest.digestHex(Digest.sha256, new TextEncoder().encode(normalized));
}

const readRolloutHashUnbounded = Effect.fnUntraced(
  function* (rolloutPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const digest = yield* Digest.Digest;
    // Keep the native read slot occupied until an in-flight libuv callback actually settles.
    const info = yield* Effect.uninterruptible(fs.stat(rolloutPath));
    if (info.type !== "File") return undefined;
    const file = yield* fs.open(rolloutPath, { flag: "r" });
    const decoder = new TextDecoder("utf-8");
    let remainingBytes = MAX_ROLLOUT_PREFIX_BYTES;
    let pending = "";
    while (remainingBytes > 0) {
      const chunk = yield* Effect.uninterruptible(
        file.readAlloc(Math.min(remainingBytes, 16 * 1024)),
      );
      if (Option.isNone(chunk)) {
        const lastLine = pending + decoder.decode();
        if (lastLine === "") return undefined;
        const entry = yield* decodeRolloutEntry(lastLine);
        return isSessionMeta(entry) ? yield* hashBaseInstructions(digest, entry) : undefined;
      }
      remainingBytes -= chunk.value.length;
      const lines = (pending + decoder.decode(chunk.value, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const entry = yield* decodeRolloutEntry(line);
        if (isSessionMeta(entry)) return yield* hashBaseInstructions(digest, entry);
      }
    }
    // At the byte limit the last line may be truncated.
    return undefined;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

export const readCodexBaseInstructionsHash = Effect.fn("readCodexBaseInstructionsHash")(
  function* (rolloutPath: string, options?: { readonly onTimeout?: () => void }) {
    const existing = inFlightRolloutReads.get(rolloutPath);
    if (existing !== undefined) {
      return yield* Deferred.await(existing).pipe(
        Effect.timeoutOrElse({
          duration: ROLLOUT_READ_TIMEOUT,
          orElse: () => {
            options?.onTimeout?.();
            return Effect.undefined;
          },
        }),
      );
    }
    const started = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const raced = inFlightRolloutReads.get(rolloutPath);
        if (raced !== undefined) return { done: raced, fiber: undefined };
        if (activeNativeRolloutReads >= MAX_CONCURRENT_ROLLOUT_READS) return undefined;
        activeNativeRolloutReads += 1;
        const done = yield* Deferred.make<string | undefined>();
        inFlightRolloutReads.set(rolloutPath, done);
        // `FileSystem.open` runs in an uninterruptible acquisition, so bound the caller's wait
        // independently and interrupt cleanup in the background if the open/read stalls.
        const fiber = yield* readRolloutHashUnbounded(rolloutPath).pipe(
          Effect.tap((hash) => Deferred.succeed(done, hash)),
          Effect.onInterrupt(() => Deferred.succeed(done, undefined)),
          Effect.ensuring(
            Effect.sync(() => {
              activeNativeRolloutReads = Math.max(0, activeNativeRolloutReads - 1);
              if (inFlightRolloutReads.get(rolloutPath) === done) {
                inFlightRolloutReads.delete(rolloutPath);
              }
            }),
          ),
          Effect.forkDetach,
        );
        return { done, fiber };
      }),
    );
    if (started === undefined) return undefined;
    return yield* Deferred.await(started.done).pipe(
      Effect.timeoutOrElse({
        duration: ROLLOUT_READ_TIMEOUT,
        orElse: () => {
          options?.onTimeout?.();
          return started.fiber === undefined
            ? Effect.undefined
            : Effect.forkDetach(Fiber.interrupt(started.fiber)).pipe(Effect.as(undefined));
        },
      }),
    );
  },
  Effect.orElseSucceed(() => undefined),
);
