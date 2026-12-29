import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import {
  liveVoiceSettingsCommandId,
  modeChangedSince,
  selectionChangedSince,
  makeSpokenModelPick,
  type SpokenModelPick,
} from "../liveVoiceSelection.ts";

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
    /** Whether the call is on the thread. Once it has left, what it still sends can only tighten. */
    readonly isHere: () => boolean;
    readonly warn: (message: string) => (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  }) {
    const { callId, isHere, threadId, warn } = input;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const scope = yield* Effect.scope;
    /** Held while a request is sent, so that settings change before or after it. */
    const settling = yield* Semaphore.make(1);
    /** Held while modes are written, so that the call leaves the thread before or after it. */
    const writing = yield* Semaphore.make(1);
    let picked = 0;
    const makePick = (settings: LiveVoiceHandoffConfig, afterSequence: number): SettingsPick => ({
      number: picked,
      settings,
      modelAfter: afterSequence,
      modesAfter: afterSequence,
    });
    const spokenModel = makeSpokenModelPick();
    let pick = input.runConfig && makePick(input.runConfig, input.pickedAfter);

    const applyModes = Effect.fn("StreamingVoice.applyModes")(function* () {
      // The call can come back meanwhile, which clears `pick`.
      const written = pick;
      if (written === undefined || written.modesAfter === null) return;
      const { modesAfter: afterSequence, number, settings } = written;
      // A call counts its picks anew on each thread, and also when it comes back to one.
      const change = `${callId}:${threadId}:${afterSequence}:${number}`;
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      const { interactionMode, runtimeMode } = settings;
      if (
        thread.runtimeMode !== runtimeMode &&
        (isHere() || isRuntimeModeAbove(thread.runtimeMode, runtimeMode)) &&
        !(yield* modeChangedSince(threads, threadId, afterSequence, "thread.runtime-mode-updated"))
      )
        yield* threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: liveVoiceSettingsCommandId(change, "runtime-mode"),
          threadId,
          runtimeMode,
        });
      if (
        thread.interactionMode !== interactionMode &&
        (isHere() || interactionMode === "plan") &&
        !(yield* modeChangedSince(
          threads,
          threadId,
          afterSequence,
          "thread.interaction-mode-updated",
        ))
      )
        yield* threads.dispatch({
          type: "thread.interaction-mode.set",
          commandId: liveVoiceSettingsCommandId(change, "interaction-mode"),
          threadId,
          interactionMode,
        });
      // Until then, every request tries again and fails rather than run with other permissions.
      written.modesAfter = null;
    }, writing.withPermit);

    /** The model picked for the call, until the user picks another one in the thread. */
    const pickModel = Effect.fn("StreamingVoice.pickModel")(function* () {
      const chosen = pick;
      if (chosen === undefined || chosen.modelAfter === null) return undefined;
      const { changed, throughSequence } = yield* selectionChangedSince(
        threads,
        threadId,
        chosen.modelAfter,
      );
      chosen.modelAfter = changed ? null : throughSequence;
      return changed ? undefined : chosen.settings.modelSelection;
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
      /** The call comes back. The thread's own settings count until some are picked for it again. */
      forget: () => {
        picked += 1;
        pick = undefined;
        spokenModel.clear();
      },
      /** Runs while no modes are being written. */
      betweenWrites: writing.withPermit,
      selectModel: (selection: SpokenModelPick) => spokenModel.set(selection),
      clearSpokenModel: spokenModel.clear,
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
              const previous = pick;
              spokenModel.configure(settings.modelSelection, previous?.settings.modelSelection);
              pick = Option.isSome(pickedAfter) ? makePick(settings, pickedAfter.value) : undefined;
              if (pick && previous) {
                const sameModel = modelSelectionsEqual(
                  previous.settings.modelSelection,
                  settings.modelSelection,
                );
                if (sameModel) pick.modelAfter = previous.modelAfter;
                if (
                  !sameModel &&
                  previous.settings.runtimeMode === settings.runtimeMode &&
                  previous.settings.interactionMode === settings.interactionMode
                )
                  pick.modesAfter = previous.modesAfter;
              }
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
        const spoken = yield* spokenModel.settings(threads, threadId);
        const modelSelection = spoken?.modelSelection ?? (yield* pickModel());
        // Last, since a change after this look at the turn goes unnoticed, as for a typed message.
        const mode = spoken?.mode ?? ((yield* turnHasThreadModes()) ? "auto" : "queue");
        return yield* send({ ...(modelSelection === undefined ? {} : { modelSelection }), mode });
      }, settling.withPermit),
    };
  },
);
