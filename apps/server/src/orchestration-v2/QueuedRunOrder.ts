import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * Queued scheduled runs waiting longer than this are protected from further interactive jumps so
 * recurring timers cannot be starved by continuous user or peer traffic.
 */
const SCHEDULED_RUN_STARVATION_GUARD_MS = 10 * 60 * 1_000;

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

function compareQueuePosition(left: OrchestrationV2Run, right: OrchestrationV2Run): number {
  return (
    (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
    left.ordinal - right.ordinal
  );
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

/**
 * Plans a new interactive run's insertion and the message-lane runs to shift. Existing rows keep
 * their relative order, including scheduled runs before interactive work and the prefix protected
 * from starvation. An undefined plan appends normally.
 */
export function planInteractiveQueueInsertion(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  now: DateTime.Utc,
) {
  const messagesById = new Map(projection.messages.map((message) => [message.id, message]));
  const queued = projection.runs
    .filter((run) => {
      const message = messagesById.get(run.userMessageId);
      return run.status === "queued" && message !== undefined && queueLane(message) === "message";
    })
    .toSorted(compareQueuePosition);

  const isScheduled = (run: OrchestrationV2Run) =>
    messagesById.get(run.userMessageId)?.scheduledTaskId !== undefined;
  const nowMs = DateTime.toEpochMillis(now);
  const protectedIndex = queued.findLastIndex(
    (run) =>
      !isScheduled(run) ||
      nowMs - DateTime.toEpochMillis(run.requestedAt) >= SCHEDULED_RUN_STARVATION_GUARD_MS,
  );
  const insertionIndex = protectedIndex + 1;
  const next = queued[insertionIndex];
  if (next === undefined) return undefined;
  const predecessor = queued[protectedIndex];
  const queuePosition = Math.max(
    next.queuePosition ?? next.ordinal,
    predecessor === undefined ? 0 : (predecessor.queuePosition ?? predecessor.ordinal) + 1,
  );
  const positionUpdates = new Map<RunId, number>();
  let previousPosition = queuePosition;
  for (const run of queued.slice(insertionIndex)) {
    const position = run.queuePosition ?? run.ordinal;
    const updatedPosition = Math.max(position, previousPosition + 1);
    if (updatedPosition !== position) positionUpdates.set(run.id, updatedPosition);
    previousPosition = updatedPosition;
  }
  return { queuePosition, positionUpdates };
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) laneByMessageId.set(message.id, queueLane(message));
  }
  queued.sort(compareQueuePosition);
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}
