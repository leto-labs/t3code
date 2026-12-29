import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveVoiceMessageId,
  type LiveVoiceHandoffConfig,
  LiveVoiceRpcError,
} from "@t3tools/contracts/liveVoice";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  ACTIVE_RUN_STATUSES,
  type ThreadManagementServiceShape,
} from "../orchestration-v2/ThreadManagementService.ts";
import { VOICE_SETTINGS_COMMAND_PREFIX } from "../orchestration-v2/ThreadModes.ts";
import { BACKGROUND_WORK_REFUSALS } from "../orchestration-v2/UserFacingErrors.ts";

/** Why the thread can't take a permission mode yet, for a refusal that passes by itself. */
const modeMustWait = (cause: unknown): string | undefined =>
  cause === BACKGROUND_WORK_REFUSALS.sessionChange
    ? "The agent still has work running in the background with the old permissions. Stop it, or ask again when it's done."
    : typeof cause === "string" && cause.includes("has an active turn.")
      ? "The agent is still working with the old permissions. Stop it, or ask again when it's done."
      : undefined;

/**
 * Gives the thread the modes picked for a call, and returns whether that is done. A looser
 * permission mode can wait for a running turn, since the thread keeps its stricter one. While a
 * stricter one has to wait, this fails with the reason, and nothing may be sent.
 */
export const applyVoiceModes = Effect.fn("LiveVoice.applyModes")(function* (
  threads: ThreadManagementServiceShape,
  threadId: ThreadId,
  { interactionMode, runtimeMode }: LiveVoiceHandoffConfig,
  /** Anything set in the thread since stays. */
  unlessChangedSince: number,
  /** New for each attempt, since the thread answers a refused command the same way ever after. */
  attemptId: string,
  /** A call that has left the thread can only make it stricter. */
  isHere: () => boolean,
) {
  const commandId = (mode: "runtime-mode" | "interaction-mode") =>
    CommandId.make(`${VOICE_SETTINGS_COMMAND_PREFIX}${attemptId}:${mode}`);
  const { thread } = yield* threads.getThreadRecords(threadId, []);
  const isStricter = isRuntimeModeAbove(thread.runtimeMode, runtimeMode);
  let waits: string | undefined;
  if (thread.runtimeMode !== runtimeMode && (isHere() || isStricter))
    waits = yield* threads
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: commandId("runtime-mode"),
        threadId,
        runtimeMode,
        unlessChangedSince,
      })
      .pipe(
        Effect.as(undefined),
        Effect.catchTags({
          OrchestratorDispatchError: (error) => {
            const reason = modeMustWait(error.cause);
            return reason === undefined ? Effect.fail(error) : Effect.succeed(reason);
          },
        }),
      );
  if (waits !== undefined && isStricter)
    return yield* new LiveVoiceRpcError({ threadId, message: waits });
  if (thread.interactionMode !== interactionMode && (isHere() || interactionMode === "plan"))
    yield* threads.dispatch({
      type: "thread.interaction-mode.set",
      commandId: commandId("interaction-mode"),
      threadId,
      interactionMode,
      unlessChangedSince,
    });
  return waits === undefined;
});

// A spoken send can persist its own model. Only a separate selection supersedes a draft or queued pick.
export const selectionChangedSince = Effect.fnUntraced(function* (
  threads: ThreadManagementServiceShape,
  threadId: ThreadId,
  afterSequence: number,
) {
  const throughSequence = yield* threads.getThreadEventSequence(threadId);
  if (throughSequence > afterSequence) {
    for (const eventType of [
      "thread.model-selection-updated",
      "thread.provider-switched",
    ] as const) {
      const change = yield* threads
        .streamStoredEventsFrom({ threadId, afterSequence, throughSequence, eventType })
        .pipe(
          Stream.filter(({ commandId }) => commandId === null || !isLiveVoiceMessageId(commandId)),
          Stream.runHead,
        );
      if (Option.isSome(change)) return { throughSequence, changed: true };
    }
  }
  return { throughSequence, changed: false };
});

export interface SpokenModelPick {
  readonly commandId: CommandId;
  readonly selection: ModelSelection;
  readonly previous: ModelSelection;
  readonly after: number;
  readonly check: Effect.Effect<string | undefined>;
}

const isUserQuestion = (request: OrchestrationV2RuntimeRequest) => request.kind === "user_input";

export function makeSpokenModelPick() {
  let current: SpokenModelPick | undefined;
  return {
    set(pick: SpokenModelPick) {
      current = pick;
    },
    clear() {
      current = undefined;
    },
    configure(selection: ModelSelection, last: ModelSelection | undefined) {
      if (
        current &&
        !draftModelPickMatchesThread(selection, current.selection) &&
        !draftModelPickMatchesThread(selection, last ?? current.previous)
      )
        current = undefined;
    },
    settings: Effect.fn("LiveVoice.spokenModelSettings")(function* (
      threads: ThreadManagementServiceShape,
      threadId: ThreadId,
    ) {
      const pick = current;
      if (!pick) return undefined;
      const { changed } = yield* selectionChangedSince(threads, threadId, pick.after);
      if (changed) {
        if (current === pick) current = undefined;
        return undefined;
      }
      const { runs, runtimeRequests } = yield* threads.getThreadRecords(
        threadId,
        ["runs", "runtimeRequests"],
        { runStatuses: ACTIVE_RUN_STATUSES, runtimeRequestStatuses: ["pending"] },
      );
      const questions = runtimeRequests.filter(isUserQuestion);
      if (runs.length > 0 && questions.length > 0) {
        const { nodes } = yield* threads.getThreadRecords(threadId, ["nodes"], {
          nodeIds: questions.map(({ nodeId }) => nodeId),
        });
        const asking = runs.findLast(({ id }) => nodes.some(({ runId }) => runId === id));
        if (asking) return { modelSelection: asking.modelSelection, mode: "auto" as const };
      }
      const problem = yield* pick.check;
      if (problem) return yield* new LiveVoiceRpcError({ threadId, message: problem });
      return {
        modelSelection: pick.selection,
        mode: runs.some(
          ({ modelSelection }) => !draftModelPickMatchesThread(pick.selection, modelSelection),
        )
          ? ("queue" as const)
          : undefined,
      };
    }),
  };
}
