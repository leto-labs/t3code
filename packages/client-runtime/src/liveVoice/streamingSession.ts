import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import {
  STREAMING_VOICE_PATH,
  StreamingVoiceEvent,
  StreamingVoiceMicChunk,
  type StreamingVoiceCommand,
} from "@t3tools/contracts/streamingVoice";
import { isLiveVoiceBackchannel, mayBeLiveVoiceBackchannel } from "@t3tools/shared/liveVoiceText";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";

export interface StreamingVoiceAudioEvents {
  /** 16 kHz mono little-endian PCM16, at most one second. */
  readonly onMicrophone: (pcm: Uint8Array) => void;
  /** The user's voice, detected on this device. */
  readonly onSpeech: (event: "started" | "stopped") => void;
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
    "type" | "runConfig"
  >;
  /** Asked when the call starts on the server, which can be long after it was requested. */
  readonly getRunConfig: () => LiveVoiceHandoffConfig;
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
  readonly status: "idle" | "connecting" | "active" | "stopping" | "ended" | "failed" | "dropped";
  readonly held: boolean;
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
  readonly turnError: string | null;
  readonly error:
    | { readonly source: "server"; readonly message: string }
    | { readonly source: "client"; readonly reason: ClientFailure }
    | null;
  readonly closeReason: CloseReason | null;
}

type Timer = ReturnType<typeof setTimeout>;
interface SpeechPause {
  readonly deadline: Timer;
  quietTimer?: Timer;
}

interface PendingReply {
  readonly threadId: ThreadId;
  text: string;
  messageId: MessageId | null;
  audioFinished: boolean;
}

const SOCKET_OPEN = 1;
const UNCONFIRMED_MS = 1_500;
const WORDS_LATE_MS = 3_000;
const MAX_SPEECH_PAUSE_MS = 15_000;
const CONNECT_TIMEOUT_MS = 15_000;
const INTERRUPT_ACK_MS = 5_000;
const STOP_ACK_MS = 5_000;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(StreamingVoiceEvent));
const isMicrophoneChunk = Schema.is(StreamingVoiceMicChunk);

// oxlint-disable-next-line effecttsgo/global-timers -- Socket and audio callbacks run outside an Effect runtime.
const after = (delay: number, run: () => void) => setTimeout(run, delay);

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
    turnError: null,
    error: null,
    closeReason: null,
  };
  const listeners = new Set<() => void>();
  let socket: StreamingVoiceSocket | undefined;
  let audio: StreamingVoiceAudio | undefined;
  let startSent = false;
  let paused = false;
  let talking = false;
  let lastSpeechStopAt = Number.NEGATIVE_INFINITY;
  let canPauseForSpeech = false;
  let speechPause: SpeechPause | undefined;
  let interrupt: { readonly replyId: string; readonly timer: Timer } | undefined;
  let connectTimer: Timer | undefined;
  let stopTimer: Timer | undefined;
  let incomingReplyId: string | null = null;
  const replies = new Map<string, PendingReply>();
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

  const syncPlayback = () => {
    const shouldPause = snapshot.held || speechPause !== undefined || interrupt !== undefined;
    if (audio === undefined || shouldPause === paused) return;
    paused = shouldPause;
    audio.setPaused(paused);
  };

  const clearSpeechPause = () => {
    clearTimeout(speechPause?.deadline);
    clearTimeout(speechPause?.quietTimer);
    speechPause = undefined;
  };

  const resumeUnconfirmed = () => {
    clearSpeechPause();
    syncPlayback();
  };

  const pauseForSpeech = (hasReply = audio?.position() != null) => {
    if (
      snapshot.status !== "active" ||
      snapshot.held ||
      interrupt !== undefined ||
      !talking ||
      !canPauseForSpeech ||
      !hasReply
    )
      return;
    // Audio frames can keep arriving after the deadline, so only a new speech start rearms it.
    canPauseForSpeech = false;
    speechPause = { deadline: after(MAX_SPEECH_PAUSE_MS, resumeUnconfirmed) };
    syncPlayback();
  };

  const releaseAudio = () => {
    clearSpeechPause();
    clearTimeout(interrupt?.timer);
    interrupt = undefined;
    replies.clear();
    incomingReplyId = null;
    const previous = audio;
    audio = undefined;
    previous?.close();
  };

  const end = (
    status: "ended" | "failed" | "dropped",
    error: StreamingVoiceSnapshot["error"] = null,
    closeReason: CloseReason | null = null,
  ) => {
    const stopped = snapshot.status === "stopping";
    snapshot = {
      ...snapshot,
      status: stopped ? "ended" : status,
      held: false,
      partialTranscript: "",
      replyId: null,
      replyText: "",
      replyMessageId: null,
      replyThreadId: null,
      error: stopped ? null : error,
      closeReason,
    };
    lifetime.abort();
    clearTimeout(connectTimer);
    clearTimeout(stopTimer);
    if (socket !== undefined) {
      const previous = socket;
      socket = undefined;
      previous.removeEventListener("open", onOpen);
      previous.removeEventListener("message", onMessage);
      previous.removeEventListener("close", onTransportEnd);
      previous.removeEventListener("error", onTransportEnd);
      previous.close();
    }
    releaseAudio();
    notify();
  };

  const fail = (status: "failed" | "dropped", reason: ClientFailure) =>
    end(status, { source: "client", reason });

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
    send({ ...options.start, type: "start", runConfig: options.getRunConfig() });
  }

  function onTransportEnd() {
    fail("dropped", "transport");
  }

  const dropReplies = (replyIds: ReadonlyArray<string>) => {
    for (const replyId of replyIds) {
      replies.delete(replyId);
      if (incomingReplyId === replyId) incomingReplyId = null;
    }
    audio?.drop(replyIds);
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

  const handleTranscript = (event: Extract<StreamingVoiceEvent, { readonly text: string }>) => {
    const final = event.type === "transcript-final";
    if (
      interrupt === undefined &&
      !snapshot.held &&
      (talking || performance.now() - lastSpeechStopAt < WORDS_LATE_MS)
    ) {
      if (!(final ? isLiveVoiceBackchannel : mayBeLiveVoiceBackchannel)(event.text))
        interruptReply();
      else if (final && !talking) resumeUnconfirmed();
    }
    if (snapshot.status !== "active") return;
    update({
      partialTranscript: final ? "" : event.text,
      finalTranscript: final ? event.text : snapshot.finalTranscript,
      finals: snapshot.finals + (final ? 1 : 0),
      finalMessageId: final ? (event.messageId ?? null) : snapshot.finalMessageId,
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
    if (data instanceof ArrayBuffer) {
      if (
        snapshot.status === "active" &&
        interrupt === undefined &&
        incomingReplyId !== null &&
        replies.get(incomingReplyId)?.audioFinished === false &&
        data.byteLength > 0 &&
        data.byteLength % 2 === 0
      ) {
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
      update({ status: "active", callId: event.callId });
      return;
    }
    if (snapshot.status !== "active") return;

    switch (event.type) {
      case "switched":
        // What the user said so far belongs to the thread that the call has left.
        update({
          threadId: event.threadId,
          partialTranscript: "",
          finalTranscript: "",
          finalMessageId: null,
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
        replies.set(event.replyId, {
          threadId: snapshot.threadId,
          text: "",
          messageId: null,
          audioFinished: false,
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
        update({ turnError: event.message, partialTranscript: "" });
        break;
    }
  }

  const audioEvents: StreamingVoiceAudioEvents = {
    onMicrophone: (pcm) => {
      if (snapshot.status !== "active" || !isMicrophoneChunk(pcm)) return;
      if (snapshot.held) {
        send(new Uint8Array(pcm.byteLength));
        return;
      }
      send(
        pcm.buffer instanceof ArrayBuffer
          ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
          : pcm.slice(),
      );
    },
    onSpeech: (event) => {
      if (event === "stopped") {
        talking = false;
        lastSpeechStopAt = performance.now();
        if (speechPause !== undefined)
          speechPause.quietTimer ??= after(UNCONFIRMED_MS, resumeUnconfirmed);
        return;
      }
      if (talking) return;
      talking = true;
      canPauseForSpeech = speechPause === undefined;
      if (speechPause !== undefined) {
        clearTimeout(speechPause.quietTimer);
        delete speechPause.quietTimer;
      }
      pauseForSpeech();
    },
    onReplyPlayed: (replyId) => {
      if (snapshot.status !== "active" || replies.get(replyId)?.audioFinished !== true) return;
      replies.delete(replyId);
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
    pauseForSpeech();
    syncPlayback();
    notify();
  };

  /** Gives the call the settings picked on a thread, and tells whether they were sent. */
  const configure = (threadId: ThreadId, runConfig: LiveVoiceHandoffConfig) =>
    snapshot.status === "active" &&
    threadId === snapshot.threadId &&
    send({ type: "configure", threadId, runConfig });

  const isConnecting = () => snapshot.status === "connecting";

  const onAudioFailed = () => {
    if (isConnecting() || snapshot.status === "active") fail("failed", "audio");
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
      syncPlayback();
    } catch {
      onAudioFailed();
      return;
    }
    try {
      const url = await options.getUrl(lifetime.signal);
      if (!isConnecting()) return;
      socket = options.createSocket(url);
      socket.binaryType = "arraybuffer";
      socket.addEventListener("open", onOpen);
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", onTransportEnd);
      socket.addEventListener("error", onTransportEnd);
    } catch {
      if (isConnecting()) fail("failed", "connect");
    }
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
    configure,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
