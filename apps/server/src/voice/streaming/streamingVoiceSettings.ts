import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import {
  applyVoiceModes,
  selectionChangedSince,
  makeSpokenModelPick,
  type SpokenModelPick,
} from "../liveVoiceSelection.ts";

interface SettingsPick {
  readonly settings: LiveVoiceHandoffConfig;
  /** The last thread event seen before the model pick, or null once the thread supersedes it. */
  modelAfter: number | null;
  /** The same for the permission and interaction modes, or null once they were applied. */
  modesAfter: number | null;
}

/** What was picked for a call and what the thread cannot tell of it. */
export interface StreamingVoicePicks {
  readonly pick: SettingsPick | undefined;
  readonly spokenModel: ReturnType<typeof makeSpokenModelPick>;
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
    /**
     * Those of the lost call that comes back by itself. They count from when they were picked, so
     * that nothing set in the thread meanwhile is undone.
     */
    readonly lastPicks: StreamingVoicePicks | undefined;
    /** Whether the call is on the thread. Once it has left, what it still sends can only tighten. */
    readonly isHere: () => boolean;
    readonly warn: (message: string) => (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  }) {
    const { callId, isHere, threadId, warn } = input;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const random = yield* SecureRandom.SecureRandom;
    const scope = yield* Effect.scope;
    /** Held while a request is sent, so that settings change before or after it. */
    const settling = yield* Semaphore.make(1);
    /** Held while modes are written, so that the call leaves the thread before or after it. */
    const writing = yield* Semaphore.make(1);
    let picked = 0;
    const makePick = (settings: LiveVoiceHandoffConfig, afterSequence: number): SettingsPick => ({
      settings,
      modelAfter: afterSequence,
      modesAfter: afterSequence,
    });
    const spokenModel = input.lastPicks?.spokenModel ?? makeSpokenModelPick();
    let pick =
      input.runConfig === undefined
        ? input.lastPicks?.pick
        : makePick(input.runConfig, input.pickedAfter);

    const applyModes = Effect.fn("StreamingVoice.applyModes")(function* () {
      // The call can come back meanwhile, which clears `pick`.
      const written = pick;
      if (written === undefined || written.modesAfter === null) return;
      const isDone = yield* applyVoiceModes(
        threads,
        threadId,
        written.settings,
        written.modesAfter,
        `${callId}:${yield* random.uuidV4()}`,
        isHere,
      );
      // Until then, every request tries again.
      if (isDone) written.modesAfter = null;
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

    yield* applyModes().pipe(
      Effect.catchCause(warn("Streaming voice could not apply its run settings.")),
    );

    return {
      picks: (): StreamingVoicePicks => ({ pick, spokenModel }),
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
      /** Tries again what a running turn held up. */
      retryModes: applyModes().pipe(
        settling.withPermit,
        Effect.catchCause(warn("Streaming voice could not apply its run settings.")),
        Effect.forkIn(scope),
      ),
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
       * Sends a request with the latest settings in place. Dispatch lets it join the running turn
       * only if that has the thread's modes, and otherwise gives it a turn of its own.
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
        return yield* send({
          ...(modelSelection === undefined ? {} : { modelSelection }),
          mode: spoken?.mode ?? "auto",
        });
      }, settling.withPermit),
    };
  },
);
