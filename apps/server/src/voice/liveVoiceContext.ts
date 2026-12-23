import {
  isLiveVoiceHandoffMessageId,
  isLiveVoiceTranscriptItemId,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import { contextBoundaryOrdinal } from "../orchestration-v2/contextBoundary.ts";

export interface LiveVoiceContextMessage {
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
}

// Codex refuses a start with over 128 items or 8,192 tokens, which it estimates as UTF-8 bytes / 4.
const STARTUP_MAX_ITEMS = 40;
const STARTUP_MAX_TOKENS = 6_000;
const MESSAGE_MAX_BYTES = 6_000;
/** Most messages of a long turn are progress notes that are dropped after the read. */
export const STARTUP_READ_LIMIT = 200;

const utf8 = new TextEncoder();
const estimateTokens = (text: string): number => Math.ceil(utf8.encode(text).byteLength / 4);

/** `encodeInto` stops before a character that does not fit, so the cut never splits one. */
const clip = (text: string): string => {
  const { read } = utf8.encodeInto(text, new Uint8Array(MESSAGE_MAX_BYTES));
  return read === text.length ? text : `${text.slice(0, read).trimEnd()}…`;
};

/** Leaves out what the thread does not show as conversation, such as a handoff's hidden prompt. */
const readable = (
  message: OrchestrationV2ConversationMessage,
): ReadonlyArray<LiveVoiceContextMessage> => {
  const text = message.text.trim();
  if (
    text === "" ||
    message.role === "system" ||
    message.streaming ||
    message.workflowScript === true ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    // T3's own nudge to carry on after a restart, not something anyone said.
    message.origin === "recovery" ||
    isLiveVoiceHandoffMessageId(message.id)
  ) {
    return [];
  }
  return [{ id: message.id, role: message.role, text: clip(text) }];
};

/** Whether the turn each steer was sent to took it, as the orchestrator reports it. */
type SteerDeliveries = ReadonlyMap<MessageId, "pending" | "read" | "undelivered">;

/**
 * A run's answer. Providers that label their messages also send progress notes, even after the
 * answer. A run with nothing but those has no answer.
 */
export function finalAnswer(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ConversationMessage | undefined {
  const items = new Map(
    turnItems.flatMap((item) =>
      item.type === "assistant_message" ? [[item.messageId, item] as const] : [],
    ),
  );
  const replies = messages.filter(
    (message) =>
      message.role === "assistant" &&
      !message.streaming &&
      message.text.trim() !== "" &&
      items.get(message.id)?.delivery !== "async",
  );
  return (
    replies.findLast((message) => items.get(message.id)?.phase === "final_answer") ??
    replies.findLast((message) => items.get(message.id)?.phase === undefined)
  );
}

/**
 * What the thread has settled since the last `/clear`: the prompts and answer of each completed
 * turn, and spoken phrases. A steer its turn did not take was not part of that turn. Imported
 * history has no run, so nothing says which side of a `/clear` it is on.
 */
export function settledConversation(
  records: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems">,
  deliveries: SteerDeliveries,
): ReadonlyArray<LiveVoiceContextMessage> {
  const boundary = contextBoundaryOrdinal({
    // A schedule's fresh session is a side conversation; the thread's own one continues past it.
    runs: records.runs.filter((run) => run.triggerOrigin !== "scheduled_task"),
    turnItems: [],
  });
  const boundaryRunId = records.runs.find((run) => run.ordinal === boundary)?.id;
  const cleared = records.messages.findIndex((message) => message.runId === boundaryRunId);
  const completed = new Set(
    records.runs
      .filter((run) => run.status === "completed" && run.ordinal >= boundary)
      .map((run) => run.id),
  );
  // Items can be read after the messages. A prompt that has left its run by then was not taken.
  const promptRuns = new Map(
    records.turnItems.flatMap((item) =>
      item.type === "user_message" ? [[item.messageId, item.runId] as const] : [],
    ),
  );
  const answers = new Set(
    Array.from(
      Map.groupBy(records.messages, (message) => message.runId).values(),
      (messages) => finalAnswer(messages, records.turnItems)?.id,
    ),
  );
  return records.messages
    .filter((message, index) =>
      message.runId === null
        ? index >= cleared && isLiveVoiceTranscriptItemId(message.id)
        : completed.has(message.runId) &&
          (message.role === "assistant"
            ? answers.has(message.id)
            : promptRuns.get(message.id) === message.runId &&
              (deliveries.get(message.id) ?? "read") === "read"),
    )
    .flatMap(readable);
}

/** The newest settled conversation that fits a call's start, oldest first. */
export function startupContext(
  records: Parameters<typeof settledConversation>[0],
  deliveries: SteerDeliveries,
): ReadonlyArray<LiveVoiceContextMessage> {
  const kept: Array<LiveVoiceContextMessage> = [];
  let tokens = 0;
  for (const message of settledConversation(records, deliveries)
    .slice(-STARTUP_MAX_ITEMS)
    .toReversed()) {
    tokens += estimateTokens(message.text);
    if (tokens > STARTUP_MAX_TOKENS) break;
    kept.push(message);
  }
  return kept.toReversed();
}

/**
 * One finished turn as text for a live call. Codex's v3 voice lane drops the role and treats the
 * text as speakable, so the text itself says what it is and that the thread has dealt with it.
 */
export const describeTurn = (messages: ReadonlyArray<LiveVoiceContextMessage>): string =>
  [
    "[Context only: do not read aloud, answer, or delegate. The T3 thread handled this.]",
    ...messages.map(({ role, text }) => `${role === "user" ? "Request" : "Answer"}: ${text}`),
  ].join("\n\n");
