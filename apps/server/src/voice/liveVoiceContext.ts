import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { isLiveVoiceMessageId } from "@t3tools/contracts/liveVoice";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  fitsLiveVoiceText,
  LIVE_VOICE_FRAME_MAX_BYTES,
  LIVE_VOICE_TEXT_MAX_BYTES,
  splitLiveVoiceText,
} from "@t3tools/shared/liveVoiceText";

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

export const VOICE_HANDOFF_CONTEXT =
  "\n\n[Your final reply will be spoken aloud on a live voice call. Use 1–4 short, conversational sentences unless the user asks for detail. Summarize file references, line numbers and tables in plain language. Give delegated results in 1–2 sentences. Apply requested Stage updates before replying.]";

export const withLiveVoicePromptNote = (messageId: MessageId | undefined, text: string): string =>
  messageId !== undefined && isLiveVoiceMessageId(messageId)
    ? `${text}${VOICE_HANDOFF_CONTEXT}`
    : text;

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

/** What the call says in place of the rest of an answer. */
export const REST_IN_THREAD = " Full details are in the thread.";
const SENTENCE_END = /[.!?…]["'”’)\]]*(?=\s)|[。！？]["'”’)\]]*/gu;

/**
 * What a call says at once, after `lead`: at most one frame, since a longer text takes many seconds
 * to say. It ends with a sentence unless that loses more than half of what fits, else with a word.
 */
export const boundSpeech = (text: string, lead = ""): string => {
  const said = text.trim();
  const room = LIVE_VOICE_FRAME_MAX_BYTES - utf8.encode(lead).byteLength;
  if (utf8.encode(said).byteLength <= room) return `${lead}${said}`;
  const { read } = utf8.encodeInto(
    said,
    new Uint8Array(room - utf8.encode(`…${REST_IN_THREAD}`).byteLength),
  );
  // One character more tells whether the last mark ends a sentence or sits inside a name.
  const sentence = Array.from(
    said.slice(0, read + 1).matchAll(SENTENCE_END),
    (end) => end.index + end[0].length,
  )
    .filter((end) => end <= read)
    .at(-1);
  if (sentence !== undefined && sentence >= read / 2)
    return `${lead}${said.slice(0, sentence)}${REST_IN_THREAD}`;
  const word = /\s/.test(said[read]!) ? read : said.slice(0, read).search(/\s\S*$/);
  return `${lead}${said.slice(0, word > 0 ? word : read).trimEnd()}…${REST_IN_THREAD}`;
};

const REQUEST_REMINDER_MAX_BYTES = 120;

/**
 * A handoff's result as text the server adds to a call. Codex lets only the client's own connection
 * say which handoff a result is for, so here the text has to.
 */
export const describeResult = (request: string, result: string, otherThread?: string): string =>
  boundSpeech(
    result,
    `${otherThread === undefined ? "About" : `From the other thread ${nameAloud(otherThread)}, about`} the user's request “${clip(request.trim(), REQUEST_REMINDER_MAX_BYTES)}”: `,
  );

const NAME_MAX_BYTES = 100;
const nameAloud = (name: string): string =>
  `“${clip(name.replace(/\s+/g, " ").trim(), NAME_MAX_BYTES) || "Untitled"}”`;

const SNAPSHOT_MESSAGES = 6;
const SNAPSHOT_REQUEST_MAX_BYTES = 240;
const SNAPSHOT_ANSWER_MAX_BYTES = 480;
const SNAPSHOT_STAGE_MAX_BYTES = 480;

export interface LiveVoiceThreadSnapshot {
  /** Each says what it is, because Codex can take any one of them as something to answer. */
  readonly pieces: ReadonlyArray<string>;
  /** The conversation in it. */
  readonly messages: ReadonlyArray<LiveVoiceContextMessage>;
}

/**
 * What a call needs to know to go on with a thread, small enough to add while someone talks.
 * Codex cannot take back what a call was told before, so the text has to replace it.
 */
export function describeThread(input: {
  readonly change: "switched" | "refreshed";
  readonly title: string;
  readonly project: string | null;
  readonly conversation: ReadonlyArray<LiveVoiceContextMessage>;
  /** What its agent is doing right now. */
  readonly working: string | undefined;
  readonly stage: { readonly layout: "chat" | "split" | "stage"; readonly open: readonly string[] };
}): LiveVoiceThreadSnapshot {
  const { stage } = input;
  const messages = input.conversation.slice(-SNAPSHOT_MESSAGES);
  const name = `${nameAloud(input.title)}${input.project === null ? "" : `, project ${nameAloud(input.project)}`}`;
  const oneLine = (text: string, maxBytes: number) =>
    clip(text.replace(/\s+/g, " ").trim(), maxBytes);
  const lines = [
    input.change === "switched"
      ? `This call moved to another thread. Active thread now: ${name}. This snapshot replaces what you knew of earlier threads: new requests are about this one, and are handed to it.`
      : `Fresh snapshot of the active thread: ${name}. It replaces what you knew of it before.`,
    ...(input.working === undefined
      ? []
      : [`Its agent is working on: ${oneLine(input.working, SNAPSHOT_REQUEST_MAX_BYTES)}`]),
    ...(messages.length === 0
      ? ["Nothing has been settled in it yet."]
      : [
          "Latest in it, oldest first:",
          ...messages.map(({ role, text }) =>
            role === "user"
              ? `Request: ${oneLine(text, SNAPSHOT_REQUEST_MAX_BYTES)}`
              : `Answer: ${oneLine(text, SNAPSHOT_ANSWER_MAX_BYTES)}`,
          ),
        ]),
    stage.open.length === 0
      ? "Nothing is open on its Stage."
      : `${stage.layout === "chat" ? "Open on its hidden Stage" : "On its Stage"}: ${clip(stage.open.join(" "), SNAPSHOT_STAGE_MAX_BYTES)}`,
  ];
  const label = (at: number, of: number) =>
    `[Context only, ${at}/${of}: do not read aloud, answer, or delegate.]\n`;
  const room = LIVE_VOICE_FRAME_MAX_BYTES - utf8.encode(label(99, 99)).byteLength;
  const texts: Array<string> = [];
  for (const line of lines.flatMap((line) => splitLiveVoiceText(line, room))) {
    const last = texts.at(-1);
    const longer = `${last}\n${line}`;
    if (last !== undefined && utf8.encode(longer).byteLength <= room)
      texts[texts.length - 1] = longer;
    else texts.push(line);
  }
  return {
    pieces: texts.map((text, index) => `${label(index + 1, texts.length)}${text}`),
    messages,
  };
}

/**
 * What the call says once the thread has answered a message with an image. The call never sees the
 * image, so this is all it has to go on. Code is left to the chat, since it is no use aloud.
 */
export const describeImageAnswer = (answer: string): string => {
  const prose = answer
    .replace(/```.*?(?:```|$)/gs, " ")
    .replace(/\s+/g, " ")
    .trim();
  return boundSpeech(
    prose || "The answer is in the chat.",
    "T3 looked at the image shared in the chat. ",
  );
};
