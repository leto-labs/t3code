import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

/**
 * Reads a thread's provider sessions ahead of the paragraph filter that stored text goes through, and
 * keeps each open for the next request. Follows one until it ends, and once however often it is asked.
 */
export const makeSessionFollower = Effect.fn("StreamingVoice.makeSessionFollower")(
  function* (input: {
    readonly callId: string;
    readonly threadId: ThreadId;
    readonly accept: (event: ProviderAdapter.ProviderAdapterEvent) => boolean;
    readonly onEvent: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<unknown>;
    readonly warn: (message: string) => (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  }) {
    const { callId, threadId, warn } = input;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const scope = yield* Effect.scope;
    // One of its own, since a call can still be unwinding when the next one holds the session. As a
    // negative number it reads as a turn from before all others, which Force stop does not spare.
    const holdKey = `-${BigInt(`0x${callId.replaceAll("-", "")}`)}`;
    const followed = new Set<ProviderAdapter.ProviderAdapterSessionRuntime>();

    const holdSession = Effect.fnUntraced(
      function* (providerSessionId: ProviderSessionId) {
        const { providerThreads } = yield* threads.getThreadRecords(threadId, ["providerThreads"]);
        const providerThread = providerThreads.findLast(
          (candidate) =>
            candidate.providerSessionId === providerSessionId && candidate.appThreadId === threadId,
        );
        if (providerThread !== undefined)
          yield* sessions.keepAlive({
            providerSessionId,
            providerThreadId: providerThread.id,
            key: holdKey,
          });
        return yield* Effect.never;
      },
      Effect.catchCause((cause) =>
        Effect.andThen(warn("Streaming voice could not hold its session.")(cause), Effect.never),
      ),
    );

    return Effect.fn("StreamingVoice.followSession")(function* (
      providerSessionId: ProviderSessionId,
    ) {
      const found = yield* sessions.get(providerSessionId, { touchActivity: false });
      const runtime = Option.getOrUndefined(found);
      if (runtime?.subscribeEvents === undefined || followed.has(runtime)) return;
      followed.add(runtime);
      const { subscribeEvents } = runtime;
      yield* Effect.gen(function* () {
        const { events } = yield* Effect.acquireRelease(
          subscribeEvents(input.accept),
          ({ close }) => close,
        );
        yield* Stream.runForEach(events, input.onEvent).pipe(
          Effect.ignoreCause,
          Effect.raceFirst(holdSession(providerSessionId)),
        );
      }).pipe(
        Effect.scoped,
        Effect.ensuring(Effect.sync(() => followed.delete(runtime))),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    });
  },
);
