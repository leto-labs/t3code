import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadId } from "./baseSchemas.ts";
import {
  isLiveVoiceSpeechItem,
  liveVoiceAccountReadiness,
  liveVoiceEventName,
  liveVoiceMessageId,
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
  it("recognizes Codex v3 turn and session events by name", () => {
    const names = [
      "turn.created",
      "turn.delta",
      "session.usage.updated",
      "session.context.appended",
    ];
    expect(names.map(liveVoiceEventName)).toEqual(names);
  });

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
  it("gives each thing said on a call its own message, which stops being speech in a run", () => {
    const messageId = liveVoiceMessageId("call-1", 1);
    expect(messageId).not.toBe(liveVoiceMessageId("call-1", 2));
    expect(messageId).not.toBe(liveVoiceMessageId("call-2", 1));
    expect(isLiveVoiceSpeechItem({ runId: null, messageId })).toBe(true);
    expect(isLiveVoiceSpeechItem({ runId: "run-1", messageId })).toBe(false);
    expect(isLiveVoiceSpeechItem({ runId: null, messageId: "message-1" })).toBe(false);
    expect(isLiveVoiceSpeechItem({ runId: null })).toBe(false);
  });
});

describe("liveVoiceAccountReadiness", () => {
  const auth = (status: "authenticated" | "unauthenticated" | "unknown") => ({ status });
  it.each([
    ["ready", { installed: true, status: "ready", auth: auth("authenticated") }],
    ["ready", { installed: true, status: "warning", auth: auth("authenticated") }],
    // A server that has just started has not checked any account.
    ["unchecked", { installed: false, status: "warning", auth: auth("unknown") }],
    ["unchecked", { installed: true, status: "error", auth: auth("authenticated") }],
    ["unusable", { installed: true, status: "ready", auth: auth("unauthenticated") }],
    ["unusable", { installed: false, status: "error", auth: auth("unknown") }],
  ] as const)("is %s for %j", (readiness, account) => {
    expect(liveVoiceAccountReadiness(account)).toBe(readiness);
  });
});
