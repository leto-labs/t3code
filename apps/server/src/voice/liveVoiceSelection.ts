import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isLiveVoiceMessageId } from "@t3tools/contracts/liveVoice";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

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
  threads: ThreadManagement.ThreadManagementServiceShape,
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
  threads: ThreadManagement.ThreadManagementServiceShape,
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
