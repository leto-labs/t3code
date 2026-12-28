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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import {
  StreamingSpeechConnectionError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";

const MAX_QUEUED_EVENTS = 256;
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;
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

/** The transport keeps queued events on failure and discards them when its owner closes. */
export const connect = Effect.fn("streamingSpeechSocket.connect")(function* <Event>(input: {
  readonly provider: StreamingSpeechConnectionError["provider"];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly mapError: (error: Socket.SocketError) => StreamingSpeechError;
}) {
  const observeFailure = yield* ObserveFailure;
  const queue = yield* Queue.bounded<Event, StreamingSpeechError | Cause.Done>(MAX_QUEUED_EVENTS);
  const failed = yield* Deferred.make<never, StreamingSpeechError>();
  const failure = Effect.flip(Deferred.await(failed));
  const observing = yield* Semaphore.make(1);
  let observed = false;
  const notify = Effect.fnUntraced(
    function* (error: StreamingSpeechError) {
      if (observed) return;
      yield* observeFailure(error);
      observed = true;
    },
    observing.withPermit,
    Effect.uninterruptible,
  );

  const awaitFailure = failure.pipe(Effect.tap(notify), Effect.flatMap(Effect.fail));

  const closeError = (code: number, closeReason?: string) =>
    input.mapError(
      new Socket.SocketError({
        reason: new Socket.SocketCloseError({ code, closeReason }),
      }),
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
      // Writes see the close immediately, while the reader drains the preceding messages.
      ws.addEventListener(
        "close",
        ({ code, reason }) => {
          Deferred.doneUnsafe(failed, Effect.fail(closeError(code ?? 1006, reason)));
        },
        { once: true },
      );
      return Object.assign(ws, {
        // Effect calls pause at the high-water mark. Ending the socket keeps close and ping
        // processing live until the limit is reached.
        pause: () => {
          Deferred.doneUnsafe(failed, Effect.fail(closeError(POLICY_VIOLATION)));
          if ("terminate" in ws && typeof ws.terminate === "function") {
            ws.terminate();
          } else {
            try {
              ws.close(POLICY_VIOLATION);
            } catch {
              ws.close();
            }
          }
        },
        ...(!("resume" in ws) ? { resume: () => {} } : {}),
      });
    }),
  );
  const owner = yield* Effect.scope;
  const transport = yield* Scope.fork(owner);
  const close = Scope.close(transport, Exit.void);

  const finish = Effect.fnUntraced(function* (error: StreamingSpeechError) {
    yield* Deferred.fail(failed, error);
    const first = yield* failure;
    yield* notify(first);
    yield* Queue.fail(queue, first);
    yield* close;
  }, Effect.uninterruptible);

  // A write failure must wake the reader, but a peer close already has a reader draining it.
  const fail = Effect.fnUntraced(function* (error: StreamingSpeechError) {
    if (yield* Deferred.fail(failed, error)) yield* finish(error);
  }, Effect.uninterruptible);

  yield* Effect.addFinalizer(() =>
    Deferred.fail(
      failed,
      new StreamingSpeechConnectionError({ provider: input.provider, stage: "stream" }),
    ).pipe(Effect.andThen(Queue.clear(queue)), Effect.ignore, Effect.andThen(Queue.end(queue))),
  );
  const { pull, writer } = yield* Effect.gen(function* () {
    const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(input.mapError));
    const writer = yield* socket.writer;
    return { pull, writer };
  }).pipe(
    Scope.provide(transport),
    Effect.onError(() => close),
  );

  yield* failure.pipe(Effect.flatMap(notify), Effect.forkScoped);

  const streamFailure = new StreamingSpeechConnectionError({
    provider: input.provider,
    stage: "stream",
  });
  const sendFrame = (ws: NodeWS.WebSocket, frame: string) =>
    Effect.callback<void, StreamingSpeechError>((resume) => {
      try {
        ws.send(frame, (error) => resume(error ? Effect.fail(streamFailure) : Effect.void));
      } catch {
        resume(Effect.fail(streamFailure));
      }
    });
  const encode = (message: object) => JSON.stringify(message);

  return {
    close,
    fail,
    failed: awaitFailure,
    offer: (event: Event) => Queue.offer(queue, event).pipe(Effect.asVoid),
    events: Stream.fromEffectRepeat(Queue.take(queue)),
    // Wait for ws to flush each write. Race failure because the writer can be waiting on close.
    /* Untraced: one per audio chunk or word. */
    write: Effect.fnUntraced(function* (first: object, ...messages: ReadonlyArray<object>) {
      if (yield* Deferred.isDone(failed)) return yield* awaitFailure;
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
    receive: (handle: (message: string) => Effect.Effect<void, StreamingSpeechError>) =>
      pull.pipe(
        Effect.mapError(input.mapError),
        Effect.flatMap(Effect.forEach(handle, { discard: true })),
        Effect.forever,
        Effect.catch(finish),
        Effect.forkScoped,
      ),
  };
});
