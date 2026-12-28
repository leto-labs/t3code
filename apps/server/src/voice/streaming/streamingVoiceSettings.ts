import { CommandId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  liveVoiceHandoffMessageId,
  type LiveVoiceHandoffConfig,
} from "@t3tools/contracts/liveVoice";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { selectionChangedSince } from "../liveVoiceSelection.ts";

/** A request joined a turn whose modes the user had just changed, so that turn was stopped. */
export class StreamingVoiceModesChangedError extends Schema.TaggedError<StreamingVoiceModesChangedError>()(
  "StreamingVoiceModesChangedError",
  { threadId: ThreadId },
) {
  override get message() {
    return "The thread's permissions changed while a spoken request was sent.";
  }
}

interface Modes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

interface SettingsPick {
  readonly number: number;
  readonly settings: LiveVoiceHandoffConfig;
  /** The last thread event seen before the model pick, or null once the thread supersedes it. */
  modelAfter: number | null;
  /** The same for the permission and interaction modes, or null once they were applied. */
  modesAfter: number | null;
}

const MODE_EVENTS = ["thread.runtime-mode-updated", "thread.interaction-mode-updated"] as const;

/**
 * The run settings the user picked for a call. The modes go to the thread once, as soon as they are
 * picked: applied before every request, they would undo stricter ones set in the thread since.
 */
export const makeStreamingVoiceSettings = Effect.fn("StreamingVoice.makeSettings")(
  function* (input: {
    readonly callId: string;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    /** The thread's last event when the client asked for `runConfig`. */
    readonly pickedAfter: number;
    /** Undefined leaves the thread's own settings alone. */
    readonly runConfig: LiveVoiceHandoffConfig | undefined;
    readonly warn: (message: string) => (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  }) {
    const { callId, projectId, threadId, warn } = input;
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

    /** The last time anyone but this command set a mode in that part of the thread's events. */
    const lastModes = (
      eventType: OrchestrationV2DomainEvent["type"],
      afterSequence: number,
      throughSequence: number,
      ownCommandId?: CommandId,
    ) =>
      throughSequence <= afterSequence
        ? Effect.succeedNone
        : threads
            .streamStoredEventsFrom({ threadId, afterSequence, throughSequence, eventType })
            .pipe(
              Stream.filter(({ commandId }) => commandId === null || commandId !== ownCommandId),
              Stream.runLast,
              Effect.map(
                Option.flatMap(({ event }) =>
                  event.type === "thread.runtime-mode-updated" ||
                  event.type === "thread.interaction-mode-updated"
                    ? Option.some<Modes>(event.payload)
                    : Option.none(),
                ),
              ),
            );

    const applyMode = Effect.fn("StreamingVoice.applyMode")(function* <E>(mode: {
      readonly eventType: (typeof MODE_EVENTS)[number];
      readonly commandId: CommandId;
      readonly afterSequence: number;
      readonly isIn: (modes: Modes) => boolean;
      readonly set: (
        commandId: CommandId,
        modes: Modes,
      ) => Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, E>;
      readonly wanted: Modes;
    }) {
      const { commandId, eventType, set } = mode;
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      const throughSequence = yield* threads.getThreadEventSequence(threadId);
      if (mode.isIn(thread)) return;
      if (Option.isSome(yield* lastModes(eventType, mode.afterSequence, throughSequence))) return;
      const { sequence } = yield* set(commandId, mode.wanted);
      // The user can have set it while this waited for the thread, and theirs is the newer pick.
      const theirs = yield* lastModes(eventType, throughSequence, sequence, commandId);
      if (Option.isSome(theirs)) yield* set(CommandId.make(`${commandId}:restored`), theirs.value);
    });

    const applyModes = Effect.fn("StreamingVoice.applyModes")(function* () {
      if (pick === undefined || pick.modesAfter === null) return;
      const { modesAfter: afterSequence, number, settings } = pick;
      const { interactionMode, runtimeMode } = settings;
      const id = liveVoiceHandoffMessageId(threadId, `${callId}:settings:${number}`);
      const shared = { afterSequence, wanted: settings };
      yield* applyMode({
        ...shared,
        eventType: "thread.runtime-mode-updated",
        commandId: CommandId.make(`${id}:runtime-mode`),
        isIn: (modes) => modes.runtimeMode === runtimeMode,
        set: (commandId, modes) =>
          threads.dispatch({
            type: "thread.runtime-mode.set",
            commandId,
            threadId,
            runtimeMode: modes.runtimeMode,
          }),
      });
      yield* applyMode({
        ...shared,
        eventType: "thread.interaction-mode-updated",
        commandId: CommandId.make(`${id}:interaction-mode`),
        isIn: (modes) => modes.interactionMode === interactionMode,
        set: (commandId, modes) =>
          threads.dispatch({
            type: "thread.interaction-mode.set",
            commandId,
            threadId,
            interactionMode: modes.interactionMode,
          }),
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
      sendWith: Effect.fn("StreamingVoice.sendWith")(function* <E, R>(
        commandId: CommandId,
        send: (options: {
          readonly modelSelection?: ModelSelection;
          readonly mode: "auto" | "queue";
        }) => Effect.Effect<ThreadManagementService.ThreadManagementSendResult, E, R>,
      ) {
        yield* applyModes();
        const modelSelection = yield* pickModel();
        const readAfter = yield* threads.getThreadEventSequence(threadId);
        const joins = yield* turnHasThreadModes();
        const sent = yield* send({
          ...(modelSelection === undefined ? {} : { modelSelection }),
          mode: joins ? "auto" : "queue",
        });
        if (sent.delivery !== "steered" || (yield* turnHasThreadModes())) return sent;
        for (const eventType of MODE_EVENTS) {
          const changed = yield* lastModes(eventType, readAfter, sent.dispatch.sequence);
          if (Option.isNone(changed)) continue;
          // Nothing takes a steer back, so only stopping the turn keeps it from running this way.
          yield* threads.interruptThread({
            projectId,
            commandId: CommandId.make(`${commandId}:stop`),
            threadId,
            runId: sent.run.id,
            reason: "Its permissions changed as a spoken request joined it",
          });
          return yield* new StreamingVoiceModesChangedError({ threadId });
        }
        return sent;
      }, settling.withPermit),
    };
  },
);
