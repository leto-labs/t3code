import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadId } from "./baseSchemas.ts";
import {
  isLiveVoiceSpeechItem,
  liveVoiceAccountReadiness,
  liveVoiceEventName,
  liveVoiceMessageId,
  LiveVoiceEvent,
  LiveVoicePresentInput,
  LiveVoiceReportTimingInput,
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

it("lets a step show one thing or up to four", () => {
  const decode = Schema.decodeUnknownSync(LiveVoicePresentInput);
  const one = { kind: "diff" };
  const showing = (show: unknown) => ({ steps: [{ say: "Look here.", stage: { show } }] });
  for (const show of [one, [one], [one, one, one, one]])
    expect(decode(showing(show))).toEqual(showing(show));
  expect(() => decode(showing([one, one, one, one, one]))).toThrow();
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

describe("LiveVoiceReportTimingInput", () => {
  const crash = {
    id: attemptId,
    occurredAt: "2026-12-28T10:00:00.000Z",
    source: "android_native",
    androidSdk: 36,
    deviceModel: "Pixel 9",
    exceptionClass: "java.lang.NoClassDefFoundError",
    causeClass: "java.lang.ClassNotFoundException",
    frames: ["expo.modules.t3livevoice.LiveVoicePeer.<init>(LiveVoicePeer.kt:42)"],
  };
  const decode = Schema.decodeUnknownSync(LiveVoiceReportTimingInput);

  it("takes a crash record and drops what it has no field for", () => {
    const { causeClass: _, ...noCause } = crash;
    expect(decode({ attemptId, clientCrash: { ...crash, message: "/home/me" } })).toEqual({
      attemptId,
      clientCrash: crash,
    });
    expect(decode({ attemptId, clientCrash: noCause }).clientCrash).toEqual(noCause);
  });

  it("takes frames that are a name and a position", () => {
    const frames = [
      "expo.modules.t3livevoice.LiveVoicePeer$1.invoke$lambda$0(LiveVoicePeer.kt:42)",
      "a.b.<clinit>(SourceFile:3)",
      "org.webrtc.PeerConnection.nativeClose(Native Method)",
      "android.app.ActivityThread.main(Unknown Source)",
      "Module.render@1:2345",
      "<anonymous>@1:77",
    ];
    expect(decode({ attemptId, clientCrash: { ...crash, frames } }).clientCrash?.frames).toEqual(
      frames,
    );
  });

  it.each([
    ["a frame that is a path", { frames: ["/home/me/.env"] }],
    ["a frame that is a file URL", { frames: ["file:///home/me/index.js:1:2"] }],
    ["a frame with a path as its file", { frames: ["a.b(/home/me/C.kt:1)"] }],
    ["a frame with a path as its function", { frames: ["/home/me@1:2"] }],
    ["a frame with words", { frames: ["call my bank"] }],
    ["a frame with words as its file", { frames: ["a.b(call my bank)"] }],
    ["a frame that is a token", { frames: ["ghp_0123456789abcdef"] }],
    ["a class with its message", { exceptionClass: "java.io.IOException: /home/me/.env" }],
    ["a long class", { exceptionClass: "a".repeat(129) }],
    ["a cause with its message", { causeClass: "java.io.IOException: token" }],
    ["a frame with other text", { frames: ['He said "hello", twice'] }],
    ["a frame over two lines", { frames: ["a.b(C.kt:1)\na.b(C.kt:2)"] }],
    ["a long frame", { frames: [`${"a".repeat(200)}.b(C.kt:1)`] }],
    ["too many frames", { frames: Array.from({ length: 13 }, () => "a.b(C.kt:1)") }],
    ["an unknown source", { source: "web" }],
    ["an impossible SDK", { androidSdk: 100 }],
    ["a long device model", { deviceModel: "P".repeat(65) }],
    ["a time in words", { occurredAt: "yesterday" }],
  ])("rejects %s", (_name, change) => {
    expect(() => decode({ attemptId, clientCrash: { ...crash, ...change } })).toThrow();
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
