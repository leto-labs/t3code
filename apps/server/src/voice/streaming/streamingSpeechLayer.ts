import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { isProviderFailure } from "./elevenLabsSocket.ts";
import * as ElevenLabsStreamingStt from "./ElevenLabsStreamingStt.ts";
import * as ElevenLabsStreamingTts from "./ElevenLabsStreamingTts.ts";
import * as OpenAiStreamingStt from "./OpenAiStreamingStt.ts";
import * as OpenAiStreamingTts from "./OpenAiStreamingTts.ts";
import type { StreamingSpeechError } from "./StreamingSpeechError.ts";
import { StreamingStt } from "./StreamingStt.ts";
import { StreamingTts } from "./StreamingTts.ts";
import { ObserveFailure } from "./streamingSpeechSocket.ts";

const COOLDOWN_MS = 10 * 60 * 1000;

function fallbackReason(error: StreamingSpeechError) {
  switch (error._tag) {
    case "StreamingSpeechKeyUnreadableError":
      return "key-unreadable";
    case "StreamingSpeechKeyRejectedError":
      return "key-rejected";
    case "StreamingSpeechLimitError":
      return error.limit;
    case "StreamingSpeechProviderError":
      return isProviderFailure(error.code) ? "provider-error" : undefined;
    case "StreamingSpeechConnectionError":
      return error.status !== undefined && error.status >= 500 ? "provider-error" : undefined;
    default:
      return undefined;
  }
}

const make = Effect.gen(function* () {
  const elevenLabs = yield* Layer.build(
    Layer.merge(ElevenLabsStreamingStt.layer, ElevenLabsStreamingTts.layer),
  );
  const openAi = yield* Layer.build(
    Layer.merge(OpenAiStreamingStt.layer, OpenAiStreamingTts.layer),
  );
  let retryElevenLabsAt = 0;
  const observeFailure = Effect.fnUntraced(function* (error: StreamingSpeechError) {
    if (error.provider === "elevenlabs" && fallbackReason(error)) {
      retryElevenLabsAt = (yield* Clock.currentTimeMillis) + COOLDOWN_MS;
    }
  });

  const choose = Effect.fn("streamingSpeechLayer.choose")(function* <A>(
    kind: "stt" | "tts",
    primary: Effect.Effect<A, StreamingSpeechError, Scope.Scope>,
    fallback: Effect.Effect<A, StreamingSpeechError, Scope.Scope>,
  ) {
    const log = (provider: "elevenlabs" | "openai", reason: string) =>
      Effect.logInfo("Selected streaming speech provider.").pipe(
        Effect.annotateLogs({ kind, provider, reason }),
      );

    const tryPrimary = Effect.fnUntraced(function* (reason: "preferred" | "openai-key-missing") {
      const owner = yield* Effect.scope;
      const attempt = yield* Scope.fork(owner);
      let connected = false;
      const observe = (error: StreamingSpeechError) =>
        Effect.suspend(() =>
          connected ||
          (error._tag !== "StreamingSpeechKeyUnreadableError" &&
            error._tag !== "StreamingSpeechKeyRejectedError")
            ? observeFailure(error)
            : Effect.void,
        );
      const connection = yield* primary.pipe(
        Effect.provideService(ObserveFailure, observe),
        Scope.provide(attempt),
        Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause))),
      );
      connected = true;
      yield* log("elevenlabs", reason);
      return connection;
    });

    if ((yield* Clock.currentTimeMillis) < retryElevenLabsAt) {
      return yield* fallback.pipe(
        Effect.tap(() => log("openai", "cooldown")),
        Effect.catchTags({
          StreamingSpeechKeyMissingError: () => tryPrimary("openai-key-missing"),
        }),
      );
    }

    return yield* tryPrimary("preferred").pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error._tag === "StreamingSpeechKeyMissingError") {
            return yield* fallback.pipe(Effect.tap(() => log("openai", "elevenlabs-key-missing")));
          }
          const reason = fallbackReason(error);
          if (!reason) return yield* error;
          if (reason !== "key-unreadable" && reason !== "key-rejected") {
            yield* observeFailure(error);
          }
          return yield* fallback.pipe(
            Effect.tap(() => log("openai", reason)),
            Effect.catchTags({ StreamingSpeechKeyMissingError: () => Effect.fail(error) }),
          );
        }),
      ),
    );
  });

  const primaryStt = Context.get(elevenLabs, StreamingStt);
  const primaryTts = Context.get(elevenLabs, StreamingTts);
  const fallbackStt = Context.get(openAi, StreamingStt);
  const fallbackTts = Context.get(openAi, StreamingTts);
  return Context.make(
    StreamingStt,
    StreamingStt.of({
      connect: Effect.fn("StreamingStt.connect")((options) =>
        choose("stt", primaryStt.connect(options), fallbackStt.connect(options)),
      ),
    }),
  ).pipe(
    Context.add(
      StreamingTts,
      StreamingTts.of({
        connect: Effect.fn("StreamingTts.connect")((options) =>
          choose(
            "tts",
            primaryTts.connect(options),
            fallbackTts.connect({ language: options?.language }),
          ),
        ),
      }),
    ),
  );
});

export const layer = Layer.effectContext(make);
