import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as ElevenLabsSocket from "./elevenLabsSocket.ts";
import { StreamingSpeechConnectionError } from "./StreamingSpeechError.ts";
import { StreamingStt, type StreamingSttEvent } from "./StreamingStt.ts";

const SAMPLE_RATE = 16_000;
// VAD still forces a commit with turn prediction, even when the speaker sounds unfinished.
const PREDICTION_SILENCE_MS = 2_500;
const VAD_SILENCE_MS = 700;
// The silence ElevenLabs accepts for `vad_silence_threshold_secs`.
const MIN_END_OF_TURN_SILENCE_MS = 192;
const MAX_END_OF_TURN_SILENCE_MS = 3_000;

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message_type: Schema.String,
      text: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.String),
      code: Schema.optionalKey(Schema.String),
    }),
  ),
);

const make = Effect.gen(function* () {
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  let useV2 = false;
  const open: StreamingStt["Service"]["connect"] = Effect.fn("ElevenLabsStreamingStt.open")(
    function* (options = {}) {
      const silenceMs = Math.min(
        MAX_END_OF_TURN_SILENCE_MS,
        Math.max(
          MIN_END_OF_TURN_SILENCE_MS,
          options.endOfTurnSilenceMs ?? (useV2 ? VAD_SILENCE_MS : PREDICTION_SILENCE_MS),
        ),
      );
      const socket = yield* ElevenLabsSocket.connect<StreamingSttEvent>({
        path: "/v1/speech-to-text/realtime",
        sizeOf: ({ text }) => text.length * 2,
        query: {
          model_id: useV2 ? "scribe_v2_realtime" : "scribe_v3_live",
          audio_format: "pcm_16000",
          commit_strategy: useV2 ? "vad" : "turn_prediction",
          eager_end_of_turn_threshold: useV2 ? undefined : "0.6",
          vad_silence_threshold_secs: String(silenceMs / 1000),
          language_code: options.language,
        },
      }).pipe(
        Effect.provideService(CloudSpeech.CloudSpeech, cloudSpeech),
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
      );
      const started = yield* Deferred.make<void>();
      let ignored = 0;
      let paused: string | undefined;
      yield* Effect.addFinalizer(() =>
        Effect.logDebug("Streaming transcription closed.").pipe(
          Effect.annotateLogs({ ignoredMessages: ignored }),
        ),
      );
      yield* socket.receive((raw) => {
        const message = Option.getOrUndefined(decodeMessage(raw));
        const text = message?.text ?? "";
        switch (message?.message_type) {
          case "session_started":
            return Deferred.succeed(started, undefined).pipe(Effect.asVoid);
          case "eager_end_of_turn":
            paused = text;
            return socket.offer({ type: "paused", text });
          case "turn_resumed":
          case "partial_transcript":
            // A repeated partial during silence must not cancel the early decision.
            if (message.message_type === "partial_transcript" && text === paused)
              return Effect.void;
            paused = undefined;
            return socket.offer({ type: "partial", text });
          case "committed_transcript":
            paused = undefined;
            // A noise can commit nothing, which clears the partial but is no turn.
            return socket.offer(
              text.trim() ? { type: "committed", text } : { type: "partial", text: "" },
            );
        }
        if (
          message?.message_type === "model_access_denied" ||
          message?.code === "model_access_denied" ||
          message?.error === "model_access_denied"
        )
          return Effect.fail(ElevenLabsSocket.providerError("model_access_denied"));
        // Every error type carries `error`, so ones added later end the connection too.
        if (message?.error !== undefined)
          return Effect.fail(ElevenLabsSocket.providerError(message.message_type, message.error));
        ignored++;
        return Effect.void;
      });
      yield* Deferred.await(started).pipe(
        Effect.raceFirst(socket.failed),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              new StreamingSpeechConnectionError({ provider: "elevenlabs", stage: "connect" }),
            ),
        }),
      );
      return {
        events: socket.events,
        send: (pcm) =>
          pcm.byteLength === 0
            ? Effect.void
            : socket.write({
                message_type: "input_audio_chunk",
                audio_base_64: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString(
                  "base64",
                ),
                commit: false,
                sample_rate: SAMPLE_RATE,
              }),
      };
    },
  );
  const connect: StreamingStt["Service"]["connect"] = Effect.fn("ElevenLabsStreamingStt.connect")(
    function* (options) {
      if (useV2) return yield* open(options);
      const result = yield* Effect.result(open(options));
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      if (error._tag !== "StreamingSpeechProviderError" || error.code !== "model_access_denied")
        return yield* error;
      if (!useV2) {
        useV2 = true;
        yield* Effect.logWarning(
          "ElevenLabs denied Scribe v3 Live. Using Scribe v2 Realtime until restart.",
        );
      }
      return yield* open(options);
    },
  );
  return StreamingStt.of({ connect });
});

/**
 * Provide `NodeWS.layerWebSocketConstructor`. Unlike Node's own WebSocket, `ws` tells when a write
 * has left, and why a handshake was refused.
 */
export const layer = Layer.effect(StreamingStt, make);
