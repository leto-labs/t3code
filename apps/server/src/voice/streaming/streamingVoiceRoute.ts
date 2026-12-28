import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { SPEECH_MAX_OPTIONS_BYTES } from "@t3tools/contracts/speech";
import {
  STREAMING_VOICE_PATH,
  StreamingVoiceCommand,
  StreamingVoiceMicChunk,
  type StreamingVoiceEvent,
} from "@t3tools/contracts/streamingVoice";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as LiveVoice from "../LiveVoiceService.ts";

// Held calls still send silence. A proxy may keep the upstream socket open after a client vanishes.
const SOCKET_IDLE_TIMEOUT = "30 seconds";
const SOCKET_CLOSE_TIMEOUT = "2 seconds";
const parseCommand = Schema.decodeUnknownOption(Schema.fromJsonString(StreamingVoiceCommand));
const isMicChunk = Schema.is(StreamingVoiceMicChunk);

function decodeCommand(data: string | Uint8Array) {
  return typeof data === "string" && Buffer.byteLength(data, "utf8") <= SPEECH_MAX_OPTIONS_BYTES
    ? Option.getOrUndefined(parseCommand(data))
    : undefined;
}

const runSocket = Effect.fn("streamingVoice.runSocket")(function* (
  socket: Socket.Socket,
  voice: LiveVoice.LiveVoiceService["Service"],
) {
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const pull = reader.pull.pipe(Effect.timeoutOption(SOCKET_IDLE_TIMEOUT));
  const send = (event: StreamingVoiceEvent) => writer.write(JSON.stringify(event));
  const close = (event: Extract<StreamingVoiceEvent, { type: "closed" }>) =>
    send(event).pipe(
      Effect.andThen(writer.write(new Socket.CloseEvent(1008))),
      Effect.timeoutOption(SOCKET_CLOSE_TIMEOUT),
      Effect.asVoid,
    );

  const initial = yield* pull;
  if (Option.isNone(initial)) return;
  const [first, ...rest] = initial.value;
  const start = decodeCommand(first);
  if (start?.type !== "start")
    return yield* close({ type: "closed", error: "Start live voice with a valid start command." });

  const opened = yield* voice.openStreaming(start).pipe(Effect.result);
  if (opened._tag === "Failure")
    return yield* close({
      type: "closed",
      error: opened.failure.message,
      ...(opened.failure._tag === "StreamingVoiceOnAnotherDeviceError"
        ? { reason: "on-another-device" }
        : {}),
    });

  const call = opened.success;
  let stopping = false;
  const read = Effect.gen(function* () {
    let frames: ReadonlyArray<string | Uint8Array> = rest;
    while (true) {
      for (const data of frames) {
        if (stopping) break;
        if (typeof data !== "string") {
          if (!isMicChunk(data)) return "Invalid live voice audio chunk.";
          yield* call.hear(data);
          continue;
        }
        const command = decodeCommand(data);
        if (command === undefined || command.type === "start") return "Invalid live voice command.";
        stopping = command.type === "stop";
        yield* call.handle(command);
      }
      const next = yield* pull;
      if (Option.isNone(next)) return;
      frames = next.value;
    }
  });
  const write = call.frames.pipe(
    Stream.runForEach((frame) => (frame instanceof Uint8Array ? writer.write(frame) : send(frame))),
    Effect.andThen(
      writer.write(new Socket.CloseEvent(1000)).pipe(Effect.timeoutOption(SOCKET_CLOSE_TIMEOUT)),
    ),
    Effect.asVoid,
  );
  const error = yield* Effect.raceFirst(read, write);
  if (error !== undefined) yield* close({ type: "closed", error });
});

export const streamingVoiceRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const voice = yield* LiveVoice.LiveVoiceService;
    return HttpRouter.add(
      "GET",
      STREAMING_VOICE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        const { sessionId, proofKeyThumbprint } = session.success;
        yield* Effect.raceFirst(
          runSocket(socket, voice).pipe(Effect.scoped),
          sessions.awaitInvalidation(sessionId, proofKeyThumbprint),
        ).pipe(Effect.ignore);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
