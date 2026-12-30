import { STREAMING_VOICE_MIC_SAMPLE_RATE } from "@t3tools/contracts/streamingVoice";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { StreamingStt, type StreamingSttEvent } from "./StreamingStt.ts";

/** Ten seconds of PCM16, enough to miss nothing while speech-to-text reconnects. */
const MAX_WAITING_BYTES = STREAMING_VOICE_MIC_SAMPLE_RATE * 2 * 10;
/** A new connection that drops again this soon is not worth a third one. */
const STABLE_AFTER_MS = 10_000;

/** Never makes the client wait, whose commands share the socket. The oldest audio goes first. */
export const makeMicrophone = () => {
  const chunks: Array<Uint8Array> = [];
  const heard = Latch.makeUnsafe();
  let waitingBytes = 0;
  const take: Effect.Effect<Uint8Array> = Effect.suspend(() => {
    const chunk = chunks.shift();
    if (chunk === undefined) {
      heard.closeUnsafe();
      return Effect.andThen(heard.await, take);
    }
    waitingBytes -= chunk.byteLength;
    return Effect.succeed(chunk);
  });
  return {
    take,
    offer: (pcm: Uint8Array) => {
      chunks.push(pcm);
      waitingBytes += pcm.byteLength;
      while (waitingBytes > MAX_WAITING_BYTES) waitingBytes -= chunks.shift()!.byteLength;
      heard.openUnsafe();
    },
  };
};

/**
 * Transcribes the microphone until speech-to-text cannot go on, and returns why. A provider can end
 * a long connection, or a quiet one on a held call, so each drop is worth one new connection.
 */
export const listen = Effect.fn("StreamingVoice.listen")(function* (input: {
  readonly callId: string;
  readonly speechLanguage: string | undefined;
  readonly microphone: Effect.Effect<Uint8Array>;
  readonly onConnected: Effect.Effect<void>;
  readonly onEvent: (event: StreamingSttEvent) => Effect.Effect<void>;
}) {
  const stt = yield* StreamingStt;
  const language = effectiveSpeechLanguage(cloudSpeechLanguages, input.speechLanguage ?? "auto");
  const connection = { count: 0, openedAt: 0 };
  while (true) {
    const { count } = connection;
    const ended = yield* Effect.gen(function* () {
      const { events, send } = yield* stt.connect(language === "auto" ? undefined : { language });
      connection.count += 1;
      connection.openedAt = yield* Clock.currentTimeMillis;
      yield* input.onConnected;
      yield* Effect.raceFirst(
        input.microphone.pipe(Effect.flatMap(send), Effect.forever),
        Stream.runForEach(events, input.onEvent),
      );
    }).pipe(Effect.scoped, Effect.result);
    const lastedMs = (yield* Clock.currentTimeMillis) - connection.openedAt;
    const error = Result.isFailure(ended) ? ended.failure : undefined;
    yield* Effect.logWarning("Streaming voice lost speech-to-text.", {
      callId: input.callId,
      provider: error?.provider,
      error: error?._tag ?? "Closed",
      connections: connection.count,
    });
    const opened = connection.count > count;
    if (!opened || (connection.count > 1 && lastedMs < STABLE_AFTER_MS))
      return error?.message ?? "The connection to the speech provider was lost.";
    // The words it had not finished are gone.
    yield* input.onEvent({ type: "partial", text: "" });
  }
});
