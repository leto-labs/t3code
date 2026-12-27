import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { isLiveVoiceMessageId } from "@t3tools/contracts/liveVoice";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { fitsLiveVoiceText, LIVE_VOICE_TEXT_MAX_BYTES } from "@t3tools/shared/liveVoiceText";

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
const clip = (text: string, maxBytes: number, ending = "…"): string => {
  const { read } = utf8.encodeInto(text, new Uint8Array(maxBytes));
  return read === text.length ? text : `${text.slice(0, read).trimEnd()}${ending}`;
};

/**
 * Shortens text to what Codex takes into a live call at once; it refuses anything longer. Apply it
 * last, to the text exactly as sent, because every added word counts.
 */
export const boundAppendText = (text: string): string => {
  if (fitsLiveVoiceText(text)) return text;
  let shortest = 0;
  let longest = LIVE_VOICE_TEXT_MAX_BYTES;
  while (shortest < longest) {
    const middle = Math.ceil((shortest + longest) / 2);
    if (fitsLiveVoiceText(clip(text, middle))) shortest = middle;
    else longest = middle - 1;
  }
  return clip(text, shortest);
};

/** Leaves out what the thread does not show as conversation. */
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
    message.origin === "recovery"
  ) {
    return [];
  }
  return [{ id: message.id, role: message.role, text: clip(text, MESSAGE_MAX_BYTES) }];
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
        ? index >= cleared && isLiveVoiceMessageId(message.id)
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

/** Together, so that long requests leave room for the answer. */
const ANSWERED_REQUESTS_MAX_BYTES = 360;

/**
 * One finished turn as text for a live call. Codex's v3 voice lane drops the role and treats the
 * text as speakable, so the text itself says what it is and that the thread has dealt with it.
 */
export const describeTurn = (messages: ReadonlyArray<LiveVoiceContextMessage>): string => {
  const requests = messages.filter(({ role }) => role === "user").length;
  const requestBytes =
    requests === messages.length
      ? LIVE_VOICE_TEXT_MAX_BYTES
      : Math.floor(ANSWERED_REQUESTS_MAX_BYTES / requests);
  return boundAppendText(
    [
      "[Context only: do not read aloud, answer, or delegate. The T3 thread handled this.]",
      ...messages.map(({ role, text }) =>
        role === "user" ? `Request: ${clip(text, requestBytes)}` : `Answer: ${text}`,
      ),
    ].join("\n\n"),
  );
};

/** A handoff's answer for the call to speak, which reaches Codex in pieces it accepts. */
export const describeAnswer = (answer: string): string =>
  clip(answer, MESSAGE_MAX_BYTES, "… [The rest of this answer is in the T3 thread.]");

const REQUEST_REMINDER_MAX_BYTES = 120;

/**
 * A handoff's result as text the server adds to a call. Codex lets only the client's own connection
 * say which handoff a result is for, so here the text has to.
 */
export const describeResult = (request: string, result: string): string =>
  `About the user's request “${clip(request.trim(), REQUEST_REMINDER_MAX_BYTES)}”: ${result}`;

const IMAGE_SUMMARY_MAX_BYTES = 600;

/**
 * What the call says once the thread has answered a message with an image. The call never sees the
 * image, so this is all it has to go on. Code is left to the chat, since it is no use aloud.
 */
export const describeImageAnswer = (answer: string): string => {
  const prose = answer
    .replace(/```.*?(?:```|$)/gs, " ")
    .replace(/\s+/g, " ")
    .trim();
  const summary = clip(prose, IMAGE_SUMMARY_MAX_BYTES, "… The full answer is in the chat.");
  return boundAppendText(
    `T3 looked at the image shared in the chat. ${summary || "The answer is in the chat."}`,
  );
};
