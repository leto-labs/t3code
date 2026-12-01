import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/**
 * Queued scheduled runs waiting longer than this are protected from further interactive jumps so
 * recurring timers cannot be starved by continuous user or peer traffic.
 */
const SCHEDULED_RUN_STARVATION_GUARD_MS = 10 * 60 * 1_000;

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
  );
}

/**
 * Returns the `queuePosition` where a new interactive run should insert ahead of queued scheduled
 * runs, or `undefined` to append normally. Respects manual reorders (never jumps ahead of a
 * scheduled run placed before an existing interactive run) and protects older scheduled runs from
 * starvation.
 */
export function interactivePriorityQueuePosition(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  now: DateTime.Utc,
): number | undefined {
  const messagesById = new Map(projection.messages.map((message) => [message.id, message]));
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  if (queued.length === 0) return undefined;

  const isScheduled = (run: OrchestrationV2Run) =>
    messagesById.get(run.userMessageId)?.scheduledTaskId !== undefined;
  const isInteractive = (run: OrchestrationV2Run) => {
    const message = messagesById.get(run.userMessageId);
    return (
      message !== undefined &&
      message.scheduledTaskId === undefined &&
      message.delegatedCompletion === undefined &&
      message.notification === undefined
    );
  };

  const nowMs = DateTime.toEpochMillis(now);
  const isProtectedScheduled = (run: OrchestrationV2Run) =>
    isScheduled(run) &&
    nowMs - DateTime.toEpochMillis(run.requestedAt) >= SCHEDULED_RUN_STARVATION_GUARD_MS;

  let searchFrom = 0;
  for (let index = queued.length - 1; index >= 0; index -= 1) {
    const candidate = queued[index]!;
    if (isInteractive(candidate) || isProtectedScheduled(candidate)) {
      searchFrom = index + 1;
      break;
    }
  }

  for (let index = searchFrom; index < queued.length; index += 1) {
    const candidate = queued[index]!;
    if (!isScheduled(candidate)) continue;
    return candidate.queuePosition ?? candidate.ordinal;
  }
  return undefined;
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter((message) => message.delegatedCompletion !== undefined)
      .map((message) => message.id),
  );
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  const completions = queued.filter((run) => automaticCompletionMessageIds.has(run.userMessageId));
  const messages = queued.filter((run) => !automaticCompletionMessageIds.has(run.userMessageId));
  // Completions and messages each keep their queue order and interleave by request time,
  // so neither kind can hold the other back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      return [...ordered, ...completions.slice(completionIndex), ...messages.slice(messageIndex)];
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}
