import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StreamingVoiceEvent } from "@t3tools/contracts/streamingVoice";
import * as Effect from "effect/Effect";

import { BearerConnectionTarget } from "../connection/model.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import {
  createStreamingVoiceSession,
  getEnvironmentStreamingVoiceUrl,
  type StreamingVoiceAudio,
  type StreamingVoiceAudioEvents,
} from "./streamingSession.ts";

const start = {
  threadId: ThreadId.make("original-thread"),
  attemptId: "9b4a81b2-7f47-4719-aba3-8194165c7d09",
  runConfig: {
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
  },
  rejoinOf: "dropped-call",
} as const;

function fakeSocket() {
  type Listener = (event: { readonly data: unknown }) => void;
  const listeners = new Map<string, Set<Listener>>();
  const emit = (type: string, data?: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener({ data });
  };
  return {
    binaryType: "blob" as "blob" | "arraybuffer",
    readyState: 0,
    addEventListener(type: string, listener: Listener) {
      const current = listeners.get(type) ?? new Set<Listener>();
      current.add(listener);
      listeners.set(type, current);
    },
    removeEventListener(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    send: vi.fn<(frame: string | Uint8Array) => void>(),
    close: vi.fn(function (this: { readyState: number }) {
      this.readyState = 3;
      emit("close");
    }),
    open() {
      this.readyState = 1;
      emit("open");
    },
    disconnect() {
      this.readyState = 3;
      emit("close");
    },
    event(event: StreamingVoiceEvent) {
      emit("message", JSON.stringify(event));
    },
    frame(data: unknown) {
      emit("message", data);
    },
    sent() {
      return this.send.mock.calls.map(([frame]) =>
        typeof frame === "string" ? JSON.parse(frame) : frame,
      );
    },
  };
}

function fakeAudio() {
  const queued = new Set<string>();
  let events: StreamingVoiceAudioEvents;
  let onFailed: () => void;
  let paused = false;
  let playedMs = 0;
  const audio = {
    play: vi.fn((replyId: string, _pcm: Uint8Array) => {
      queued.add(replyId);
    }),
    finish: vi.fn<(replyId: string) => void>(),
    setPaused: vi.fn((next: boolean) => {
      paused = next;
    }),
    setMuted: vi.fn<(muted: boolean) => void>(),
    setLowered: vi.fn<(lowered: boolean) => void>(),
    setMicrophoneMuted: vi.fn<(muted: boolean) => void>(),
    position: () => {
      const replyId = queued.values().next().value;
      return replyId === undefined ? null : { replyId, playedMs };
    },
    drop: vi.fn((replyIds: ReadonlyArray<string>) => {
      for (const replyId of replyIds) queued.delete(replyId);
    }),
    close: vi.fn(() => {
      queued.clear();
    }),
  } satisfies StreamingVoiceAudio;

  return {
    ...audio,
    create: (handlers: StreamingVoiceAudioEvents, failed: () => void) => {
      events = handlers;
      onFailed = failed;
      return audio;
    },
    fail: () => onFailed(),
    microphone: (pcm: Uint8Array) => events.onMicrophone(pcm),
    speech: (event: "sound" | "started" | "stopped", loudness?: number) =>
      events.onSpeech(event, loudness),
    sounds: (replyId: string | null) => events.onSounding(replyId),
    heard: (replyId: string) => {
      queued.delete(replyId);
      playedMs = 0;
      events.onReplyPlayed(replyId);
    },
    setPlayedMs: (ms: number) => {
      playedMs = ms;
    },
    get paused() {
      return paused;
    },
  };
}

function setup(overrides?: Partial<Parameters<typeof createStreamingVoiceSession>[0]>) {
  vi.useFakeTimers();
  const socket = fakeSocket();
  const audio = fakeAudio();
  const getUrl = vi.fn(() => "wss://example.test/ws/live-voice?wsTicket=fake-ticket");
  const createSocket = vi.fn((_url: string) => socket);
  const session = createStreamingVoiceSession({
    start,
    getRunConfig: () => start.runConfig,
    areRepliesMuted: () => false,
    getUrl,
    createSocket,
    createAudio: audio.create,
    ...overrides,
  });

  const ready = () => socket.event({ type: "ready", callId: "call", reconnects: true });
  const reply = (replyId: string, sample = 1) => {
    socket.event({ type: "reply-started", replyId });
    socket.frame(new Uint8Array([sample, 0]).buffer);
  };

  return {
    session,
    socket,
    audio,
    getUrl,
    createSocket,
    ready,
    reply,
    async connect() {
      await session.start();
      socket.open();
      ready();
    },
    [Symbol.dispose]() {
      vi.useRealTimers();
    },
  };
}

describe("streaming voice session", () => {
  it.effect(
    "mints a media ticket and uses it on the streaming voice socket on the same origin",
    () =>
      Effect.gen(function* () {
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({ ticket: "fake+ticket/", expiresAt: "2026-01-01T00:00:00Z" }),
        );
        const environmentId = EnvironmentId.make("remote");
        const address = yield* getEnvironmentStreamingVoiceUrl({
          environmentId,
          label: "Remote",
          httpBaseUrl: "https://example.test",
          socketUrl: "wss://example.test/ws",
          httpAuthorization: { _tag: "Bearer", token: "fake-bearer" },
          target: new BearerConnectionTarget({
            environmentId,
            label: "Remote",
            connectionId: "remote-connection",
          }),
        }).pipe(Effect.provide(layerRemoteHttpClient(fetch)));

        expect(fetch).toHaveBeenCalledOnce();
        const [requestUrl, requestInit] = fetch.mock.calls[0]!;
        expect(String(requestUrl)).toBe("https://example.test/api/auth/websocket-ticket/media");
        expect(requestInit).toMatchObject({ method: "POST", redirect: "error" });
        expect(new Headers(requestInit?.headers).get("authorization")).toBe("Bearer fake-bearer");
        const url = new URL(address);
        expect(url.origin).toBe("wss://example.test");
        expect(url.pathname).toBe("/ws/live-voice");
        expect(Object.fromEntries(url.searchParams)).toEqual({ wsTicket: "fake+ticket/" });
      }),
  );

  it("requests a URL at start, rejoins, and streams only after ready", async () => {
    using harness = setup();
    const { session, socket, audio, getUrl, createSocket, ready } = harness;
    const pcm = new Uint8Array([0, 0, 1, 0]).subarray(2);
    const changes = vi.fn(() => session.getSnapshot());
    const unsubscribe = session.subscribe(changes);

    expect(session.getSnapshot().status).toBe("idle");
    expect(getUrl).not.toHaveBeenCalled();
    await session.start();
    await session.start();
    expect(getUrl).toHaveBeenCalledOnce();
    expect(createSocket).toHaveBeenCalledExactlyOnceWith(getUrl.mock.results[0]?.value);
    expect(socket.binaryType).toBe("arraybuffer");
    expect(socket.sent()).toEqual([]);
    socket.open();
    audio.microphone(pcm);
    expect(socket.sent()).toEqual([{ type: "start", ...start, repliesMuted: false }]);
    expect(session.getSnapshot().status).toBe("connecting");

    ready();
    const threadId = ThreadId.make("rejoined-thread");
    socket.event({ type: "switched", threadId });
    socket.event({ type: "transcript-partial", text: "Hello" });
    socket.event({ type: "transcript-partial", text: "Hello there" });
    expect(session.getSnapshot()).toMatchObject({
      status: "active",
      threadId,
      callId: "call",
      partialTranscript: "Hello there",
    });
    socket.event({ type: "transcript-final", text: "Hello there!" });
    audio.microphone(new Uint8Array(1));
    audio.microphone(pcm);
    expect(socket.sent()).toEqual([{ type: "start", ...start, repliesMuted: false }, pcm]);

    const current = session.getSnapshot();
    expect(current).toMatchObject({ partialTranscript: "", finalTranscript: "Hello there!" });
    expect(changes.mock.results.at(-1)?.value).toBe(current);
    const previousNotifications = changes.mock.calls.length;
    socket.frame(JSON.stringify({ type: "future-event", callId: "different" }));
    expect(session.getSnapshot()).toBe(current);
    expect(changes).toHaveBeenCalledTimes(previousNotifications);
    unsubscribe();
    socket.event({ type: "transcript-partial", text: "Again" });
    expect(changes).toHaveBeenCalledTimes(previousNotifications);
  });

  it("routes audio by marker and acknowledges only replies the device has finished playing", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    await harness.connect();
    socket.frame(new Uint8Array([99, 0]).buffer);
    reply("first", 1);
    socket.event({ type: "reply-text", replyId: "first", delta: "One" });
    socket.event({ type: "reply-audio-finished", replyId: "first" });
    reply("second", 2);
    socket.frame(new Uint8Array([3, 0]).buffer);
    socket.event({ type: "reply-text", replyId: "second", delta: "T" });
    socket.event({ type: "reply-text", replyId: "second", delta: "wo" });
    socket.event({ type: "reply-audio-finished", replyId: "second" });

    expect(session.getSnapshot()).toMatchObject({ replyId: "first", replyText: "One" });
    expect(audio.play.mock.calls).toEqual([
      ["first", new Uint8Array([1, 0])],
      ["second", new Uint8Array([2, 0])],
      ["second", new Uint8Array([3, 0])],
    ]);
    expect(audio.finish.mock.calls).toEqual([["first"], ["second"]]);
    expect(socket.sent().slice(1)).toEqual([]);
    audio.heard("first");
    expect(session.getSnapshot()).toMatchObject({ replyId: "second", replyText: "Two" });
    audio.heard("second");
    expect(session.getSnapshot()).toMatchObject({ replyId: null, replyText: "" });
    audio.heard("second");
    expect(socket.sent().slice(1)).toEqual([
      { type: "playback-finished", replyId: "first" },
      { type: "playback-finished", replyId: "second" },
    ]);
  });

  it("drops the playing and queued replies, ignores in-flight frames, and waits for the named acknowledgment", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    await harness.connect();
    reply("heard");
    socket.event({ type: "reply-text", replyId: "heard", delta: "Being heard" });
    socket.event({ type: "reply-audio-finished", replyId: "heard" });
    reply("queued");
    socket.event({ type: "reply-text", replyId: "queued", delta: "Never heard" });
    socket.event({ type: "reply-audio-finished", replyId: "queued" });
    audio.setPlayedMs(42.8);

    audio.speech("started");
    expect(audio.paused).toBe(true);
    socket.event({ type: "transcript-partial", text: "O" });
    expect(socket.sent().slice(1)).toEqual([]);
    socket.event({ type: "transcript-partial", text: "Open the file" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "heard", playedMs: 42 }]);
    expect(audio.drop).toHaveBeenCalledExactlyOnceWith(["heard", "queued"]);
    expect(session.getSnapshot()).toMatchObject({ replyId: null, replyText: "" });
    audio.heard("queued");
    socket.frame(new Uint8Array([10, 0]).buffer);
    reply("already-in-flight", 11);
    socket.event({ type: "reply-text", replyId: "already-in-flight", delta: "late" });
    socket.event({ type: "reply-interrupted", replyId: "queued" });
    expect(audio.paused).toBe(true);

    socket.event({ type: "reply-interrupted", replyId: "heard" });
    expect(audio.paused).toBe(false);
    socket.frame(new Uint8Array([12, 0]).buffer);
    socket.event({ type: "reply-interrupted", replyId: "already-in-flight" });
    expect(session.getSnapshot().replyText).toBe("");

    reply("new", 13);
    socket.event({ type: "reply-audio-finished", replyId: "new" });
    audio.heard("new");
    expect(audio.play.mock.calls).toEqual([
      ["heard", new Uint8Array([1, 0])],
      ["queued", new Uint8Array([1, 0])],
      ["new", new Uint8Array([13, 0])],
    ]);
    expect(socket.sent().slice(1)).toEqual([
      { type: "interrupt", replyId: "heard", playedMs: 42 },
      { type: "playback-finished", replyId: "new" },
    ]);
  });

  it("resumes the same reply when a partial 'okay' is confirmed as a backchannel", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    socket.event({ type: "transcript-partial", text: "O" });
    socket.event({ type: "transcript-partial", text: "Okay" });
    expect(audio.paused).toBe(true);

    audio.speech("stopped");
    socket.event({ type: "transcript-final", text: "Okay." });
    expect(audio.paused).toBe(false);
    expect(audio.drop).not.toHaveBeenCalled();
    socket.event({ type: "reply-audio-finished", replyId: "reply" });
    audio.heard("reply");
    expect(socket.sent().slice(1)).toEqual([{ type: "playback-finished", replyId: "reply" }]);
  });

  it("only turns a reply down for a short sound, unless there are words behind it", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("sound");
    expect(audio.setLowered).toHaveBeenLastCalledWith(true);
    expect(audio.paused).toBe(false);
    audio.speech("stopped");
    expect(audio.setLowered).toHaveBeenLastCalledWith(false);
    expect(audio.setPaused).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    audio.speech("sound");
    audio.speech("stopped");
    socket.event({ type: "transcript-partial", text: "Stop" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "reply", playedMs: 0 }]);
  });

  it("cancels a reply for words too quiet to turn it down, but not for its own", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    const says = (replyId: string, text: string) => {
      reply(replyId);
      socket.event({ type: "reply-text", replyId, delta: text });
      socket.frame(new ArrayBuffer(text.length * 50 * 48));
      audio.setPlayedMs(text.length * 50);
    };
    says("first", "First the gateway takes the request and checks its token.");
    socket.event({ type: "transcript-partial", text: "gateway takes" });
    socket.event({ type: "transcript-partial", text: "gateway takes the request" });
    socket.event({ type: "transcript-final", text: "Gate, takes the request." });
    // The last of it is recognized only once the next one is heard.
    socket.event({ type: "reply-audio-finished", replyId: "first" });
    audio.heard("first");
    says("second", "Then a worker picks it up.");
    socket.event({ type: "transcript-final", text: "Checks its token." });
    expect(socket.sent().slice(1)).toEqual([{ type: "playback-finished", replyId: "first" }]);

    socket.event({ type: "transcript-partial", text: "Wait, open the worker" });
    expect(socket.sent().at(-1)).toMatchObject({ type: "interrupt", replyId: "second" });
  });

  it("does not cancel the next reply for words that a provider only repeats", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("first");
    audio.speech("sound");
    audio.speech("started");
    socket.event({ type: "transcript-partial", text: "Stop that" });
    socket.event({ type: "reply-interrupted", replyId: "first" });
    reply("next");
    socket.event({ type: "transcript-partial", text: "Stop that" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "first", playedMs: 0 }]);
    socket.event({ type: "transcript-partial", text: "Stop that and go back" });
    expect(socket.sent().at(-1)).toMatchObject({ type: "interrupt", replyId: "next" });
  });

  it("decides again about words that are final, unless they have interrupted already", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    const interrupted = () =>
      socket.sent().flatMap(({ replyId, type }) => (type === "interrupt" ? [replyId] : []));
    reply("first");
    // It could still have become "got it".
    socket.event({ type: "transcript-partial", text: "go" });
    expect(interrupted()).toEqual([]);
    socket.event({ type: "transcript-final", text: "Go." });
    expect(interrupted()).toEqual(["first"]);
    socket.event({ type: "reply-interrupted", replyId: "first" });

    reply("second");
    audio.speech("sound");
    socket.event({ type: "transcript-partial", text: "No, the" });
    socket.event({ type: "transcript-partial", text: "No, the other one" });
    socket.event({ type: "reply-interrupted", replyId: "second" });
    reply("third");
    socket.event({ type: "transcript-final", text: "No, the other one." });
    expect(interrupted()).toEqual(["first", "second"]);
    // The same said once more is meant for the one that is heard now.
    socket.event({ type: "transcript-partial", text: "No, the other one" });
    expect(interrupted()).toEqual(["first", "second", "third"]);
  });

  it("takes nothing in the room for the user while the microphone is muted", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    const pcm = new Uint8Array([1, 0, 2, 0]);
    await harness.connect();
    session.setMicrophoneMuted(true);
    reply("reply");
    audio.speech("sound");
    audio.speech("started");
    audio.microphone(pcm);
    expect(socket.sent().at(-1)).toEqual(new Uint8Array(pcm.length));
    expect(audio.setLowered).not.toHaveBeenCalled();
    expect(audio.paused).toBe(false);

    // Someone who turns it on in the middle of a word is heard at once.
    session.setMicrophoneMuted(false);
    expect(audio.paused).toBe(true);
    audio.microphone(pcm);
    expect(socket.sent().at(-1)).toEqual(pcm);
    // Muted again, the reply waits only for words that are on their way.
    session.setMicrophoneMuted(true);
    vi.advanceTimersByTime(500);
    expect(audio.paused).toBe(false);
  });

  it("measures pauses without words, and how long the user waits for the first sound", async () => {
    const onMeasure = vi.fn();
    using harness = setup({ onMeasure });
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started", 1.26);
    vi.advanceTimersByTime(400);
    audio.speech("stopped");
    vi.advanceTimersByTime(500 + 3_000);
    audio.speech("started", 4);
    vi.advanceTimersByTime(2_500);
    audio.speech("stopped");
    vi.advanceTimersByTime(3_000);
    // An "okay" is a word, also a late one, and nothing is to follow it.
    audio.speech("started", 3);
    audio.speech("stopped");
    vi.advanceTimersByTime(1_000);
    socket.event({ type: "transcript-final", text: "Okay." });
    audio.sounds("reply");
    vi.advanceTimersByTime(3_000);
    expect(onMeasure.mock.calls).toEqual([
      [{ wordlessPause: { count: 1, pausedMs: 900, loudness: 1.3 } }],
      [{ wordlessPause: { count: 2, pausedMs: 2_500, loudness: 4 } }],
    ]);

    onMeasure.mockClear();
    audio.speech("started", 3);
    audio.speech("stopped");
    vi.advanceTimersByTime(700);
    socket.event({ type: "transcript-final", text: "Open the file" });
    socket.event({ type: "reply-interrupted", replyId: "reply" });
    vi.advanceTimersByTime(1_000);
    reply("answer");
    audio.sounds("answer");
    audio.sounds(null);
    audio.sounds("answer");
    // The detector takes 300 ms to notice that the voice is over.
    expect(onMeasure.mock.calls).toEqual([[{ speechEndToHeardMs: 2_000 }]]);

    // Of quiet words nobody knows when they ended, and the last noise was something else.
    socket.event({ type: "reply-audio-finished", replyId: "answer" });
    audio.heard("answer");
    audio.speech("started", 3);
    audio.speech("stopped");
    vi.advanceTimersByTime(15_000);
    onMeasure.mockClear();
    socket.event({ type: "transcript-final", text: "Close it again" });
    reply("closed");
    audio.sounds("closed");
    expect(onMeasure).not.toHaveBeenCalled();
  });

  it("resumes after quiet, but accepts final words for three seconds after a long utterance", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    vi.advanceTimersByTime(2_300);
    expect(audio.paused).toBe(true);
    audio.speech("stopped");
    vi.advanceTimersByTime(199);
    expect(audio.paused).toBe(true);
    vi.advanceTimersByTime(1);
    expect(audio.paused).toBe(false);

    vi.advanceTimersByTime(2_799);
    socket.event({ type: "transcript-final", text: "Open the file and read it" });
    expect(audio.paused).toBe(true);
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "reply", playedMs: 0 }]);
  });

  it("limits a missing speech stop to one speculative pause while accepting real words", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    vi.advanceTimersByTime(2_499);
    expect(audio.paused).toBe(true);
    vi.advanceTimersByTime(1);
    expect(audio.paused).toBe(false);
    socket.frame(new Uint8Array([2, 0]).buffer);
    expect(audio.paused).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.sent().slice(1)).toEqual([]);

    socket.event({ type: "transcript-partial", text: "Wait, go back" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "reply", playedMs: 0 }]);
    expect(audio.paused).toBe(true);
  });

  it("pauses a reply that starts during speech and can interrupt the next segment", async () => {
    using harness = setup();
    const { session, socket, audio, ready, reply } = harness;
    await session.start();
    audio.speech("started");
    socket.open();
    ready();
    reply("first");
    expect(audio.paused).toBe(true);
    socket.event({ type: "reply-audio-finished", replyId: "first" });
    reply("next");
    audio.heard("first");
    expect(audio.paused).toBe(true);

    socket.event({ type: "transcript-partial", text: "Wait, go back" });
    expect(socket.sent().slice(1)).toEqual([
      { type: "playback-finished", replyId: "first" },
      { type: "interrupt", replyId: "next", playedMs: 0 },
    ]);
  });

  it("keeps a late backchannel from resuming the reply over renewed speech", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    audio.speech("stopped");
    vi.advanceTimersByTime(300);
    audio.speech("started");
    socket.event({ type: "transcript-final", text: "Okay." });
    vi.advanceTimersByTime(300);
    expect(audio.paused).toBe(true);
    expect(socket.sent().slice(1)).toEqual([]);

    socket.event({ type: "transcript-partial", text: "Open the file" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "reply", playedMs: 0 }]);
  });

  it("tracks speech restarting while the previous interrupt is awaiting acknowledgment", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("first");
    audio.speech("started");
    socket.event({ type: "transcript-partial", text: "Stop that" });
    audio.speech("stopped");
    audio.speech("started");
    socket.event({ type: "reply-interrupted", replyId: "first" });
    reply("next");
    expect(audio.paused).toBe(true);

    socket.event({ type: "transcript-partial", text: "No, open the file" });
    expect(socket.sent().slice(1)).toEqual([
      { type: "interrupt", replyId: "first", playedMs: 0 },
      { type: "interrupt", replyId: "next", playedMs: 0 },
    ]);
  });

  it("keeps a failed turn separate from the next successful turn", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    await harness.connect();
    reply("cut-short");
    reply("next");
    audio.speech("started");
    socket.event({ type: "reply-interrupted", replyId: "cut-short" });
    socket.event({ type: "error", message: "Turn failed" });
    socket.event({ type: "transcript-partial", text: " " });
    expect(session.getSnapshot()).toMatchObject({ status: "active", turnError: "Turn failed" });
    expect(audio.drop).toHaveBeenCalledExactlyOnceWith(["cut-short"]);
    expect(audio.paused).toBe(true);
    expect(audio.position()?.replyId).toBe("next");

    audio.speech("stopped");
    vi.advanceTimersByTime(3_000);
    expect(audio.paused).toBe(false);
    socket.event({ type: "reply-audio-finished", replyId: "next" });
    audio.heard("next");
    socket.event({ type: "transcript-final", text: "Try again" });
    expect(session.getSnapshot()).toMatchObject({
      status: "active",
      turnError: null,
      finalTranscript: "Try again",
    });
    expect(socket.sent().slice(1)).toEqual([{ type: "playback-finished", replyId: "next" }]);
  });

  it("can still interrupt when real words follow a turn error", async () => {
    using harness = setup();
    const { socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    socket.event({ type: "error", message: "Turn failed" });
    expect(audio.paused).toBe(true);
    socket.event({ type: "transcript-partial", text: "Open the file" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "reply", playedMs: 0 }]);
  });

  it("sends same-length silence and keeps playback queued on hold", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    const pcm = new Uint8Array([1, 0, 2, 0]);
    await harness.connect();
    reply("reply");
    session.hold();
    audio.microphone(pcm);
    audio.speech("started");
    socket.event({ type: "transcript-final", text: "Open the file" });
    socket.frame(new Uint8Array([2, 0]).buffer);
    audio.speech("stopped");
    vi.advanceTimersByTime(3_000);
    expect(session.getSnapshot().held).toBe(true);
    expect(socket.sent().slice(1)).toEqual([new Uint8Array(pcm.length)]);
    expect(audio.paused).toBe(true);
    expect(audio.position()?.replyId).toBe("reply");
    expect(audio.play.mock.calls).toHaveLength(2);

    session.resume();
    expect(session.getSnapshot().held).toBe(false);
    expect(audio.paused).toBe(false);
    audio.microphone(pcm);
    expect(socket.sent().slice(1)).toEqual([new Uint8Array(pcm.length), pcm]);
  });

  it("resumes a held call in the same speech window", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    session.hold();
    audio.speech("started");
    session.resume();
    expect(audio.paused).toBe(true);
    socket.event({ type: "transcript-partial", text: "Open the file" });
    expect(socket.sent().slice(1)).toEqual([{ type: "interrupt", replyId: "reply", playedMs: 0 }]);
  });

  it("stops the audio immediately and waits for the server to confirm a clean end", async () => {
    using harness = setup();
    const { session, socket, audio } = harness;
    await harness.connect();
    session.stop();
    session.stop();
    audio.microphone(new Uint8Array([1, 0]));
    expect(session.getSnapshot().status).toBe("stopping");
    expect(socket.sent().slice(1)).toEqual([{ type: "stop" }]);
    expect(audio.close).toHaveBeenCalledOnce();
    expect(socket.close).not.toHaveBeenCalled();

    socket.event({ type: "closed" });
    vi.advanceTimersByTime(5_000);
    expect(session.getSnapshot()).toMatchObject({ status: "ended", error: null });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
  });

  it.each(["disconnect", "already closing", "deadline", "server error"] as const)(
    "ends cleanly after hangup on %s",
    async (ending) => {
      using harness = setup();
      const { session, socket, audio } = harness;
      await harness.connect();
      if (ending === "already closing") socket.readyState = 2;
      session.stop();
      if (ending === "disconnect") socket.disconnect();
      if (ending === "deadline") vi.advanceTimersByTime(5_000);
      if (ending === "server error") socket.event({ type: "closed", error: "Call failed" });
      expect(session.getSnapshot()).toMatchObject({ status: "ended", error: null });
      expect(audio.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("fails and releases audio when ready does not arrive within fifteen seconds", async () => {
    using harness = setup();
    const { session, socket, audio, ready } = harness;
    await session.start();
    socket.open();
    vi.advanceTimersByTime(14_999);
    expect(session.getSnapshot().status).toBe("connecting");
    vi.advanceTimersByTime(1);
    ready();
    expect(session.getSnapshot()).toMatchObject({
      status: "failed",
      error: { source: "client", reason: "connect" },
    });
    expect(audio.close).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("fails an active call when the audio device fails", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    audio.drop.mockImplementationOnce(() => audio.fail());
    socket.event({ type: "transcript-partial", text: "Open the file" });
    expect(session.getSnapshot()).toMatchObject({
      status: "failed",
      error: { source: "client", reason: "audio" },
    });
    expect(audio.close).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.sent().slice(1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a server call failure distinct from a transport drop", async () => {
    using failed = setup();
    await failed.connect();
    failed.socket.event({ type: "closed", error: "Call failed" });
    failed.socket.disconnect();
    expect(failed.session.getSnapshot()).toMatchObject({
      status: "failed",
      error: { source: "server", message: "Call failed" },
    });
    expect(failed.audio.close).toHaveBeenCalledOnce();
  });

  it("keeps the call and latest thread IDs when a lost connection does not come back", async () => {
    using dropped = setup();
    await dropped.connect();
    const threadId = ThreadId.make("latest-thread");
    dropped.socket.event({ type: "switched", threadId });
    // Every try hangs, as in a tunnel.
    dropped.socket.disconnect();
    await vi.advanceTimersByTimeAsync(34_900);
    expect(dropped.session.getSnapshot()).toMatchObject({ status: "connecting", callId: "call" });
    expect(dropped.audio.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(dropped.session.getSnapshot()).toMatchObject({
      status: "dropped",
      callId: "call",
      threadId,
      error: { source: "client", reason: "transport" },
    });
    expect(dropped.audio.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends settings only for the thread that the call is on", async () => {
    using harness = setup();
    const { session, socket } = harness;
    const { runConfig, threadId } = start;
    expect(session.configure(threadId, runConfig)).toBe(false);
    await harness.connect();
    expect(session.configure(threadId, runConfig)).toBe(true);
    const next = ThreadId.make("next-thread");
    socket.event({ type: "switched", threadId: next });
    expect(session.configure(threadId, runConfig)).toBe(false);
    expect(session.configure(next, runConfig)).toBe(true);
    session.stop();
    expect(session.configure(next, runConfig)).toBe(false);
    expect(socket.sent().slice(1)).toEqual([
      { type: "configure", threadId, runConfig },
      { type: "configure", threadId: next, runConfig },
      { type: "stop" },
    ]);
  });

  it("shows a muted reply at once until a line would leave unread, and a spoken one no faster than one speaks", async () => {
    let isMuted = true;
    using harness = setup({ areRepliesMuted: () => isMuted });
    const { session, socket, audio } = harness;
    await harness.connect();
    expect(audio.setMuted).toHaveBeenCalledExactlyOnceWith(true);
    const short = "Let me look at that. All of the tests pass, and the branch is ready to merge.";
    socket.event({ type: "reply-started", replyId: "short" });
    socket.event({ type: "reply-text", replyId: "short", delta: short });
    socket.frame(new ArrayBuffer(960));
    expect(session.heardReply()).toBe(short);
    socket.event({ type: "reply-audio-finished", replyId: "short" });
    audio.heard("short");

    const text = "One word after another. ".repeat(20).trim();
    const second = () => socket.frame(new ArrayBuffer(48_000));
    const shownAt = (playedMs: number) => {
      audio.setPlayedMs(playedMs);
      return session.heardReply().length;
    };
    socket.event({ type: "reply-started", replyId: "muted" });
    socket.event({ type: "reply-text", replyId: "muted", delta: text });
    // The server sends only ten seconds ahead, while the text is here at once.
    for (let sent = 0; sent < 10; sent += 1) second();
    for (let ms = 0; ms <= 9_000; ms += 300) {
      const shown = shownAt(ms);
      if (ms <= 1_200) expect(shown).toBeCloseTo(120, -1);
      // The first line goes once there is one more than the captions hold: three of 45, or two of 70.
      for (const [lines, letters] of [
        [3, 45],
        [2, 70],
      ] as const)
        expect((Math.ceil(shown / letters) - lines) * letters).toBeLessThanOrEqual(ms / 35);
    }
    for (let sent = 10; sent < 17; sent += 1) second();
    socket.event({ type: "reply-audio-finished", replyId: "muted" });
    expect(shownAt(9_000)).toBeLessThan(text.length * 0.8);
    // The voice is back on, but this reply ends in silence at the pace it began with.
    isMuted = false;
    expect(shownAt(16_800)).toBe(text.length);
    audio.heard("muted");

    socket.event({ type: "reply-started", replyId: "spoken" });
    socket.event({ type: "reply-text", replyId: "spoken", delta: text });
    for (let sent = 0; sent < 5; sent += 1) second();
    socket.event({ type: "reply-audio-finished", replyId: "spoken" });
    expect(shownAt(1_000)).toBeLessThan(45);
  });

  it("shows a path, a URL and a number piece by piece, also without a segmenter", async () => {
    using harness = setup();
    const { session, socket, audio } = harness;
    await harness.connect();
    const text =
      "Open src/live-voice/audio.ts (it's 1,234.5 KB), or see https://example.com/v1.2/a_b?q=1.";
    const shown = (replyId: string) => {
      socket.event({ type: "reply-started", replyId });
      socket.event({ type: "reply-text", replyId, delta: text });
      socket.frame(new ArrayBuffer(text.length * 40 * 48));
      const pieces = new Set<string>();
      for (let ms = 0; ms <= text.length * 40; ms += 20) {
        audio.setPlayedMs(ms);
        pieces.add(session.heardReply());
      }
      socket.event({ type: "reply-audio-finished", replyId });
      audio.heard(replyId);
      return [...pieces];
    };
    const expected = shown("web");
    expect(expected.slice(0, 4)).toEqual([
      "Open src/",
      "Open src/live-",
      "Open src/live-voice/",
      "Open src/live-voice/audio.ts",
    ]);
    using globals = new DisposableStack();
    globals.defer(() => vi.unstubAllGlobals());
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    expect(shown("hermes")).toEqual(expected);
  });

  it("leaves an unresponsive socket instead of resuming after an unacknowledged interrupt", async () => {
    using harness = setup();
    const { session, socket, audio, reply } = harness;
    await harness.connect();
    reply("reply");
    audio.speech("started");
    socket.event({ type: "transcript-final", text: "Stop talking" });
    vi.advanceTimersByTime(4_999);
    expect(audio.paused).toBe(true);
    vi.advanceTimersByTime(1);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(session.getSnapshot()).toMatchObject({ status: "connecting", isTalkedOver: false });
    // The next reply is to be heard, and nothing is left of this one.
    expect(audio.drop).toHaveBeenCalledWith(["reply"]);
    expect(audio.paused).toBe(false);
    expect(audio.close).not.toHaveBeenCalled();
  });

  it("does not open a socket if stopped while awaiting the ticket", async () => {
    const ticket = Promise.withResolvers<string>();
    const requesting = Promise.withResolvers<void>();
    using harness = setup({
      getUrl: () => {
        requesting.resolve();
        return ticket.promise;
      },
    });
    const connecting = harness.session.start();
    await requesting.promise;
    harness.session.stop();
    ticket.resolve("wss://example.test/ws/live-voice?wsTicket=unused");
    await connecting;
    expect(harness.createSocket).not.toHaveBeenCalled();
    expect(harness.audio.close).toHaveBeenCalledOnce();
    expect(harness.session.getSnapshot().status).toBe("ended");
  });
});
