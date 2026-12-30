import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import { sessionOpenInput } from "../../orchestration-v2/providerSessionOpening.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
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

/**
 * Opens a thread's session and loads its conversation as the next run would, and returns how to end
 * it when no run came. Leaves alone a thread whose next run could need something else, and an agent
 * that could go on by itself once it is loaded: one that was stopped or works towards a goal.
 */
const openAhead = Effect.fn("StreamingVoice.openAhead")(function* (
  threadId: ThreadId,
  /** The model that the user picked for the call. */
  picked: ModelSelection | undefined,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const { providerSessions, providerThreads, runs, thread } = yield* threads.getThreadRecords(
    threadId,
    ["runs", "providerThreads", "providerSessions"],
    {
      runStatuses: [...ThreadManagementService.ACTIVE_RUN_STATUSES, "queued"],
      includeLatestRun: true,
    },
  );
  const { modelSelection } = thread;
  const [run] = runs;
  const providerThread = providerThreads.find(({ id }) => id === thread.activeProviderThreadId);
  const providerSessionId = providerThread?.providerSessionId;
  if (
    runs.length !== 1 ||
    run?.status !== "completed" ||
    run.providerThreadId !== providerThread?.id ||
    providerSessionId == null ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.status === "error" ||
    providerThread.goal?.status === "active" ||
    providerThread.providerInstanceId !== modelSelection.instanceId ||
    thread.managedLaunch !== undefined ||
    (picked !== undefined && !modelSelectionsEqual(picked, modelSelection))
  )
    return Effect.void;
  const providerSession = providerSessions.find(({ id }) => id === providerSessionId);
  // An account's one Codex process can be there for other threads only.
  if (providerSession && (yield* sessions.isLive(providerSessionId))) return Effect.void;

  const { providerTurns } = yield* threads.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnThreadIds: [providerThread.id],
    latestProviderTurnOnly: true,
  });
  const aheadOfTurn = {
    appThread: thread,
    providerTurnOrdinal: (providerTurns[0]?.ordinal ?? 0) + 1,
  };
  const { resolve } = yield* RuntimePolicy.RuntimePolicyV2;
  const runtimePolicy = yield* resolve({ thread, modelSelection });
  const settings = { modelSelection, runtimePolicy };
  return yield* Effect.gen(function* () {
    const session = yield* sessions.open({
      ...sessionOpenInput({ ...settings, thread, providerThread, providerSession }),
      providerSessionId,
      initialTurnAllowsPromptSuggestions: !isDelegatedAppThread(thread),
      aheadFor: thread,
    });
    const { supportsMultipleProviderThreadsPerSession: isShared } =
      session.providerSession.capabilities.sessions;
    const end = (
      isShared
        ? // Starts the timers that the end of a run starts otherwise.
          Effect.scoped(
            sessions.keepAlive({
              providerSessionId,
              providerThreadId: providerThread.id,
              key: "-1",
            }),
          )
        : sessions.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThread.id],
            throughRunOrdinal: 0,
            keepIf: threads.getThreadShell(threadId).pipe(
              Effect.map((shell) => shell?.latestRunId !== run.id),
              Effect.orElseSucceed(() => true),
            ),
            reason: "manual_shutdown",
          })
    ).pipe(Effect.ignoreCause);
    yield* session
      .resumeThread({ ...settings, threadId, providerThread, aheadOfTurn })
      .pipe(Effect.onError(() => end));
    return end;
  }).pipe(Effect.scoped);
});

/**
 * Prepares a thread for the first request of a call, in the background. The request waits for what
 * is not done yet, and does all of it itself when this fails. What no run has used by the end of the
 * current scope ends then.
 */
export const prepareSession = Effect.fn("StreamingVoice.prepareSession")(function* (input: {
  readonly callId: string;
  readonly threadId: ThreadId;
  readonly picked: ModelSelection | undefined;
  /** Outlives the call, so that nothing is cut off while it opens. */
  readonly background: Scope.Scope;
}) {
  const { background, callId, picked, threadId } = input;
  const preparing = yield* openAhead(threadId, picked).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Streaming voice could not prepare a session.", {
        callId,
        error: causeErrorTag(cause),
      }).pipe(Effect.as(Effect.void)),
    ),
    Effect.forkIn(background),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forkIn(Effect.flatten(Fiber.join(preparing)), background),
  );
});
