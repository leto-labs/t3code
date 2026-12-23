import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadId } from "./baseSchemas.ts";
import {
  isLiveVoiceTranscriptItemId,
  liveVoiceTranscriptIds,
  LiveVoiceEvent,
  LiveVoiceStartInput,
} from "./liveVoice.ts";

const attemptId = "92df7d1b-606b-4495-8cee-01a98ed8bee5";
const encodeStartInput = Schema.encodeSync(LiveVoiceStartInput);
const decodeStartInput = Schema.decodeSync(LiveVoiceStartInput);

describe("LiveVoiceStartInput", () => {
  it("keeps the SDP line terminator through a wire round trip", () => {
    const offerSdp = "v=0\r\na=setup:actpass\r\n";
    const wire = encodeStartInput({
      threadId: ThreadId.make("thread-1"),
      attemptId,
      offerSdp,
    });
    expect(decodeStartInput(wire).offerSdp).toBe(offerSdp);
  });

  it("rejects an empty offer", () => {
    expect(() => decodeStartInput({ threadId: "thread-1", attemptId, offerSdp: "" })).toThrow();
  });
});

describe("LiveVoiceEvent", () => {
  it("carries whether the server delivered a check-in, and accepts servers that do not say", () => {
    const decode = Schema.decodeUnknownSync(LiveVoiceEvent);
    const checkIn = {
      type: "handoff",
      threadId: "thread-1",
      callId: "call-1",
      handoffId: "subagent:1",
      kind: "checkin",
      text: "Reviewer completed.",
      done: true,
    };
    expect(decode(checkIn)).toEqual(checkIn);
    expect(decode({ ...checkIn, deliveredByServer: true })).toMatchObject({
      deliveredByServer: true,
    });
  });
});

describe("live voice ids", () => {
  it("gives each transcript row of a call its own ids", () => {
    const first = liveVoiceTranscriptIds("call-1", 1);
    const second = liveVoiceTranscriptIds("call-1", 2);
    expect(first.messageId).not.toBe(second.messageId);
    expect(first.commandId).not.toBe(liveVoiceTranscriptIds("call-2", 1).commandId);
    expect(isLiveVoiceTranscriptItemId(first.turnItemId)).toBe(true);
    expect(isLiveVoiceTranscriptItemId("turn-item-1")).toBe(false);
  });
});
