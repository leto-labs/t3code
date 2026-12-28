import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import {
  StreamingSpeechConnectionError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";

/** What events may take up while they wait for the consumer: over five minutes of audio. */
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;
/** What a queued event takes up besides its audio or text. */
const EVENT_OVERHEAD_BYTES = 256;
const POLICY_VIOLATION = 1008;
const decodeOpenFailure = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));

/** `ws` reports a refused handshake only in its message. */
export function handshakeStatus(reason: Socket.SocketOpenError) {
  if (reason.status !== undefined) return reason.status;
  const message = Option.getOrUndefined(decodeOpenFailure(reason.cause))?.message ?? "";
  const status = /^Unexpected server response: (\d{3})$/.exec(message)?.[1];
  return status ? Number(status) : undefined;
}

export const ObserveFailure = Context.Reference<
  (error: StreamingSpeechError) => Effect.Effect<void>
>("t3/voice/streaming/ObserveFailure", { defaultValue: () => () => Effect.void });

/**
 * Messages are handled in order and never wait for the consumer. So an error the provider sent
 * before it closed the socket is the one reported, also to a write that notices the close first.
 */
export const connect = Effect.fn("streamingSpeechSocket.connect")(function* <Event>(input: {
  readonly provider: StreamingSpeechConnectionError["provider"];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly mapError: (error: Socket.SocketError) => StreamingSpeechError;
  /** The bytes of audio or text in an event. */
  readonly sizeOf: (event: Event) => number;
}) {
  const observeFailure = yield* ObserveFailure;
  const queue = yield* Queue.unbounded<
    { readonly event: Event; readonly bytes: number },
    StreamingSpeechError | Cause.Done
  >();
  let unread = 0;
  let overflowed = false;
  const failed = yield* Deferred.make<never, StreamingSpeechError>();
  const awaitFailure = Deferred.await(failed);
  /** Set once no write can succeed. The reader then settles `failed`. */
  let ending = false;
  /** Why this side ended the connection, unless a message still to be read says more. */
  let endedBy: StreamingSpeechError | undefined;

  const limitError = input.mapError(
    new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: POLICY_VIOLATION }) }),
  );
  const makeWebSocket = yield* Socket.WebSocketConstructor;
  let active: Socket.WebSocketLike | undefined;
  const socket = yield* Socket.makeWebSocket(input.url, {
    headers: input.headers,
    openTimeout: "10 seconds",
    highWaterMark: MAX_UNREAD_BYTES,
  }).pipe(
    Effect.provideService(Socket.WebSocketConstructor, (url, options) => {
      const ws = makeWebSocket(url, options);
      active = ws;
      ws.addEventListener("close", () => (ending = true), { once: true });
      return Object.assign(ws, {
        // Effect calls this when one burst passes the limit before the reader runs. A paused
        // socket would see neither the close nor pings, so it ends instead.
        pause: () => {
          ending = true;
          endedBy ??= limitError;
          if ("terminate" in ws && typeof ws.terminate === "function") ws.terminate();
          else ws.close();
        },
        ...(!("resume" in ws) ? { resume: () => {} } : {}),
      });
    }),
  );
  const transport = yield* Scope.fork(yield* Effect.scope);
  const close = Scope.close(transport, Exit.void);

  /** Releases the socket. The reader still handles what arrived, then reports the failure. */
  const fail = Effect.fnUntraced(function* (error: StreamingSpeechError) {
    ending = true;
    endedBy ??= error;
    yield* close;
  }, Effect.uninterruptible);

  const settle = Effect.fnUntraced(function* (error: StreamingSpeechError) {
    ending = true;
    yield* observeFailure(error);
    yield* Deferred.fail(failed, error);
    yield* Queue.fail(queue, error);
    yield* close;
  }, Effect.uninterruptible);

  yield* Effect.addFinalizer(() => {
    ending = true;
    return Deferred.fail(
      failed,
      new StreamingSpeechConnectionError({ provider: input.provider, stage: "stream" }),
    ).pipe(Effect.andThen(Queue.clear(queue)), Effect.ignore, Effect.andThen(Queue.end(queue)));
  });
  const { pull, writer } = yield* Effect.gen(function* () {
    const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(input.mapError));
    const writer = yield* socket.writer;
    return { pull, writer };
  }).pipe(
    Scope.provide(transport),
    Effect.onError(() => close),
  );

  const streamFailure = new StreamingSpeechConnectionError({
    provider: input.provider,
    stage: "stream",
  });
  const sendFrame = (ws: NodeWS.WebSocket, frame: string) =>
    Effect.callback<void, StreamingSpeechError>((resume) => {
      try {
        ws.send(frame, (error) => {
          if (!error) resume(Effect.void);
          // A closing socket rejects writes before its close event says why, so wait for that.
          else if (ws.readyState < ws.CLOSING) resume(Effect.fail(streamFailure));
        });
      } catch {
        resume(Effect.fail(streamFailure));
      }
    });
  const encode = (message: object) => JSON.stringify(message);
  const ensureOpen = Effect.suspend(() => (ending ? awaitFailure : Effect.void));

  return {
    close,
    fail,
    failed: awaitFailure,
    /** Fails once the connection has, for work that has nothing to send yet. */
    ensureOpen,
    /** Never waits. An event past the limit ends the connection; it and later ones are dropped. */
    offer: Effect.fnUntraced(function* (event: Event) {
      const bytes = input.sizeOf(event) + EVENT_OVERHEAD_BYTES;
      overflowed ||= unread + bytes > MAX_UNREAD_BYTES;
      if (overflowed) return yield* fail(limitError);
      if (yield* Queue.offer(queue, { event, bytes })) unread += bytes;
    }),
    /** Drops queued events, at once so that none can be offered or taken in between. */
    discard: (unwanted: (event: Event) => boolean) => {
      const kept: Array<{ readonly event: Event; readonly bytes: number }> = [];
      for (let size = ending ? 0 : Queue.sizeUnsafe(queue); size > 0; size--) {
        const next = Queue.takeUnsafe(queue);
        if (!next || Exit.isFailure(next)) break;
        if (unwanted(next.value.event)) unread -= next.value.bytes;
        else kept.push(next.value);
      }
      Queue.offerAllUnsafe(queue, kept);
    },
    events: Stream.fromEffectRepeat(
      Queue.take(queue).pipe(
        Effect.map(({ event, bytes }) => {
          unread -= bytes;
          return event;
        }),
      ),
    ),
    // Wait for ws to flush each write. Race failure because the writer can be waiting on close.
    /* Untraced: one per audio chunk or word. */
    write: Effect.fnUntraced(function* (first: object, ...messages: ReadonlyArray<object>) {
      yield* ensureOpen;
      const frames = [encode(first), ...messages.map(encode)] as const;
      const ws = active;
      const send =
        ws instanceof NodeWS.WebSocket
          ? Effect.forEach(frames, (frame) => sendFrame(ws, frame), { discard: true })
          : writer.writeAll(frames).pipe(Effect.mapError(input.mapError));
      yield* send.pipe(
        Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(streamFailure) }),
        Effect.raceFirst(awaitFailure),
        Effect.catch((error) => fail(error).pipe(Effect.andThen(awaitFailure))),
      );
    }),
    /** Reads until the scope closes or something fails. Start it before the first write. */
    receive: (handle: (message: string) => Effect.Effect<void, StreamingSpeechError>) =>
      pull.pipe(
        Effect.mapError((error) => endedBy ?? input.mapError(error)),
        Effect.flatMap(Effect.forEach(handle, { discard: true })),
        Effect.forever,
        Effect.catch(settle),
        Effect.forkScoped,
      ),
  };
});
