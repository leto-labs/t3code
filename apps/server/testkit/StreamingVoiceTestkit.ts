import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as LiveVoiceDecisions from "../src/voice/LiveVoiceDecisions.ts";
import { StreamingSpeechKeyMissingError } from "../src/voice/streaming/StreamingSpeechError.ts";
import { StreamingSpeech } from "../src/voice/streaming/streamingSpeechLayer.ts";
import { StreamingStt } from "../src/voice/streaming/StreamingStt.ts";
import { StreamingTts } from "../src/voice/streaming/StreamingTts.ts";
import * as StreamingVoice from "../src/voice/streaming/StreamingVoiceService.ts";

const connect = () => Effect.fail(new StreamingSpeechKeyMissingError({ provider: null }));
const unavailable = Context.make(StreamingStt, { connect }).pipe(
  Context.add(StreamingTts, { connect }),
);
export const layerSpeechUnavailable = Layer.succeed(StreamingSpeech, {
  forCall: () => unavailable,
});
export const layerNoStreamingCalls = StreamingVoice.layer.pipe(
  Layer.provide(layerSpeechUnavailable),
  Layer.provide(
    Layer.succeed(LiveVoiceDecisions.LiveVoiceDecisions, {
      decide: () => Effect.die("This test has no streaming calls."),
    }),
  ),
);
