import { expect, it, vi } from "vite-plus/test";

import { type NativeStreamingAudio, openStreamingAudio } from "./streamingAudio";

type Listener = Parameters<NativeStreamingAudio["addListener"]>[1];

async function open() {
  let listener: Listener | undefined;
  let heard = 0;
  const native = {
    addListener: vi.fn((_event: string, added: Listener) => {
      listener = added;
      return { remove: () => (listener = undefined) };
    }),
    startStreaming: vi.fn(async () => {}),
    playReply: vi.fn(),
    finishReply: vi.fn(),
    dropReplies: vi.fn(),
    setRepliesPaused: vi.fn(),
    setRepliesMuted: vi.fn(),
    setRepliesVolume: vi.fn(),
    setMicrophoneSilent: vi.fn(),
    getHeardFrame: () => heard,
  } satisfies NativeStreamingAudio;
  const events = {
    onMicrophone: vi.fn(),
    onSpeech: vi.fn(),
    onSounding: vi.fn(),
    onReplyPlayed: vi.fn(),
  };
  const audio = await openStreamingAudio(native, "call", events, () => {});
  const report: Listener = (event) => listener?.(event);
  return {
    audio,
    events,
    native,
    report,
    isListening: () => listener !== undefined,
    /** Lets the speaker play on while the microphone hears a tone this loud. */
    listen: (ms: number, amplitude: number, audible = -Infinity) => {
      for (let at = 0; at < ms; at += 20) {
        heard += 480;
        const samples = Int16Array.from(
          { length: 320 },
          (_, i) => 32_767 * amplitude * Math.sin((2 * Math.PI * 400 * i) / 16_000),
        );
        report({
          type: "microphone",
          pcm: new Uint8Array(samples.buffer),
          heard,
          audible,
          isSounding: audible > heard,
        });
      }
    },
  };
}

it("tells how much of a reply was heard, not how much was played", async () => {
  const call = await open();
  call.audio.play("a", new Uint8Array(4_800));
  call.audio.finish("a");
  call.report({ type: "sounding", replyId: "a", frame: 960, rendered: 0 });
  call.report({ type: "silent", replyId: "a", frame: 3_360 });
  call.report({ type: "ended", replyId: "a", frame: 3_360 });
  call.listen(100, 0);
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 60 });
  expect(call.events.onSounding.mock.calls).toEqual([["a"]]);
  expect(call.events.onReplyPlayed).not.toHaveBeenCalled();
  call.listen(40, 0);
  expect(call.events.onReplyPlayed).toHaveBeenCalledExactlyOnceWith("a");
  expect(call.audio.position()).toBeNull();
  // Whatever still arrives for a dropped reply stays out of the native queue.
  call.audio.drop(["b"]);
  call.audio.play("b", new Uint8Array(960));
  expect(call.native.playReply).toHaveBeenCalledOnce();
  call.audio.close();
  expect(call.isListening()).toBe(false);
});

it("counts no silence as heard while the report of it is late", async () => {
  const call = await open();
  call.audio.play("a", new Uint8Array(4_800));
  call.report({ type: "sounding", replyId: "a", frame: 0, rendered: 0 });
  call.listen(1_000, 0);
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 100 });
  call.audio.play("a", new Uint8Array(4_800));
  call.report({ type: "silent", replyId: "a", frame: 2_400 });
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 100 });
});

it("takes a quiet sound for a voice only while no reply could have left it", async () => {
  const call = await open();
  call.listen(200, 0);
  call.listen(200, 0.04, Infinity);
  expect(call.events.onSpeech).not.toHaveBeenCalled();
  call.listen(200, 0);
  call.listen(200, 0.04);
  const speech = () => call.events.onSpeech.mock.calls.map(([event]) => event);
  expect(speech()).toEqual(["sound", "started"]);
  call.listen(400, 0);
  expect(speech()).toEqual(["sound", "started", "stopped"]);
});
