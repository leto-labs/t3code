import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveVoiceMessageId,
  liveVoiceHandoffMessageId,
  type LiveVoiceHandoffConfig,
} from "@t3tools/contracts/liveVoice";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { selectionChangedSince } from "../liveVoiceSelection.ts";

interface SettingsPick {
  readonly number: number;
  readonly settings: LiveVoiceHandoffConfig;
  /** The last thread event seen before the model pick, or null once the thread supersedes it. */
  modelAfter: number | null;
  /** The same for the permission and interaction modes, or null once they were applied. */
  modesAfter: number | null;
}

/**
 * The run settings the user picked for a call. The modes go to the thread once, as soon as they are
 * picked: applied before every request, they would undo stricter ones set in the thread since.
 */
export const makeStreamingVoiceSettings = Effect.fn("StreamingVoice.makeSettings")(
  function* (input: {
    readonly callId: string;
    readonly threadId: ThreadId;
    /** The thread's last event when the client asked for `runConfig`. */
    readonly pickedAfter: number;
    /** Undefined leaves the thread's own settings alone. */
    readonly runConfig: LiveVoiceHandoffConfig | undefined;
    readonly warn: (message: string) => (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  }) {
    const { callId, threadId, warn } = input;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const scope = yield* Effect.scope;
    /** Held while a request is sent, so that settings change before or after it. */
    const settling = yield* Semaphore.make(1);
    let picked = 0;
    const makePick = (settings: LiveVoiceHandoffConfig, afterSequence: number): SettingsPick => ({
      number: picked,
      settings,
      modelAfter: afterSequence,
      modesAfter: afterSequence,
    });
    let pick = input.runConfig && makePick(input.runConfig, input.pickedAfter);

    const applyModes = Effect.fn("StreamingVoice.applyModes")(function* () {
      if (pick === undefined || pick.modesAfter === null) return;
      const { modesAfter: afterSequence, number, settings } = pick;
      const commandId = liveVoiceHandoffMessageId(threadId, `${callId}:settings:${number}`);
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      const throughSequence = yield* threads.getThreadEventSequence(threadId);
      const isChanged = (eventType: OrchestrationV2DomainEvent["type"]) =>
        throughSequence <= afterSequence
          ? Effect.succeed(false)
          : threads
              .streamStoredEventsFrom({ threadId, afterSequence, throughSequence, eventType })
              .pipe(
                // An older pick of a call can still have been on its way when this one was made.
                Stream.filter(({ commandId: by }) => by === null || !isLiveVoiceMessageId(by)),
                Stream.runHead,
                Effect.map(Option.isSome),
              );
      const { interactionMode, runtimeMode } = settings;
      if (thread.runtimeMode !== runtimeMode && !(yield* isChanged("thread.runtime-mode-updated")))
        yield* threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`${commandId}:runtime-mode`),
          threadId,
          runtimeMode,
        });
      if (
        thread.interactionMode !== interactionMode &&
        !(yield* isChanged("thread.interaction-mode-updated"))
      )
        yield* threads.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(`${commandId}:interaction-mode`),
          threadId,
          interactionMode,
        });
      // Until then, every request tries again and fails rather than run with other permissions.
      pick.modesAfter = null;
    });

    /** The model picked for the call, until the user picks another one in the thread. */
    const pickModel = Effect.fn("StreamingVoice.pickModel")(function* () {
      if (pick === undefined || pick.modelAfter === null) return undefined;
      const { changed, throughSequence } = yield* selectionChangedSince(
        threads,
        threadId,
        pick.modelAfter,
      );
      pick.modelAfter = changed ? null : throughSequence;
      return changed ? undefined : pick.settings.modelSelection;
    });

    /** Whether the running turn has the thread's modes. It keeps those it started with. */
    const turnHasThreadModes = Effect.fn("StreamingVoice.turnHasThreadModes")(function* () {
      const { runs, thread } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      });
      const running = runs.at(-1);
      if (running === undefined) return true;
      const { attempts } = yield* threads.getThreadRecords(threadId, ["attempts"], {
        attemptIds: running.activeAttemptId === null ? [] : [running.activeAttemptId],
      });
      const started = attempts[0]?.startedModes;
      return (
        started?.runtimeMode === thread.runtimeMode &&
        started.interactionMode === thread.interactionMode
      );
    });

    yield* applyModes().pipe(
      Effect.catchCause(warn("Streaming voice could not apply its run settings.")),
    );

    return {
      /** Takes newer settings for all requests not sent yet. Does not wait for one being sent. */
      configure: Effect.fn("StreamingVoice.configure")(
        function* (settings: LiveVoiceHandoffConfig) {
          const number = (picked += 1);
          // Read before it waits, since what the user sets in the thread meanwhile is newer.
          const pickedAfter = yield* threads.getThreadEventSequence(threadId).pipe(Effect.option);
          yield* settling.withPermit(
            Effect.gen(function* () {
              if (number !== picked) return;
              // Without that read, the thread's own settings are the safe ones.
              pick = Option.isSome(pickedAfter) ? makePick(settings, pickedAfter.value) : undefined;
              yield* applyModes();
            }),
          );
        },
        Effect.catchCause(warn("Streaming voice could not take new run settings.")),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      ),
      /**
       * Sends a request with the latest settings in place. It joins the running turn only if that has
       * the thread's modes, and otherwise gets a turn of its own.
       */
      sendWith: Effect.fn("StreamingVoice.sendWith")(function* <A, E, R>(
        send: (options: {
          readonly modelSelection?: ModelSelection;
          readonly mode: "auto" | "queue";
        }) => Effect.Effect<A, E, R>,
      ) {
        yield* applyModes();
        const modelSelection = yield* pickModel();
        // Last, since a change after this look at the turn goes unnoticed, as for a typed message.
        const mode = (yield* turnHasThreadModes()) ? "auto" : "queue";
        return yield* send({ ...(modelSelection === undefined ? {} : { modelSelection }), mode });
      }, settling.withPermit),
    };
  },
);
