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
import { makeEndOfSpeech } from "./endOfSpeech.ts";
import * as OpenAiSpeech from "./openAiSpeech.ts";
import * as StreamingSpeechSocket from "./streamingSpeechSocket.ts";
import {
  StreamingSpeechConnectionError,
  StreamingSpeechProviderError,
} from "./StreamingSpeechError.ts";
import { StreamingStt, type StreamingSttEvent } from "./StreamingStt.ts";

const URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const MAX_PENDING_TURNS = 16;
const MAX_RETIRED_ITEMS = 64;
const MAX_TRANSCRIPT_LENGTH = 64 * 1024;
const SEND_CHUNK_BYTES = 16 * 1024;
const TURN_TIMEOUT_MS = 10_000;
const languageNames = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.optionalKey(
        Schema.Struct({
          ...OpenAiSpeech.ErrorBody.fields.error.schema.fields,
          event_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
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
  readonly id: string;
  text: string;
  shown?: StreamingSttEvent;
  final?: string;
  activeAt: number;
}

interface Commit {
  readonly eventId: string;
  readonly done: Deferred.Deferred<void>;
  turn: Turn | undefined;
  acknowledged: boolean;
  activeAt: number;
  dropped: boolean;
  possiblyAcknowledged?: true;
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
      let resample = makeResampler();
      const owner = yield* Effect.scope;
      const receiving = yield* Semaphore.make(1);
      const detector = makeEndOfSpeech(options.endOfTurnSilenceMs);
      const commits: Commit[] = [];
      const early = new Map<string, Turn>();
      const retired = new Set<string>();
      let listening = false;
      let nextCommit = 0;
      let expiredWithoutItem = 0;

      const retire = (turn: Turn | undefined) => {
        if (!turn) return;
        early.delete(turn.id);
        retired.add(turn.id);
        if (retired.size > MAX_RETIRED_ITEMS) {
          const oldest = retired.values().next().value;
          if (oldest !== undefined) retired.delete(oldest);
        }
      };

      // With an unacknowledged commit, an unfamiliar item may still belong to that commit.
      const liveTurn = () =>
        listening &&
        expiredWithoutItem === 0 &&
        early.size === 1 &&
        commits.every((commit) => commit.acknowledged || commit.dropped)
          ? early.values().next().value
          : undefined;

      const publishWords = Effect.fnUntraced(function* (
        type: "partial" | "paused",
        turn: Turn | undefined,
      ) {
        if (!turn?.text.trim()) return;
        if (turn.text === turn.shown?.text && type === turn.shown.type) return;
        const event = (turn.shown = { type, text: turn.text });
        yield* socket.offer(event);
      });

      // The public stream has a single partial slot. Only its first turn can fill or clear it.
      const drain = Effect.gen(function* () {
        while (commits[0]) {
          const { turn, acknowledged, dropped } = commits[0];
          if (!dropped && (!acknowledged || turn?.final === undefined)) {
            if (turn?.final === undefined) yield* publishWords("paused", turn);
            return;
          }
          if (!dropped && turn?.final?.trim()) {
            yield* socket.offer({ type: "committed", text: turn.final });
          } else if (turn?.shown !== undefined) {
            yield* socket.offer({ type: "partial", text: "" });
          }
          retire(turn);
          commits.shift();
        }
        const live = liveTurn();
        if (live?.final === undefined) yield* publishWords("partial", live);
        if (!listening) {
          for (const turn of early.values()) retire(turn);
        }
      });

      // One deadline per commit, including the wait for acknowledgment. A later delta can
      // extend it while the timer is asleep, so recompute under the same permit as receive.
      const watch = Effect.fnUntraced(function* (commit: Commit) {
        let left = TURN_TIMEOUT_MS;
        while (left > 0) {
          if (Option.isSome(yield* Effect.timeoutOption(Deferred.await(commit.done), left))) return;
          left = yield* receiving.withPermit(
            Effect.gen(function* () {
              if (commit.dropped || (commit.acknowledged && commit.turn?.final !== undefined))
                return 0;
              const activeAt = Math.max(commit.activeAt, commit.turn?.activeAt ?? 0);
              const remaining = activeAt + TURN_TIMEOUT_MS - (yield* Clock.currentTimeMillis);
              if (remaining <= 0) {
                if (commit.turn?.final !== undefined) {
                  commit.acknowledged = true;
                } else {
                  commit.dropped = true;
                  if (!commit.turn && !commit.possiblyAcknowledged)
                    expiredWithoutItem = Math.min(expiredWithoutItem + 1, MAX_PENDING_TURNS);
                }
                yield* drain;
              }
              return remaining;
            }),
          );
        }
      });

      const markCommit = receiving.withPermit(
        Effect.gen(function* () {
          if (commits.length >= MAX_PENDING_TURNS) {
            return yield* new StreamingSpeechProviderError({
              provider,
              code: "transcription_buffer_limit",
            });
          }
          const turn = liveTurn();
          if (turn) early.delete(turn.id);
          listening = false;
          const commit: Commit = {
            eventId: `commit-${++nextCommit}`,
            done: yield* Deferred.make<void>(),
            turn,
            acknowledged: false,
            activeAt: yield* Clock.currentTimeMillis,
            dropped: false,
          };
          commits.push(commit);
          yield* drain;
          yield* watch(commit).pipe(Effect.forkIn(owner));
          return commit.eventId;
        }),
      );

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
            if (!running)
              return yield* new StreamingSpeechProviderError({
                provider,
                code: "transcription_failed",
              });
            const rejected = commits.find((commit) => commit.eventId === message.error?.event_id);
            if (rejected) {
              rejected.dropped = true;
              yield* Deferred.succeed(rejected.done, undefined);
              yield* drain;
            }
            return;
          }
        }
        const id = message.item_id;
        if (!id || retired.has(id)) return;
        const entry = commits.find((commit) => commit.turn?.id === id);
        if (entry?.dropped) return;
        const turn = entry?.turn ?? early.get(id) ?? { id, text: "", activeAt: 0 };

        if (message.type === "input_audio_buffer.committed") {
          if (entry?.acknowledged) return;
          const commit =
            entry ?? commits.find((item) => !item.acknowledged && !item.dropped && !item.turn);
          // A late acknowledgment without a known item still occupies its place in wire order.
          if (!entry && expiredWithoutItem > 0) {
            expiredWithoutItem--;
            // If the old acknowledgment never arrives, this could have been the new turn's.
            if (commit) commit.possiblyAcknowledged = true;
            retire(turn);
            yield* drain;
            return;
          }
          if (!commit) return;
          commit.turn = turn;
          commit.acknowledged = true;
          commit.activeAt = yield* Clock.currentTimeMillis;
          early.delete(id);
          if (turn.final !== undefined) yield* Deferred.succeed(commit.done, undefined);
          yield* drain;
          return;
        }

        if (
          turn.final !== undefined ||
          (!entry && !listening && !commits.some((item) => !item.acknowledged && !item.dropped))
        )
          return;
        switch (message.type) {
          case "conversation.item.input_audio_transcription.delta":
            if (!message.delta) return;
            turn.text += message.delta;
            // Text can trail the microphone by several frames and carries no sample position.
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
          if (entry.acknowledged && turn.final !== undefined)
            yield* Deferred.succeed(entry.done, undefined);
        } else if (!listening && expiredWithoutItem === 0) {
          const [unbound, other] = commits.filter(
            (commit) => !commit.dropped && !commit.acknowledged && !commit.turn,
          );
          if (unbound && !other) {
            unbound.turn = turn;
          } else {
            early.set(id, turn);
          }
        } else {
          early.set(id, turn);
        }
        if (early.size > MAX_PENDING_TURNS) {
          const oldest = early.keys().next().value;
          if (oldest !== undefined) early.delete(oldest);
        }
        yield* drain;
      }, receiving.withPermit);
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
                transcription: { model: "gpt-live-transcribe", delay: "minimal", languages },
                turn_detection: null,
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
                yield* socket.ensureOpen;
                for (let offset = 0; offset < pcm.byteLength; offset += SEND_CHUNK_BYTES) {
                  const chunk = pcm.subarray(offset, offset + SEND_CHUNK_BYTES);
                  for (const { pcm, commit } of detector.push(chunk)) {
                    // Withheld idle audio would join unrelated PCM in the resampler.
                    if (!listening) {
                      resample = makeResampler();
                      listening = true;
                    }
                    const audio = resample(pcm);
                    yield* socket.write({
                      type: "input_audio_buffer.append",
                      audio: audio.toString("base64"),
                    });
                    if (commit) {
                      const eventId = yield* markCommit.pipe(
                        Effect.tapError((error) => socket.fail(error)),
                      );
                      yield* socket.write({ type: "input_audio_buffer.commit", event_id: eventId });
                    }
                  }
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
