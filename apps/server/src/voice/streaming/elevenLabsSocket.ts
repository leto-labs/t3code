import type { CloudSpeechError } from "@t3tools/contracts/speech";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import {
  StreamingSpeechConnectionError,
  StreamingSpeechKeyMissingError,
  StreamingSpeechKeyRejectedError,
  StreamingSpeechKeyUnreadableError,
  StreamingSpeechLimitError,
  StreamingSpeechProviderError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";

const provider = "elevenlabs" as const;
const ORIGIN = "wss://api.elevenlabs.io";
/** Events waiting for a consumer. When it is full, messages wait in the socket's buffer. */
const MAX_QUEUED_EVENTS = 256;
/**
 * About four minutes of audio. A connection with more unread ends rather than pausing: a paused
 * socket cannot see the other end close, so writes would seem to work, nor answer its pings.
 */
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;

/** The WebSocket close code for a peer that sends more than this side takes. */
const POLICY_VIOLATION = 1008;

const REJECTED_KEY_CODES = new Set([
  "auth_error",
  "authentication_error",
  "invalid_api_key",
  "missing_api_key",
]);
const QUOTA_CODES = new Set(["quota_exceeded", "insufficient_credits", "payment_required"]);
const RATE_CODES = new Set([
  "rate_limited",
  "rate_limit_error",
  "rate_limit_exceeded",
  "concurrent_limit_exceeded",
  "commit_throttled",
  "system_busy",
]);

function accountError(code: string) {
  if (REJECTED_KEY_CODES.has(code)) return new StreamingSpeechKeyRejectedError({ provider });
  if (QUOTA_CODES.has(code)) return new StreamingSpeechLimitError({ provider, limit: "quota" });
  if (RATE_CODES.has(code)) return new StreamingSpeechLimitError({ provider, limit: "rate" });
  return undefined;
}

/** Other codes ElevenLabs documents. They reach traces, so nothing else it sends may. */
const PROVIDER_CODES = new Set([
  "chunk_size_exceeded",
  "error",
  "input_error",
  "insufficient_audio_activity",
  "internal_error",
  "invalid_request",
  "not_found",
  "queue_overflow",
  "resource_exhausted",
  "service_unavailable",
  "session_time_limit_exceeded",
  "transcriber_error",
  "unaccepted_terms",
  "validation_error",
]);

export const providerError = (code: string): StreamingSpeechError =>
  accountError(code) ??
  new StreamingSpeechProviderError({
    provider,
    code: PROVIDER_CODES.has(code) ? code : "unrecognized",
  });

const decodeOpenFailure = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));

/** `ws` reports a refused handshake only in its message. */
function handshakeStatus(reason: Socket.SocketOpenError) {
  if (reason.status !== undefined) return reason.status;
  const message = Option.getOrUndefined(decodeOpenFailure(reason.cause))?.message ?? "";
  const status = /^Unexpected server response: (\d{3})$/.exec(message)?.[1];
  return status ? Number(status) : undefined;
}

const closeError = (closeCode: number, reason = ""): StreamingSpeechError =>
  accountError(reason) ??
  new StreamingSpeechConnectionError({ provider, stage: "stream", closeCode });

function socketError({ reason }: Socket.SocketError): StreamingSpeechError {
  if (reason._tag === "SocketOpenError") {
    const status = handshakeStatus(reason);
    if (status === 401 || status === 403) return new StreamingSpeechKeyRejectedError({ provider });
    if (status === 402) return new StreamingSpeechLimitError({ provider, limit: "quota" });
    if (status === 429) return new StreamingSpeechLimitError({ provider, limit: "rate" });
    return new StreamingSpeechConnectionError({
      provider,
      stage: "connect",
      ...(status === undefined ? {} : { status }),
    });
  }
  if (reason._tag === "SocketCloseError") return closeError(reason.code, reason.closeReason);
  return new StreamingSpeechConnectionError({ provider, stage: "stream" });
}

const keyError = (cause: CloudSpeechError) =>
  cause.reason === "missing-key"
    ? new StreamingSpeechKeyMissingError({ provider })
    : new StreamingSpeechKeyUnreadableError({ provider, cause });

/**
 * A scoped ElevenLabs WebSocket with one bounded queue of events. The first failure, on either
 * side, fails the events after those already queued, and every later write.
 */
export const connect = Effect.fn("elevenLabsSocket.connect")(function* <Event>(input: {
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
}) {
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const key = yield* cloudSpeech.apiKey(provider).pipe(
    Effect.catchTags({
      CloudSpeechError: (cause) => Effect.fail(keyError(cause)),
      ServerSettingsError: (cause) =>
        Effect.fail(new StreamingSpeechKeyUnreadableError({ provider, cause })),
    }),
  );
  const url = new URL(input.path, ORIGIN);
  for (const [name, value] of Object.entries(input.query))
    if (value !== undefined) url.searchParams.set(name, value);

  const queue = yield* Queue.bounded<Event, StreamingSpeechError | Cause.Done>(MAX_QUEUED_EVENTS);
  const failed = yield* Deferred.make<never, StreamingSpeechError>();
  const fail = (error: StreamingSpeechError) =>
    Deferred.fail(failed, error).pipe(
      Effect.andThen(Effect.flip(Deferred.await(failed))),
      Effect.flatMap((first) => Queue.fail(queue, first)),
      Effect.asVoid,
    );

  const socket = yield* Socket.makeWebSocket(url.toString(), {
    headers: { "xi-api-key": Redacted.value(key) },
    openTimeout: "10 seconds",
    highWaterMark: MAX_UNREAD_BYTES,
  }).pipe(
    Effect.updateService(Socket.WebSocketConstructor, (open) => (address, options) => {
      const webSocket = open(address, options);
      // The reader sees a close only after everything before it, but writes must fail at once.
      webSocket.addEventListener("close", ({ code, reason }) => {
        Deferred.doneUnsafe(failed, Effect.fail(closeError(code ?? 1006, reason)));
      });
      return Object.assign(webSocket, {
        // Effect calls this at the limit above.
        pause: () => {
          Deferred.doneUnsafe(failed, Effect.fail(closeError(POLICY_VIOLATION)));
          // A closing handshake would go on receiving until the other end answers.
          if ("terminate" in webSocket && typeof webSocket.terminate === "function")
            webSocket.terminate();
          else webSocket.close(POLICY_VIOLATION);
        },
      });
    }),
  );
  const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(socketError));
  const writer = yield* socket.writer;
  yield* Effect.addFinalizer(() =>
    Deferred.fail(failed, new StreamingSpeechConnectionError({ provider, stage: "stream" })).pipe(
      Effect.andThen(Queue.clear(queue)),
      Effect.ignore,
      Effect.andThen(Queue.end(queue)),
    ),
  );

  return {
    failed: Deferred.await(failed),
    offer: (event: Event) => Queue.offer(queue, event).pipe(Effect.asVoid),
    // One at a time, so a consumer that drops canceled events checks each as it takes it.
    events: Stream.fromEffectRepeat(Queue.take(queue)),
    // A closed socket drops a write without an error, and one it was draining never settles.
    /* Untraced: one per audio chunk or word. */
    write: Effect.fnUntraced(function* (...messages: readonly [object, ...object[]]) {
      if (yield* Deferred.isDone(failed)) return yield* Deferred.await(failed);
      const [first, ...others] = messages.map((message) => JSON.stringify(message));
      yield* writer
        .writeAll([first ?? "", ...others])
        .pipe(
          Effect.mapError(socketError),
          Effect.raceFirst(Deferred.await(failed)),
          Effect.tapError(fail),
        );
    }),
    /** Handles messages in order until the scope closes or something fails. */
    receive: (handle: (message: string) => Effect.Effect<void, StreamingSpeechError>) =>
      pull.pipe(
        Effect.mapError(socketError),
        Effect.flatMap(Effect.forEach(handle, { discard: true })),
        Effect.forever,
        Effect.catch(fail),
        Effect.forkScoped,
      ),
  };
});
