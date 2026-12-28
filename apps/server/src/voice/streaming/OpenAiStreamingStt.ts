import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as OpenAiSpeech from "./openAiSpeech.ts";
import * as StreamingSpeechSocket from "./streamingSpeechSocket.ts";
import {
  StreamingSpeechConnectionError,
  StreamingSpeechProviderError,
} from "./StreamingSpeechError.ts";
import { StreamingStt, type StreamingSttEvent } from "./StreamingStt.ts";

const URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const DEFAULT_SILENCE_MS = 700;
const MAX_PENDING_TURNS = 16;
const MAX_TRANSCRIPT_LENGTH = 64 * 1024;
const SEND_CHUNK_BYTES = 16 * 1024;
const TURN_TIMEOUT_MS = 10_000;
const languageNames = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ...OpenAiSpeech.ErrorBody.fields,
      type: Schema.String,
      item_id: Schema.optionalKey(Schema.String),
      delta: Schema.optionalKey(Schema.String),
      transcript: Schema.optionalKey(Schema.String),
    }),
  ),
);

function socketError({ reason }: Socket.SocketError) {
  const { provider } = OpenAiSpeech;
  if (reason._tag === "SocketOpenError") {
    const status = StreamingSpeechSocket.handshakeStatus(reason);
    return (
      OpenAiSpeech.accountError(status) ??
      (status !== undefined && status >= 500
        ? new StreamingSpeechProviderError({ provider, code: "server_error" })
        : new StreamingSpeechConnectionError({
            provider,
            stage: "connect",
            ...(status === undefined ? {} : { status }),
          }))
    );
  }
  return new StreamingSpeechConnectionError({
    provider,
    stage: "stream",
    ...(reason._tag === "SocketCloseError" ? { closeCode: reason.code } : {}),
  });
}

/** Linear 3:2 resampling. Retains the phase, preceding sample and incomplete PCM16 sample. */
function makeResampler() {
  let lowByte: number | undefined;
  let previous: number | undefined;
  let phase = 2;
  return (input: Uint8Array) => {
    const output = Buffer.allocUnsafe(Math.ceil((input.byteLength + 1) / 2) * 4);
    let offset = 0;
    for (const byte of input) {
      if (lowByte === undefined) {
        lowByte = byte;
        continue;
      }
      const sample = (((byte << 8) | lowByte) << 16) >> 16;
      lowByte = undefined;
      if (previous === undefined) {
        offset = output.writeInt16LE(sample, offset);
      } else {
        for (; phase <= 3; phase += 2) {
          const value = Math.round((previous * (3 - phase) + sample * phase) / 3);
          offset = output.writeInt16LE(value, offset);
        }
        phase -= 3;
      }
      previous = sample;
    }
    return output.subarray(0, offset);
  };
}

interface Turn {
  text: string;
  shown?: string;
  final?: string;
  /** When its text last grew, or else its commit. */
  activeAt: number;
}

const make = Effect.gen(function* () {
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  const { provider } = OpenAiSpeech;
  const connect: StreamingStt["Service"]["connect"] = Effect.fn("OpenAiStreamingStt.connect")(
    function* (options = {}) {
      const key = yield* OpenAiSpeech.apiKey(cloudSpeech);
      const socket = yield* StreamingSpeechSocket.connect<StreamingSttEvent>({
        provider,
        url: URL,
        headers: { Authorization: `Bearer ${Redacted.value(key)}` },
        mapError: socketError,
        sizeOf: ({ text }) => text.length * 2,
      }).pipe(
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
        Effect.catchDefect(() =>
          Effect.fail(new StreamingSpeechConnectionError({ provider, stage: "connect" })),
        ),
      );
      const started = yield* Deferred.make<void>();
      const sending = yield* Semaphore.make(1);
      const resample = makeResampler();
      const owner = yield* Effect.scope;
      const receiving = yield* Semaphore.make(1);
      const committed: { id: string; turn: Turn; done: Deferred.Deferred<void> }[] = [];
      const early = new Map<string, Turn>();

      // After a commit, only the head can publish partials or a final transcript.
      const drain = Effect.gen(function* () {
        while (committed[0]) {
          const { turn } = committed[0];
          if (turn.final === undefined) {
            if (turn.text && turn.text !== turn.shown) {
              turn.shown = turn.text;
              yield* socket.offer({ type: "partial", text: turn.text });
            }
            return;
          }
          yield* socket.offer(
            turn.final.trim()
              ? { type: "committed", text: turn.final }
              : { type: "partial", text: "" },
          );
          committed.shift();
        }
      });

      // Untraced because it runs on each Realtime message.
      const receive = Effect.fnUntraced(function* (raw: string) {
        const message = Option.getOrUndefined(decodeMessage(raw));
        if (!message) return;
        if (message.type === "session.updated") {
          yield* Deferred.succeed(started, undefined);
          return;
        }
        const turnFailed = message.type === "conversation.item.input_audio_transcription.failed";
        if (message.type === "error" || turnFailed) {
          const accountError = OpenAiSpeech.accountError(undefined, message.error);
          const running = yield* Deferred.isDone(started);
          // Once running, a rate limit costs one turn, not the connection.
          const recoverable =
            running &&
            accountError?._tag === "StreamingSpeechLimitError" &&
            accountError.limit === "rate";
          if (accountError && !recoverable) return yield* accountError;
          if (message.type === "error") {
            if (running) return;
            return yield* new StreamingSpeechProviderError({
              provider,
              code: "transcription_failed",
            });
          }
        }
        if (!message.item_id) return;
        const id = message.item_id;
        const entry = committed.find((item) => item.id === id);
        const turn = entry?.turn ?? early.get(id) ?? { text: "", activeAt: 0 };

        if (message.type === "input_audio_buffer.committed") {
          if (entry) return;
          if (committed.length >= MAX_PENDING_TURNS) {
            return yield* new StreamingSpeechProviderError({
              provider,
              code: "transcription_buffer_limit",
            });
          }
          const done = yield* Deferred.make<void>();
          turn.activeAt = yield* Clock.currentTimeMillis;
          committed.push({ id, turn, done });
          early.delete(id);
          if (turn.final === undefined) {
            yield* Effect.gen(function* () {
              let left = TURN_TIMEOUT_MS;
              while (left > 0) {
                const finished = yield* Effect.timeoutOption(Deferred.await(done), left);
                if (Option.isSome(finished)) return;
                left = turn.activeAt + TURN_TIMEOUT_MS - (yield* Clock.currentTimeMillis);
              }
              yield* receiving.withPermit(
                Effect.suspend(() => {
                  turn.final ??= "";
                  return drain;
                }),
              );
            }).pipe(Effect.forkIn(owner));
          }
          yield* drain;
          return;
        }

        if (turn.final !== undefined) return;
        switch (message.type) {
          case "conversation.item.input_audio_transcription.delta":
            turn.text += message.delta ?? "";
            turn.activeAt = yield* Clock.currentTimeMillis;
            break;
          case "conversation.item.input_audio_transcription.completed":
            turn.final = message.transcript ?? "";
            break;
          case "conversation.item.input_audio_transcription.failed":
            turn.final = "";
            break;
          default:
            return;
        }
        if (
          turn.text.length > MAX_TRANSCRIPT_LENGTH ||
          (turn.final?.length ?? 0) > MAX_TRANSCRIPT_LENGTH
        ) {
          return yield* new StreamingSpeechProviderError({
            provider,
            code: "transcription_buffer_limit",
          });
        }
        if (entry) {
          if (turn.final !== undefined) yield* Deferred.succeed(entry.done, undefined);
          yield* drain;
        } else {
          // A transcript can arrive before its commit. Late events for retired turns expire here.
          if (!early.has(id) && early.size >= MAX_PENDING_TURNS) {
            const oldest = early.keys().next().value;
            if (oldest !== undefined) early.delete(oldest);
          }
          early.set(id, turn);
        }
      }, receiving.withPermit);
      const silence = Math.round(options.endOfTurnSilenceMs ?? DEFAULT_SILENCE_MS);
      const language = options.language?.toLowerCase();
      const languages =
        language && /^[a-z]{2}$/.test(language) && languageNames.of(language)
          ? [language]
          : undefined;
      yield* socket.receive(receive);
      yield* socket
        .write({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 24_000 },
                transcription: { model: "gpt-transcribe", languages },
                turn_detection: {
                  type: "server_vad",
                  silence_duration_ms:
                    Number.isSafeInteger(silence) && silence > 0 ? silence : DEFAULT_SILENCE_MS,
                },
              },
            },
          },
        })
        .pipe(
          Effect.andThen(Deferred.await(started)),
          Effect.raceFirst(socket.failed),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(new StreamingSpeechConnectionError({ provider, stage: "connect" })),
          }),
          Effect.onError(() => socket.close),
        );

      return {
        events: socket.events,
        send: (pcm) =>
          sending
            .withPermit(
              Effect.gen(function* () {
                for (let offset = 0; offset < pcm.byteLength; offset += SEND_CHUNK_BYTES) {
                  const audio = resample(pcm.subarray(offset, offset + SEND_CHUNK_BYTES));
                  if (audio.length)
                    yield* socket.write({
                      type: "input_audio_buffer.append",
                      audio: audio.toString("base64"),
                    });
                }
              }),
            )
            .pipe(
              Effect.raceFirst(socket.failed),
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () => {
                  const error = new StreamingSpeechConnectionError({ provider, stage: "stream" });
                  return socket.fail(error).pipe(Effect.andThen(Effect.fail(error)));
                },
              }),
            ),
      };
    },
  );
  return StreamingStt.of({ connect });
});

export const layer = Layer.effect(StreamingStt, make);
