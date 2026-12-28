import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as OpenAiSpeech from "./openAiSpeech.ts";
import {
  StreamingSpeechConnectionError,
  StreamingSpeechProviderError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";
import { StreamingTts, type StreamingTtsEvent, type StreamingTtsReply } from "./StreamingTts.ts";

const URL = "https://api.openai.com/v1/audio/speech";
const DEFAULT_VOICE = "alloy";
const MAX_HELD_TEXT = 300;
const MAX_IN_FLIGHT = 2;
const AUDIO_CHUNK_BYTES = 8 * 1024;
const MAX_ERROR_BYTES = 8192;

interface Reply {
  readonly contextId: string;
  readonly parts: Queue.Queue<string, Cause.Done>;
  readonly stop: Deferred.Deferred<void>;
  cancelled: boolean;
}

type AudioQueue = Queue.Queue<Uint8Array, StreamingSpeechError | Cause.Done>;

const readErrorBody = Effect.fnUntraced(function* (
  body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
) {
  const decoder = new TextDecoder();
  let remaining = MAX_ERROR_BYTES;
  let text = "";
  yield* Stream.runForEachWhile(body, (chunk) =>
    Effect.sync(() => {
      const bytes = chunk.subarray(0, remaining);
      text += decoder.decode(bytes, { stream: true });
      remaining -= bytes.length;
      return remaining > 0;
    }),
  ).pipe(Effect.timeout("2 seconds"), Effect.ignore);
  return text + decoder.decode();
});

const make = Effect.gen(function* () {
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const { provider } = OpenAiSpeech;
  const connectionError = () => new StreamingSpeechConnectionError({ provider, stage: "stream" });

  const connect: StreamingTts["Service"]["connect"] = Effect.fn("OpenAiStreamingTts.connect")(
    function* (options = {}) {
      const key = yield* OpenAiSpeech.apiKey(cloudSpeech);
      const voice = options.voiceId || DEFAULT_VOICE;
      const replies = yield* Queue.dropping<Reply, StreamingSpeechError | Cause.Done>(8);
      const outgoing = yield* Queue.bounded<
        { reply: Reply; event: StreamingTtsEvent },
        StreamingSpeechError | Cause.Done
      >(16);
      const failed = yield* Deferred.make<never, StreamingSpeechError>();
      const fail = Effect.fnUntraced(function* (error: StreamingSpeechError) {
        if (yield* Deferred.fail(failed, error)) {
          yield* Queue.fail(outgoing, error);
          yield* Queue.shutdown(replies);
        }
      }, Effect.uninterruptible);

      const requestAudio = Effect.fn("OpenAiStreamingTts.requestAudio")(function* (
        text: string,
        audio: AudioQueue,
        firstResponse: Deferred.Deferred<void>,
      ) {
        const response = yield* http
          .execute(
            HttpClientRequest.post(URL).pipe(
              HttpClientRequest.bearerToken(key),
              HttpClientRequest.bodyJsonUnsafe({
                model: "gpt-4o-mini-tts",
                input: text,
                voice,
                response_format: "pcm",
                stream_format: "audio",
              }),
            ),
          )
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.mapError(connectionError),
          );
        if (response.status < 200 || response.status >= 300) {
          yield* Deferred.succeed(firstResponse, undefined);
          const body = response.status === 429 ? yield* readErrorBody(response.stream) : "";
          return yield* OpenAiSpeech.httpError(response.status, body);
        }

        let lowByte: number | undefined;
        let receivedAudio = false;
        // Untraced because it runs on each HTTP body chunk.
        const receive = Effect.fnUntraced(function* (chunk: Uint8Array) {
          if (!receivedAudio && chunk.length > 0) {
            receivedAudio = true;
            yield* Deferred.succeed(firstResponse, undefined);
          }
          for (let offset = 0; offset < chunk.length; offset += AUDIO_CHUNK_BYTES) {
            const bytes = chunk.subarray(offset, offset + AUDIO_CHUNK_BYTES);
            const prefix = lowByte === undefined ? 0 : 1;
            const size = bytes.length + prefix;
            const aligned = new Uint8Array(size - (size % 2));
            if (aligned.length) {
              if (lowByte !== undefined) aligned[0] = lowByte;
              aligned.set(bytes.subarray(0, aligned.length - prefix), prefix);
            }
            lowByte = size % 2 === 0 ? undefined : bytes.at(-1);
            if (aligned.length) yield* Queue.offer(audio, aligned);
          }
        });
        yield* response.stream.pipe(Stream.runForEach(receive), Effect.mapError(connectionError));
        if (lowByte !== undefined) {
          return yield* new StreamingSpeechProviderError({
            provider,
            code: "incomplete_pcm_sample",
          });
        }
      }, Effect.scoped);

      const speak = Effect.fnUntraced(function* (text: string, audio: AudioQueue) {
        const firstResponse = yield* Deferred.make<void>();
        const deadline = Deferred.await(firstResponse).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.fail(connectionError()),
          }),
          Effect.andThen(Effect.never),
        );
        yield* requestAudio(text, audio, firstResponse).pipe(
          Effect.raceFirst(deadline),
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(connectionError()),
          }),
        );
      });

      const play = Effect.fn("OpenAiStreamingTts.playReply")(function* (reply: Reply) {
        if (reply.cancelled) return;
        const scope = yield* Effect.scope;
        const slots = yield* Semaphore.make(MAX_IN_FLIGHT);
        const prepared = yield* Queue.bounded<AudioQueue, Cause.Done>(MAX_IN_FLIGHT);
        const { contextId } = reply;
        const offer = (event: StreamingTtsEvent) =>
          Queue.offer(outgoing, { reply, event }).pipe(
            Effect.timeoutOrElse({
              duration: "2 minutes",
              orElse: () => Effect.fail(connectionError()),
            }),
          );
        // Each piece buffers independently. A slot stays occupied until that piece is drained.
        yield* Stream.fromEffectRepeat(Queue.take(reply.parts)).pipe(
          Stream.runForEach((text) =>
            Effect.gen(function* () {
              yield* slots.take(1);
              const audio = yield* Queue.bounded<Uint8Array, StreamingSpeechError | Cause.Done>(4);
              yield* speak(text, audio).pipe(
                Effect.matchEffect({
                  onFailure: (error) => Queue.fail(audio, error),
                  onSuccess: () => Queue.end(audio),
                }),
                Effect.forkIn(scope),
              );
              yield* Queue.offer(prepared, audio);
            }),
          ),
          Effect.andThen(Queue.end(prepared)),
          Effect.forkScoped,
        );

        yield* Stream.fromEffectRepeat(Queue.take(prepared)).pipe(
          Stream.runForEach((audio) =>
            Stream.fromEffectRepeat(Queue.take(audio)).pipe(
              Stream.runForEach((pcm) => offer({ type: "audio", contextId, pcm, words: [] })),
              Effect.andThen(slots.release(1)),
            ),
          ),
        );
        yield* offer({ type: "finished", contextId, words: [] });
      }, Effect.scoped);

      let closed = false;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          yield* Deferred.fail(failed, connectionError());
          yield* Queue.shutdown(replies);
          yield* Queue.clear(outgoing).pipe(Effect.ignore);
          yield* Queue.end(outgoing);
        }),
      );
      yield* Stream.fromEffectRepeat(Queue.take(replies)).pipe(
        Stream.runForEach((reply) =>
          play(reply).pipe(Effect.raceFirst(Deferred.await(reply.stop))),
        ),
        Effect.raceFirst(Deferred.await(failed)),
        Effect.catch(fail),
        Effect.forkScoped,
      );

      let started = 0;
      const startReply = Effect.gen(function* (): Effect.fn.Return<StreamingTtsReply> {
        const reply: Reply = {
          contextId: `reply-${++started}`,
          parts: yield* Queue.bounded<string, Cause.Done>(16),
          stop: yield* Deferred.make<void>(),
          cancelled: false,
        };
        if (!closed && !(yield* Deferred.isDone(failed)) && !(yield* Queue.offer(replies, reply))) {
          yield* fail(new StreamingSpeechProviderError({ provider, code: "reply_queue_limit" }));
        }
        let held = "";
        let ended = false;
        const sending = yield* Semaphore.make(1);

        // Untraced because the model can call write once per token.
        const write = Effect.fnUntraced(
          function* (text: string, flush = false, finish = false) {
            if (ended || reply.cancelled) return;
            let pending = (held + text).trimStart();
            while (pending.length >= MAX_HELD_TEXT || (flush && pending)) {
              let end = pending.length;
              if (end >= MAX_HELD_TEXT) {
                const window = pending.slice(0, MAX_HELD_TEXT);
                const space = window.search(/\s+\S*$/u);
                end = space > 0 ? space : MAX_HELD_TEXT;
                if (/[\uD800-\uDBFF]/.test(pending.charAt(end - 1))) end--;
              }
              const part = pending.slice(0, end).trimEnd();
              pending = pending.slice(end).trimStart();
              if (/[\p{L}\p{Nd}]/u.test(part)) yield* Queue.offer(reply.parts, part);
            }
            held = pending;
            if (finish) {
              ended = true;
              yield* Queue.end(reply.parts);
            }
          },
          (effect) =>
            Effect.gen(function* () {
              if (yield* Deferred.isDone(failed)) return yield* Deferred.await(failed);
              yield* sending.withPermit(effect).pipe(
                Effect.raceFirst(Deferred.await(reply.stop)),
                Effect.raceFirst(Deferred.await(failed)),
                Effect.timeoutOrElse({
                  duration: "2 minutes",
                  orElse: () => {
                    const error = connectionError();
                    return fail(error).pipe(Effect.andThen(Effect.fail(error)));
                  },
                }),
              );
            }),
        );

        return {
          contextId: reply.contextId,
          write: (text) => write(text),
          flush: write("", true),
          finish: write("", true, true),
          cancel: Effect.sync(() => {
            reply.cancelled = true;
            held = "";
            Deferred.doneUnsafe(reply.stop, Effect.void);
          }).pipe(Effect.andThen(Queue.clear(reply.parts)), Effect.asVoid),
        };
      });

      return {
        startReply,
        events: Stream.fromEffectRepeat(Queue.take(outgoing)).pipe(
          Stream.filter(({ reply }) => !reply.cancelled),
          Stream.map(({ event }) => event),
        ),
      };
    },
  );
  return StreamingTts.of({ connect });
});

export const layer = Layer.effect(StreamingTts, make);
