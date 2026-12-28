import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { StreamingSpeechKeyMissingError } from "../src/voice/streaming/StreamingSpeechError.ts";
import { StreamingStt } from "../src/voice/streaming/StreamingStt.ts";
import { StreamingTts } from "../src/voice/streaming/StreamingTts.ts";
import * as StreamingVoice from "../src/voice/streaming/StreamingVoiceService.ts";

const noKey = Effect.fail(new StreamingSpeechKeyMissingError({ provider: "openai" }));
export const layerSpeechUnavailable = Layer.merge(
  Layer.succeed(StreamingStt, { connect: () => noKey }),
  Layer.succeed(StreamingTts, { connect: () => noKey }),
);
export const layerNoStreamingCalls = StreamingVoice.layer.pipe(
  Layer.provide(layerSpeechUnavailable),
);
