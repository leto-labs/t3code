import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceHandoffConfig,
  LiveVoiceStreamingMeasure,
} from "@t3tools/contracts/liveVoice";
import {
  STREAMING_VOICE_PATH,
  STREAMING_VOICE_REPLY_SAMPLE_RATE,
  StreamingVoiceEvent,
  StreamingVoiceMicChunk,
  type StreamingVoiceCommand,
} from "@t3tools/contracts/streamingVoice";
import {
  isLiveVoiceBackchannel,
  LIVE_VOICE_READING_MS_PER_LETTER,
  mayBeLiveVoiceBackchannel,
} from "@t3tools/shared/liveVoiceText";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { sessionDeniesScope } from "../state/session.ts";
import { VOICE_END_MS } from "./streamingAudio.ts";

export interface StreamingVoiceAudioEvents {
  /** 16 kHz mono little-endian PCM16, at most one second. */
  readonly onMicrophone: (pcm: Uint8Array) => void;
  /**
   * What this device takes for the user: any loud "sound", which has "started" to be a voice once it
   * lasts, and that either has "stopped". `loudness` is how many times louder it is than the least
   * that counts as one.
   */
  readonly onSpeech: (event: "sound" | "started" | "stopped", loudness?: number) => void;
  /** The reply that sounds, or null. None does while its next audio is late, nor on pause. */
  readonly onSounding: (replyId: string | null) => void;
  /** All audio of a reply has been heard. Never called for a dropped reply. */
  readonly onReplyPlayed: (replyId: string) => void;
}

export interface StreamingVoiceAudio {
  /** Queues 24 kHz mono little-endian PCM16. Replies play in the order they were first queued. */
  readonly play: (replyId: string, pcm: Uint8Array) => void;
  /** No more audio follows for this reply. */
  readonly finish: (replyId: string) => void;
  /** Silences or resumes playback at once, keeping what is queued. */
  readonly setPaused: (paused: boolean) => void;
  /** Plays on without a sound, which leaves no echo for the microphone. */
  readonly setMuted: (muted: boolean) => void;
  /** Plays on more quietly, from one moment to the next. */
  readonly setLowered: (lowered: boolean) => void;
  /**
   * Silences the microphone where its sound is captured. Whatever `onMicrophone` still gets after
   * this returns is from before, and nothing from in between follows once it is back on.
   */
  readonly setMicrophoneMuted: (muted: boolean) => void;
  /** The reply being heard and how much of it was, or null when nothing is queued or playing. */
  readonly position: () => { readonly replyId: string; readonly playedMs: number } | null;
  /** Drops these replies' audio, playing or queued. */
  readonly drop: (replyIds: ReadonlyArray<string>) => void;
  readonly close: () => void;
}

/** The ticket and socket must use the same origin, including when relay authorization refreshes it. */
export const getEnvironmentStreamingVoiceUrl = Effect.fn(
  "clientRuntime.liveVoice.getStreamingVoiceUrl",
)(function* (prepared: PreparedConnection) {
  const params = { use: "media" } as const;
  let endpoint = prepared.httpBaseUrl;
  const { ticket } = yield* executeAuthenticatedEnvironmentHttpRequest({
    group: "auth",
    prepared,
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
    method: "POST",
    url: (urls) => (endpoint = urls.webSocketTicketFor({ params })),
    timeoutMs: 30_000,
    requestInit: { redirect: "error" },
    request: ({ client, headers }) => client.webSocketTicketFor({ headers, params }),
  });
  const url = new URL(STREAMING_VOICE_PATH, endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", Redacted.value(ticket));
  return url.toString();
});

interface StreamingVoiceSocket {
  binaryType: "arraybuffer" | "blob";
  readonly readyState: number;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: "open" | "close" | "error", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
}

interface StreamingVoiceSessionOptions {
  readonly start: Omit<
    Extract<StreamingVoiceCommand, { readonly type: "start" }>,
    "type" | "runConfig" | "repliesMuted"
  >;
  /** Asked when the call starts on the server, which can be long after it was requested. */
  readonly getRunConfig: () => LiveVoiceHandoffConfig;
  /** The connection was lost before anything told that the last `configure` had arrived. */
  readonly onSettingsLost?: () => void;
  /** Whether the user reads the replies on this device rather than hearing them. */
  readonly areRepliesMuted: () => boolean;
  readonly onMeasure?: (measure: LiveVoiceStreamingMeasure) => void;
  readonly onModelPick?: (event: Extract<StreamingVoiceEvent, { type: "model-pick" }>) => void;
  /** The signal aborts once the session is over. */
  readonly getUrl: (signal: AbortSignal) => string | Promise<string>;
  readonly createSocket: (url: string) => StreamingVoiceSocket;
  readonly createAudio: (
    events: StreamingVoiceAudioEvents,
    onFailed: () => void,
  ) => StreamingVoiceAudio | Promise<StreamingVoiceAudio>;
}

type ClientFailure = "audio" | "connect" | "transport" | "interrupt-timeout";
type CloseReason = NonNullable<Extract<StreamingVoiceEvent, { readonly type: "closed" }>["reason"]>;

export interface StreamingVoiceSnapshot {
  /** A call that was connected is "connecting" again while it tries to come back by itself. */
  readonly status: "idle" | "connecting" | "active" | "stopping" | "ended" | "failed" | "dropped";
  readonly held: boolean;
  /** Of the last connection. Null until the first one. */
  readonly callId: string | null;
  readonly threadId: ThreadId;
  readonly partialTranscript: string;
  readonly finalTranscript: string;
  /** Counts them, since the same words can be said twice. */
  readonly finals: number;
  /** The saved row of the final transcript, if the server named it. */
  readonly finalMessageId: MessageId | null;
  readonly replyId: string | null;
  readonly replyText: string;
  readonly replyMessageId: MessageId | null;
  /** Where the call was when the reply began. */
  readonly replyThreadId: ThreadId | null;
  /** A reply sounds. One can also be queued and silent, while the rest of it is written. */
  readonly isSounding: boolean;
  /** The user talks over the reply, which is silent for it. */
  readonly isTalkedOver: boolean;
  /** The server just took a request and has said nothing since. */
  readonly isAsked: boolean;
  /**
   * The latest requests, by the message that starts a run or joins one, and when the server took
   * them. Not all of them need a run.
   */
  readonly requests: ReadonlyArray<{ readonly messageId: MessageId; readonly at: number }>;
  readonly turnError: string | null;
  readonly error:
    | { readonly source: "server"; readonly message: string }
    | { readonly source: "client"; readonly reason: ClientFailure }
    | null;
  readonly closeReason: CloseReason | null;
}

type Timer = ReturnType<typeof setTimeout>;
interface SpeechPause {
  readonly since: number;
  readonly deadline: Timer;
  quietTimer?: Timer;
  /** The user said something, if only "okay". */
  hasWords?: true;
}

interface PendingReply {
  readonly threadId: ThreadId;
  text: string;
  messageId: MessageId | null;
  audioFinished: boolean;
  /** How long the audio is that has arrived of it. */
  receivedMs: number;
  /** How many of its letters `heardReply` has given. */
  heardLength: number;
  /** It was muted for a while, and shown at the pace of a reader. */
  isRead: boolean;
}

const SOCKET_OPEN = 1;
const REPLY_BYTES_PER_MS = (STREAMING_VOICE_REPLY_SAMPLE_RATE * 2) / 1_000;
/** People read a word as it begins, not once it is over. */
const READ_AHEAD_MS = 300;
/** Letters that fit into any captions. No line may leave them before it could be read. */
const READ_AT_ONCE = 120;
/** Silence within one reply that is more than a pause between sentences. */
const REPLY_PAUSE_MS = 600;
/** By then a request has a run, unless it was answered without one. */
const ASKED_MS = 10_000;
const MOST_REQUESTS = 16;
/** Nobody speaks faster, so text that has no audio yet is not taken for heard. */
const LETTERS_PER_MS = 0.025;
/** The first words are there by then, on top of what the detector takes to notice a silence. */
const UNCONFIRMED_MS = 500;
const WORDS_LATE_MS = 3_000;
/** How much of what the call has just said can be recognized as the user's words, besides those. */
const ECHO_WORDS = 20;
const ECHO_LETTERS = 1_000;
/** The first words of someone who goes on talking are there by then. A noise can go on for long. */
const MAX_SPEECH_PAUSE_MS = 2_500;
const CONNECT_TIMEOUT_MS = 15_000;
/** A connected call that lost its connection is dropped unless it is back within this. */
const RECONNECT_MS = 35_000;
const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 4_000;
/** Without a network a request can hang for long, and the next one gets through once it is back. */
const REOPEN_TIMEOUT_MS = 8_000;
/** A server that is still there answers at once. */
const ANSWER_MS = 2_000;
const ASK_AGAIN_MS = 3_000;
/** How long a connection can be dead before T3's own one tells. */
const UNNOTICED_MS = 20_000;
const INTERRUPT_ACK_MS = 5_000;
const STOP_ACK_MS = 5_000;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(StreamingVoiceEvent));
const isMicrophoneChunk = Schema.is(StreamingVoiceMicChunk);

// oxlint-disable-next-line effecttsgo/global-timers -- Socket and audio callbacks run outside an Effect runtime.
const after = (delay: number, run: () => void) => setTimeout(run, delay);

let words: Intl.Segmenter | undefined;

/** Scripts without a space between words, where one letter has to do for a word. */
const UNSPACED = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]`;
/** For Hermes, which has no segmenter. In every other script it finds the same words as one. */
const REST_OF_WORD = new RegExp(
  String.raw`${UNSPACED}\p{M}*|\s+|(?:(?!${UNSPACED})[\p{L}\p{N}\p{M}_]|(?<=\p{L}\p{M}*)['’.:·](?=\p{L})|(?<=\p{N})['’.,;](?=\p{N}))*`,
  "uy",
);

/** Where the word at `index` ends, with what follows it up to a space. Not every script has any. */
const wordEndFrom = (text: string, index: number): number => {
  if (index >= text.length) return text.length;
  let end: number;
  if (typeof Intl.Segmenter === "function") {
    // oxlint-disable-next-line t3code/no-hermes-unsupported-apis -- checked above
    words ??= new Intl.Segmenter(undefined, { granularity: "word" });
    const word = words.segment(text).containing(index)!;
    end = word.index + word.segment.length;
  } else {
    REST_OF_WORD.lastIndex = index;
    end = index + REST_OF_WORD.exec(text)![0].length;
  }
  return end + /^[^\s\p{L}\p{N}]*/u.exec(text.slice(end))![0].length;
};

/** Its words, whatever a provider does with their case and punctuation from one time to the next. */
const wordsOf = (text: string): ReadonlyArray<string> => {
  const found: string[] = [];
  for (let at = 0; at < text.length;) {
    const end = wordEndFrom(text, at);
    const word = text
      .slice(at, end)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");
    if (word !== "") found.push(word);
    at = end;
  }
  return found;
};

export function createStreamingVoiceSession(options: StreamingVoiceSessionOptions) {
  let snapshot: StreamingVoiceSnapshot = {
    status: "idle",
    held: false,
    callId: null,
    threadId: options.start.threadId,
    partialTranscript: "",
    finalTranscript: "",
    finals: 0,
    finalMessageId: null,
    replyId: null,
    replyText: "",
    replyMessageId: null,
    replyThreadId: null,
    isSounding: false,
    isTalkedOver: false,
    isAsked: false,
    requests: [],
    turnError: null,
    error: null,
    closeReason: null,
  };
  const listeners = new Set<() => void>();
  let socket: StreamingVoiceSocket | undefined;
  let audio: StreamingVoiceAudio | undefined;
  let startSent = false;
  let serverMutes = false;
  /** As the server last heard it. */
  let toldMuted = false;
  let paused = false;
  let soundingReplyId: string | null = null;
  let pausedReplyId: string | null = null;
  /** Whether the microphone hears anything loud now, and whether that has lasted like a voice. */
  let hearing = false;
  let talking = false;
  let loudness = 0;
  let lowered = false;
  let isMicrophoneMuted = false;
  let wordlessPauses = 0;
  /** Words can come after a pause has ended, and it was not without any then. */
  let pauseReport: Timer | undefined;
  /** Since when there are words of the user that are not final, and those that have interrupted. */
  let sayingSince: number | undefined;
  let interruptedBy = "";
  /** What was heard of the reply before this one. Its echo can be recognized late. */
  let lastHeard = "";
  let voiceEndedAt: number | undefined;
  /** When the user's voice ended before the words that nothing was heard after yet. */
  let askedAt: number | undefined;
  let lastSpeechStopAt = Number.NEGATIVE_INFINITY;
  let canPauseForSpeech = false;
  let speechPause: SpeechPause | undefined;
  let interrupt: { readonly replyId: string; readonly timer: Timer } | undefined;
  let replyPause: Timer | undefined;
  let askedTimer: Timer | undefined;
  let connectTimer: Timer | undefined;
  /** Until the server has to have said something, or until it is asked again. */
  let checkTimer: Timer | undefined;
  /** How often it was asked and has not answered. */
  let questions = 0;
  let isLinked = true;
  let lastMessageAt = Number.NEGATIVE_INFINITY;
  let configuredAt = Number.NEGATIVE_INFINITY;
  let reconnects = false;
  let lostAt = Number.NEGATIVE_INFINITY;
  let retries = 0;
  let giveUpTimer: Timer | undefined;
  let stopTimer: Timer | undefined;
  let incomingReplyId: string | null = null;
  const replies = new Map<string, PendingReply>();
  /** The last reply, if it was muted to its end and nothing has taken its place since. */
  let read = "";
  const lifetime = new AbortController();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const update = (patch: Partial<StreamingVoiceSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    notify();
  };

  const showFirstReply = (turnError = snapshot.turnError) => {
    const first = replies.entries().next().value;
    const replyId = first?.[0] ?? null;
    const replyText = first?.[1].text ?? "";
    const replyMessageId = first?.[1].messageId ?? null;
    const replyThreadId = first?.[1].threadId ?? null;
    if (
      replyId !== snapshot.replyId ||
      replyText !== snapshot.replyText ||
      replyMessageId !== snapshot.replyMessageId ||
      turnError !== snapshot.turnError
    )
      update({ replyId, replyText, replyMessageId, replyThreadId, turnError });
  };

  const setSounding = (replyId: string | null) => {
    clearTimeout(replyPause);
    replyPause = undefined;
    soundingReplyId = replyId;
    const isSounding = replyId !== null;
    if (isSounding) clearTimeout(askedTimer);
    const isAsked = snapshot.isAsked && !isSounding;
    if (isSounding !== snapshot.isSounding || isAsked !== snapshot.isAsked)
      update({ isSounding, isAsked });
  };

  const syncPlayback = () => {
    const isTalkedOver = speechPause !== undefined || interrupt !== undefined;
    const shouldPause = snapshot.held || isTalkedOver;
    if (audio !== undefined && shouldPause !== paused) {
      paused = shouldPause;
      audio.setPaused(paused);
      if (paused) pausedReplyId = replyPause === undefined ? soundingReplyId : null;
      else if (pausedReplyId !== null && replies.has(pausedReplyId)) {
        // It goes on in a moment, which is no pause to tell of.
        setSounding(pausedReplyId);
        replyPause = after(REPLY_PAUSE_MS, () => setSounding(null));
      }
    }
    if (isTalkedOver !== snapshot.isTalkedOver) update({ isTalkedOver });
  };

  const clearSpeechPause = () => {
    clearTimeout(speechPause?.deadline);
    clearTimeout(speechPause?.quietTimer);
    speechPause = undefined;
  };

  const setLowered = (next: boolean) => {
    if (audio === undefined || lowered === next) return;
    lowered = next;
    audio.setLowered(next);
  };

  const resumeUnconfirmed = () => {
    clearSpeechPause();
    syncPlayback();
  };

  const giveUpPause = ({ hasWords, since }: SpeechPause) => {
    if (hasWords === undefined && options.onMeasure !== undefined) {
      const pausedMs = Math.round(performance.now() - since);
      const howLoud = Math.round(loudness * 10) / 10;
      clearTimeout(pauseReport);
      pauseReport = after(WORDS_LATE_MS, () => {
        const count = (wordlessPauses += 1);
        options.onMeasure?.({ wordlessPause: { count, pausedMs, loudness: howLoud } });
      });
    }
    // Whatever still sounds is no voice, and the reply has to be heard over it.
    setLowered(false);
    resumeUnconfirmed();
  };

  const awaitWords = () => {
    const pause = speechPause;
    if (pause !== undefined) pause.quietTimer ??= after(UNCONFIRMED_MS, () => giveUpPause(pause));
  };

  const pauseForSpeech = (hasReply = audio?.position() != null) => {
    if (
      snapshot.status !== "active" ||
      snapshot.held ||
      isMicrophoneMuted ||
      interrupt !== undefined ||
      !talking ||
      !canPauseForSpeech ||
      !hasReply
    )
      return;
    // Audio frames can keep arriving after the deadline, so only a new speech start rearms it.
    canPauseForSpeech = false;
    const pause: SpeechPause = {
      since: performance.now(),
      deadline: after(MAX_SPEECH_PAUSE_MS, () => giveUpPause(pause)),
    };
    speechPause = pause;
    syncPlayback();
  };

  const releaseAudio = () => {
    clearSpeechPause();
    clearTimeout(pauseReport);
    clearTimeout(interrupt?.timer);
    interrupt = undefined;
    replies.clear();
    read = "";
    incomingReplyId = null;
    const previous = audio;
    audio = undefined;
    previous?.close();
  };

  const leaveSocket = () => {
    clearTimeout(checkTimer);
    questions = 0;
    startSent = false;
    if (socket === undefined) return;
    const previous = socket;
    socket = undefined;
    previous.removeEventListener("open", onOpen);
    previous.removeEventListener("message", onMessage);
    previous.removeEventListener("close", onTransportEnd);
    previous.removeEventListener("error", onTransportEnd);
    // React Native cannot close one that is still opening.
    previous.addEventListener("open", () => previous.close());
    previous.close();
  };

  const end = (
    status: "ended" | "failed" | "dropped",
    error: StreamingVoiceSnapshot["error"] = null,
    closeReason: CloseReason | null = null,
  ) => {
    const stopped = snapshot.status === "stopping";
    clearTimeout(replyPause);
    clearTimeout(askedTimer);
    snapshot = {
      ...snapshot,
      status: stopped ? "ended" : status,
      held: false,
      partialTranscript: "",
      replyId: null,
      replyText: "",
      replyMessageId: null,
      replyThreadId: null,
      isSounding: false,
      isTalkedOver: false,
      isAsked: false,
      error: stopped ? null : error,
      closeReason,
    };
    lifetime.abort();
    clearTimeout(connectTimer);
    clearTimeout(giveUpTimer);
    clearTimeout(stopTimer);
    leaveSocket();
    releaseAudio();
    notify();
  };

  /**
   * A connected call that lost its connection keeps its audio, as a phone in the background could
   * not open the microphone again, and tries for a while to go on. Returns whether it still does.
   */
  const reconnect = (): boolean => {
    if (snapshot.status === "active") {
      if (!reconnects) return false;
      const now = performance.now();
      if (configuredAt >= Math.max(lastMessageAt, now - UNNOTICED_MS)) options.onSettingsLost?.();
      // One that is lost again and again must not come back without a pause.
      if (now - lostAt >= RECONNECT_MS) retries = 0;
      lostAt = now;
      giveUpTimer = after(RECONNECT_MS, () =>
        end("dropped", { source: "client", reason: "transport" }),
      );
    } else if (!isReconnecting()) return false;
    leaveSocket();
    clearTimeout(connectTimer);
    connectTimer = after(Math.min(FIRST_RETRY_MS * 2 ** retries, LONGEST_RETRY_MS), connectAgain);
    retries += 1;
    if (snapshot.status !== "active") return true;
    clearTimeout(askedTimer);
    askedAt = undefined;
    snapshot = { ...snapshot, status: "connecting", partialTranscript: "", isAsked: false };
    clearSpeechPause();
    clearTimeout(interrupt?.timer);
    interrupt = undefined;
    // The next connection says again what was not heard whole.
    dropReplies(Array.from(replies.keys()));
    syncPlayback();
    showFirstReply();
    notify();
    return true;
  };

  const fail = (status: "failed" | "dropped", reason: ClientFailure) => {
    if (reason === "audio" || !reconnect()) end(status, { source: "client", reason });
  };

  const send = (frame: StreamingVoiceCommand | Uint8Array<ArrayBuffer>) => {
    if (socket === undefined) return false;
    if (socket.readyState !== SOCKET_OPEN) {
      fail("dropped", "transport");
      return false;
    }
    try {
      socket.send(frame instanceof Uint8Array ? frame : JSON.stringify(frame));
      return true;
    } catch {
      fail("dropped", "transport");
      return false;
    }
  };

  function onOpen() {
    if (snapshot.status !== "connecting" || startSent) return;
    startSent = true;
    toldMuted = options.areRepliesMuted();
    const { callId, threadId } = snapshot;
    if (callId !== null) {
      clearTimeout(connectTimer);
      connectTimer = after(CONNECT_TIMEOUT_MS, () => fail("failed", "connect"));
    }
    send({
      ...options.start,
      type: "start",
      threadId,
      // Nobody has picked anything when a call comes back by itself.
      ...(callId === null ? { runConfig: options.getRunConfig() } : { rejoinOf: callId }),
      repliesMuted: toldMuted,
    });
  }

  function onTransportEnd() {
    fail("dropped", "transport");
  }

  const dropReplies = (replyIds: ReadonlyArray<string>) => {
    lastHeard = heardReply() || lastHeard;
    for (const replyId of replyIds) {
      replies.delete(replyId);
      if (incomingReplyId === replyId) incomingReplyId = null;
    }
    audio?.drop(replyIds);
    if (soundingReplyId !== null && replyIds.includes(soundingReplyId)) setSounding(null);
  };

  const interruptReply = () => {
    const position = audio?.position();
    if (position == null) return;
    const queued = Array.from(replies.keys());
    const index = queued.indexOf(position.replyId);
    if (index < 0) return;

    clearSpeechPause();
    interrupt = {
      replyId: position.replyId,
      timer: after(INTERRUPT_ACK_MS, () => fail("dropped", "interrupt-timeout")),
    };
    syncPlayback();
    dropReplies(queued.slice(index));
    if (
      send({
        type: "interrupt",
        replyId: position.replyId,
        playedMs: Math.max(0, Math.floor(position.playedMs)),
      })
    )
      showFirstReply();
  };

  /**
   * Whether the words can be the call's own voice, which a loud speaker leaves in the microphone. A
   * voice that stands out from that needs no such check.
   */
  const isEcho = (said: ReadonlyArray<string>): boolean => {
    if (options.areRepliesMuted()) return false;
    const heard = `${lastHeard} ${heardReply()}`.slice(-ECHO_LETTERS);
    const own = new Set(wordsOf(heard).slice(-said.length - ECHO_WORDS));
    return said.filter((word) => own.has(word)).length * 2 > said.length;
  };

  const handleTranscript = (event: Extract<StreamingVoiceEvent, { readonly text: string }>) => {
    const final = event.type === "transcript-final";
    const now = performance.now();
    const said = wordsOf(event.text);
    const words = said.join(" ");
    // A provider can repeat words for as long as it hears a noise after them. Once they are final,
    // they are looked at again, unless they have interrupted a reply before this one.
    const isDone = words === interruptedBy || (!final && event.text === snapshot.partialTranscript);
    if (event.text.trim() !== "") {
      read = "";
      clearTimeout(pauseReport);
      if (speechPause !== undefined) speechPause.hasWords = true;
      sayingSince ??= now;
    }
    if (final && !isLiveVoiceBackchannel(event.text)) {
      // The last voice can have been an earlier noise, if these words were quiet.
      const isOfThese =
        voiceEndedAt !== undefined && voiceEndedAt > (sayingSince ?? now) - WORDS_LATE_MS;
      askedAt = talking || !isOfThese ? undefined : voiceEndedAt;
      voiceEndedAt = undefined;
    }
    if (final || event.text.trim() === "") sayingSince = undefined;
    if (interrupt === undefined && !snapshot.held) {
      const isLoud = (hearing && !isMicrophoneMuted) || now - lastSpeechStopAt < WORDS_LATE_MS;
      if ((final ? isLiveVoiceBackchannel : mayBeLiveVoiceBackchannel)(event.text)) {
        if (final && !talking) resumeUnconfirmed();
      } else if (!isDone && (isLoud || !isEcho(said))) interruptReply();
    }
    // Also those that follow while the interruption is on its way.
    if (interrupt !== undefined) interruptedBy = words;
    if (final || words === "") interruptedBy = "";
    if (snapshot.status !== "active") return;
    const requestId = final ? event.messageId : undefined;
    if (requestId !== undefined) {
      clearTimeout(askedTimer);
      askedTimer = after(ASKED_MS, () => update({ isAsked: false }));
    }
    update({
      partialTranscript: final ? "" : event.text,
      finalTranscript: final ? event.text : snapshot.finalTranscript,
      finals: snapshot.finals + (final ? 1 : 0),
      finalMessageId: final ? (event.messageId ?? null) : snapshot.finalMessageId,
      isAsked: snapshot.isAsked || requestId !== undefined,
      requests:
        requestId === undefined
          ? snapshot.requests
          : [
              ...snapshot.requests.slice(1 - MOST_REQUESTS),
              // oxlint-disable-next-line effecttsgo/global-date -- Shown on the device's own clock, outside an Effect runtime.
              { messageId: requestId, at: Date.now() },
            ],
      turnError: event.text.trim() === "" ? snapshot.turnError : null,
    });
  };

  const interruptAcknowledged = (replyId: string) => {
    if (replies.has(replyId)) dropReplies([replyId]);
    if (interrupt?.replyId === replyId) {
      clearTimeout(interrupt.timer);
      interrupt = undefined;
    }
    pauseForSpeech();
    syncPlayback();
    showFirstReply();
  };

  function onMessage({ data }: { readonly data: unknown }) {
    lastMessageAt = performance.now();
    if (questions > 0) awaitAnswer();
    if (data instanceof ArrayBuffer) {
      if (
        snapshot.status === "active" &&
        interrupt === undefined &&
        incomingReplyId !== null &&
        replies.get(incomingReplyId)?.audioFinished === false &&
        data.byteLength > 0 &&
        data.byteLength % 2 === 0
      ) {
        replies.get(incomingReplyId)!.receivedMs += data.byteLength / REPLY_BYTES_PER_MS;
        pauseForSpeech(true);
        audio?.play(incomingReplyId, new Uint8Array(data));
      }
      return;
    }
    if (typeof data !== "string") return;
    const decoded = decodeEvent(data);
    if (Option.isNone(decoded)) return;
    const event = decoded.value;

    if (event.type === "closed") {
      if (event.error === undefined) end("ended", null, event.reason);
      else end("failed", { source: "server", message: event.error }, event.reason);
      return;
    }
    if (event.type === "ready" && snapshot.status === "connecting" && startSent) {
      clearTimeout(connectTimer);
      clearTimeout(giveUpTimer);
      serverMutes = event.mutesReplies === true;
      reconnects = event.reconnects === true;
      if (reconnects && !isLinked) checkTimer = after(ASK_AGAIN_MS, ask);
      update({ status: "active", callId: event.callId });
      tellMuted();
      return;
    }
    if (snapshot.status !== "active") return;

    switch (event.type) {
      case "pong":
        questions -= 1;
        if (questions > 0) break;
        clearTimeout(checkTimer);
        if (!isLinked) checkTimer = after(ASK_AGAIN_MS, ask);
        break;
      case "model-pick":
        options.onModelPick?.(event);
        break;
      case "switched":
        read = "";
        // What the user said so far belongs to the thread that the call has left.
        update({
          threadId: event.threadId,
          partialTranscript: "",
          finalTranscript: "",
          finalMessageId: null,
          isAsked: false,
          requests: [],
        });
        break;
      case "transcript-partial":
      case "transcript-final":
        handleTranscript(event);
        break;
      case "reply-started":
        // Markers already in flight before the interrupt was handled are canceled too.
        if (interrupt !== undefined) break;
        incomingReplyId = event.replyId;
        read = "";
        replies.set(event.replyId, {
          threadId: snapshot.threadId,
          text: "",
          messageId: null,
          audioFinished: false,
          receivedMs: 0,
          heardLength: 0,
          isRead: false,
        });
        showFirstReply(null);
        break;
      case "reply-text": {
        const reply = replies.get(event.replyId);
        if (reply === undefined) break;
        reply.text += event.delta;
        reply.messageId = event.messageId ?? reply.messageId;
        showFirstReply();
        break;
      }
      case "reply-audio-finished": {
        const reply = replies.get(event.replyId);
        if (reply === undefined || reply.audioFinished) break;
        reply.audioFinished = true;
        audio?.finish(event.replyId);
        break;
      }
      case "reply-interrupted":
        interruptAcknowledged(event.replyId);
        break;
      case "error":
        update({ turnError: event.message, partialTranscript: "", isAsked: false });
        break;
    }
  }

  const audioEvents: StreamingVoiceAudioEvents = {
    onMicrophone: (pcm) => {
      if (snapshot.status !== "active" || !isMicrophoneChunk(pcm)) return;
      if (snapshot.held || isMicrophoneMuted) {
        send(new Uint8Array(pcm.byteLength));
        return;
      }
      send(
        pcm.buffer instanceof ArrayBuffer
          ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
          : pcm.slice(),
      );
    },
    onSpeech: (event, howLoud = 0) => {
      if (event === "stopped") {
        const now = performance.now();
        if (!isMicrophoneMuted) {
          lastSpeechStopAt = now;
          if (talking) voiceEndedAt = now - VOICE_END_MS;
        }
        hearing = talking = false;
        setLowered(false);
        awaitWords();
        return;
      }
      hearing = true;
      if (!isMicrophoneMuted) setLowered(true);
      if (event === "sound" || talking) return;
      talking = true;
      loudness = howLoud;
      canPauseForSpeech = speechPause === undefined;
      if (speechPause !== undefined) {
        clearTimeout(speechPause.quietTimer);
        delete speechPause.quietTimer;
      }
      pauseForSpeech();
    },
    onSounding: (replyId) => {
      if (replyId !== null && askedAt !== undefined) {
        if (!options.areRepliesMuted())
          options.onMeasure?.({
            speechEndToHeardMs: Math.round(performance.now() - askedAt),
          });
        askedAt = undefined;
      }
      if (replyId !== null || soundingReplyId === null) setSounding(replyId);
      else replyPause ??= after(REPLY_PAUSE_MS, () => setSounding(null));
    },
    onReplyPlayed: (replyId) => {
      const reply = replies.get(replyId);
      if (snapshot.status !== "active" || reply?.audioFinished !== true) return;
      replies.delete(replyId);
      lastHeard = reply.text;
      if (options.areRepliesMuted() && replies.size === 0 && reply.threadId === snapshot.threadId)
        read = reply.text.trim();
      // The next reply is silent until it sounds itself.
      if (soundingReplyId === replyId) setSounding(null);
      if (send({ type: "playback-finished", replyId })) showFirstReply();
    },
  };

  const setHeld = (held: boolean) => {
    if (
      (snapshot.status !== "active" && snapshot.status !== "connecting") ||
      snapshot.held === held
    )
      return;
    snapshot = { ...snapshot, held };
    askedAt = undefined;
    pauseForSpeech();
    syncPlayback();
    notify();
  };

  /** The server hears silence, and nothing in the room is taken for the user. Replies go on. */
  const setMicrophoneMuted = (muted: boolean) => {
    if (muted === isMicrophoneMuted) return;
    if (muted && hearing) lastSpeechStopAt = performance.now();
    isMicrophoneMuted = muted;
    audio?.setMicrophoneMuted(muted);
    setLowered(hearing && !muted);
    if (muted) awaitWords();
    else pauseForSpeech();
  };

  /** Gives the call the settings picked on a thread, and tells whether they were sent. */
  const configure = (threadId: ThreadId, runConfig: LiveVoiceHandoffConfig) => {
    if (snapshot.status !== "active" || threadId !== snapshot.threadId) return false;
    configuredAt = performance.now();
    return send({ type: "configure", threadId, runConfig });
  };

  /** The reply up to about the word being heard. Its text arrives well before its voice. */
  const heardReply = (): string => {
    const position = audio?.position();
    const reply = position == null ? undefined : replies.get(position.replyId);
    if (position == null || reply === undefined || reply.receivedMs === 0) return "";
    const { text } = reply;
    reply.isRead ||= options.areRepliesMuted();
    const heardMs = position.playedMs + (reply.isRead ? 0 : READ_AHEAD_MS);
    const lettersPerMs = reply.isRead ? 1 / LIVE_VOICE_READING_MS_PER_LETTER : LETTERS_PER_MS;
    const heard = Math.min(
      text.length * Math.min(1, heardMs / reply.receivedMs),
      heardMs * lettersPerMs,
    );
    const letters = reply.isRead ? Math.max(READ_AT_ONCE, heard + READ_AT_ONCE / 2) : heard;
    reply.heardLength = Math.max(reply.heardLength, wordEndFrom(text, Math.ceil(letters)));
    return text.slice(0, reply.heardLength).trim();
  };

  const tellMuted = () => {
    const muted = options.areRepliesMuted();
    if (!serverMutes || snapshot.status !== "active" || muted === toldMuted) return;
    toldMuted = muted;
    send({ type: "mute-replies", muted });
  };

  /** Silences the reply that sounds now, and has the server speak no others. */
  const syncMuted = () => {
    const muted = options.areRepliesMuted();
    if (!muted) read = "";
    audio?.setMuted(muted);
    tellMuted();
  };

  const isConnecting = () => snapshot.status === "connecting";
  const isReconnecting = () => isConnecting() && snapshot.callId !== null;

  const onAudioFailed = () => {
    if (isConnecting() || snapshot.status === "active") fail("failed", "audio");
  };

  const connect = async () => {
    const attempt = connectTimer;
    const isCurrent = () => isConnecting() && connectTimer === attempt;
    try {
      const url = await options.getUrl(lifetime.signal);
      if (!isCurrent()) return;
      socket = options.createSocket(url);
      socket.binaryType = "arraybuffer";
      socket.addEventListener("open", onOpen);
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", onTransportEnd);
      socket.addEventListener("error", onTransportEnd);
    } catch (error) {
      if (!isCurrent()) return;
      // The host answered, and will say the same again.
      if (sessionDeniesScope(AsyncResult.fail(error), AuthOrchestrationOperateScope))
        end("failed", { source: "client", reason: "connect" });
      else fail("failed", "connect");
    }
  };

  const connectAgain = () => {
    leaveSocket();
    clearTimeout(connectTimer);
    connectTimer = after(REOPEN_TIMEOUT_MS, () => fail("failed", "connect"));
    void connect();
  };

  /** Initializes the transport. The server's ready event marks the call active. */
  const start = async () => {
    if (snapshot.status !== "idle") return;
    update({ status: "connecting" });
    if (!isConnecting()) return;
    connectTimer = after(CONNECT_TIMEOUT_MS, () => fail("failed", "connect"));
    try {
      const created = await options.createAudio(audioEvents, onAudioFailed);
      if (!isConnecting()) {
        created.close();
        return;
      }
      audio = created;
      if (isMicrophoneMuted) audio.setMicrophoneMuted(true);
      syncMuted();
      syncPlayback();
    } catch {
      onAudioFailed();
      return;
    }
    await connect();
  };

  const awaitAnswer = () => {
    clearTimeout(checkTimer);
    checkTimer = after(ANSWER_MS, () => fail("dropped", "transport"));
  };

  const ask = () => {
    questions += 1;
    awaitAnswer();
    send({ type: "ping" });
  };

  /**
   * T3's own connection to this server was lost or is back, which can be the first sign of a network
   * that is gone: this socket need not close for minutes then. It can be fine as well, so the server
   * is asked, again and again while T3 is away, and once more over what can be another network.
   */
  const setLink = (isConnected: boolean) => {
    isLinked = isConnected;
    if (snapshot.status === "active" && reconnects) ask();
    else if (isConnected && isReconnecting() && !startSent) connectAgain();
  };

  const stop = () => {
    if (
      snapshot.status !== "idle" &&
      snapshot.status !== "connecting" &&
      snapshot.status !== "active"
    )
      return;
    if (!startSent) {
      end("ended");
      return;
    }
    snapshot = {
      ...snapshot,
      status: "stopping",
      held: false,
      replyId: null,
      replyText: "",
      replyMessageId: null,
      replyThreadId: null,
    };
    clearTimeout(connectTimer);
    releaseAudio();
    stopTimer = after(STOP_ACK_MS, () => end("ended"));
    if (send({ type: "stop" })) notify();
  };

  return {
    start,
    stop,
    hold: () => setHeld(true),
    resume: () => setHeld(false),
    setMicrophoneMuted,
    configure,
    setLink,
    syncMuted,
    heardReply,
    readReply: () => read,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
