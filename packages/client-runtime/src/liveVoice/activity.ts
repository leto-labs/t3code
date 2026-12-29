import type { MessageId } from "@t3tools/contracts/baseSchemas";

import type { ThreadStructure } from "../state/models.ts";

/** What a connected call is doing. */
export type LiveVoiceActivity = "listening" | "thinking" | "speaking";

/** Each engine tells these three in its own way. Of what it cannot know, it says no. */
export const liveVoiceActivity = (call: {
  /** A reply can be heard, which it cannot while the user talks over it. */
  readonly isHeard: boolean;
  readonly isUserTalking: boolean;
  /** Something was asked, and nothing has been said about it yet. */
  readonly isAsked: boolean;
}): LiveVoiceActivity => {
  if (call.isHeard) return "speaking";
  return call.isAsked && !call.isUserTalking ? "thinking" : "listening";
};

const isAtWork = ({ queueHeld, status }: ThreadStructure["runs"][number]): boolean =>
  status === "preparing" ||
  status === "starting" ||
  status === "running" ||
  (status === "queued" && queueHeld !== true);

/**
 * What a thread's agent answers now, one message for each run: the last one that the agent read, or
 * the one that started the run. One that joins a run is pending until it is read, except where the
 * provider does not say.
 */
export function messagesAtWork(thread: ThreadStructure | null): ReadonlyArray<MessageId> {
  const runs = thread?.runs.filter(isAtWork) ?? [];
  if (thread === null || runs.length === 0) return [];
  // The agent waits for the user, not the other way round.
  if (thread.runtimeRequests.some((r) => r.status === "pending" && r.kind !== "dynamic_tool_call"))
    return [];
  return runs.map(({ id, userMessageId }) => {
    let latest = { messageId: userMessageId, ordinal: -Infinity };
    for (const item of thread.turnItems)
      if (
        item.type === "user_message" &&
        item.runId === id &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
        item.status === "completed" &&
        item.ordinal > latest.ordinal
      )
        latest = item;
    return latest.messageId;
  });
}
