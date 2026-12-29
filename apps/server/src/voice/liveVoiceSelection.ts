import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isLiveVoiceMessageId, LiveVoiceRpcError } from "@t3tools/contracts/liveVoice";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  ACTIVE_RUN_STATUSES,
  type ThreadManagementServiceShape,
} from "../orchestration-v2/ThreadManagementService.ts";

const SETTINGS_PREFIX = "live-voice:settings:";

/** Marks a mode change that a call makes for its user, on either engine. */
export const liveVoiceSettingsCommandId = (
  change: string,
  mode: "runtime-mode" | "interaction-mode",
) => CommandId.make(`${SETTINGS_PREFIX}${change}:${mode}`);

/**
 * Whether the user changed the mode in the thread since. An earlier pick of this call, or of one
 * that it replaced, can still arrive late and is no newer choice.
 */
export const modeChangedSince = Effect.fnUntraced(function* (
  threads: ThreadManagementServiceShape,
  threadId: ThreadId,
  afterSequence: number,
  eventType: "thread.runtime-mode-updated" | "thread.interaction-mode-updated",
) {
  const throughSequence = yield* threads.getThreadEventSequence(threadId);
  if (throughSequence <= afterSequence) return false;
  return yield* threads
    .streamStoredEventsFrom({ threadId, afterSequence, throughSequence, eventType })
    .pipe(
      Stream.filter(({ commandId }) => !commandId?.startsWith(SETTINGS_PREFIX)),
      Stream.runHead,
      Effect.map(Option.isSome),
    );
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
