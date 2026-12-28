import type { LiveVoiceStreamingSpeechProvider } from "@t3tools/contracts/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ElevenLabsStreamingStt from "./ElevenLabsStreamingStt.ts";
import * as ElevenLabsStreamingTts from "./ElevenLabsStreamingTts.ts";
import * as OpenAiStreamingStt from "./OpenAiStreamingStt.ts";
import * as OpenAiStreamingTts from "./OpenAiStreamingTts.ts";
import { StreamingSpeechKeyMissingError } from "./StreamingSpeechError.ts";
import { StreamingStt } from "./StreamingStt.ts";
import { StreamingTts } from "./StreamingTts.ts";

export class StreamingSpeech extends Context.Service<
  StreamingSpeech,
  {
    readonly forCall: (
      provider: LiveVoiceStreamingSpeechProvider | null,
    ) => Context.Context<StreamingStt | StreamingTts>;
  }
>()("t3/voice/streaming/streamingSpeechLayer/StreamingSpeech") {}

const make = Effect.gen(function* () {
  const elevenlabs = yield* Layer.build(
    Layer.merge(ElevenLabsStreamingStt.layer, ElevenLabsStreamingTts.layer),
  );
  const openai = yield* Layer.build(
    Layer.merge(OpenAiStreamingStt.layer, OpenAiStreamingTts.layer),
  );
  const connect = () => Effect.fail(new StreamingSpeechKeyMissingError({ provider: null }));
  const unconfigured = Context.make(StreamingStt, { connect }).pipe(
    Context.add(StreamingTts, { connect }),
  );
  const providers = { elevenlabs, openai };

  return StreamingSpeech.of({
    forCall: (provider) => (provider === null ? unconfigured : providers[provider]),
  });
});

export const layer = Layer.effect(StreamingSpeech, make);
