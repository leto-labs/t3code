import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { STREAMING_VOICE_MAX_MIC_CHUNK_BYTES, StreamingVoiceMicChunk } from "./streamingVoice.ts";

it("accepts only whole PCM16 mic samples within the frame limit", () => {
  const isMicChunk = Schema.is(StreamingVoiceMicChunk);
  expect(STREAMING_VOICE_MAX_MIC_CHUNK_BYTES).toBe(32_000);
  expect(isMicChunk(new Uint8Array(32_000))).toBe(true);
  expect(isMicChunk(new Uint8Array(32_002))).toBe(false);
  expect(isMicChunk(new Uint8Array(3))).toBe(false);
  expect(isMicChunk(new Uint8Array(0))).toBe(false);
});
