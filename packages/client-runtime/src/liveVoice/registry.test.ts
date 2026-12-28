import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceEvent, LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it, vi } from "vite-plus/test";

import { LiveVoiceCall } from "./call.ts";
import {
  createLiveVoiceRegistry,
  EMPTY_LIVE_VOICE_SERVER_STATE,
  liveVoiceKey,
  readLiveVoiceMediaEvent,
  reduceLiveVoiceEvent,
  type LiveVoicePeerEvents,
  type LiveVoicePlatform,
  type LiveVoiceServerState,
  type LiveVoiceTarget,
} from "./registry.ts";

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadC = ThreadId.make("thread-c");

function fakePeer() {
  return {
    addMedia: vi.fn(),
    createOffer: vi.fn(async () => ({ sdp: "offer" })),
    setLocalDescription: vi.fn(async () => undefined),
    waitForIceGathering: vi.fn(async () => undefined),
    localDescriptionSdp: vi.fn((): string | undefined => "gathered-offer"),
    setRemoteDescription: vi.fn(async () => undefined),
    sendRealtimeEvent: vi.fn((_message: string) => undefined),
    setPlaybackDuck: vi.fn(),
    setPlaybackPaused: vi.fn(),
    hold: vi.fn(),
    resume: vi.fn(),
    close: vi.fn(),
  };
}

function fakeMedia() {
  return { tracks: [{ enabled: true, stop: vi.fn() }], stream: "stream" };
}

interface Leg {
  readonly target: LiveVoiceTarget;
  readonly peer: ReturnType<typeof fakePeer>;
  readonly media: ReturnType<typeof fakeMedia>;
  readonly events: LiveVoicePeerEvents;
}

function setup() {
  const legs: Leg[] = [];
  const serverState = new Map<EnvironmentId, (state: LiveVoiceServerState) => void>();
  const links = new Map<EnvironmentId, (connected: boolean) => void>();
  const unfollow = vi.fn();
  const order: string[] = [];
  let calls = 0;
  let attempts = 0;
  let pendingMedia: ReturnType<typeof fakeMedia> | null = null;
  const platform = {
    newAttemptId: () => `attempt-${++attempts}`,
    acquireMedia: vi.fn(async () => {
      pendingMedia = fakeMedia();
      return pendingMedia;
    }),
    createPeer: vi.fn((events: LiveVoicePeerEvents) => {
      const peer = fakePeer();
      legs.push({ target: lastTarget!, peer, media: pendingMedia!, events });
      return peer;
    }),
    startMeter: vi.fn((_stream: string, _onLevel: (level: number) => void) => () => undefined),
    prepare: vi.fn(async (target: LiveVoiceTarget) => {
      lastTarget = target;
      order.push(`prepare:${target.threadId}`);
    }),
    start: vi.fn(async (_target: LiveVoiceTarget, _input: { handoffConfig?: unknown }) => {
      calls += 1;
      return { callId: `call-${calls}`, answerSdp: `answer-${calls}` };
    }),
    configure: vi.fn(
      async (_target: LiveVoiceTarget, _config: LiveVoiceHandoffConfig) => undefined,
    ),
    sendText: vi.fn(
      async (_target: LiveVoiceTarget, _text: string, _attemptId: string) => undefined,
    ),
    stop: vi.fn(
      async (_attempt: LiveVoiceTarget & { attemptId: string; dropped?: boolean }) => undefined,
    ),
    followServerState: vi.fn(
      (
        id: EnvironmentId,
        onState: (state: LiveVoiceServerState) => void,
        onLink: (connected: boolean) => void,
      ) => {
        serverState.set(id, onState);
        links.set(id, onLink);
        return unfollow;
      },
    ),
    reportDropped: vi.fn((_target: LiveVoiceTarget, _error: string | undefined) => undefined),
  } satisfies LiveVoicePlatform<string>;
  let lastTarget: LiveVoiceTarget | null = null;
  const dropped = new Map<string, string>();
  const registry = createLiveVoiceRegistry(platform, dropped);
  const emit = (environmentId: EnvironmentId, ...events: ReadonlyArray<LiveVoiceEvent>) =>
    serverState.get(environmentId)?.(
      events.reduce(reduceLiveVoiceEvent, EMPTY_LIVE_VOICE_SERVER_STATE),
    );
  const setState = (environmentId: EnvironmentId, state: LiveVoiceServerState) =>
    serverState.get(environmentId)?.(state);
  const leg = (environmentId: EnvironmentId, threadId: ThreadId) =>
    legs.find(
      (candidate) =>
        candidate.target.environmentId === environmentId && candidate.target.threadId === threadId,
    )!;
  const view = (environmentId: EnvironmentId, threadId: ThreadId) =>
    registry.getSnapshot().get(liveVoiceKey(environmentId, threadId));
  const setLink = (environmentId: EnvironmentId, connected: boolean) =>
    links.get(environmentId)?.(connected);
  return { registry, dropped, platform, legs, leg, view, unfollow, emit, setState, order, setLink };
}

const request = (environmentId: EnvironmentId, threadId: ThreadId) => ({
  environmentId,
  threadId,
});

const config = (instanceId: string, runtimeMode: LiveVoiceHandoffConfig["runtimeMode"]) => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "model" },
  runtimeMode,
  interactionMode: "default" as const,
});

it("ducks and pauses locally, then honors ready even if an old stop arrives late", async () => {
  const { registry, legs, emit } = setup();
  await registry.start(request(environmentA, threadA));
  const { peer, media, events } = legs[0]!;
  const speech = {};
  const receive = (type: string, item_id: string, transcript?: string) =>
    readLiveVoiceMediaEvent(JSON.stringify({ type, item_id, transcript }), events, speech);
  const state = { type: "status", threadId: threadA, callId: "call-1", status: "active" } as const;
  const snapshot = { type: "snapshot", calls: [] } as const;
  receive("input_audio_buffer.speech_started", "old");
  expect(peer.setPlaybackDuck).toHaveBeenLastCalledWith(true);
  receive("input_audio_buffer.speech_stopped", "old");
  expect(peer.setPlaybackDuck).toHaveBeenLastCalledWith(false);
  receive("conversation.item.input_audio_transcription.completed", "old", "Don't stop the loop");
  expect(peer.setPlaybackPaused).not.toHaveBeenCalled();
  receive("conversation.item.input_audio_transcription.completed", "old", "Stop!");
  expect(peer.setPlaybackPaused).toHaveBeenLastCalledWith(true);
  expect(media.tracks[0]?.enabled).toBe(true);
  emit(environmentA, snapshot, { ...state, playback: "paused", playbackRevision: 1 });
  receive("input_audio_buffer.speech_started", "new");
  receive("input_audio_buffer.speech_stopped", "new");
  emit(environmentA, snapshot, { ...state, playback: "ready", playbackRevision: 2 });
  expect(peer.setPlaybackPaused).toHaveBeenLastCalledWith(false);
  receive("conversation.item.input_audio_transcription.completed", "old", "Stop!");
  emit(environmentA, snapshot, { ...state, playback: "paused", playbackRevision: 1 });
  expect(peer.setPlaybackPaused.mock.calls).toEqual([[true], [true], [false]]);
  receive("conversation.item.input_audio_transcription.completed", "new", "Resume.");
  expect(peer.setPlaybackPaused).toHaveBeenLastCalledWith(false);
  expect(peer.hold).not.toHaveBeenCalled();
});

it("stays muted through anything but Resume or the server's word, and holds what it has to say", async () => {
  const { registry, legs, emit } = setup();
  await registry.start(request(environmentA, threadA));
  const { peer, events } = legs[0]!;
  const heard = (transcript: string) =>
    readLiveVoiceMediaEvent(
      JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript }),
      events,
      {},
    );
  heard("Stop.");
  emit(environmentA, {
    type: "snapshot",
    calls: [
      {
        threadId: threadA,
        callId: "call-1",
        status: "active",
        handoffs: [{ kind: "handoff", handoffId: "question", text: "The tests pass.", done: true }],
      },
    ],
  });
  for (const phrase of ["Please no.", "Stop talking!", "What passed?"]) heard(phrase);
  expect(peer.setPlaybackPaused.mock.calls).toEqual([[true]]);
  expect(peer.sendRealtimeEvent).not.toHaveBeenCalled();
  heard("Resume.");
  expect(peer.setPlaybackPaused.mock.calls).toEqual([[true], [false]]);
  expect(peer.sendRealtimeEvent).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("The tests pass."),
  );
});

it("ducks from the user's first words until they stop, when the peer reports no speech", async () => {
  vi.useFakeTimers();
  try {
    const { registry, legs, setState } = setup();
    await registry.start(request(environmentA, threadA));
    const { peer, events } = legs[0]!;
    let state = reduceLiveVoiceEvent(EMPTY_LIVE_VOICE_SERVER_STATE, {
      type: "snapshot",
      calls: [{ threadId: threadA, callId: "call-1", status: "active", handoffs: [] }],
    });
    const say = (role: "user" | "assistant", text: string, messageId?: string) => {
      state = reduceLiveVoiceEvent(state, {
        type: "transcript",
        threadId: threadA,
        callId: "call-1",
        role,
        text,
        done: messageId !== undefined,
        ...(messageId === undefined ? {} : { messageId: MessageId.make(messageId) }),
      });
      setState(environmentA, state);
    };
    say("assistant", "The first of many");
    expect(peer.setPlaybackDuck).not.toHaveBeenCalled();
    say("user", "Hang");
    vi.advanceTimersByTime(1_000);
    say("user", " on a");
    say("assistant", " details");
    vi.advanceTimersByTime(1_000);
    // Once for each time the user said more, so a platform with a deadline of its own can renew it.
    expect(peer.setPlaybackDuck.mock.calls).toEqual([[true], [true]]);
    vi.advanceTimersByTime(200);
    expect(peer.setPlaybackDuck.mock.calls).toEqual([[true], [true], [false]]);
    peer.setPlaybackDuck.mockClear();
    say("user", " second");
    say("user", "Hang on a second", "row-1");
    expect(peer.setPlaybackDuck.mock.calls).toEqual([[true], [false]]);
    vi.runAllTimers();
    expect(peer.setPlaybackDuck).toHaveBeenCalledTimes(2);
    // A peer that hears speech itself knows better when it ends.
    events.onSpeech?.("started");
    say("user", "And");
    vi.runAllTimers();
    expect(peer.setPlaybackDuck).toHaveBeenCalledTimes(3);
    expect(peer.setPlaybackDuck).toHaveBeenLastCalledWith(true);
  } finally {
    vi.useRealTimers();
  }
});

/** Never two open microphones or two audible calls in one environment. */
function expectOneForegroundPerEnvironment(legs: ReadonlyArray<Leg>) {
  for (const environmentId of new Set(legs.map((leg) => leg.target.environmentId))) {
    const inEnvironment = legs.filter((leg) => leg.target.environmentId === environmentId);
    const openMicrophones = inEnvironment.filter((leg) => leg.media.tracks[0]!.enabled);
    const audible = inEnvironment.filter(
      (leg) => leg.peer.hold.mock.calls.length <= leg.peer.resume.mock.calls.length,
    );
    expect(openMicrophones.length).toBeLessThanOrEqual(1);
    expect(audible.length).toBeLessThanOrEqual(1);
  }
}

describe("LiveVoiceCall", () => {
  it("sends the gathered offer with its final line terminator", async () => {
    const peer = fakePeer();
    const startServer = vi.fn(async (_offer: string) => ({
      callId: "call-1",
      answerSdp: "answer",
    }));
    const call = new LiveVoiceCall({
      acquireMedia: async () => fakeMedia(),
      prepare: async () => undefined,
      createPeer: () => peer,
      start: startServer,
      stop: async () => undefined,
    });
    await expect(call.start()).resolves.toBe("call-1");
    expect(startServer).toHaveBeenCalledWith("gathered-offer\r\n");
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "answer" });
  });

  it("stops every track when microphone permission resolves after the call ended", async () => {
    const media = { ...fakeMedia(), tracks: [fakeMedia().tracks[0]!, fakeMedia().tracks[0]!] };
    const pending = Promise.withResolvers<typeof media>();
    const createPeer = vi.fn(fakePeer);
    const call = new LiveVoiceCall({
      acquireMedia: () => pending.promise,
      prepare: async () => undefined,
      createPeer,
      start: vi.fn(),
      stop: async () => undefined,
    });

    const starting = call.start();
    await call.stop();
    pending.resolve(media);
    await expect(starting).rejects.toThrow("Live voice was ended.");
    for (const track of media.tracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(call.mediaStream).toBeUndefined();
    expect(createPeer).not.toHaveBeenCalled();
  });

  it("ending during negotiation stops the server call and ignores the late answer", async () => {
    const peer = fakePeer();
    const media = fakeMedia();
    let answer!: (value: { callId: string; answerSdp: string }) => void;
    const stop = vi.fn(async () => undefined);
    const call = new LiveVoiceCall({
      acquireMedia: async () => media,
      prepare: async () => undefined,
      createPeer: () => peer,
      start: () => new Promise((resolve) => (answer = resolve)),
      stop,
    });
    const starting = call.start();
    await vi.waitFor(() => expect(answer).toBeDefined());
    const stopping = call.stop();
    expect(media.tracks[0]?.stop).toHaveBeenCalledOnce();
    answer({ callId: "call-1", answerSdp: "late" });
    await stopping;
    await expect(starting).rejects.toThrow("Live voice was ended.");
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(media.tracks[0]?.stop).toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("a rejected start releases the media and stops the prepared server thread", async () => {
    const peer = fakePeer();
    const media = fakeMedia();
    const stop = vi.fn(async () => undefined);
    const call = new LiveVoiceCall({
      acquireMedia: async () => media,
      prepare: async () => undefined,
      createPeer: () => peer,
      start: async () => {
        throw new Error("Codex could not start live voice.");
      },
      stop,
    });
    await expect(call.start()).rejects.toThrow("Codex could not start live voice.");
    expect(peer.close).toHaveBeenCalled();
    expect(media.tracks[0]?.stop).toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("reduceLiveVoiceEvent", () => {
  it("joins partial phrases once and keeps the finished phrase under its saved id", () => {
    const base = { threadId: threadA, callId: "call-1", role: "assistant" as const };
    const state = [
      { type: "snapshot", calls: [] },
      { type: "transcript", ...base, text: "Hel", done: false },
      { type: "transcript", ...base, text: "lo", done: false },
      { type: "transcript", ...base, role: "user", text: "Wa", done: false },
    ] satisfies ReadonlyArray<LiveVoiceEvent>;
    const partial = state.reduce(reduceLiveVoiceEvent, EMPTY_LIVE_VOICE_SERVER_STATE);
    expect(partial.calls.get(threadA)?.phrases).toEqual([
      { role: "assistant", text: "Hello" },
      { role: "user", text: "Wa" },
    ]);
    const finished = reduceLiveVoiceEvent(partial, {
      type: "transcript",
      ...base,
      text: "Hello",
      done: true,
      messageId: MessageId.make("voice:call-1:1"),
    });
    expect(finished.calls.get(threadA)?.phrases).toEqual([
      { role: "assistant", text: "Hello", messageId: "voice:call-1:1" },
      { role: "user", text: "Wa" },
    ]);
  });
});

describe("createLiveVoiceRegistry", () => {
  it("follows one server stream per environment while it owns calls there", async () => {
    const { registry, platform, unfollow } = setup();
    await registry.start(request(environmentA, threadA));
    await registry.start(request(environmentA, threadB));
    expect(platform.followServerState).toHaveBeenCalledOnce();
    await registry.stop({ environmentId: environmentA, threadId: threadA });
    expect(unfollow).not.toHaveBeenCalled();
    await registry.stop({ environmentId: environmentA, threadId: threadB });
    expect(unfollow).toHaveBeenCalledOnce();
    expect(registry.getSnapshot().size).toBe(0);
  });

  it("keeps one foreground call per environment and leaves other environments alone", async () => {
    const { registry, leg, legs, view } = setup();
    await registry.start(request(environmentA, threadA));
    await registry.start(request(environmentB, threadC));
    await registry.start(request(environmentA, threadB));
    expectOneForegroundPerEnvironment(legs);
    expect(view(environmentA, threadA)?.state).toBe("held");
    expect(leg(environmentA, threadA).peer.hold).toHaveBeenCalledOnce();
    expect(view(environmentB, threadC)?.state).toBe("active");
    expect(leg(environmentB, threadC).peer.hold).not.toHaveBeenCalled();

    registry.setHeld({ environmentId: environmentA, threadId: threadA }, false);
    await vi.waitFor(() => expect(leg(environmentA, threadA).media.tracks[0]?.enabled).toBe(true));
    expectOneForegroundPerEnvironment(legs);
    expect(view(environmentA, threadB)?.state).toBe("held");
    expect(view(environmentB, threadC)?.state).toBe("active");
  });

  it("mutes both directions on hold and resumes them immediately", async () => {
    const { registry, leg, view } = setup();
    const target = request(environmentA, threadA);
    await registry.start(target);
    const { peer, media } = leg(environmentA, threadA);
    registry.setHeld(target, true);
    expect(peer.hold).toHaveBeenCalledOnce();
    expect(media.tracks[0]?.enabled).toBe(false);
    expect(view(environmentA, threadA)?.state).toBe("held");

    registry.setHeld(target, false);
    expect(peer.resume).toHaveBeenCalledOnce();
    expect(media.tracks[0]?.enabled).toBe(true);
    expect(view(environmentA, threadA)?.state).toBe("active");
  });

  it("creates a draft's thread before preparing the call", async () => {
    const { registry, order } = setup();
    await registry.start({
      ...request(environmentA, threadA),
      ensureThread: async () => {
        order.push("launch");
      },
    });
    expect(order).toEqual(["launch", `prepare:${threadA}`]);
  });

  it.each(["microphone", "offer"])(
    "scopes cleanup after a second device fails to set up its %s",
    async (stage) => {
      const { registry, platform, view } = setup();
      const target = request(environmentA, threadA);
      await registry.start(target);
      const secondDevice = createLiveVoiceRegistry(platform);
      const error = new Error("Local setup failed");
      if (stage === "microphone") platform.acquireMedia.mockRejectedValueOnce(error);
      else {
        const peer = fakePeer();
        peer.createOffer.mockRejectedValueOnce(error);
        platform.createPeer.mockReturnValueOnce(peer);
      }

      await expect(secondDevice.start(target)).rejects.toThrow(error);
      expect(platform.start).toHaveBeenCalledOnce();
      expect(platform.stop).toHaveBeenCalledExactlyOnceWith({
        environmentId: environmentA,
        threadId: threadA,
        attemptId: "attempt-2",
        dropped: true,
      });
      expect(secondDevice.getSnapshot().size).toBe(0);
      expect(view(environmentA, threadA)?.state).toBe("active");
    },
  );

  it("sends a changed provider and tighter permissions for the next handoff once", async () => {
    const { registry, platform } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    await registry.start({
      ...request(environmentA, threadA),
      handoffConfig: config("codex", "full-access"),
    });
    expect(platform.start.mock.calls[0]?.[1].handoffConfig).toEqual(config("codex", "full-access"));
    registry.configure(target, config("codex", "full-access"));
    expect(platform.configure).not.toHaveBeenCalled();
    registry.configure(target, config("claude", "approval-required"));
    registry.configure(target, config("claude", "approval-required"));
    expect(platform.configure).toHaveBeenCalledOnce();
    expect(platform.configure).toHaveBeenCalledWith(target, config("claude", "approval-required"));
  });

  it("applies tightened permissions after an earlier model update and a link reconnect", async () => {
    const { registry, platform, setLink } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    await registry.start({
      ...request(environmentA, threadA),
      handoffConfig: config("codex", "full-access"),
    });

    const modelUpdate = Promise.withResolvers<undefined>();
    const tightened = Promise.withResolvers<LiveVoiceHandoffConfig>();
    platform.configure
      .mockImplementationOnce(() => modelUpdate.promise)
      .mockImplementationOnce(async (_target, update) => {
        tightened.resolve(update);
        return undefined;
      });

    registry.configure(target, config("claude", "full-access"));
    setLink(environmentA, false);
    registry.configure(target, config("claude", "approval-required"));
    setLink(environmentA, true);
    expect(platform.configure).toHaveBeenCalledExactlyOnceWith(
      target,
      config("claude", "full-access"),
    );

    modelUpdate.resolve(undefined);
    expect(await tightened.promise).toEqual(config("claude", "approval-required"));
  });

  it("retries a permission update when its failure arrives after the link recovers", async () => {
    const { registry, platform, setLink } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    await registry.start({
      ...request(environmentA, threadA),
      handoffConfig: config("codex", "full-access"),
    });

    const interrupted = Promise.withResolvers<undefined>();
    const retried = Promise.withResolvers<LiveVoiceHandoffConfig>();
    platform.configure
      .mockImplementationOnce(() => interrupted.promise)
      .mockImplementationOnce(async (_target, update) => {
        retried.resolve(update);
        return undefined;
      });

    const tighter = config("codex", "approval-required");
    registry.configure(target, tighter);
    setLink(environmentA, false);
    setLink(environmentA, true);
    interrupted.reject(new Error("Connection interrupted"));
    expect(await retried.promise).toEqual(tighter);
  });

  it("types into a live call without holding it, and refuses while it is held", async () => {
    const { registry, platform, view, leg } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    await registry.start(request(environmentA, threadA));
    await registry.sendText(target, "Use port 4000");
    expect(platform.sendText).toHaveBeenCalledExactlyOnceWith(
      target,
      "Use port 4000",
      expect.any(String),
    );
    expect(view(environmentA, threadA)?.state).toBe("active");
    expect(leg(environmentA, threadA).peer.hold).not.toHaveBeenCalled();
    expect(leg(environmentA, threadA).media.tracks[0]?.enabled).toBe(true);

    registry.setHeld(target, true);
    await expect(registry.sendText(target, "Later")).rejects.toThrow("The call is not live.");
    expect(platform.sendText).toHaveBeenCalledOnce();
  });

  it("sends a failed message again as the same attempt, and a repeated one as a new one", async () => {
    const { registry, platform } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    await registry.start(request(environmentA, threadA));
    platform.sendText.mockRejectedValueOnce(new Error("The connection dropped."));
    await expect(registry.sendText(target, "Yes")).rejects.toThrow("The connection dropped.");
    await registry.sendText(target, "No");
    await registry.sendText(target, "Yes");
    await registry.sendText(target, "Yes");
    const attempts = platform.sendText.mock.calls.map(([, text, attemptId]) => [text, attemptId]);
    expect(attempts[2]).toEqual(attempts[0]);
    expect(new Set(attempts.map(([, attemptId]) => attemptId)).size).toBe(3);
  });

  it("feeds the microphone's levels to the meter and goes quiet once the row is silent", async () => {
    const { registry, platform } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    await registry.start(request(environmentA, threadA));
    const onLevel = platform.startMeter.mock.calls[0]![1];
    const redraw = vi.fn();
    registry.subscribeLevel(target, redraw);
    const levels = registry.getLevels(target);
    onLevel(0);
    expect(redraw).not.toHaveBeenCalled();
    onLevel(0.42);
    onLevel(0.31);
    expect(Array.from(levels.slice(-2))).toEqual([expect.closeTo(0.42), expect.closeTo(0.31)]);
    // Silence scrolls the last words out, then stops redrawing.
    for (let sample = 0; sample < levels.length * 2; sample++) onLevel(0.001);
    expect(redraw).toHaveBeenCalledTimes(levels.length + 2);
  });

  it.each(["tells it", "only shows where it is after a reconnect"])(
    "follows a call that the server moved when it %s, without touching its audio",
    async (how) => {
      const { registry, platform, leg, emit, view } = setup();
      const moves = vi.fn();
      registry.subscribeMoves(moves);
      const config = {
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } satisfies LiveVoiceHandoffConfig;
      await registry.start({ ...request(environmentA, threadA), handoffConfig: config });
      const { media, peer } = leg(environmentA, threadA);
      const callOn = (threadId: ThreadId) =>
        ({
          type: "snapshot",
          calls: [{ threadId, callId: "call-1", status: "active", handoffs: [] }],
        }) satisfies LiveVoiceEvent;
      const switched: LiveVoiceEvent = {
        type: "switched",
        threadId: threadB,
        callId: "call-1",
        fromThreadId: threadA,
      };
      emit(environmentA, callOn(threadA));
      if (how === "tells it") emit(environmentA, callOn(threadA), switched);
      else emit(environmentA, callOn(threadB));

      const target = { environmentId: environmentA, threadId: threadB };
      expect(moves.mock.calls).toEqual([[{ ...target, show: true }]]);
      expect(view(environmentA, threadA)).toBeUndefined();
      expect(view(environmentA, threadB)?.state).toBe("active");
      expect(registry.serverCall(target)?.callId).toBe("call-1");
      expect(media.tracks[0]!.enabled).toBe(true);
      expect(platform.acquireMedia).toHaveBeenCalledOnce();
      expect(peer.close).not.toHaveBeenCalled();
      expect(platform.reportDropped).not.toHaveBeenCalled();

      // The server knows no settings for this thread, so the same ones are sent again.
      registry.configure({ environmentId: environmentA, threadId: threadA }, config);
      expect(platform.configure).not.toHaveBeenCalled();
      registry.configure(target, config);
      expect(platform.configure).toHaveBeenCalledExactlyOnceWith(target, config);

      registry.setHeld(target, true);
      emit(environmentA, callOn(threadC));
      expect(moves).toHaveBeenLastCalledWith({ ...target, threadId: threadC, show: false });
      registry.setHeld({ ...target, threadId: threadC }, false);
      const ending = registry.stop({ ...target, threadId: threadC });
      emit(environmentA, callOn(threadA));
      // Someone who has just ended the call is not taken anywhere.
      expect(moves).toHaveBeenLastCalledWith({ ...target, threadId: threadA, show: false });
      await ending;
      expect(platform.stop).toHaveBeenCalledOnce();
      expect(registry.getSnapshot().size).toBe(0);
    },
  );

  it("reports a handoff's timing for the thread that was asked after the call moved", async () => {
    const { registry, platform, emit } = setup();
    const reportTiming = vi.fn();
    Object.assign(platform, { reportTiming });
    await registry.start(request(environmentA, threadA));
    const timing = {
      handoffId: "d1f01300-a297-461a-928e-048dd1d33514",
      stageRevision: 3,
      stageThreadId: threadA,
    };
    const handoff = { handoffId: "handoff-1", kind: "handoff", text: "", timing } as const;
    const callOn = (threadId: ThreadId, done: boolean): LiveVoiceEvent => ({
      type: "snapshot",
      calls: [{ threadId, callId: "call-1", status: "active", handoffs: [{ ...handoff, done }] }],
    });
    emit(environmentA, callOn(threadA, false));
    emit(environmentA, callOn(threadB, false));
    registry.reportStagePaint(request(environmentA, threadB), 3);
    expect(reportTiming).not.toHaveBeenCalled();
    emit(environmentA, callOn(threadB, true));
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith(environmentA, {
      handoffId: timing.handoffId,
      attemptId: "attempt-1",
      micReadyWhileWorking: true,
    });
    await registry.stop(request(environmentA, threadB));
  });

  it("keeps every call that moved while it was away, one to where another one was", async () => {
    const { registry, platform, leg, emit, view } = setup();
    await registry.start(request(environmentA, threadA));
    await registry.start(request(environmentA, threadB));
    const on = (threadId: ThreadId, callId: string) =>
      ({ threadId, callId, status: "active", handoffs: [] }) as const;
    emit(environmentA, {
      type: "snapshot",
      calls: [on(threadA, "call-1"), on(threadB, "call-2")],
    });
    const peers = [threadA, threadB].map((threadId) => leg(environmentA, threadId).peer);
    const moves = vi.fn();
    registry.subscribeMoves(moves);
    emit(environmentA, {
      type: "snapshot",
      calls: [on(threadB, "call-1"), on(threadC, "call-2")],
    });
    const callOn = (threadId: ThreadId) =>
      registry.serverCall({ environmentId: environmentA, threadId })?.callId;
    expect([threadA, threadB, threadC].map(callOn)).toEqual([undefined, "call-1", "call-2"]);
    // The newer call has the microphone, so only that one is shown.
    expect([threadB, threadC].map((id) => view(environmentA, id)?.state)).toEqual([
      "held",
      "active",
    ]);
    expect(moves.mock.calls.filter(([move]) => move.show).map(([move]) => move.threadId)).toEqual([
      threadC,
    ]);
    for (const peer of peers) expect(peer.close).not.toHaveBeenCalled();
    expect(platform.stop).not.toHaveBeenCalled();
    expect(platform.reportDropped).not.toHaveBeenCalled();
  });

  it("speaks a handoff's result once across a reconnect, and never its progress", async () => {
    const { registry, leg, emit } = setup();
    await registry.start(request(environmentA, threadA));
    const working: LiveVoiceEvent = {
      type: "handoff",
      threadId: threadA,
      callId: "call-1",
      handoffId: "handoff-1",
      kind: "handoff",
      // An older server's progress text, which the call must not hear.
      text: "T3 is working on that now.",
      done: false,
    };
    const result: LiveVoiceEvent = { ...working, text: "The tests pass.", done: true };
    const { type: _, threadId: __, callId: ___, ...handoff } = result;
    const snapshot = (handoffs: ReadonlyArray<typeof handoff>) =>
      ({
        type: "snapshot",
        calls: [{ threadId: threadA, callId: "call-1", status: "active", handoffs }],
      }) satisfies LiveVoiceEvent;
    const { sendRealtimeEvent } = leg(environmentA, threadA).peer;
    emit(environmentA, snapshot([]), working);
    expect(sendRealtimeEvent).not.toHaveBeenCalled();
    emit(environmentA, snapshot([]), working, result);
    emit(environmentA, snapshot([handoff]));
    expect(sendRealtimeEvent.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      {
        type: "delegation.context.append",
        delegation_item_id: "handoff-1",
        channel: "speakable",
        content: [{ type: "input_text", text: "The tests pass." }],
      },
    ]);
  });

  it("splits a long result into frames the call accepts, without breaking a character", async () => {
    const { registry, leg, emit } = setup();
    await registry.start(request(environmentA, threadA));
    // An odd prefix, so 4-byte emoji, joined sequences and 3-byte characters straddle each cut.
    const text = `x${"🚀 fixed `a[0]` 👩‍💻 直した。".repeat(120)}`;
    const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
    expect(bytes(text)).toBeGreaterThan(3_600);
    emit(
      environmentA,
      { type: "snapshot", calls: [] },
      {
        type: "handoff",
        threadId: threadA,
        callId: "call-1",
        handoffId: "handoff-1",
        kind: "handoff",
        text,
        done: true,
      },
    );
    const frames = leg(environmentA, threadA).peer.sendRealtimeEvent.mock.calls.map(([message]) =>
      JSON.parse(message),
    );
    const pieces = frames.map((frame): string => frame.content[0].text);
    expect(frames.length).toBeGreaterThan(7);
    for (const frame of frames)
      expect(frame).toMatchObject({
        type: "delegation.context.append",
        delegation_item_id: "handoff-1",
        channel: "speakable",
      });
    for (const piece of pieces) {
      expect(bytes(piece)).toBeLessThanOrEqual(500);
      expect(piece.isWellFormed()).toBe(true);
    }
    expect(pieces.join("")).toBe(text);
  });

  it("sends a result itself only when the server says Codex did not take it", async () => {
    const { registry, leg, emit } = setup();
    await registry.start(request(environmentA, threadA));
    const checkIn = (id: string, deliveredByServer?: boolean) => ({
      handoffId: `subagent:${id}`,
      kind: "checkin" as const,
      text: `${id} completed.`,
      done: true,
      ...(deliveredByServer === undefined ? {} : { deliveredByServer }),
    });
    const checkIns = [
      checkIn("spoken", true),
      checkIn("refused", false),
      checkIn("older-server"),
      { ...checkIn("handed over", true), kind: "handoff" as const },
    ];
    const snapshot = (
      handoffs: Extract<LiveVoiceEvent, { type: "snapshot" }>["calls"][number]["handoffs"],
    ) =>
      ({
        type: "snapshot",
        calls: [{ threadId: threadA, callId: "call-1", status: "active", handoffs }],
      }) satisfies LiveVoiceEvent;
    emit(
      environmentA,
      snapshot([]),
      ...checkIns.map((update): LiveVoiceEvent => ({
        type: "handoff",
        threadId: threadA,
        callId: "call-1",
        ...update,
      })),
    );
    // A reconnect replays every check-in in one snapshot.
    emit(environmentA, snapshot(checkIns));
    expect(
      leg(environmentA, threadA).peer.sendRealtimeEvent.mock.calls.map(
        ([message]) => JSON.parse(message).delegation_item_id,
      ),
    ).toEqual(["subagent:refused", "subagent:older-server"]);
  });

  const live = { type: "status", threadId: threadA, callId: "call-1", status: "active" } as const;
  const empty = { type: "snapshot", calls: [] } as const;

  it.each<
    readonly [
      string,
      (call: ReturnType<typeof setup>) => void,
      { offered: boolean; error?: string },
    ]
  >([
    [
      "Codex failed",
      ({ emit }) =>
        emit(environmentA, empty, { ...live, status: "closed", error: "expired", dropped: true }),
      { offered: true, error: "expired" },
    ],
    [
      "its connection was lost",
      ({ emit }) => emit(environmentA, empty, { ...live, status: "closed", dropped: true }),
      { offered: true },
    ],
    [
      "it was gone when T3 reconnected",
      ({ emit }) => {
        emit(environmentA, empty, live);
        emit(environmentA, empty);
      },
      { offered: true },
    ],
    [
      "this device lost its audio",
      ({ leg }) => leg(environmentA, threadA).events.onFailed(),
      { offered: true },
    ],
    [
      "it ended on another device",
      ({ emit }) => emit(environmentA, empty, { ...live, status: "closed" }),
      { offered: false },
    ],
  ])("remembers a dropped call for the next Call press: %s", async (_, end, expected) => {
    const call = setup();
    const { registry, dropped, platform, leg } = call;
    const target = request(environmentA, threadA);
    await registry.start(target);
    call.emit(environmentA, empty);
    expect(registry.getSnapshot().size).toBe(1);

    end(call);
    expect(registry.getSnapshot().size).toBe(0);
    expect(leg(environmentA, threadA).peer.close).toHaveBeenCalled();
    expect(platform.reportDropped.mock.calls).toEqual(
      expected.offered ? [[target, expected.error]] : [],
    );
    expect(dropped.size).toBe(expected.offered ? 1 : 0);

    const handoffConfig = config("codex", "approval-required");
    await registry.start({ ...target, handoffConfig });
    expect(registry.getSnapshot().size).toBe(1);
    expect(dropped.size).toBe(0);
    expect(platform.start.mock.lastCall?.[1]).toMatchObject({ handoffConfig });
    if (expected.offered)
      expect(platform.start.mock.lastCall?.[1]).toHaveProperty("rejoinOf", "call-1");
    else expect(platform.start.mock.lastCall?.[1]).not.toHaveProperty("rejoinOf");
  });

  it("leaves alone a call that another device made meanwhile", async () => {
    const { registry, dropped, platform, emit } = setup();
    const target = request(environmentA, threadA);
    await registry.start(target);
    emit(environmentA, empty, live);
    emit(environmentA, {
      type: "snapshot",
      calls: [{ threadId: threadA, callId: "desktop-call", status: "active", handoffs: [] }],
    });
    expect(registry.getSnapshot().size).toBe(0);
    expect(dropped.size).toBe(0);
    expect(platform.reportDropped).not.toHaveBeenCalled();
  });

  it("does not fall back to a fresh call that would replace another device's call", async () => {
    const { registry, dropped, platform, legs } = setup();
    const target = request(environmentA, threadA);
    await registry.start(target);
    legs[0]!.events.onFailed();

    platform.start.mockRejectedValueOnce(new Error("This thread is on a call on another device."));
    await expect(registry.start(target)).rejects.toThrow("another device");
    expect(platform.start).toHaveBeenCalledTimes(2);
    expect(platform.start.mock.lastCall?.[1]).toMatchObject({ rejoinOf: "call-1" });
    expect(dropped.size).toBe(1);
  });

  it("starts a fresh call when recovery fails and no other device owns the call", async () => {
    const { registry, dropped, platform, legs } = setup();
    const target = request(environmentA, threadA);
    await registry.start(target);
    legs[0]!.events.onFailed();
    platform.start.mockRejectedValueOnce(new Error("The previous call has expired."));
    const handoffConfig = config("codex", "approval-required");
    await registry.start({ ...target, handoffConfig });
    expect(platform.start.mock.calls[1]?.[1]).toMatchObject({ rejoinOf: "call-1", handoffConfig });
    expect(platform.start.mock.lastCall?.[1]).not.toHaveProperty("rejoinOf");
    expect(platform.start.mock.lastCall?.[1]).toMatchObject({ handoffConfig });
    expect(dropped.size).toBe(0);
  });

  it("keeps the previous call ID when the media path fails during recovery", async () => {
    const { registry, dropped, platform, legs } = setup();
    const target = request(environmentA, threadA);
    await registry.start(target);
    legs[0]!.events.onFailed();
    platform.start.mockImplementationOnce(() => {
      legs.at(-1)!.events.onFailed();
      return Promise.resolve({ callId: "call-late", answerSdp: "late" });
    });
    await expect(registry.start(target)).rejects.toThrow("Live voice was ended.");
    expect(dropped.get(liveVoiceKey(environmentA, threadA))).toBe("call-1");
    expect(platform.stop.mock.lastCall?.[0].dropped).toBe(true);
  });

  it("clears recovery when the user ends a call during startup", async () => {
    const { registry, dropped, leg, platform } = setup();
    const target = request(environmentA, threadA);
    await registry.start(target);
    await registry.stop(target);
    const other = request(environmentA, threadB);
    await registry.start(other);
    leg(environmentA, threadB).events.onFailed();
    await vi.waitFor(() => expect(platform.stop).toHaveBeenCalledTimes(2));
    expect(platform.stop.mock.calls).toEqual([
      [{ ...target, attemptId: "attempt-1" }],
      [{ ...other, attemptId: "attempt-2", dropped: true }],
    ]);
    const starting = registry.start(other);
    await registry.stop(other);
    await starting;
    expect(dropped.size).toBe(0);
  });

  it("says which account the server chose", async () => {
    const { registry, emit, view } = setup();
    await registry.start(request(environmentA, threadA));
    expect(view(environmentA, threadA)?.providerInstanceId).toBeNull();
    const providerInstanceId = ProviderInstanceId.make("codex_work");
    emit(environmentA, empty, { ...live, providerInstanceId });
    expect(view(environmentA, threadA)?.providerInstanceId).toBe(providerInstanceId);
  });

  it("ending a call while it connects is not reported as a failure", async () => {
    const { registry, platform } = setup();
    let answer!: (value: { callId: string; answerSdp: string }) => void;
    platform.start.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const starting = registry.start(request(environmentA, threadA));
    await vi.waitFor(() => expect(answer).toBeDefined());
    const stopping = registry.stop({ environmentId: environmentA, threadId: threadA });
    answer({ callId: "call-1", answerSdp: "late" });
    await expect(starting).resolves.toBeUndefined();
    await stopping;
    expect(registry.getSnapshot().size).toBe(0);
  });
});
